
import React, { useState, useMemo, useRef } from 'react';
import type { Packaging } from '../types';
import { PlusIcon } from './icons/PlusIcon';
import { PencilIcon } from './icons/PencilIcon';
import { TrashIcon } from './icons/TrashIcon';
import { SearchIcon } from './icons/SearchIcon';
import { ConfirmModal } from './ConfirmModal';
import { formatCurrency } from './utils';
import { ArrowDownTrayIcon } from './icons/ArrowDownTrayIcon';
import { ArrowUpTrayIcon } from './icons/ArrowUpTrayIcon';
import { DocumentDuplicateIcon } from './icons/DocumentDuplicateIcon';

interface PackagingManagerProps {
  packaging: Packaging[];
  onAddNew: () => void;
  onEdit: (pkg: Packaging) => void;
  onDelete: (packagingId: string) => void;
  onImport: (newPackaging: Packaging[]) => void;
  onDuplicate: (pkg: Packaging) => void;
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
 * Valida TODOS os itens de um arquivo JSON de embalagens (H15).
 * Retorna null quando o arquivo é válido, ou uma mensagem de erro clara
 * indicando o item (posição e nome, quando houver) e o campo problemático.
 * Um único item malformado rejeita o arquivo inteiro, em vez de salvar e quebrar a página.
 * Preço e quantidade precisam ser maiores que zero: valores <= 0 passavam
 * antes e depois eram travados em custo 0 silenciosamente.
 */
export const validateImportedPackaging = (parsedData: unknown): string | null => {
  if (!Array.isArray(parsedData)) {
    return 'O arquivo deve conter uma lista de embalagens.';
  }
  // (R5) Arquivo vazio rejeitado: importar `[]` apagaria a lista inteira após o modal.
  if (parsedData.length === 0) {
    return 'Arquivo vazio: o arquivo não contém nenhuma embalagem.';
  }
  // (R5) IDs e nomes duplicados dentro do arquivo são rejeitados (nome
  // normalizado: minúsculas, sem acento, sem espaços nas pontas).
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const VALID_UNITS = ['un', 'pacote', 'rolo', 'm'];
  for (let i = 0; i < parsedData.length; i++) {
    const item: unknown = parsedData[i];
    const label = `Item ${i + 1}`;
    if (typeof item !== 'object' || item === null) {
      return `${label}: não é uma embalagem válida.`;
    }
    const pkg = item as Partial<Packaging>;
    const nameLabel = isNonEmptyString(pkg.name) ? `"${pkg.name}"` : `(posição ${i + 1})`;
    if (!isNonEmptyString(pkg.id)) return `${label} ${nameLabel}: campo "id" ausente ou inválido.`;
    if (seenIds.has(pkg.id)) return `${label} ${nameLabel}: campo "id" duplicado no arquivo ("${pkg.id}").`;
    seenIds.add(pkg.id);
    if (!isNonEmptyString(pkg.name)) return `${label}: campo "name" ausente ou inválido.`;
    const normalizedName = normalizeSearchText(pkg.name.trim());
    if (seenNames.has(normalizedName)) return `${label} "${pkg.name}": nome duplicado no arquivo (já existe uma embalagem com esse nome).`;
    seenNames.add(normalizedName);
    if (!isFiniteNumber(pkg.price)) return `${label} "${pkg.name}": campo "price" ausente ou inválido.`;
    if (pkg.price <= 0) return `${label} "${pkg.name}": campo "price" deve ser maior que zero (valor: ${pkg.price}).`;
    if (!isFiniteNumber(pkg.amount)) return `${label} "${pkg.name}": campo "amount" ausente ou inválido.`;
    if (pkg.amount <= 0) return `${label} "${pkg.name}": campo "amount" deve ser maior que zero (valor: ${pkg.amount}).`;
    if (!isNonEmptyString(pkg.unit)) return `${label} "${pkg.name}": campo "unit" ausente ou inválido.`;
    if (!VALID_UNITS.includes(pkg.unit)) return `${label} "${pkg.name}": campo "unit" inválido ("${pkg.unit}" — esperado: ${VALID_UNITS.join(', ')}).`;
  }
  return null;
};

export const PackagingManager: React.FC<PackagingManagerProps> = ({ packaging, onAddNew, onEdit, onDelete, onImport, onDuplicate, findRecipesUsing }) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [packagingIdToDelete, setPackagingIdToDelete] = useState<string | null>(null);
  const [dataToImport, setDataToImport] = useState<Packaging[] | null>(null);
  // (R3) Erro de importação em banner embutido (padrão Settings: estado local,
  // sem alert() nativo), dispensável.
  const [importError, setImportError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const triggerDelete = (id: string) => {
    setPackagingIdToDelete(id);
  };

  const confirmDelete = () => {
    if (packagingIdToDelete) {
        onDelete(packagingIdToDelete);
        setPackagingIdToDelete(null);
    }
  };

  const filteredPackaging = useMemo(() => {
    const term = normalizeSearchText(searchTerm);
    return packaging.filter(pkg =>
      normalizeSearchText(pkg.name).includes(term)
    );
  }, [packaging, searchTerm]);

  const packagingToDelete = useMemo(() => {
    if (!packagingIdToDelete) return null;
    return packaging.find(i => i.id === packagingIdToDelete);
  }, [packagingIdToDelete, packaging]);

  // (H4) Receitas que usam a embalagem a excluir, via prop do App (contrato E1). Defensivo: sem a prop, lista vazia.
  const recipesUsingPackaging = useMemo(() => {
    if (!packagingIdToDelete || !findRecipesUsing) return [];
    try {
      return findRecipesUsing(packagingIdToDelete) ?? [];
    } catch {
      return [];
    }
  }, [packagingIdToDelete, findRecipesUsing]);

  const handleExport = () => {
    const dataStr = JSON.stringify(packaging, null, 2);
    const blob = new Blob([dataStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'precify_embalagens.json';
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
            const validationError = validateImportedPackaging(parsedData);
            if (validationError) {
                throw new Error(`Formato de arquivo inválido para embalagens. ${validationError}`);
            }
            
            setImportError(null);
            setDataToImport(parsedData as Packaging[]);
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
            <h1 className="font-display text-4xl text-brand-text dark:text-rose-100">Minhas Embalagens</h1>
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
                  <span>Nova Embalagem</span>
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
            <h2 className="font-display text-2xl text-brand-text dark:text-rose-100">Lista de Embalagens</h2>
            <div className="relative">
                <input 
                    type="search"
                    placeholder="Buscar embalagem..."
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
          {filteredPackaging.length > 0 ? (
            <ul className="space-y-3">
              {filteredPackaging.map(pkg => (
                <li key={pkg.id} className="flex justify-between items-center bg-rose-50 dark:bg-gray-700/50 p-3 rounded-lg border border-rose-200 dark:border-gray-600">
                  <div>
                    <p className="font-semibold text-brand-text dark:text-gray-200">{pkg.name}</p>
                    <p className="text-sm text-brand-light-text dark:text-gray-400">
                      {formatCurrency(pkg.price)} / {pkg.amount} {pkg.unit}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <button onClick={() => onDuplicate(pkg)} title="Duplicar" className="text-emerald-500 hover:text-emerald-700 dark:text-emerald-400 dark:hover:text-emerald-300 p-1 min-h-11 min-w-11 flex items-center justify-center rounded-full hover:bg-emerald-100 dark:hover:bg-gray-600 transition-colors">
                      <DocumentDuplicateIcon className="w-5 h-5" />
                    </button>
                    <button onClick={() => onEdit(pkg)} className="text-blue-500 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300 p-1 min-h-11 min-w-11 flex items-center justify-center rounded-full hover:bg-blue-100 dark:hover:bg-gray-600 transition-colors">
                      <PencilIcon className="w-5 h-5" />
                    </button>
                    <button onClick={() => triggerDelete(pkg.id)} className="text-rose-400 hover:text-brand-primary dark:text-gray-400 dark:hover:text-rose-400 p-1 min-h-11 min-w-11 flex items-center justify-center rounded-full hover:bg-rose-100 dark:hover:bg-gray-600 transition-colors">
                      <TrashIcon className="w-5 h-5" />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-center py-16">
                <h3 className="text-lg font-semibold text-brand-text dark:text-gray-300">
                    {searchTerm ? 'Nenhuma embalagem encontrada' : 'Nenhuma embalagem cadastrada'}
                </h3>
                <p className="text-brand-light-text dark:text-gray-400 mt-2">
                    {searchTerm ? 'Tente buscar por outro termo.' : 'Clique em "Nova Embalagem" para começar!'}
                </p>
            </div>
          )}
        </div>
      </div>
    </div>
    <input type="file" ref={fileInputRef} onChange={handleFileChange} style={{ display: 'none' }} accept=".json" />
    <ConfirmModal
        isOpen={!!packagingIdToDelete}
        title="Confirmar Exclusão"
        message={`Tem certeza que deseja excluir a embalagem "${packagingToDelete?.name || ''}"?${recipesUsingPackaging.length > 0 ? ` Atenção: usada nas receitas: ${recipesUsingPackaging.join(', ')}. Excluir pode deixar o custo dessas receitas incorreto.` : ''}`}
        onConfirm={confirmDelete}
        onCancel={() => setPackagingIdToDelete(null)}
      />
      <ConfirmModal
        isOpen={!!dataToImport}
        title="Confirmar Importação"
        message="A importação substituirá TODAS as suas embalagens atuais. Esta ação não pode ser desfeita. Deseja continuar?"
        onConfirm={confirmImport}
        onCancel={() => setDataToImport(null)}
        confirmText="Confirmar Importação"
      />
    </>
  );
};
