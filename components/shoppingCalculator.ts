import type { Recipe, Ingredient, Packaging, Unit, PurchaseOrder, PurchaseOrderItem, PurchaseOrderRecipeRef } from '../types';

/**
 * Normaliza e converte quantidades entre unidades compatíveis (g <-> kg, ml <-> l, un <-> un).
 * Retorna a quantidade convertida para a unidade de destino, ou null se forem incompatíveis.
 */
export function convertUnitAmount(amount: number, fromUnit: Unit, toUnit: Unit): number | null {
  if (fromUnit === toUnit) return amount;

  // Massa
  if (fromUnit === 'g' && toUnit === 'kg') return amount / 1000;
  if (fromUnit === 'kg' && toUnit === 'g') return amount * 1000;

  // Volume
  if (fromUnit === 'ml' && toUnit === 'l') return amount / 1000;
  if (fromUnit === 'l' && toUnit === 'ml') return amount * 1000;

  // Unidade incompatível
  return null;
}

export interface RecipeSelection {
  recipe: Recipe;
  batches: number;
}

interface ConsolidatedRawItem {
  ingredientId: string;
  name: string;
  supplier?: string;
  amount: number;
  unit: Unit;
}

/**
 * Adiciona um aviso à lista, sem repetir mensagens idênticas.
 */
function addWarning(warnings: string[], message: string): void {
  if (!warnings.includes(message)) {
    warnings.push(message);
  }
}

/**
 * Rendimento líquido de uma receita/recheio: rendimento bruto descontada a
 * evaporação (mesma fórmula de costCalculator.ts). É o que de fato fica
 * disponível para uso depois do preparo.
 * Evaporação travada em 0–100% (mesmo padrão do costCalculator): dado
 * legado/JSON com evaporação negativa não pode inflar o rendimento.
 */
function getNetYieldAmount(recipe: Recipe): number {
  const evaporation = Math.min(100, Math.max(0, recipe.evaporationPercentage || 0));
  return (recipe.yieldAmount || 0) * (1 - evaporation / 100);
}

/**
 * Desdobra os ingredientes de uma receita, incluindo recheios compostos.
 * `visitedFillings` é o caminho de recheios já abertos nesta cadeia:
 * recheio auto-referente (ou A↔B) via import JSON é ignorado com aviso em
 * vez de estourar a pilha. O conjunto é de caminho (o id sai ao voltar),
 * então o mesmo recheio usado em dois galhos diferentes continua valendo.
 */
function extractIngredientsFromRecipe(
  recipe: Recipe,
  multiplier: number,
  allFillings: Recipe[],
  warnings: string[] = [],
  visitedFillings: Set<string> = new Set(),
): ConsolidatedRawItem[] {
  const result: ConsolidatedRawItem[] = [];

  recipe.ingredientSections?.forEach(section => {
    section.ingredients?.forEach(item => {
      // Linha sem `ingredientId` (dado legado/importado): nunca derrubar a
      // geração da lista — pular a linha com aviso.
      if (!item || typeof item.ingredientId !== 'string') {
        addWarning(warnings, `Uma linha da receita "${recipe.name}" não tem ingrediente vinculado — item ignorado na lista de compras.`);
        return;
      }
      // Quantidade 0 ou negativa: filtrar com aviso, nunca gerar linha.
      if (!(item.amount > 0)) {
        addWarning(warnings, `Ingrediente com identificador "${item.ingredientId}" em "${recipe.name}" tem quantidade inválida (0 ou negativa) — item ignorado na lista de compras.`);
        return;
      }
      const totalAmount = item.amount * multiplier;

      // Verifica se o item é um recheio composto (ex: filling-123)
      if (item.ingredientId.startsWith('filling-')) {
        const fillingId = item.ingredientId.replace('filling-', '');
        const matchingFilling = allFillings.find(f => f.id === fillingId);

        if (!matchingFilling) {
          addWarning(warnings, `Recheio com identificador "${fillingId}" usado em "${recipe.name}" não foi encontrado — item ignorado na lista de compras.`);
          return;
        }

        // Referência circular (recheio que contém a si mesmo, direta ou
        // indiretamente): ignorar com aviso, nunca recursão infinita.
        if (visitedFillings.has(fillingId)) {
          addWarning(warnings, `Recheio "${matchingFilling.name}" contém uma referência circular a si mesmo — item ignorado na lista de compras.`);
          return;
        }

        // Usa o rendimento LÍQUIDO (bruto menos evaporação): é o que de fato
        // fica disponível para uso depois do preparo. Com 10% de evaporação,
        // usar o bruto subestimaria os insumos em 10%.
        const netYield = getNetYieldAmount(matchingFilling);
        if (netYield <= 0) {
          addWarning(warnings, `Recheio "${matchingFilling.name}" tem rendimento líquido inválido (${netYield} ${matchingFilling.yieldUnit}) — item ignorado na lista de compras.`);
          return;
        }

        // Converte a quantidade usada para a unidade do rendimento do recheio
        // antes de calcular a proporção (ex.: 0,25 kg -> 250 g quando o
        // rendimento é 495 g). Sem isso a proporção saía 1000x menor.
        const amountInYieldUnit = convertUnitAmount(totalAmount, item.unit, matchingFilling.yieldUnit as Unit);
        if (amountInYieldUnit === null) {
          addWarning(warnings, `Recheio "${matchingFilling.name}": não foi possível converter ${totalAmount} ${item.unit} para ${matchingFilling.yieldUnit} — item ignorado na lista de compras.`);
          return;
        }

        const fillingProportion = amountInYieldUnit / netYield;
        visitedFillings.add(fillingId);
        const subItems = extractIngredientsFromRecipe(matchingFilling, fillingProportion, allFillings, warnings, visitedFillings);
        visitedFillings.delete(fillingId);
        result.push(...subItems);
        return;
      }

      result.push({
        ingredientId: item.ingredientId,
        name: '',
        amount: totalAmount,
        unit: item.unit,
      });
    });
  });

  return result;
}

/**
 * Gera uma Ordem de Compra consolidada a partir de receitas e suas fornadas.
 * Retorna a ordem com um campo aditivo `warnings`: avisos sobre itens
 * ignorados (sem correspondência no catálogo, recheio inválido) ou
 * desdobrados em linhas separadas por unidade incompatível.
 * `catalogPackaging` é opcional: quando omitido, as embalagens das receitas
 * não entram na ordem (comportamento antigo); quando informado, as linhas
 * de `recipe.packaging` são agregadas por `packagingId` como itens da ordem.
 */
export function generatePurchaseOrder(
  selections: RecipeSelection[],
  catalogIngredients: Ingredient[],
  allFillings: Recipe[] = [],
  customName?: string,
  catalogPackaging?: Packaging[]
): PurchaseOrder & { warnings: string[] } {
  const warnings: string[] = [];

  // 1. Filtrar seleções válidas com pelo menos 0.01 fornada
  const activeSelections = selections.filter(s => s.batches > 0);

  // Total de linhas de ingredientes nas receitas selecionadas (para o
  // aviso de ordem vazia: sem nenhuma linha, não há o que comprar).
  const totalIngredientLines = activeSelections.reduce((count, sel) =>
    count + (sel.recipe.ingredientSections ?? []).reduce((n, section) =>
      n + (section?.ingredients ?? []).length, 0), 0);

  // 2. Extrair e acumular todos os insumos brutos.
  // Um ingrediente pode ter mais de uma linha quando aparece em unidades
  // incompatíveis (ex.: un e g) — unidades diferentes nunca são somadas.
  const rawItemsMap = new Map<string, { amount: number; unit: Unit }[]>();

  activeSelections.forEach(sel => {
    const items = extractIngredientsFromRecipe(sel.recipe, sel.batches, allFillings, warnings);
    items.forEach(raw => {
      const entries = rawItemsMap.get(raw.ingredientId);
      if (!entries) {
        rawItemsMap.set(raw.ingredientId, [{ amount: raw.amount, unit: raw.unit }]);
        return;
      }
      // Procura uma linha existente cuja unidade seja conversível para a nova
      let merged = false;
      for (const entry of entries) {
        const converted = convertUnitAmount(raw.amount, raw.unit, entry.unit);
        if (converted !== null) {
          entry.amount += converted;
          merged = true;
          break;
        }
      }
      if (!merged) {
        // Unidades incompatíveis (ex.: 2 un + 100 g): nunca somar os valores
        // brutos — cria uma linha separada por unidade e avisa.
        entries.push({ amount: raw.amount, unit: raw.unit });
        const catalogName = catalogIngredients.find(i => i.id === raw.ingredientId)?.name;
        addWarning(warnings, catalogName
          ? `Ingrediente "${catalogName}" aparece em unidades incompatíveis — criado um item separado por unidade na lista de compras.`
          : `Ingrediente com identificador "${raw.ingredientId}" aparece em unidades incompatíveis — criado um item separado por unidade na lista de compras.`);
      }
    });
  });

  // 3. Montar referências das receitas selecionadas
  const recipeRefs: PurchaseOrderRecipeRef[] = activeSelections.map(sel => ({
    recipeId: sel.recipe.id,
    recipeName: sel.recipe.name,
    batches: sel.batches,
    yieldAmount: sel.recipe.yieldAmount,
    yieldUnit: sel.recipe.yieldUnit,
  }));

  // 4. Calcular quantidades de pacotes comerciais inteiros (arredondamento para cima)
  const items: PurchaseOrderItem[] = [];
  let totalEstimatedCost = 0;

  rawItemsMap.forEach((entries, ingredientId) => {
    const catalogItem = catalogIngredients.find(ing => ing.id === ingredientId);

    // Ingrediente/recheio sem correspondência no catálogo (ex.: excluído):
    // nunca fabricar linha fantasma ("Ingrediente (id)", 1 pacote a R$ 0,00)
    // — o item é ignorado e o motivo vai para warnings.
    if (!catalogItem) {
      addWarning(warnings, `Ingrediente com identificador "${ingredientId}" não foi encontrado no catálogo — item ignorado na lista de compras.`);
      return;
    }

    entries.forEach(req => {
      const name = catalogItem.name;
      const supplier = catalogItem.supplier || undefined;
      // Pacote com quantidade 0 ou negativa: nunca inventar "1" em
      // silêncio — tratar como incompatível, com aviso, e ignorar o item.
      if (!(catalogItem.packageAmount > 0)) {
        addWarning(warnings, `O pacote de "${name}" tem quantidade inválida (0 ou negativa) — item ignorado na lista de compras.`);
        return;
      }
      const packageAmount = catalogItem.packageAmount;
      const packageUnit = catalogItem.unit || req.unit;
      const packagePrice = catalogItem.packagePrice ?? 0;

      // Converter quantidade necessária para a unidade da embalagem comercial.
      // Conversão impossível (ex.: receita usa 100 g de ovo, pacote de 12 un):
      // nunca usar o valor bruto para calcular pacotes — o item é ignorado
      // com aviso, no mesmo padrão dos outros casos de incompatibilidade.
      const convertedToPackageUnit = convertUnitAmount(req.amount, req.unit, packageUnit);
      if (convertedToPackageUnit === null) {
        addWarning(warnings, `Ingrediente "${name}": a receita usa ${req.unit} e o pacote é vendido por ${packageUnit} — unidades incompatíveis, item ignorado na lista de compras.`);
        return;
      }
      const amountInPkgUnit = convertedToPackageUnit;

      // Pacote sem preço cadastrado: o item some do total sem ninguém
      // perceber — avisar (a linha continua na lista, com custo R$ 0,00).
      if (!(packagePrice > 0) && req.amount > 0) {
        addWarning(warnings, `Ingrediente "${name}": item sem preço cadastrado — não incluído no total estimado.`);
      }

      // Calcular quantidade de pacotes comerciais inteiros necessários (teto / arredondamento para cima).
      // Quantidade 0 não compra nada: packagesToBuy = 0 (antes começava em 1).
      let packagesToBuy = amountInPkgUnit > 0 ? 1 : 0;
      if (packageAmount > 0 && amountInPkgUnit > 0) {
        packagesToBuy = Math.ceil(amountInPkgUnit / packageAmount);
      }

      const estimatedCost = packagesToBuy * packagePrice;
      totalEstimatedCost += estimatedCost;

      items.push({
        id: `poi-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
        ingredientId,
        ingredientName: name,
        supplier,
        totalRequiredAmount: req.amount,
        recipeUnit: req.unit,
        packageAmount,
        packageUnit,
        packagePrice,
        packagesToBuy,
        estimatedCost,
        checked: false,
      });
    });
  });

  // 4b. Embalagens das receitas selecionadas (R11): agregar por
  // `packagingId` (quantidade × fornadas), pacotes = teto(qtd / amount do
  // cadastro), preço = pacotes × preço do cadastro. Só quando o catálogo de
  // embalagens foi informado; sem ele, mantém o comportamento antigo.
  if (catalogPackaging) {
    const rawPackagingMap = new Map<string, number>();
    activeSelections.forEach(sel => {
      (sel.recipe.packaging ?? []).forEach(recipePkg => {
        if (!recipePkg || typeof recipePkg.packagingId !== 'string') {
          addWarning(warnings, `Uma linha de embalagem da receita "${sel.recipe.name}" não tem embalagem vinculada — item ignorado na lista de compras.`);
          return;
        }
        if (!(recipePkg.amount > 0)) {
          addWarning(warnings, `Embalagem com identificador "${recipePkg.packagingId}" em "${sel.recipe.name}" tem quantidade inválida (0 ou negativa) — item ignorado na lista de compras.`);
          return;
        }
        rawPackagingMap.set(
          recipePkg.packagingId,
          (rawPackagingMap.get(recipePkg.packagingId) ?? 0) + recipePkg.amount * sel.batches
        );
      });
    });

    rawPackagingMap.forEach((totalQuantity, packagingId) => {
      const pkgData = catalogPackaging.find(p => p.id === packagingId);
      if (!pkgData) {
        addWarning(warnings, `Embalagem com identificador "${packagingId}" não foi encontrada no cadastro — item ignorado na lista de compras.`);
        return;
      }
      if (!(pkgData.amount > 0)) {
        addWarning(warnings, `A embalagem "${pkgData.name}" tem quantidade inválida (0 ou negativa) — item ignorado na lista de compras.`);
        return;
      }
      const packagesToBuy = Math.ceil(totalQuantity / pkgData.amount);
      const packagePrice = pkgData.price ?? 0;
      if (!(packagePrice > 0) && totalQuantity > 0) {
        addWarning(warnings, `Embalagem "${pkgData.name}": item sem preço cadastrado — não incluído no total estimado.`);
      }
      const estimatedCost = packagesToBuy * packagePrice;
      totalEstimatedCost += estimatedCost;
      items.push({
        id: `poi-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
        ingredientId: `packaging-${packagingId}`,
        ingredientName: pkgData.name,
        supplier: undefined,
        totalRequiredAmount: totalQuantity,
        recipeUnit: pkgData.unit as unknown as Unit,
        packageAmount: pkgData.amount,
        packageUnit: pkgData.unit as unknown as Unit,
        packagePrice,
        packagesToBuy,
        estimatedCost,
        checked: false,
      });
    });
  }

  // Ordem vazia porque as receitas não tinham ingredientes (nem embalagens
  // que gerassem itens): explicar, em vez de entregar uma lista em branco.
  if (items.length === 0 && totalIngredientLines === 0) {
    addWarning(warnings, 'As receitas selecionadas não têm ingredientes — a lista de compras ficou vazia.');
  }

  // Ordenar itens por nome
  items.sort((a, b) => a.ingredientName.localeCompare(b.ingredientName, 'pt-BR'));

  const now = new Date();
  const dateStr = now.toLocaleDateString('pt-BR');
  const defaultOrderName = `Produção ${dateStr} (${recipeRefs.length} ${recipeRefs.length === 1 ? 'receita' : 'receitas'})`;

  return {
    id: `order-${Date.now()}`,
    name: customName?.trim() || defaultOrderName,
    createdAt: now.toISOString(),
    status: 'pending',
    recipes: recipeRefs,
    items,
    totalEstimatedCost,
    warnings,
  };
}

/**
 * Formata a quantidade e unidade para exibição amigável
 */
export function formatAmountWithUnit(amount: number, unit: Unit): string {
  // Até 2 casas decimais, sem zeros à toa (1,25 kg; 1,5 kg; 0,05 kg).
  const formatted = amount % 1 === 0
    ? amount.toString()
    : amount.toFixed(2).replace(/0+$/, '').replace(/\.$/, '').replace('.', ',');
  return `${formatted} ${unit}`;
}

/**
 * Gera texto formatado para envio no WhatsApp
 */
export function formatOrderForWhatsApp(order: PurchaseOrder): string {
  const dateFormatted = new Date(order.createdAt).toLocaleDateString('pt-BR');
  
  let text = `🛒 *LISTA DE COMPRAS - PRECIFY*\n`;
  text += `📋 *${order.name}*\n`;
  text += `🗓 *Data:* ${dateFormatted}\n\n`;

  if (order.recipes.length > 0) {
    text += `🍰 *Receitas Planejadas:*\n`;
    order.recipes.forEach(r => {
      text += `• ${r.recipeName} (${r.batches}x fornada${r.batches > 1 ? 's' : ''})\n`;
    });
    text += `\n`;
  }

  text += `📦 *ITENS A COMPRAR (PACOTES FECHADOS):*\n`;
  order.items.forEach(item => {
    const mark = item.checked ? '✅' : '⬜';
    const pkgDesc = `${item.packageAmount} ${item.packageUnit}`;
    text += `${mark} *${item.packagesToBuy}x* ${item.ingredientName} (${pkgDesc})`;
    if (item.supplier) {
      text += ` _[${item.supplier}]_`;
    }
    text += `\n`;
  });

  const costFormatted = order.totalEstimatedCost.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  text += `\n💰 *Total Estimado:* ${costFormatted}\n`;

  if (order.notes) {
    text += `\n📌 *Observações:* ${order.notes}\n`;
  }

  const warnings = (order as PurchaseOrder & { warnings?: string[] }).warnings;
  if (warnings && warnings.length > 0) {
    text += `\n⚠️ *Atenção — confira antes de comprar:*\n`;
    warnings.forEach(w => {
      text += `• ${w}\n`;
    });
  }

  return text;
}
