

import React, { useMemo } from 'react';
import type { Ingredient, Recipe, AppSettings, Packaging, PackagingUnit, Page, PriceChangeAlert, Unit } from '../types';
import { ShoppingBagIcon } from './icons/ShoppingBagIcon';
import { BookOpenIcon } from './icons/BookOpenIcon';
import { AdjustmentsHorizontalIcon } from './icons/AdjustmentsHorizontalIcon';
import { ExclamationTriangleIcon } from './icons/ExclamationTriangleIcon';
import { CheckCircleIcon } from './icons/CheckCircleIcon';
import { XMarkIcon } from './icons/XMarkIcon';
import { buildIngredientsWithFillings, calculateCosts } from './costCalculator';
import { findAffectedRecipes, alertPricePerPackageUnit } from '../services/priceChangeAlerts';
import { formatCurrency } from './utils';

interface DashboardProps {
  ingredients: Ingredient[];
  recipes: Recipe[];
  fillings: Recipe[];
  packaging: Packaging[];
  settings: AppSettings;
  setPage: (page: Page) => void;
  onGoToEditRecipe: (recipe: Recipe) => void;
  priceChangeAlerts: PriceChangeAlert[];
  onDismissPriceAlert: (alertId: string) => void;
  onDismissAllPriceAlerts: () => void;
}

export interface MissingItemsCheckInput {
  recipes: Recipe[];
  fillings: Recipe[];
  ingredients: Ingredient[];
  packaging: Packaging[];
  /** Ingredientes + recheios expostos como ingredientes (`filling-<id>`). */
  ingredientsWithFillings: Ingredient[];
}

export interface MissingItemsCheckResult {
  recipesWithMissingItems: Recipe[];
  fillingsWithMissingItems: Recipe[];
}

/**
 * Encontra receitas e recheios que referenciam itens excluídos.
 *
 * - Um recheio é "faltando" quando referencia ingrediente/embalagem excluído
 *   ou outro recheio excluído/quebrado (checagem recursiva, com proteção
 *   contra ciclo). Um recheio com rendimento líquido 0 NÃO é faltando: só
 *   é tratado como faltando se ele NÃO EXISTE (L32).
 * - Uma receita é "faltando" quando referencia ingrediente/embalagem
 *   excluído, um recheio excluído ou um recheio quebrado (M3).
 */
export const findMissingItems = ({
  recipes,
  fillings,
  ingredients,
  packaging,
  ingredientsWithFillings,
}: MissingItemsCheckInput): MissingItemsCheckResult => {
  const fillingHasMissingItems = (filling: Recipe, visited = new Set<string>()): boolean => {
    if (visited.has(filling.id)) return false;
    visited.add(filling.id);

    // Dado legado no Firestore pode não ter `ingredientSections`,
    // `ingredients` ou `packaging` — guardas `?? []` (mesmo padrão do
    // L33 no costCalculator) para não derrubar o Dashboard (tela inicial).
    const hasMissingIngredient = filling.ingredientSections?.some((section) =>
      (section.ingredients ?? []).some((recipeIng) => {
        // Linha legada/sem vínculo pode não ter ingredientId — guarda
        // typeof antes do .startsWith (mesmo padrão do R2).
        if (typeof recipeIng.ingredientId === 'string' && recipeIng.ingredientId.startsWith('filling-')) {
          const nestedId = recipeIng.ingredientId.replace('filling-', '');
          const nested = fillings.find((f) => f.id === nestedId);
          // Recheio referenciado não existe, ou existe mas está quebrado.
          return !nested || fillingHasMissingItems(nested, visited);
        }
        return !ingredients.find((ing) => ing.id === recipeIng.ingredientId);
      })
    );
    const hasMissingPackaging = (filling.packaging ?? []).some(
      (recipePkg) => !packaging.find((pkg) => pkg.id === recipePkg.packagingId)
    );
    return Boolean(hasMissingIngredient || hasMissingPackaging);
  };

  const fillingsWithMissingItems = fillings.filter((f) => fillingHasMissingItems(f));
  const brokenFillingIds = new Set(fillingsWithMissingItems.map((f) => `filling-${f.id}`));

  const recipeHasMissingItems = (recipe: Recipe): boolean => {
    const hasMissingIngredient = recipe.ingredientSections?.some((section) =>
      (section.ingredients ?? []).some((recipeIng) => {
        // Recheio quebrado contamina a receita que o usa (M3).
        if (brokenFillingIds.has(recipeIng.ingredientId)) return true;
        return !ingredientsWithFillings.find((ing) => ing.id === recipeIng.ingredientId);
      })
    );
    const hasMissingPackaging = (recipe.packaging ?? []).some(
      (recipePkg) => !packaging.find((pkg) => pkg.id === recipePkg.packagingId)
    );
    return Boolean(hasMissingIngredient || hasMissingPackaging);
  };

  const recipesWithMissingItems = recipes.filter(recipeHasMissingItems);
  const uniqueRecipesWithMissingItems = Array.from(new Set(recipesWithMissingItems.map((r) => r.id)))
    .map((id) => recipes.find((r) => r.id === id)!);

  return { recipesWithMissingItems: uniqueRecipesWithMissingItems, fillingsWithMissingItems };
};

export const Dashboard: React.FC<DashboardProps> = ({ ingredients, recipes, fillings, packaging, settings, setPage, onGoToEditRecipe, priceChangeAlerts, onDismissPriceAlert, onDismissAllPriceAlerts }) => {

  const ingredientsWithFillings = useMemo(() => {
    return buildIngredientsWithFillings(ingredients, fillings, packaging, settings);
  }, [ingredients, fillings, packaging, settings]);

  const recipesWithCalculatedCosts = useMemo(() => {
    return recipes.map(recipe => ({
      ...recipe,
      ...calculateCosts(recipe, ingredientsWithFillings, packaging, settings, 'recipe'),
    }));
  }, [recipes, ingredientsWithFillings, packaging, settings]);

  const alerts = useMemo(() => {
    const { recipesWithMissingItems, fillingsWithMissingItems } = findMissingItems({
      recipes,
      fillings,
      ingredients,
      packaging,
      ingredientsWithFillings,
    });

    return { recipesWithMissingItems, fillingsWithMissingItems };
  }, [recipes, fillings, ingredients, ingredientsWithFillings, packaging]);

  // Alertas de preço que mudou (vindos de notas fiscais importadas), não dispensados, do mais recente ao mais antigo.
  const visiblePriceAlerts = useMemo(() => {
    return priceChangeAlerts
      .filter(a => !a.dismissed)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }, [priceChangeAlerts]);

  // Impacto de cada alerta no custo das receitas: recalcula o custo total da
  // receita com o preço antigo do item e compara com o preço novo. O recálculo
  // passa pelos recheios, então receitas que usam um recheio afetado também aparecem.
  const priceAlertsWithImpact = useMemo(() => {
    return visiblePriceAlerts.map(alert => {
      const { recipes: affectedRecipes, fillings: affectedFillings } = findAffectedRecipes(alert.itemId, alert.itemType, recipes, fillings);
      const oldIngredients = alert.itemType === 'ingredient'
        ? ingredients.map(i => i.id === alert.itemId ? { ...i, packagePrice: alert.oldPrice, packageAmount: alert.oldPackageAmount, unit: alert.oldUnit as Unit } : i)
        : ingredients;
      const oldPackaging = alert.itemType === 'packaging'
        ? packaging.map(p => p.id === alert.itemId ? { ...p, price: alert.oldPrice, amount: alert.oldPackageAmount, unit: alert.oldUnit as PackagingUnit } : p)
        : packaging;
      const oldIngredientsWithFillings = buildIngredientsWithFillings(oldIngredients, fillings, oldPackaging, settings);
      const impacts = affectedRecipes.map(recipe => ({
        recipe,
        oldCost: calculateCosts(recipe, oldIngredientsWithFillings, oldPackaging, settings, 'recipe').totalCost,
        newCost: calculateCosts(recipe, ingredientsWithFillings, packaging, settings, 'recipe').totalCost,
      }));
      return { alert, impacts, affectedFillings };
    });
  }, [visiblePriceAlerts, recipes, fillings, ingredients, packaging, settings, ingredientsWithFillings]);

  // M2: receitas com itens faltando têm o custo subestimado (item ausente
  // entra como custo 0) e o lucro inflado — ficam fora do Top 5.
  const missingRecipeIds = new Set(alerts.recipesWithMissingItems.map(r => r.id));
  const topProfitableRecipes = recipesWithCalculatedCosts
    .filter(r => r.profitValue > 0 && !missingRecipeIds.has(r.id))
    .sort((a, b) => b.profitValue - a.profitValue)
    .slice(0, 5);

  const StatCard: React.FC<{
    icon: React.ElementType,
    label: string,
    value: string | number,
    colorClass: string,
    onClick?: () => void
  }> = ({ icon: Icon, label, value, colorClass, onClick }) => {
    const cardContent = (
      <div className="flex items-center gap-4">
        <div className={`${colorClass} text-white p-3 rounded-full`}>
          <Icon className="w-8 h-8" />
        </div>
        <div>
          <p className="text-4xl font-bold text-brand-text dark:text-white">{value}</p>
          <p className="text-brand-light-text dark:text-gray-400">{label}</p>
        </div>
      </div>
    );

    const cardClasses = "bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-6 rounded-2xl shadow-lg border border-rose-100 dark:border-gray-700 w-full text-left";

    if (onClick) {
      return (
        <button onClick={onClick} className={`${cardClasses} transition-transform transform hover:scale-105 hover:shadow-xl`}>
          {cardContent}
        </button>
      );
    }
    return <div className={cardClasses}>{cardContent}</div>;
  };

  const hasAlerts = alerts.recipesWithMissingItems.length > 0 || alerts.fillingsWithMissingItems.length > 0 || visiblePriceAlerts.length > 0;

  const formatAlertDate = (isoDate: string | undefined): string => {
    // Alerta legado pode não ter data — exibir '—' em vez de quebrar.
    if (!isoDate) return '—';
    const parsed = new Date(isoDate);
    // Formato desconhecido: exibir a string original intacta.
    if (Number.isNaN(parsed.getTime())) return isoDate;
    // Data ISO é interpretada em UTC (data só com yyyy-mm-dd e datetime
    // com 'Z'/offset): usar os componentes UTC para o fuso local não
    // empurrar a data para o dia anterior (ex.: 00:30Z vira 21:30 em -03).
    const trimmed = isoDate.trim();
    const useUtc = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) || /([zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed);
    const d = useUtc ? parsed.getUTCDate() : parsed.getDate();
    const m = (useUtc ? parsed.getUTCMonth() : parsed.getMonth()) + 1;
    const y = useUtc ? parsed.getUTCFullYear() : parsed.getFullYear();
    return `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`;
  };

  const formatChangePercent = (percent: number) => {
    // Percentual indefinido (ex.: preço antigo 0) vira '—', não '+NaN%'.
    if (!Number.isFinite(percent)) return '—';
    const formatted = Math.abs(percent).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    return `${percent > 0 ? '+' : '−'}${formatted}%`;
  };

  const priceAlertTypeLabel = (itemType: PriceChangeAlert['itemType']) =>
    itemType === 'ingredient' ? 'Ingrediente' : itemType === 'packaging' ? 'Embalagem' : 'Equipamento';

  const packageSizeLabel = (alert: PriceChangeAlert) => {
    const label = (amount: number, unit: string) => `${amount} ${unit}`;
    // Equipamento não tem "pacote": a quantidade é a contagem de unidades.
    const prefix = alert.itemType === 'equipment' ? 'qtd.' : 'pacote';
    if (alert.oldPackageAmount === alert.newPackageAmount && alert.oldUnit === alert.newUnit) {
      return `${prefix} ${label(alert.newPackageAmount, alert.newUnit)}`;
    }
    return `${prefix} ${label(alert.oldPackageAmount, alert.oldUnit)} → ${label(alert.newPackageAmount, alert.newUnit)}`;
  };

  return (
    <div className="space-y-8 animate-fade-in">
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
        <StatCard 
            icon={ShoppingBagIcon}
            label="Ingredientes Cadastrados"
            value={ingredients.length}
            colorClass="bg-brand-primary"
            onClick={() => setPage('ingredients')}
        />
        <StatCard 
            icon={BookOpenIcon}
            label="Receitas Criadas"
            value={recipes.length}
            colorClass="bg-brand-secondary"
            onClick={() => setPage('recipes')}
        />
        <StatCard 
            icon={AdjustmentsHorizontalIcon}
            label="Valor da Hora Trabalhada"
            value={formatCurrency(settings.laborCostPerHour)}
            colorClass="bg-brand-accent"
            onClick={() => setPage('settings')}
        />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 items-start">
        <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-6 rounded-2xl shadow-lg border border-rose-100 dark:border-gray-700 h-full">
            <div className="flex items-baseline justify-between gap-2 mb-4">
                <h2 className="font-display text-2xl text-brand-text dark:text-rose-100">Painel de Avisos</h2>
                {visiblePriceAlerts.length > 0 && (
                    <button onClick={onDismissAllPriceAlerts} className="text-xs font-semibold text-brand-primary hover:underline flex-shrink-0">
                        Marcar todos como vistos
                    </button>
                )}
            </div>
            {!hasAlerts ? (
                <div className="flex flex-col items-center justify-center text-center h-full py-10">
                    <CheckCircleIcon className="w-16 h-16 text-green-500 mb-4" />
                    <p className="font-semibold text-brand-text dark:text-gray-200">Tudo em ordem!</p>
                    <p className="text-sm text-brand-light-text dark:text-gray-400">Nenhum preço mudou.</p>
                </div>
            ) : (
                <div className="space-y-4">
                    {alerts.recipesWithMissingItems.length > 0 && (
                        <ul className="space-y-3">
                            {alerts.recipesWithMissingItems.map(recipe => (
                                <li key={`missing-${recipe.id}`} className="flex items-start gap-3 p-3 bg-rose-50 dark:bg-gray-700/50 rounded-lg border border-rose-200 dark:border-gray-600">
                                    <ExclamationTriangleIcon className="w-6 h-6 text-yellow-500 flex-shrink-0 mt-1" />
                                    <div>
                                        <button onClick={() => onGoToEditRecipe(recipe)} className="font-semibold text-brand-text dark:text-rose-100 hover:underline text-left">{recipe.name}</button>
                                        <p className="text-sm text-brand-light-text dark:text-gray-400">
                                            Contém ingredientes ou embalagens que foram excluídos. O cálculo do custo pode estar incorreto.
                                        </p>
                                    </div>
                                </li>
                            ))}
                        </ul>
                    )}
                    {alerts.fillingsWithMissingItems.length > 0 && (
                        <ul className="space-y-3">
                            {alerts.fillingsWithMissingItems.map(filling => (
                                <li key={`missing-filling-${filling.id}`} className="flex items-start gap-3 p-3 bg-rose-50 dark:bg-gray-700/50 rounded-lg border border-rose-200 dark:border-gray-600">
                                    <ExclamationTriangleIcon className="w-6 h-6 text-yellow-500 flex-shrink-0 mt-1" />
                                    <div>
                                        <button onClick={() => setPage('fillings')} className="font-semibold text-brand-text dark:text-rose-100 hover:underline text-left">{filling.name} (Recheio)</button>
                                        <p className="text-sm text-brand-light-text dark:text-gray-400">
                                            Contém ingredientes ou embalagens que foram excluídos. O cálculo do custo pode estar incorreto.
                                        </p>
                                    </div>
                                </li>
                            ))}
                        </ul>
                    )}
                    {visiblePriceAlerts.length > 0 ? (
                        <div>
                            <p className="text-xs font-bold uppercase tracking-wide text-brand-light-text dark:text-gray-400 mb-2">Preços que mudaram</p>
                            <ul className="space-y-3">
                                {priceAlertsWithImpact.map(({ alert, impacts, affectedFillings }) => {
                                    const increased = alert.changePercent > 0;
                                    // Tamanho do pacote mudou: exibir também o preço por unidade
                                    // para o selo de % (calculado por unidade base) não parecer
                                    // contradizer os preços de pacote (ex.: 1 kg R$ 4,69 → 2 kg
                                    // R$ 9,00 = R$ 4,69/kg → R$ 4,50/kg). Equipamento já exibe
                                    // preços unitários; unidade diferente inviabiliza a comparação
                                    // direta (ex.: kg → g mostraria R$ 0,00/g).
                                    const packageSizeChanged = alert.itemType !== 'equipment'
                                        && alert.oldPackageAmount !== alert.newPackageAmount
                                        && alert.oldUnit === alert.newUnit;
                                    const oldUnitPrice = packageSizeChanged ? alertPricePerPackageUnit(alert, 'old') : null;
                                    const newUnitPrice = packageSizeChanged ? alertPricePerPackageUnit(alert, 'new') : null;
                                    return (
                                        <li key={alert.id} className={`flex items-start gap-3 p-3 rounded-lg border ${increased ? 'bg-rose-50 dark:bg-gray-700/50 border-rose-200 dark:border-gray-600' : 'bg-green-50 dark:bg-gray-700/50 border-green-200 dark:border-gray-600'}`}>
                                            <span className={`flex-shrink-0 mt-0.5 w-7 h-7 rounded-full flex items-center justify-center text-sm font-bold ${increased ? 'bg-rose-500 text-white' : 'bg-green-600 text-white'}`}>
                                                {increased ? '↑' : '↓'}
                                            </span>
                                            <div className="flex-1 min-w-0">
                                                <p className="font-semibold text-brand-text dark:text-rose-100">
                                                    {alert.itemName}
                                                    <span className="ml-2 text-xs font-normal text-brand-light-text dark:text-gray-400">{priceAlertTypeLabel(alert.itemType)}</span>
                                                </p>
                                                <p className="text-sm text-brand-text dark:text-gray-200">
                                                    <span className="line-through text-brand-light-text dark:text-gray-400">{formatCurrency(alert.oldPrice)}</span>
                                                    {' → '}
                                                    <span className="font-bold">{formatCurrency(alert.newPrice)}</span>
                                                    {' '}
                                                    <span className={`ml-1 px-1.5 py-0.5 rounded text-xs font-bold ${increased ? 'bg-rose-100 text-rose-700 dark:bg-rose-900/50 dark:text-rose-200' : 'bg-green-100 text-green-700 dark:bg-green-900/50 dark:text-green-200'}`}>
                                                        {formatChangePercent(alert.changePercent)}
                                                    </span>
                                                    {oldUnitPrice !== null && newUnitPrice !== null && (
                                                        <span className="ml-1 text-xs text-brand-light-text dark:text-gray-400">
                                                            ({formatCurrency(oldUnitPrice)}/{alert.oldUnit} → {formatCurrency(newUnitPrice)}/{alert.newUnit})
                                                        </span>
                                                    )}
                                                </p>
                                                <p className="text-xs text-brand-light-text dark:text-gray-400 mt-0.5">
                                                    {packageSizeLabel(alert)} · Nota de {alert.supplier} · {formatAlertDate(alert.date)}{alert.nfcNumber ? ` · NFC-e ${alert.nfcNumber}` : ''}
                                                </p>
                                                {impacts.length > 0 && (
                                                    <div className="mt-2 text-xs text-brand-light-text dark:text-gray-300">
                                                        <p className="font-semibold text-brand-text dark:text-gray-200">Impacto nas receitas (custo total):</p>
                                                        <ul className="mt-0.5 space-y-0.5">
                                                            {impacts.slice(0, 3).map(({ recipe, oldCost, newCost }) => (
                                                                <li key={recipe.id}>{recipe.name}: {formatCurrency(oldCost)} → {formatCurrency(newCost)}</li>
                                                            ))}
                                                        </ul>
                                                        {impacts.length > 3 && (
                                                            <p>+ {impacts.length - 3} receita{impacts.length - 3 > 1 ? 's' : ''}</p>
                                                        )}
                                                    </div>
                                                )}
                                                {impacts.length === 0 && affectedFillings.length > 0 && (
                                                    <p className="mt-2 text-xs text-brand-light-text dark:text-gray-300">
                                                        Muda o custo do{affectedFillings.length > 1 ? 's' : ''} recheio{affectedFillings.length > 1 ? 's' : ''}: {affectedFillings.map(f => f.name).join(', ')}.
                                                    </p>
                                                )}
                                                {impacts.length === 0 && affectedFillings.length === 0 && alert.itemType !== 'equipment' && (
                                                    <p className="mt-1 text-xs text-brand-light-text dark:text-gray-400">Não usado em nenhuma receita.</p>
                                                )}
                                                {alert.itemType === 'equipment' && (
                                                    <p className="mt-1 text-xs text-brand-light-text dark:text-gray-400">Equipamentos não entram no custo das receitas.</p>
                                                )}
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => onDismissPriceAlert(alert.id)}
                                                title="Dispensar aviso"
                                                className="p-1 text-brand-light-text hover:text-brand-text dark:hover:text-rose-100 rounded-lg hover:bg-white/60 dark:hover:bg-gray-600 transition flex-shrink-0"
                                            >
                                                <XMarkIcon className="w-5 h-5" />
                                            </button>
                                        </li>
                                    );
                                })}
                            </ul>
                        </div>
                    ) : (
                        <p className="flex items-center gap-2 text-sm text-brand-light-text dark:text-gray-400">
                            <CheckCircleIcon className="w-5 h-5 text-green-500 flex-shrink-0" />
                            Nenhum preço mudou.
                        </p>
                    )}
                </div>
            )}
        </div>
        <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-6 rounded-2xl shadow-lg border border-rose-100 dark:border-gray-700 h-full">
            <h2 className="font-display text-2xl text-brand-text dark:text-rose-100 mb-4">Top 5 Receitas Mais Lucrativas</h2>
            {topProfitableRecipes.length > 0 ? (
            <ul className="space-y-3">
                {topProfitableRecipes.map((recipe, index) => (
                <li key={recipe.id} className="flex justify-between items-center bg-rose-50 dark:bg-gray-700/50 p-4 rounded-lg border border-rose-200 dark:border-gray-600">
                    <div className="flex items-center gap-4">
                    <span className="text-xl font-bold text-brand-accent">#{index + 1}</span>
                    <div>
                            <p className="font-semibold text-brand-text dark:text-gray-200">{recipe.name}</p>
                            <p className="text-sm text-brand-light-text dark:text-gray-400">Venda: {formatCurrency(recipe.finalSalePrice)}</p>
                    </div>
                    </div>
                    <div className="text-right">
                        <p className="font-bold text-green-600 dark:text-green-400 text-lg">{formatCurrency(recipe.profitValue)}</p>
                        <p className="text-sm text-brand-light-text dark:text-gray-400">Lucro Bruto (Total)</p>
                    </div>
                </li>
                ))}
            </ul>
            ) : (
            <p className="text-center text-brand-light-text dark:text-gray-400 italic py-4">Nenhuma receita com lucro calculado para classificar.</p>
            )}
        </div>
      </div>
    </div>
  );
};
