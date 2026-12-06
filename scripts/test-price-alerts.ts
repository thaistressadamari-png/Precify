// Teste da lógica de detecção de mudança de preço (alertas do painel).
// Rodar com: node_modules/.bin/tsx scripts/test-price-alerts.ts
import {
  buildPriceChangeAlert,
  buildPriceChangeAlerts,
  computeChangePercent,
  findAffectedRecipes,
  unitPriceOf,
} from '../services/priceChangeAlerts';
import type { Equipment, Ingredient, Packaging, Recipe } from '../types';

let failures = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? 'PASS' : 'FAIL'} - ${name}: esperado ${JSON.stringify(expected)}, obteve ${JSON.stringify(actual)}`);
  if (!ok) failures++;
}

const ing = (over: Partial<Ingredient>): Ingredient => ({
  id: 'ing-1', name: 'Farinha de Trigo', packagePrice: 4.69, packageAmount: 1, unit: 'kg', history: [], ...over,
});
const pkg = (over: Partial<Packaging>): Packaging => ({
  id: 'pkg-1', name: 'Fita Cetim', price: 7.29, amount: 1, unit: 'un', ...over,
});
const equip = (over: Partial<Equipment>): Equipment => ({
  id: 'eq-1', name: 'Batedeira', price: 50, quantity: 1, ...over,
});

// 1. Preço igual não gera alerta (Leite Condensado Moça R$ 8,49 → R$ 8,49)
check('preço igual -> null',
  buildPriceChangeAlert({
    itemType: 'ingredient', oldItem: ing({ packagePrice: 8.49 }), newItem: ing({ packagePrice: 8.49 }),
    date: '2026-12-03', supplier: 'Cavicchiolli', receiptId: 'r1',
  }), null);

// 2. Alta: Nutella R$ 31,99 → R$ 34,99 = +9,4%
const alta = buildPriceChangeAlert({
  itemType: 'ingredient', oldItem: ing({ name: 'Creme de Avelã Nutella', packagePrice: 31.99, packageAmount: 350, unit: 'g' }),
  newItem: ing({ name: 'Creme de Avelã Nutella', packagePrice: 34.99, packageAmount: 350, unit: 'g' }),
  date: '2026-12-03', supplier: 'Cavicchiolli', receiptId: 'r1', nfcNumber: '37591',
});
check('alta changePercent', alta?.changePercent, 9.4);
check('alta oldPrice/newPrice', [alta?.oldPrice, alta?.newPrice], [31.99, 34.99]);
check('alta dismissed=false', alta?.dismissed, false);

// 3. Queda: açúcar R$ 5,90 → R$ 5,55 = -5,9%
check('queda changePercent',
  buildPriceChangeAlert({
    itemType: 'ingredient', oldItem: ing({ packagePrice: 5.9 }), newItem: ing({ packagePrice: 5.55 }),
    date: '2026-12-03', supplier: 'CKJ', receiptId: 'r2',
  })?.changePercent, -5.9);

// 4. Embalagem: fita R$ 7,29 → R$ 4,45 = -39,0%
check('embalagem queda',
  buildPriceChangeAlert({
    itemType: 'packaging', oldItem: pkg({ price: 7.29 }), newItem: pkg({ price: 4.45 }),
    date: '2026-12-03', supplier: 'ALPHA', receiptId: 'r3',
  })?.changePercent, -39);

// 5. Equipamento: R$ 50,00 → R$ 55,00 = +10,0%
check('equipamento alta',
  buildPriceChangeAlert({
    itemType: 'equipment', oldItem: equip({ price: 50 }), newItem: equip({ price: 55 }),
    date: '2026-12-03', supplier: 'ALPHA', receiptId: 'r4',
  })?.changePercent, 10);

// 6. Mesmo produto em pacote maior não é falsa alta: farinha 1kg R$ 4,69 → 2kg R$ 9,00
//    (por kg: 4,69 → 4,50 = -4,1%)
check('pacote maior compara por unidade base',
  buildPriceChangeAlert({
    itemType: 'ingredient', oldItem: ing({ packagePrice: 4.69, packageAmount: 1, unit: 'kg' }),
    newItem: ing({ packagePrice: 9.0, packageAmount: 2, unit: 'kg' }),
    date: '2026-12-03', supplier: 'Cavicchiolli', receiptId: 'r5',
  })?.changePercent, -4.1);

// 7. Preço antigo zero (sem preço anterior válido) não gera alerta
check('preço antigo zero -> null',
  buildPriceChangeAlert({
    itemType: 'ingredient', oldItem: ing({ packagePrice: 0 }), newItem: ing({ packagePrice: 5.59 }),
    date: '2026-12-03', supplier: 'CKJ', receiptId: 'r6',
  }), null);

// 8. computeChangePercent direto
check('computeChangePercent igual -> null', computeChangePercent(4.69, 4.69), null);
check('computeChangePercent 4,69 -> 5,59', computeChangePercent(4.69, 5.59), 19.2);
check('unitPriceOf farinha 1kg (preço por kg)', Math.round(unitPriceOf(ing({ packagePrice: 5.59, packageAmount: 1, unit: 'kg' }), 'ingredient') * 1000 * 100) / 100, 5.59);

// 9. buildPriceChangeAlerts: item novo não gera alerta; item atualizado 2x na mesma
//    nota gera 1 único alerta com o preço final
const alerts = buildPriceChangeAlerts({
  updatedIngredients: [
    ing({ id: 'ing-1', packagePrice: 5.0 }),
    ing({ id: 'ing-1', packagePrice: 5.59 }),
    ing({ id: 'ing-novo', packagePrice: 10 }),
  ],
  currentIngredients: [ing({ id: 'ing-1', packagePrice: 4.69 })],
  updatedPackaging: [pkg({ price: 4.45 })],
  currentPackaging: [pkg({ price: 7.29 })],
  updatedEquipment: [],
  currentEquipment: [],
  date: '2026-12-03', supplier: 'Cavicchiolli', receiptId: 'r7',
});
check('quantidade de alertas', alerts.length, 2);
check('alerta duplicado usa preço final', alerts.find((a) => a.itemId === 'ing-1')?.newPrice, 5.59);
check('alerta duplicado % final', alerts.find((a) => a.itemId === 'ing-1')?.changePercent, 19.2);

// 10. Receitas afetadas
const recipe = (over: Partial<Recipe>): Recipe => ({
  id: 'rec-1', name: 'Chocotone', ingredientSections: [], packaging: [],
  yieldAmount: 1, yieldUnit: 'un', laborMinutes: 0, energyUsageMinutes: 0,
  gasUsageMinutes: 0, evaporationPercentage: 0, ...over,
});
const recipes: Recipe[] = [
  recipe({ id: 'rec-1', ingredientSections: [{ id: 's1', name: 'Massa', ingredients: [{ id: 'ri1', ingredientId: 'ing-1', amount: 500, unit: 'g' }] }] }),
  recipe({ id: 'rec-2', ingredientSections: [{ id: 's1', name: 'Massa', ingredients: [{ id: 'ri1', ingredientId: 'filling-fil-1', amount: 200, unit: 'g' }] }] }),
  recipe({ id: 'rec-3', packaging: [{ id: 'rp1', packagingId: 'pkg-1', amount: 1 }] }),
];
const fillings: Recipe[] = [
  recipe({ id: 'fil-1', name: 'Recheio Brigadeiro', ingredientSections: [{ id: 's1', name: '', ingredients: [{ id: 'ri1', ingredientId: 'ing-1', amount: 100, unit: 'g' }] }] }),
];
const affected = findAffectedRecipes('ing-1', 'ingredient', recipes, fillings);
check('receitas afetadas (direta + via recheio)', affected.recipes.map((r) => r.id), ['rec-1', 'rec-2']);
check('recheios afetados', affected.fillings.map((f) => f.id), ['fil-1']);
check('embalagem afeta só rec-3',
  findAffectedRecipes('pkg-1', 'packaging', recipes, fillings).recipes.map((r) => r.id), ['rec-3']);
check('equipamento não afeta receitas',
  findAffectedRecipes('eq-1', 'equipment', recipes, fillings), { recipes: [], fillings: [] });

if (failures > 0) {
  console.log(`\n${failures} FALHA(S)`);
  process.exit(1);
}
console.log('\nTodos os testes passaram.');
