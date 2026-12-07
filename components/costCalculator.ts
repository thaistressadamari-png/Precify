import type { Recipe, Ingredient, Packaging, AppSettings, Unit, RecipeIngredient, RecipePackaging } from '../types';

export const convertToBaseUnitAmount = (amount: number, unit: string) => {
    if (unit === 'kg' || unit === 'l') return amount * 1000;
    return amount;
};

export const getBaseUnit = (unit: string) => {
    if (unit === 'kg') return 'g';
    if (unit === 'l') return 'ml';
    return unit;
};

const GAS_CANISTER_HOURS = 60;
const MAX_EVAPORATION_PERCENTAGE = 100;

/** Garante um número finito e nunca negativo (quantidades/percentuais negativos viram 0). */
const clampNonNegative = (value: number | undefined | null): number => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, n) : 0;
};

/** Item cujo custo foi desconsiderado no cálculo (nunca some em silêncio). */
export interface IncompatibleItem {
    name: string;
    reason: string;
}

export interface IngredientCostAssessment {
    cost: number;
    incompatible: boolean;
    reason?: string;
}

/**
 * Custo de UMA linha de ingrediente, com as mesmas guardas do total.
 * Retorna 0 (nunca Infinity/NaN) quando o item não pode ser precificado:
 * ingrediente excluído do cadastro, pacote com quantidade inválida
 * (0 ou negativa) ou unidade incompatível com a unidade da receita.
 * É a MESMA função usada pelo total e pelas linhas da tela de detalhes,
 * para que a soma das linhas nunca divirja do total.
 */
export const assessRecipeIngredientCost = (
    recipeIng: RecipeIngredient,
    ingData: Ingredient | undefined
): IngredientCostAssessment => {
    if (!ingData) {
        return { cost: 0, incompatible: true, reason: 'Ingrediente não encontrado no cadastro.' };
    }
    const recipeIngBaseAmount = convertToBaseUnitAmount(clampNonNegative(recipeIng.amount), recipeIng.unit);
    const packageAmount = ingData.packageAmount ?? 0;
    if (!(packageAmount > 0)) {
        return { cost: 0, incompatible: true, reason: `O pacote de "${ingData.name}" tem quantidade inválida (0 ou negativa) — custo desconsiderado.` };
    }
    const ingDataBaseAmount = convertToBaseUnitAmount(packageAmount, ingData.unit);
    if (!(ingDataBaseAmount > 0)) {
        return { cost: 0, incompatible: true, reason: `O pacote de "${ingData.name}" tem quantidade inválida — custo desconsiderado.` };
    }
    if (getBaseUnit(recipeIng.unit) !== getBaseUnit(ingData.unit)) {
        return { cost: 0, incompatible: true, reason: `Unidade incompatível em "${ingData.name}": a receita usa ${recipeIng.unit} e o pacote é ${ingData.unit} — custo desconsiderado.` };
    }
    // Preço de pacote 0 ou negativo (só via dado importado/legado): tratar
    // como incompatível com motivo visível, como já é feito para
    // packageAmount — nunca zerar o custo em silêncio.
    if (!(ingData.packagePrice > 0)) {
        return { cost: 0, incompatible: true, reason: `O pacote de "${ingData.name}" tem preço inválido (0 ou negativo) — custo desconsiderado.` };
    }
    const cost = (clampNonNegative(ingData.packagePrice) / ingDataBaseAmount) * recipeIngBaseAmount;
    return { cost: Number.isFinite(cost) ? cost : 0, incompatible: false };
};

/** Atalho: só o valor em R$ da linha (0 quando incompatível). */
export const getRecipeIngredientCost = (
    recipeIng: RecipeIngredient,
    ingData: Ingredient | undefined
): number => assessRecipeIngredientCost(recipeIng, ingData).cost;

/** Custo de UMA linha de embalagem, com as mesmas guardas do total (0, nunca Infinity/NaN). */
export const getPackagingLineCost = (
    recipePkg: RecipePackaging,
    pkgData: Packaging | undefined
): number => {
    if (!pkgData) return 0;
    const amount = pkgData.amount ?? 0;
    if (!(amount > 0)) return 0;
    const cost = (clampNonNegative(pkgData.price) / amount) * clampNonNegative(recipePkg.amount);
    return Number.isFinite(cost) ? cost : 0;
};

export const calculateCosts = (
    recipe: Omit<Recipe, 'id'>,
    ingredients: Ingredient[],
    packagingItems: Packaging[],
    settings: AppSettings,
    type: 'recipe' | 'filling' = 'recipe'
) => {
    // Guardas para dados legados/malformados (L33): nunca quebrar a tela.
    const warnings: string[] = [];
    /** Mesmo padrão do `addWarning` de shoppingCalculator.ts: o mesmo
     * ingrediente problemático em duas linhas não empurra a mensagem
     * idêntica duas vezes. */
    const pushWarning = (message: string): void => {
        if (!warnings.includes(message)) warnings.push(message);
    };
    const incompatibleItems: IncompatibleItem[] = [];
    const sections = recipe?.ingredientSections ?? [];
    const allRecipeIngredients = sections.flatMap(section => section?.ingredients ?? []);
    const recipePackaging = recipe?.packaging ?? [];
    const safeIngredients = ingredients ?? [];
    const safePackagingItems = packagingItems ?? [];
    const safeSettings = settings ?? ({} as AppSettings);

    const ingredientsCost = allRecipeIngredients.reduce((total, recipeIng) => {
      if (!recipeIng) return total;
      const ingData = safeIngredients.find(i => i.id === recipeIng.ingredientId);
      const assessment = assessRecipeIngredientCost(recipeIng, ingData);
      if (assessment.incompatible) {
        if (ingData && assessment.reason) {
          incompatibleItems.push({ name: ingData.name, reason: assessment.reason });
        }
        if (assessment.reason) pushWarning(assessment.reason);
      }
      return total + assessment.cost;
    }, 0);

    const packagingCost = recipePackaging.reduce((total, recipePkg) => {
        if (!recipePkg) return total;
        const pkgData = safePackagingItems.find(p => p.id === recipePkg.packagingId);
        if(!pkgData) {
            pushWarning('Uma embalagem da receita não foi encontrada no cadastro e seu custo foi desconsiderado.');
            return total;
        }
        if (!(pkgData.amount > 0)) {
            pushWarning(`A embalagem "${pkgData.name}" tem quantidade inválida (0 ou negativa) e seu custo foi desconsiderado.`);
            return total;
        }
        return total + getPackagingLineCost(recipePkg, pkgData);
    }, 0);

    const laborCost = (clampNonNegative(recipe?.laborMinutes) / 60) * clampNonNegative(safeSettings.laborCostPerHour);
    const energyCost = (clampNonNegative(recipe?.energyUsageMinutes) / 60) * clampNonNegative(safeSettings.kwhPrice);
    const gasCost = (clampNonNegative(recipe?.gasUsageMinutes) / 60) * (clampNonNegative(safeSettings.gasCanisterPrice) / GAS_CANISTER_HOURS);

    const operationalCosts = laborCost + energyCost + gasCost;
    const baseCost = ingredientsCost + packagingCost + operationalCosts;

    // --- Default values for filling ---
    let totalCost = baseCost;
    let taxValue = 0;
    let variableCostsValue = 0;
    let finalSalePrice = 0;
    let salePricePerUnit = 0;
    let profitValue = 0;

    // --- Calculations for 'recipe' type ---
    if (type === 'recipe') {
        const taxRate = clampNonNegative(recipe?.taxPercentage !== undefined ? recipe.taxPercentage : safeSettings.taxPercentage) / 100; // t
        const variableCostsRate = clampNonNegative(recipe?.variableCostsPercentage) / 100; // v
        const profitMarginRate = clampNonNegative(recipe?.profitMargin) / 100; // m_c (markup on cost)

        const denominator = 1 - taxRate - variableCostsRate;

        if (denominator <= 0) {
            // H6: com imposto + custos variáveis >= 100% não existe preço que
            // embuta esses percentuais sem prejuízo. O preço sugerido passa a
            // cobrir apenas custo + lucro, os valores de imposto/taxas seguem
            // no detalhamento e o aviso abaixo é exibido na tela.
            pushWarning(
                `Impostos (${(taxRate * 100).toLocaleString('pt-BR')}%) + custos variáveis (${(variableCostsRate * 100).toLocaleString('pt-BR')}%) somam 100% ou mais: não há preço de venda que cubra esses percentuais. O preço sugerido cobre apenas custo + lucro — revise os percentuais.`
            );
        }

        // Use the formula: Price = F * (1 + m_c) / (1 - t - v)
        finalSalePrice = (denominator > 0 && isFinite(baseCost))
            ? (baseCost * (1 + profitMarginRate)) / denominator
            : baseCost * (1 + profitMarginRate); // Fallback if denominator is invalid

        if (!isFinite(finalSalePrice)) {
            finalSalePrice = 0;
        }

        // Calculate monetary values based on the final sale price
        taxValue = finalSalePrice * taxRate;
        variableCostsValue = finalSalePrice * variableCostsRate;

        // Profit is the remaining part after all costs are subtracted from the sale price
        profitValue = finalSalePrice - baseCost - taxValue - variableCostsValue;

        // Total Cost for display is the sum of all costs (everything except profit)
        totalCost = baseCost + taxValue + variableCostsValue;

        const yieldAmount = clampNonNegative(recipe?.yieldAmount);
        if (yieldAmount > 0) {
          salePricePerUnit = finalSalePrice / yieldAmount;
        }
    }

    // --- Calculations for 'filling' type ---
    // Evaporação limitada a 0–100% (L8): acima de 100% o recheio "sumiria".
    const evaporationPercentage = Math.min(MAX_EVAPORATION_PERCENTAGE, clampNonNegative(recipe?.evaporationPercentage));
    const netYieldAmount = clampNonNegative(recipe?.yieldAmount) * (1 - (evaporationPercentage / 100));

    let pricePerKg = 0;
    let pricePerLiter = 0;
    const yieldUnit = recipe?.yieldUnit?.toLowerCase() || 'g';
    // For fillings, totalCost is just baseCost
    const costForFilling = (type === 'filling') ? baseCost : totalCost;
    if (netYieldAmount > 0) {
        if (yieldUnit.includes('g') || yieldUnit.includes('kg')) {
            const yieldInKg = yieldUnit.includes('kg') ? netYieldAmount : netYieldAmount / 1000;
            // L9: preço por kg só faz sentido para rendimento em massa.
            pricePerKg = isFinite(costForFilling) && yieldInKg > 0 ? costForFilling / yieldInKg : 0;
        } else if (yieldUnit.includes('ml') || yieldUnit === 'l' || yieldUnit.includes('litr')) {
            // L9: recheios líquidos mostram preço por litro, nunca R$ 0,00.
            const yieldInLiters = (yieldUnit === 'l' || yieldUnit.includes('litr')) ? netYieldAmount : netYieldAmount / 1000;
            pricePerLiter = isFinite(costForFilling) && yieldInLiters > 0 ? costForFilling / yieldInLiters : 0;
        }
    }

    return {
        ingredientsCost,
        packagingCost,
        laborCost,
        energyCost,
        gasCost,
        baseCost,
        taxValue,
        variableCostsValue,
        totalCost,
        netYieldAmount,
        pricePerKg,
        pricePerLiter,
        finalSalePrice,
        salePricePerUnit,
        profitValue,
        warnings,
        incompatibleItems,
    };
}

export const getPricePerBaseUnit = (price: number, amount: number, unit: Unit): { pricePerUnit: number, baseUnitLabel: string } => {
    const baseAmount = convertToBaseUnitAmount(amount, unit);
    const baseUnit = getBaseUnit(unit);
    if (baseAmount === 0) return { pricePerUnit: 0, baseUnitLabel: unit };

    const pricePerBaseAmount = price / baseAmount;

    if (baseUnit === 'g') {
        return { pricePerUnit: pricePerBaseAmount * 1000, baseUnitLabel: 'kg' };
    }
     if (baseUnit === 'ml') {
        return { pricePerUnit: pricePerBaseAmount * 1000, baseUnitLabel: 'l' };
    }

    return { pricePerUnit: pricePerBaseAmount, baseUnitLabel: baseUnit };
};
