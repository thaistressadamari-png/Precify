import React, { useState, useEffect } from 'react';
import type { Ingredient, Purchase, Unit } from '../types';
import { PlusIcon } from './icons/PlusIcon';
import { PencilIcon } from './icons/PencilIcon';
import { safeParseFloat } from './utils';

export type IngredientFormData = {
  name: string;
  supplier: string;
  packagePrice: string;
  packageAmount: string;
  unit: Unit;
  purchaseDate: string;
}

const getTodaysDateString = () => {
  const today = new Date();
  const year = today.getFullYear();
  const month = (today.getMonth() + 1).toString().padStart(2, '0');
  const day = today.getDate().toString().padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const emptyPurchaseData: Omit<IngredientFormData, 'name'> = {
  supplier: '',
  packagePrice: '',
  packageAmount: '',
  unit: 'g',
  purchaseDate: getTodaysDateString(),
};

/**
 * (L3) Valida os dados do formulário. Retorna a mensagem de erro ou null quando válido.
 * O nome é validado após `trim()`: nome só com espaços é rejeitado.
 */
export const validateIngredientFormInput = (formData: IngredientFormData): string | null => {
    const packagePrice = safeParseFloat(formData.packagePrice);
    const packageAmount = safeParseFloat(formData.packageAmount);
    if (!formData.name.trim() || !formData.purchaseDate || packagePrice <= 0 || packageAmount <= 0) {
        return "Por favor, preencha nome, data, preço e quantidade corretamente.";
    }
    return null;
};

/** Normaliza um nome para comparação de duplicatas (minúsculas, sem acento, trim). */
export const normalizeIngredientName = (name: string): string =>
    name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/** Indica se já existe outro ingrediente com o mesmo nome normalizado. */
export const isDuplicateIngredientName = (
    name: string,
    existingNames: string[] = [],
    currentName?: string | null
): boolean => {
    const normalized = normalizeIngredientName(name);
    if (!normalized) return false;
    return existingNames.some(
        (existing) =>
            normalizeIngredientName(existing) === normalized &&
            (currentName == null || normalizeIngredientName(currentName) !== normalized)
    );
};

/** (L3) Indica se a data da compra está no futuro (comparação de datas ISO `YYYY-MM-DD`). */
export const isFuturePurchaseDate = (date: string, today: string = getTodaysDateString()): boolean =>
    date > today;

interface IngredientFormProps {
    onSave: (ingredient: Ingredient) => void;
    onCancel: () => void;
    ingredientToEdit?: Ingredient | null;
    mode: 'create' | 'edit' | 'addPurchase';
    /** Nomes dos ingredientes já cadastrados (para rejeitar duplicata). */
    existingNames?: string[];
}

export const IngredientForm: React.FC<IngredientFormProps> = ({ onSave, onCancel, ingredientToEdit, mode, existingNames = [] }) => {
    const [formError, setFormError] = useState<string | null>(null);
    const [confirmingFutureDate, setConfirmingFutureDate] = useState(false);
    const [formData, setFormData] = useState<IngredientFormData>({
        name: '',
        ...emptyPurchaseData
    });
    
    useEffect(() => {
        if (mode === 'edit' && ingredientToEdit) {
            // (L31) Ingrediente importado pode não ter `history`: usar [] como padrão.
            const history = ingredientToEdit.history ?? [];
            const latestPurchase = history.length > 0
                ? [...history].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())[0]
                : null;
            
            setFormData({
                name: ingredientToEdit.name,
                supplier: latestPurchase?.supplier || '',
                packagePrice: latestPurchase?.packagePrice.toString().replace('.', ',') || '',
                packageAmount: latestPurchase?.packageAmount.toString().replace('.', ',') || '',
                unit: latestPurchase?.unit || 'g',
                purchaseDate: latestPurchase?.date || getTodaysDateString(),
            });
        } else if (mode === 'addPurchase' && ingredientToEdit) {
            setFormData({
                name: ingredientToEdit.name,
                ...emptyPurchaseData,
                unit: ingredientToEdit.unit, // Default to last known unit
            });
        } else { // create mode
            setFormData({ name: '', ...emptyPurchaseData });
        }
    }, [ingredientToEdit, mode]);

    const handleInputChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
        const { name, value } = e.target;
        if ((name === 'packagePrice' || name === 'packageAmount') && value) {
            // Allow comma and dot for decimals, but only one
            if (!/^\d*([.,]?\d*)?$/.test(value)) {
                return;
            }
        }
        // Nova edição invalida a confirmação de data futura e o erro exibido.
        if (name === 'purchaseDate') setConfirmingFutureDate(false);
        setFormError(null);
        setFormData(prev => ({ ...prev, [name]: value }));
    };

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        // (L3) Nome só com espaços é rejeitado (trim) e salvo sem espaços nas pontas.
        const trimmedName = formData.name.trim();
        const validationError = validateIngredientFormInput(formData);
        if (validationError) {
            setFormError(validationError);
            return;
        }

        // Duplicata de nome (create/edit): outro ingrediente com o mesmo nome
        // normalizado não pode ser salvo; o ingrediente em edição é excluído
        // da comparação. No modo addPurchase o nome não é editável.
        if (mode !== 'addPurchase' && isDuplicateIngredientName(trimmedName, existingNames, mode === 'edit' ? ingredientToEdit?.name : null)) {
            setFormError('Já existe um ingrediente com esse nome.');
            return;
        }

        // (L3) Data futura: apenas avisar, sem bloquear — a usuária confirma
        // no bloco embutido do formulário; só o 2º envio prossegue.
        if (isFuturePurchaseDate(formData.purchaseDate) && !confirmingFutureDate) {
            setConfirmingFutureDate(true);
            return;
        }

        const packagePrice = safeParseFloat(formData.packagePrice);
        const packageAmount = safeParseFloat(formData.packageAmount);

        const purchaseDataFromForm = {
            date: formData.purchaseDate,
            supplier: formData.supplier,
            packagePrice,
            packageAmount,
            unit: formData.unit,
        };
        
        const updateIngredientFromHistory = (ingredient: Omit<Ingredient, 'id'>, newHistory: Purchase[]): Ingredient => {
            const sorted = newHistory.sort((a,b) => new Date(b.date).getTime() - new Date(a.date).getTime());
            if (sorted.length === 0) {
                 const newIngredient = { ...ingredient, id: (ingredient as Ingredient).id || '', history: [], packagePrice: 0, packageAmount: 0, unit: 'g' };
                 // Remove optional fields instead of setting them to undefined to prevent Firestore errors
                 delete (newIngredient as Partial<Ingredient>).purchaseDate;
                 delete (newIngredient as Partial<Ingredient>).supplier;
                 return newIngredient as Ingredient;
            }
            const latest = sorted[0];
            return {
                ...ingredient,
                id: (ingredient as Ingredient).id || '',
                supplier: latest.supplier,
                packagePrice: latest.packagePrice,
                packageAmount: latest.packageAmount,
                unit: latest.unit,
                purchaseDate: latest.date,
                history: sorted,
            };
        }


        if (mode === 'edit' && ingredientToEdit) {
            // (L31) Ingrediente importado pode não ter `history`: usar [] como padrão.
            const history = ingredientToEdit.history ?? [];
            const sortedHistory = [...history].sort((a,b) => new Date(b.date).getTime() - new Date(a.date).getTime());
            const latestPurchaseId = sortedHistory.length > 0 ? sortedHistory[0].id : null;

            const ingredientShell = { ...ingredientToEdit, name: trimmedName };

            if (!latestPurchaseId) {
                // Sem compra mais recente: não bloquear — criar a primeira
                // compra a partir dos dados do formulário (mesmo caminho do
                // modo addPurchase) e salvar o ingrediente com ela.
                const newPurchase: Purchase = {
                    id: new Date().toISOString() + Math.random(),
                    ...purchaseDataFromForm,
                };
                onSave(updateIngredientFromHistory(ingredientShell, [newPurchase]));
            } else {
                const updatedHistory = history.map(p =>
                    p.id === latestPurchaseId ? { ...p, ...purchaseDataFromForm } : p
                );
                onSave(updateIngredientFromHistory(ingredientShell, updatedHistory));
            }

        } else if (mode === 'addPurchase' && ingredientToEdit) {
            const newPurchase: Purchase = {
                id: new Date().toISOString() + Math.random(),
                ...purchaseDataFromForm,
            };
            const updatedHistory = [...(ingredientToEdit.history ?? []), newPurchase];
            onSave(updateIngredientFromHistory(ingredientToEdit, updatedHistory));

        } else { // mode === 'create'
            const newPurchase: Purchase = {
                id: new Date().toISOString() + Math.random(),
                ...purchaseDataFromForm,
            };

            // FIX: Add missing properties to satisfy the Omit<Ingredient, 'id'> type.
            // These are temporary values that will be overwritten by updateIngredientFromHistory.
            const ingredientShell: Omit<Ingredient, 'id'> = {
                name: trimmedName,
                packagePrice: 0,
                packageAmount: 0,
                unit: 'g', // temporary
                history: [newPurchase],
            };
            const newIngredient = updateIngredientFromHistory(ingredientShell, [newPurchase]);
            
            onSave({
                ...newIngredient,
                id: new Date().toISOString() + Math.random(),
            });
        }
    };
    
    const titles = {
        create: 'Novo Ingrediente',
        edit: 'Editar Ingrediente',
        addPurchase: 'Registrar Nova Compra'
    };
    
    const buttonLabels = {
        create: 'Salvar Ingrediente',
        edit: 'Salvar Alterações',
        addPurchase: 'Salvar Compra'
    };
    
    const ButtonIcon = mode === 'edit' ? PencilIcon : PlusIcon;


    return (
        <div className="space-y-8 animate-fade-in">
            <form onSubmit={handleSubmit}>
                <div className="flex justify-between items-center mb-8 flex-wrap gap-4">
                    <h1 className="font-display text-4xl text-brand-text dark:text-rose-100">
                        {titles[mode]}
                    </h1>
                    <div className="flex gap-2">
                        <button type="button" onClick={onCancel} className="min-h-11 bg-gray-200 hover:bg-gray-300 dark:bg-gray-700 dark:hover:bg-gray-600 text-gray-800 dark:text-gray-200 font-bold py-2 px-4 rounded-lg shadow-md transition-transform transform hover:scale-105">
                            Cancelar
                        </button>
                        <button type="submit" className="min-h-11 flex items-center justify-center gap-2 bg-brand-primary hover:bg-rose-700 text-white font-bold py-2 px-4 rounded-lg shadow-md transition-transform transform hover:scale-105">
                            <ButtonIcon className="w-5 h-5" />
                            <span>{buttonLabels[mode]}</span>
                        </button>
                    </div>
                </div>

                {formError && (
                    <div role="alert" className="bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/50 rounded-lg p-4 mb-6">
                        <p className="text-red-700 dark:text-red-300 font-semibold">{formError}</p>
                    </div>
                )}

                {confirmingFutureDate && (
                    <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/50 rounded-lg p-4 mb-6">
                        <p className="text-amber-800 dark:text-amber-200 font-semibold">A data da compra está no futuro. Deseja salvar mesmo assim?</p>
                        <div className="flex gap-2 mt-3">
                            <button type="submit" className="min-h-11 bg-amber-600 hover:bg-amber-700 text-white font-bold py-2 px-4 rounded-lg shadow-md transition">
                                Salvar mesmo assim
                            </button>
                            <button type="button" onClick={() => setConfirmingFutureDate(false)} className="min-h-11 bg-gray-200 hover:bg-gray-300 dark:bg-gray-700 dark:hover:bg-gray-600 text-gray-800 dark:text-gray-200 font-bold py-2 px-4 rounded-lg shadow-md transition">
                                Voltar
                            </button>
                        </div>
                    </div>
                )}

                {mode === 'addPurchase' && ingredientToEdit && (
                  <div className="bg-rose-50 dark:bg-gray-700/50 p-4 rounded-lg mb-6 border border-rose-200 dark:border-gray-600">
                    <p className="text-brand-text dark:text-gray-200">
                      Você está adicionando uma nova compra para o ingrediente: <strong className="font-semibold">{ingredientToEdit.name}</strong>.
                    </p>
                    <p className="text-sm text-brand-light-text dark:text-gray-400">
                      Preencha os detalhes da nova aquisição abaixo. O nome não pode ser alterado aqui.
                    </p>
                  </div>
                )}
                 {mode === 'edit' && ingredientToEdit && (
                  <div className="bg-blue-50 dark:bg-gray-700/50 p-4 rounded-lg mb-6 border border-blue-200 dark:border-gray-600">
                    <p className="text-brand-text dark:text-gray-200">
                      Você está editando <strong className="font-semibold">{ingredientToEdit.name}</strong> e sua compra mais recente.
                    </p>
                    <p className="text-sm text-brand-light-text dark:text-gray-400">
                      Alterações nos dados da compra (preço, quantidade, etc.) irão sobrescrever o último registro.
                    </p>
                  </div>
                )}


                <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-6 rounded-2xl shadow-lg border border-rose-100 dark:border-gray-700">
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
                        <div className="lg:col-span-2">
                            <label htmlFor="name" className="block text-sm font-medium text-brand-light-text dark:text-gray-400">Nome do Ingrediente</label>
                            <input type="text" name="name" id="name" value={formData.name} onChange={handleInputChange} className="mt-1 block w-full px-3 py-2 text-base bg-white dark:bg-gray-700 dark:text-gray-200 border border-rose-200 dark:border-gray-600 rounded-md shadow-sm focus:outline-none focus:ring-brand-secondary focus:border-brand-secondary disabled:bg-gray-100 dark:disabled:bg-gray-600" placeholder="Farinha de Trigo" required disabled={mode === 'addPurchase'} />
                        </div>
                         <div>
                            <label htmlFor="purchaseDate" className="block text-sm font-medium text-brand-light-text dark:text-gray-400">Data da Compra</label>
                            <input type="date" name="purchaseDate" id="purchaseDate" value={formData.purchaseDate || ''} onChange={handleInputChange} className="mt-1 block w-full px-3 py-2 text-base bg-white dark:bg-gray-700 dark:text-gray-200 border border-rose-200 dark:border-gray-600 rounded-md shadow-sm focus:outline-none focus:ring-brand-secondary focus:border-brand-secondary" required />
                        </div>
                        <div>
                            <label htmlFor="supplier" className="block text-sm font-medium text-brand-light-text dark:text-gray-400">Fornecedor (Opcional)</label>
                            <input type="text" name="supplier" id="supplier" value={formData.supplier || ''} onChange={handleInputChange} className="mt-1 block w-full px-3 py-2 text-base bg-white dark:bg-gray-700 dark:text-gray-200 border border-rose-200 dark:border-gray-600 rounded-md shadow-sm focus:outline-none focus:ring-brand-secondary focus:border-brand-secondary" placeholder="Mercado local"/>
                        </div>
                        <div className="lg:col-span-4 grid grid-cols-1 sm:grid-cols-3 gap-6">
                            <div>
                                <label htmlFor="packagePrice" className="block text-sm font-medium text-brand-light-text dark:text-gray-400">Preço Embalagem (R$)</label>
                                <input type="text" inputMode="decimal" name="packagePrice" id="packagePrice" value={formData.packagePrice} onChange={handleInputChange} className="mt-1 block w-full px-3 py-2 text-base bg-white dark:bg-gray-700 dark:text-gray-200 border border-rose-200 dark:border-gray-600 rounded-md shadow-sm focus:outline-none focus:ring-brand-secondary focus:border-brand-secondary" placeholder="5,00" required />
                            </div>
                            <div className="flex items-end gap-2">
                                <div className="flex-grow">
                                    <label htmlFor="packageAmount" className="block text-sm font-medium text-brand-light-text dark:text-gray-400">Qtd. Embalagem</label>
                                    <input type="text" inputMode="decimal" name="packageAmount" id="packageAmount" value={formData.packageAmount} onChange={handleInputChange} className="mt-1 block w-full px-3 py-2 text-base bg-white dark:bg-gray-700 dark:text-gray-200 border border-rose-200 dark:border-gray-600 rounded-md shadow-sm focus:outline-none focus:ring-brand-secondary focus:border-brand-secondary" placeholder="1000" required />
                                </div>
                                <div>
                                    <label htmlFor="unit" className="block text-sm font-medium text-brand-light-text dark:text-gray-400">Unid.</label>
                                    <select name="unit" id="unit" value={formData.unit} onChange={handleInputChange} className="mt-1 block w-full px-3 py-2 text-base bg-white dark:bg-gray-700 dark:text-gray-200 border border-rose-200 dark:border-gray-600 rounded-md shadow-sm focus:outline-none focus:ring-brand-secondary focus:border-brand-secondary pr-8">
                                        <option value="g">g</option>
                                        <option value="kg">kg</option>
                                        <option value="ml">ml</option>
                                        <option value="l">l</option>
                                        <option value="un">un</option>
                                    </select>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </form>
        </div>
    );
};