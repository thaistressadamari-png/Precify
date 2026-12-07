import type { Equipment, Ingredient, Packaging, PriceChangeAlert, PriceChangeAlertItemType, Recipe } from '../types';
import { convertToBaseUnitAmount } from '../components/costCalculator';

export type CatalogItem = Ingredient | Packaging | Equipment;

/** Preço de cadastro de um item (pacote) e sua quantidade/unidade. */
function catalogPrice(item: CatalogItem, itemType: PriceChangeAlertItemType): { price: number; amount: number; unit: string } {
  if (itemType === 'ingredient') {
    const ing = item as Ingredient;
    return { price: ing.packagePrice, amount: ing.packageAmount, unit: ing.unit };
  }
  if (itemType === 'packaging') {
    const pkg = item as Packaging;
    return { price: pkg.price, amount: pkg.amount, unit: pkg.unit };
  }
  const equip = item as Equipment;
  return { price: equip.price, amount: equip.quantity, unit: 'un' };
}

/**
 * Preço por unidade base (por g, ml ou un). Comparar por unidade base — e
 * não o preço do pacote — evita falso alerta quando a nota traz o mesmo
 * produto num pacote de outro tamanho (ex.: farinha 1kg R$ 4,69 → 2kg R$ 9,00
 * é queda de preço por kg, não alta).
 */
export function unitPriceOf(item: CatalogItem, itemType: PriceChangeAlertItemType): number {
  const { price, amount, unit } = catalogPrice(item, itemType);
  if (itemType === 'ingredient') {
    const baseAmount = convertToBaseUnitAmount(amount, unit);
    return baseAmount > 0 ? price / baseAmount : 0;
  }
  return amount > 0 ? price / amount : 0;
}

/**
 * Variação percentual com 1 casa decimal. Retorna null quando não há mudança
 * real de preço: preço antigo ou novo inválido/zero, ou diferença menor que
 * 0,1% (tolerância para ruído de ponto flutuante).
 */
export function computeChangePercent(oldUnitPrice: number, newUnitPrice: number): number | null {
  if (!(oldUnitPrice > 0) || !(newUnitPrice > 0)) return null;
  if (Math.abs(newUnitPrice - oldUnitPrice) / oldUnitPrice < 0.001) return null;
  return Math.round(((newUnitPrice - oldUnitPrice) / oldUnitPrice) * 1000) / 10;
}

export interface BuildAlertInput {
  itemType: PriceChangeAlertItemType;
  oldItem: CatalogItem;
  newItem: CatalogItem;
  date: string;
  supplier: string;
  receiptId: string;
  nfcNumber?: string;
}

/** Cria o alerta para um item atualizado pela nota, ou null se o preço não mudou. */
export function buildPriceChangeAlert(input: BuildAlertInput): PriceChangeAlert | null {
  const { itemType, oldItem, newItem, date, supplier, receiptId, nfcNumber } = input;
  const changePercent = computeChangePercent(unitPriceOf(oldItem, itemType), unitPriceOf(newItem, itemType));
  if (changePercent === null) return null;

  const oldCatalog = catalogPrice(oldItem, itemType);
  const newCatalog = catalogPrice(newItem, itemType);

  return {
    id: `alert-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    itemId: newItem.id,
    itemName: newItem.name,
    itemType,
    oldPrice: oldCatalog.price,
    newPrice: newCatalog.price,
    oldPackageAmount: oldCatalog.amount,
    newPackageAmount: newCatalog.amount,
    oldUnit: oldCatalog.unit,
    newUnit: newCatalog.unit,
    changePercent,
    date,
    supplier,
    receiptId,
    nfcNumber: nfcNumber || '',
    dismissed: false,
    createdAt: new Date().toISOString(),
  };
}

export interface BuildAlertsInput {
  updatedIngredients: Ingredient[];
  currentIngredients: Ingredient[];
  updatedPackaging: Packaging[];
  currentPackaging: Packaging[];
  updatedEquipment: Equipment[];
  currentEquipment: Equipment[];
  date: string;
  supplier: string;
  receiptId: string;
  nfcNumber?: string;
}

/**
 * Gera os alertas de uma nota fiscal importada, comparando cada item
 * atualizado com o preço que estava cadastrado antes da nota. Itens novos
 * (sem preço anterior) não geram alerta. Se a mesma nota atualizar o mesmo
 * item mais de uma vez, fica só o alerta com o preço final.
 */
export function buildPriceChangeAlerts(input: BuildAlertsInput): PriceChangeAlert[] {
  const { date, supplier, receiptId, nfcNumber } = input;
  const byItemId = new Map<string, PriceChangeAlert>();

  const collect = <T extends CatalogItem>(
    updated: T[],
    current: T[],
    itemType: PriceChangeAlertItemType,
  ) => {
    for (const newItem of updated) {
      const oldItem = current.find((c) => c.id === newItem.id);
      if (!oldItem) continue; // item novo, sem preço anterior
      const alert = buildPriceChangeAlert({ itemType, oldItem, newItem, date, supplier, receiptId, nfcNumber });
      if (alert) byItemId.set(alert.itemId, alert); // último vence: preço final
    }
  };

  collect(input.updatedIngredients, input.currentIngredients, 'ingredient');
  collect(input.updatedPackaging, input.currentPackaging, 'packaging');
  collect(input.updatedEquipment, input.currentEquipment, 'equipment');

  return Array.from(byItemId.values());
}

function recipeUsesIngredient(recipe: Recipe, ingredientId: string): boolean {
  return (recipe.ingredientSections ?? []).some((section) =>
    (section?.ingredients ?? []).some((ri) => ri.ingredientId === ingredientId),
  );
}

function recipeUsesPackaging(recipe: Recipe, packagingId: string): boolean {
  return (recipe.packaging ?? []).some((rp) => rp.packagingId === packagingId);
}

/**
 * Receitas afetadas pela mudança de preço de um item.
 * - `recipes`: receitas que usam o item diretamente (ou que usam um recheio
 *   que usa o item — o custo delas também muda, via custo do recheio).
 * - `fillings`: recheios que usam o item (o custo do recheio muda).
 * Equipamentos não entram no custo das receitas.
 * O aninhamento é tratado recursivamente (como `findMissingItems` já faz):
 * receita que usa o recheio Z, e Z contém o recheio X afetado, também é
 * afetada. `affectedFillings` é calculado para ingrediente E embalagem
 * (antes, para embalagem retornava `[]` e o impacto dentro de recheio sumia).
 */
export function findAffectedRecipes(
  itemId: string,
  itemType: PriceChangeAlertItemType,
  recipes: Recipe[],
  fillings: Recipe[],
): { recipes: Recipe[]; fillings: Recipe[] } {
  if (itemType === 'equipment') return { recipes: [], fillings: [] };

  const usesItem = (recipe: Recipe) =>
    itemType === 'ingredient' ? recipeUsesIngredient(recipe, itemId) : recipeUsesPackaging(recipe, itemId);

  // Recheio afetado: usa o item diretamente ou usa (em qualquer nível)
  // outro recheio afetado. `visited` protege contra referência circular.
  const fillingIsAffected = (filling: Recipe, visited: Set<string>): boolean => {
    if (visited.has(filling.id)) return false;
    visited.add(filling.id);
    if (usesItem(filling)) return true;
    return (filling.ingredientSections ?? []).some((section) =>
      (section?.ingredients ?? []).some((ri) => {
        if (!ri.ingredientId.startsWith('filling-')) return false;
        const child = fillings.find((f) => f.id === ri.ingredientId.slice('filling-'.length));
        return child ? fillingIsAffected(child, visited) : false;
      }),
    );
  };

  const affectedFillings = fillings.filter((f) => fillingIsAffected(f, new Set()));
  const fillingIds = new Set(affectedFillings.map((f) => `filling-${f.id}`));

  const affectedRecipes = recipes.filter(
    (r) => usesItem(r) || (r.ingredientSections ?? []).some((section) =>
      (section?.ingredients ?? []).some((ri) => fillingIds.has(ri.ingredientId)),
    ),
  );

  return { recipes: affectedRecipes, fillings: affectedFillings };
}
