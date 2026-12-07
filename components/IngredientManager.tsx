
import React, { useState, useMemo, useRef, useEffect } from 'react';
import type { Ingredient, Purchase } from '../types';
import { PlusIcon } from './icons/PlusIcon';
import { PencilIcon } from './icons/PencilIcon';
import { TrashIcon } from './icons/TrashIcon';
import { SearchIcon } from './icons/SearchIcon';
import { InformationCircleIcon } from './icons/InformationCircleIcon';
import { ConfirmModal } from './ConfirmModal';
import { formatCurrency } from './utils';
import { ArrowDownTrayIcon } from './icons/ArrowDownTrayIcon';
import { ArrowUpTrayIcon } from './icons/ArrowUpTrayIcon';
import { DocumentDuplicateIcon } from './icons/DocumentDuplicateIcon';

interface IngredientManagerProps {
  ingredients: Ingredient[];
  onAddNew: () => void;
  onEdit: (ingredient: Ingredient) => void;
  onDelete: (ingredientId: string) => void;
  onViewDetails: (ingredient: Ingredient) => void;
  onImport: (newIngredients: Ingredient[]) => void;
  highlightedId: string | null;
  onHighlightComplete: () => void;
  onDuplicate: (ingredient: Ingredient) => void;
  /** (Contrato E1/H4) Devolve os NOMES das receitas que usam o item. Opcional: sem ela, o modal não lista receitas. */
  findRecipesUsing?: (itemId: string) => string[];
}

/** Normaliza texto para busca: remove acentos e ignora maiúsculas/minúsculas (L2). Ex.: "acucar" encontra "Açúcar". */
export const normalizeSearchText = (text: string): string =>
  text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && isFinite(value);

/**
 * Valida TODOS os itens de um arquivo JSON de ingredientes (H15).
 * Retorna null quando o arquivo é válido, ou uma mensagem de erro clara
 * indicando o item (posição e nome, quando houver) e o campo problemático.
 * Um único item malformado rejeita o arquivo inteiro, em vez de salvar e quebrar a página.
 * Preço e quantidade precisam ser maiores que zero: valores <= 0 passavam
 * antes e depois eram travados em custo 0 silenciosamente.
 */
export const validateImportedIngredients = (parsedData: unknown): string | null => {
  if (!Array.isArray(parsedData)) {
    return 'O arquivo deve conter uma lista de ingredientes.';
  }
  // (R5) Arquivo vazio rejeitado: importar `[]` apagaria a lista inteira após o modal.
  if (parsedData.length === 0) {
    return 'Arquivo vazio: o arquivo não contém nenhum ingrediente.';
  }
  // (R5) IDs e nomes duplicados dentro do arquivo são rejeitados.
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const VALID_UNITS = ['g', 'kg', 'ml', 'l', 'un'];
  for (let i = 0; i < parsedData.length; i++) {
    const item: unknown = parsedData[i];
    const label = `Item ${i + 1}`;
    if (typeof item !== 'object' || item === null) {
      return `${label}: não é um ingrediente válido.`;
    }
    const ing = item as Partial<Ingredient> & { history?: unknown };
    const nameLabel = isNonEmptyString(ing.name) ? `"${ing.name}"` : `(posição ${i + 1})`;
    if (!isNonEmptyString(ing.id)) return `${label} ${nameLabel}: campo "id" ausente ou inválido.`;
    if (seenIds.has(ing.id)) return `${label} ${nameLabel}: campo "id" duplicado no arquivo ("${ing.id}").`;
    seenIds.add(ing.id);
    if (!isNonEmptyString(ing.name)) return `${label}: campo "name" ausente ou inválido.`;
    const normalizedName = normalizeSearchText(ing.name);
    if (seenNames.has(normalizedName)) return `${label} "${ing.name}": nome duplicado no arquivo (já existe um ingrediente com esse nome).`;
    seenNames.add(normalizedName);
    if (!isFiniteNumber(ing.packagePrice)) return `${label} "${ing.name}": campo "packagePrice" ausente ou inválido.`;
    if (ing.packagePrice <= 0) return `${label} "${ing.name}": campo "packagePrice" deve ser maior que zero (valor: ${ing.packagePrice}).`;
    if (!isFiniteNumber(ing.packageAmount)) return `${label} "${ing.name}": campo "packageAmount" ausente ou inválido.`;
    if (ing.packageAmount <= 0) return `${label} "${ing.name}": campo "packageAmount" deve ser maior que zero (valor: ${ing.packageAmount}).`;
    if (!isNonEmptyString(ing.unit)) return `${label} "${ing.name}": campo "unit" ausente ou inválido.`;
    if (!VALID_UNITS.includes(ing.unit)) return `${label} "${ing.name}": campo "unit" inválido ("${ing.unit}" — esperado: ${VALID_UNITS.join(', ')}).`;
    if (ing.supplier !== undefined && typeof ing.supplier !== 'string') return `${label} "${ing.name}": campo "supplier" inválido (deve ser texto).`;
    if (!Array.isArray(ing.history)) return `${label} "${ing.name}": campo "history" ausente ou inválido (deve ser uma lista de compras).`;
    for (let j = 0; j < ing.history.length; j++) {
      const purchase: unknown = ing.history[j];
      if (typeof purchase !== 'object' || purchase === null) {
        return `${label} "${ing.name}": compra ${j + 1} do histórico não é válida.`;
      }
      const p = purchase as Partial<Purchase>;
      if (!isNonEmptyString(p.id)) return `${label} "${ing.name}": compra ${j + 1} sem "id".`;
      if (!isNonEmptyString(p.date) || Number.isNaN(Date.parse(p.date))) return `${label} "${ing.name}": compra ${j + 1} com "date" inválida ("${p.date}").`;
      if (p.supplier !== undefined && typeof p.supplier !== 'string') return `${label} "${ing.name}": compra ${j + 1} com "supplier" inválido (deve ser texto).`;
      if (!isFiniteNumber(p.packagePrice)) return `${label} "${ing.name}": compra ${j + 1} sem "packagePrice" válido.`;
      if (p.packagePrice <= 0) return `${label} "${ing.name}": compra ${j + 1} com "packagePrice" menor ou igual a zero (valor: ${p.packagePrice}).`;
      if (!isFiniteNumber(p.packageAmount)) return `${label} "${ing.name}": compra ${j + 1} sem "packageAmount" válido.`;
      if (p.packageAmount <= 0) return `${label} "${ing.name}": compra ${j + 1} com "packageAmount" menor ou igual a zero (valor: ${p.packageAmount}).`;
      if (!isNonEmptyString(p.unit)) return `${label} "${ing.name}": compra ${j + 1} sem "unit".`;
      if (!VALID_UNITS.includes(p.unit)) return `${label} "${ing.name}": compra ${j + 1} com "unit" inválida ("${p.unit}" — esperado: ${VALID_UNITS.join(', ')}).`;
    }
  }
  return null;
};

export const IngredientManager: React.FC<IngredientManagerProps> = ({ ingredients, onAddNew, onEdit, onDelete, onViewDetails, onImport, highlightedId, onHighlightComplete, onDuplicate, findRecipesUsing }) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [ingredientIdToDelete, setIngredientIdToDelete] = useState<string | null>(null);
  const [dataToImport, setDataToImport] = useState<Ingredient[] | null>(null);
  // (R3) Erro de importação em banner embutido (padrão Settings: estado local,
  // sem alert() nativo), dispensável.
  const [importError, setImportError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  
  useEffect(() => {
    if (highlightedId) {
      const itemElement = document.getElementById(`ingredient-${highlightedId}`);
      if (itemElement) {
        itemElement.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }

      const timer = setTimeout(() => {
        onHighlightComplete();
      }, 3000); // Highlight for 3 seconds

      return () => clearTimeout(timer);
    }
  }, [highlightedId, onHighlightComplete]);

  const triggerDelete = (id: string) => {
    setIngredientIdToDelete(id);
  };

  const confirmDelete = () => {
    if (ingredientIdToDelete) {
        onDelete(ingredientIdToDelete);
        setIngredientIdToDelete(null);
    }
  };
  
  const filteredIngredients = useMemo(() => {
    const term = normalizeSearchText(searchTerm);
    return ingredients.filter(ingredient =>
      normalizeSearchText(ingredient.name).includes(term)
    );
  }, [ingredients, searchTerm]);
  
  const ingredientToDelete = useMemo(() => {
    if (!ingredientIdToDelete) return null;
    return ingredients.find(i => i.id === ingredientIdToDelete);
  }, [ingredientIdToDelete, ingredients]);

  // (H4) Receitas que usam o ingrediente a excluir, via prop do App (contrato E1). Defensivo: sem a prop, lista vazia.
  const recipesUsingIngredient = useMemo(() => {
    if (!ingredientIdToDelete || !findRecipesUsing) return [];
    try {
      return findRecipesUsing(ingredientIdToDelete) ?? [];
    } catch {
      return [];
    }
  }, [ingredientIdToDelete, findRecipesUsing]);

  const handleExport = () => {
    const dataStr = JSON.stringify(ingredients, null, 2);
    const blob = new Blob([dataStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'precify_ingredientes.json';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleImportClick = () => {
    fileInputRef.current?.click();
  };

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
        try {
            const text = e.target?.result;
            if (typeof text !== 'string') throw new Error("File content is not a string.");
            const parsedData = JSON.parse(text);
            
            // Validação total (H15): TODOS os itens são verificados; qualquer item
            // malformado rejeita o arquivo inteiro com mensagem clara.
            const validationError = validateImportedIngredients(parsedData);
            if (validationError) {
                throw new Error(`Formato de arquivo inválido para ingredientes. ${validationError}`);
            }
            
            setImportError(null);
            setDataToImport(parsedData as Ingredient[]);
        } catch (error) {
            setImportError(`Erro ao importar arquivo: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            if(event.target) event.target.value = '';
        }
    };
    reader.onerror = () => {
         setImportError("Erro ao ler o arquivo.");
         if(event.target) event.target.value = '';
    }
    reader.readAsText(file);
  };

  const confirmImport = () => {
    if(dataToImport) {
        onImport(dataToImport);
        setDataToImport(null);
    }
  };

  return (
    <>
      <div className="space-y-8 animate-fade-in">
        <div className="flex justify-between items-center flex-wrap gap-4">
            <h1 className="font-display text-4xl text-brand-text dark:text-rose-100">Meus Ingredientes</h1>
            <div className="flex items-center gap-2 flex-wrap">
              <button onClick={handleImportClick} className="flex items-center justify-center gap-2 bg-blue-500 hover:bg-blue-600 text-white font-bold py-2 px-4 rounded-lg shadow-md transition-transform transform hover:scale-105 text-sm">
                  <ArrowDownTrayIcon className="w-5 h-5"/>
                  <span>Importar</span>
              </button>
              <button onClick={handleExport} className="flex items-center justify-center gap-2 bg-green-500 hover:bg-green-600 text-white font-bold py-2 px-4 rounded-lg shadow-md transition-transform transform hover:scale-105 text-sm">
                  <ArrowUpTrayIcon className="w-5 h-5"/>
                  <span>Exportar</span>
              </button>
              <button onClick={onAddNew} className="flex items-center justify-center gap-2 bg-brand-primary hover:bg-rose-700 text-white font-bold py-3 px-5 rounded-lg shadow-md transition-transform transform hover:scale-105">
                  <PlusIcon className="w-6 h-6"/>
                  <span>Novo Ingrediente</span>
              </button>
            </div>
        </div>

        {importError && (
          <div role="alert" className="bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 rounded-xl p-3 flex items-start justify-between gap-3 text-sm text-red-600 dark:text-red-300">
            <span>{importError}</span>
            <button type="button" onClick={() => setImportError(null)} aria-label="Fechar aviso de erro" className="flex-shrink-0 min-h-11 min-w-11 flex items-center justify-center rounded-lg hover:bg-red-100 dark:hover:bg-red-900/50 font-bold">×</button>
          </div>
        )}
        
        <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-6 rounded-2xl shadow-lg border border-rose-100 dark:border-gray-700">
          <div className="flex justify-between items-center mb-4 flex-wrap gap-4">
              <h2 className="font-display text-2xl text-brand-text dark:text-rose-100">Lista de Ingredientes</h2>
              <div className="relative">
                  <input 
                      type="search"
                      placeholder="Buscar ingrediente..."
                      value={searchTerm}
                      onChange={(e) => setSearchTerm(e.target.value)}
                      className="pl-10 pr-4 py-2 w-full sm:w-64 border border-rose-200 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 dark:text-gray-200 focus:ring-brand-secondary focus:border-brand-secondary"
                  />
                  <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                      <SearchIcon className="w-5 h-5 text-gray-400" />
                  </div>
              </div>
          </div>
          <div className="max-h-[60vh] overflow-y-auto pr-2">
            {filteredIngredients.length > 0 ? (
              <ul className="space-y-3">
                {filteredIngredients.map(ing => {
                  const isHighlighted = ing.id === highlightedId;
                  return (
                    <li 
                      key={ing.id} 
                      id={`ingredient-${ing.id}`}
                      className={`flex justify-between items-center p-3 rounded-lg border transition-all duration-1000 ${isHighlighted ? 'bg-rose-100 dark:bg-rose-900/50 ring-2 ring-brand-secondary' : 'bg-rose-50 dark:bg-gray-700/50 border-rose-200 dark:border-gray-600'}`}
                    >
                      <div>
                        <p className="font-semibold text-brand-text dark:text-gray-200">{ing.name}</p>
                        <p className="text-sm text-brand-light-text dark:text-gray-400">
                          {formatCurrency(ing.packagePrice)} / {ing.packageAmount}{ing.unit}
                          {ing.supplier && <span className="italic"> - {ing.supplier}</span>}
                        </p>
                      </div>
                      <div className="flex items-center gap-3">
                        <button onClick={() => onViewDetails(ing)} aria-label="Ver detalhes" className="text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-300 p-1 min-h-11 min-w-11 flex items-center justify-center rounded-full hover:bg-gray-100 dark:hover:bg-gray-600 transition-colors">
                          <InformationCircleIcon className="w-5 h-5" />
                        </button>
                        <button onClick={() => onDuplicate(ing)} aria-label="Duplicar ingrediente" title="Duplicar" className="text-emerald-500 hover:text-emerald-700 dark:text-emerald-400 dark:hover:text-emerald-300 p-1 min-h-11 min-w-11 flex items-center justify-center rounded-full hover:bg-emerald-100 dark:hover:bg-gray-600 transition-colors">
                          <DocumentDuplicateIcon className="w-5 h-5" />
                        </button>
                        <button onClick={() => onEdit(ing)} aria-label="Editar ingrediente" className="text-blue-500 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300 p-1 min-h-11 min-w-11 flex items-center justify-center rounded-full hover:bg-blue-100 dark:hover:bg-gray-600 transition-colors">
                          <PencilIcon className="w-5 h-5" />
                        </button>
                        <button onClick={() => triggerDelete(ing.id)} aria-label="Excluir ingrediente" className="text-rose-400 hover:text-brand-primary dark:text-gray-400 dark:hover:text-rose-400 p-1 min-h-11 min-w-11 flex items-center justify-center rounded-full hover:bg-rose-100 dark:hover:bg-gray-600 transition-colors">
                          <TrashIcon className="w-5 h-5" />
                        </button>
                      </div>
                    </li>
                  )
                })}
              </ul>
            ) : (
              <div className="text-center py-16">
                  <h3 className="text-lg font-semibold text-brand-text dark:text-gray-300">
                      {searchTerm ? 'Nenhum ingrediente encontrado' : 'Nenhum ingrediente cadastrado'}
                  </h3>
                  <p className="text-brand-light-text dark:text-gray-400 mt-2">
                      {searchTerm ? 'Tente buscar por outro termo.' : 'Clique em "Novo Ingrediente" para começar!'}
                  </p>
              </div>
            )}
          </div>
        </div>
      </div>
      <input type="file" ref={fileInputRef} onChange={handleFileChange} style={{ display: 'none' }} accept=".json" />
      <ConfirmModal
        isOpen={!!ingredientIdToDelete}
        title="Confirmar Exclusão"
        message={`Tem certeza que deseja excluir o ingrediente "${ingredientToDelete?.name || ''}"? Esta ação não pode ser desfeita.${recipesUsingIngredient.length > 0 ? ` Atenção: usado nas receitas: ${recipesUsingIngredient.join(', ')}. Excluir pode deixar o custo dessas receitas incorreto.` : ''}`}
        onConfirm={confirmDelete}
        onCancel={() => setIngredientIdToDelete(null)}
      />
       <ConfirmModal
        isOpen={!!dataToImport}
        title="Confirmar Importação"
        message="A importação substituirá TODOS os seus ingredientes atuais. Esta ação não pode ser desfeita. Deseja continuar?"
        onConfirm={confirmImport}
        onCancel={() => setDataToImport(null)}
        confirmText="Confirmar Importação"
      />
    </>
  );
};
