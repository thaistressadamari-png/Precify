import React, { useState, useMemo, useRef } from 'react';
import type { Equipment } from '../types';
import { PlusIcon } from './icons/PlusIcon';
import { PencilIcon } from './icons/PencilIcon';
import { TrashIcon } from './icons/TrashIcon';
import { SearchIcon } from './icons/SearchIcon';
import { ConfirmModal } from './ConfirmModal';
import { formatCurrency } from './utils';
import { ArrowDownTrayIcon } from './icons/ArrowDownTrayIcon';
import { ArrowUpTrayIcon } from './icons/ArrowUpTrayIcon';
import { DocumentDuplicateIcon } from './icons/DocumentDuplicateIcon';
import { EquipmentIcon } from './icons/EquipmentIcon';

interface EquipmentManagerProps {
  equipment: Equipment[];
  onAddNew: () => void;
  onEdit: (equipment: Equipment) => void;
  onDelete: (equipmentId: string) => void;
  onImport: (newEquipment: Equipment[]) => void;
  onDuplicate: (equipment: Equipment) => void;
  /** (Contrato E1/H4) Devolve os NOMES das receitas que usam o item. Opcional: sem ela, o modal não lista receitas. Equipamentos não são usados em receitas, então a lista tende a vir vazia. */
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
 * Valida TODOS os itens de um arquivo JSON de equipamentos (H15).
 * Retorna null quando o arquivo é válido, ou uma mensagem de erro clara
 * indicando o item (posição e nome, quando houver) e o campo problemático.
 * Um único item malformado rejeita o arquivo inteiro, em vez de salvar e quebrar a página.
 * ("quantity" é opcional no arquivo — quando ausente, o app assume 1.)
 * Preço 0 é permitido (equipamento ganho/brinde — o EquipmentForm aceita
 * R$ 0); só valores negativos são rejeitados. A quantidade, quando
 * informada, precisa ser maior que zero.
 */
export const validateImportedEquipment = (parsedData: unknown): string | null => {
  if (!Array.isArray(parsedData)) {
    return 'O arquivo deve conter uma lista de equipamentos.';
  }
  // (R5) Arquivo vazio rejeitado: importar `[]` apagaria a lista inteira após o modal.
  if (parsedData.length === 0) {
    return 'Arquivo vazio: o arquivo não contém nenhum equipamento.';
  }
  // (R5) IDs duplicados dentro do arquivo são rejeitados.
  const seenIds = new Set<string>();
  for (let i = 0; i < parsedData.length; i++) {
    const item: unknown = parsedData[i];
    const label = `Item ${i + 1}`;
    if (typeof item !== 'object' || item === null) {
      return `${label}: não é um equipamento válido.`;
    }
    const equip = item as Partial<Equipment>;
    const nameLabel = isNonEmptyString(equip.name) ? `"${equip.name}"` : `(posição ${i + 1})`;
    if (!isNonEmptyString(equip.id)) return `${label} ${nameLabel}: campo "id" ausente ou inválido.`;
    if (seenIds.has(equip.id)) return `${label} ${nameLabel}: campo "id" duplicado no arquivo ("${equip.id}").`;
    seenIds.add(equip.id);
    if (!isNonEmptyString(equip.name)) return `${label}: campo "name" ausente ou inválido.`;
    if (!isFiniteNumber(equip.price)) return `${label} "${equip.name}": campo "price" ausente ou inválido.`;
    if (equip.price < 0) return `${label} "${equip.name}": campo "price" não pode ser negativo (valor: ${equip.price}).`;
    if (equip.quantity !== undefined && !isFiniteNumber(equip.quantity)) return `${label} "${equip.name}": campo "quantity" inválido.`;
    if (equip.quantity !== undefined && equip.quantity <= 0) return `${label} "${equip.name}": campo "quantity" deve ser maior que zero (valor: ${equip.quantity}).`;
    if (equip.supplier !== undefined && typeof equip.supplier !== 'string') return `${label} "${equip.name}": campo "supplier" inválido.`;
    if (equip.purchaseDate !== undefined && typeof equip.purchaseDate !== 'string') return `${label} "${equip.name}": campo "purchaseDate" inválido.`;
    if (equip.notes !== undefined && typeof equip.notes !== 'string') return `${label} "${equip.name}": campo "notes" inválido.`;
  }
  return null;
};

/**
 * (R5) Normaliza equipamentos importados: item sem `quantity` passa a ter
 * `quantity: 1` (o validador aceita a ausência; a normalização acontece aqui,
 * antes de abrir o modal de confirmação da importação).
 */
export const normalizeImportedEquipment = (items: Equipment[]): Equipment[] =>
  items.map((item) => ({ ...item, quantity: item.quantity ?? 1 }));

export const EquipmentManager: React.FC<EquipmentManagerProps> = ({
  equipment,
  onAddNew,
  onEdit,
  onDelete,
  onImport,
  onDuplicate,
  findRecipesUsing,
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [equipmentIdToDelete, setEquipmentIdToDelete] = useState<string | null>(null);
  const [dataToImport, setDataToImport] = useState<Equipment[] | null>(null);
  // (R3) Erro de importação em banner embutido (padrão Settings: estado local,
  // sem alert() nativo), dispensável.
  const [importError, setImportError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const triggerDelete = (id: string) => {
    setEquipmentIdToDelete(id);
  };

  const confirmDelete = () => {
    if (equipmentIdToDelete) {
      onDelete(equipmentIdToDelete);
      setEquipmentIdToDelete(null);
    }
  };

  const filteredEquipment = useMemo(() => {
    const term = normalizeSearchText(searchTerm);
    return equipment.filter(
      (item) =>
        normalizeSearchText(item.name).includes(term) ||
        (item.supplier && normalizeSearchText(item.supplier).includes(term)) ||
        (item.notes && normalizeSearchText(item.notes).includes(term))
    );
  }, [equipment, searchTerm]);

  const equipmentToDelete = useMemo(() => {
    if (!equipmentIdToDelete) return null;
    return equipment.find((i) => i.id === equipmentIdToDelete);
  }, [equipmentIdToDelete, equipment]);

  // (H4) Receitas que usam o equipamento a excluir, via prop do App (contrato E1). Defensivo: sem a prop, lista vazia.
  const recipesUsingEquipment = useMemo(() => {
    if (!equipmentIdToDelete || !findRecipesUsing) return [];
    try {
      return findRecipesUsing(equipmentIdToDelete) ?? [];
    } catch {
      return [];
    }
  }, [equipmentIdToDelete, findRecipesUsing]);

  // Statistics
  const totalInvestment = useMemo(() => {
    return equipment.reduce((sum, item) => sum + (item.price || 0), 0);
  }, [equipment]);

  const totalUnits = useMemo(() => {
    return equipment.reduce((sum, item) => sum + (item.quantity || 1), 0);
  }, [equipment]);

  const handleExport = () => {
    const dataStr = JSON.stringify(equipment, null, 2);
    const blob = new Blob([dataStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'precify_equipamentos.json';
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
        if (typeof text !== 'string') throw new Error('Conteúdo do arquivo inválido.');
        const parsedData = JSON.parse(text);

        // Validação total (H15): TODOS os itens são verificados; qualquer item
        // malformado rejeita o arquivo inteiro com mensagem clara.
        const validationError = validateImportedEquipment(parsedData);
        if (validationError) {
          throw new Error(`Formato de arquivo inválido para equipamentos. ${validationError}`);
        }

        setImportError(null);
        setDataToImport(normalizeImportedEquipment(parsedData as Equipment[]));
      } catch (error) {
        setImportError(`Erro ao importar arquivo: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (event.target) event.target.value = '';
      }
    };
    reader.onerror = () => {
      setImportError('Erro ao ler o arquivo.');
      if (event.target) event.target.value = '';
    };
    reader.readAsText(file);
  };

  const confirmImport = () => {
    if (dataToImport) {
      onImport(dataToImport);
      setDataToImport(null);
    }
  };

  return (
    <>
      <div className="space-y-6 sm:space-y-8 animate-fade-in">
        {/* Header com Ações */}
        <div className="flex justify-between items-center flex-wrap gap-4">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="font-display text-3xl sm:text-4xl text-brand-text dark:text-rose-100 font-bold">
                Equipamentos & Utensílios
              </h1>
              <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-rose-100 dark:bg-rose-900/40 text-brand-primary dark:text-rose-200">
                {equipment.length} {equipment.length === 1 ? 'item' : 'itens'}
              </span>
            </div>
            <p className="text-sm text-brand-light-text dark:text-gray-400 mt-1">
              Controle de compras de formas, assadeiras, bicos, batedeiras e ferramentas de confeitaria.
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={handleImportClick}
              className="flex items-center justify-center gap-1.5 bg-blue-500 hover:bg-blue-600 text-white font-bold py-2 px-3.5 rounded-xl shadow-sm transition-transform transform hover:scale-105 text-sm min-h-11"
              title="Importar equipamentos de arquivo JSON"
            >
              <ArrowDownTrayIcon className="w-4 h-4" />
              <span>Importar</span>
            </button>
            <button
              onClick={handleExport}
              className="flex items-center justify-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2 px-3.5 rounded-xl shadow-sm transition-transform transform hover:scale-105 text-sm min-h-11"
              title="Exportar equipamentos para JSON"
            >
              <ArrowUpTrayIcon className="w-4 h-4" />
              <span>Exportar</span>
            </button>
            <button
              onClick={onAddNew}
              className="flex items-center justify-center gap-2 bg-brand-primary hover:bg-rose-700 text-white font-bold py-2.5 px-4 sm:px-5 rounded-xl shadow-md transition-transform transform hover:scale-105 text-sm min-h-11"
            >
              <PlusIcon className="w-5 h-5" />
              <span>Novo Equipamento</span>
            </button>
          </div>
        </div>

        {importError && (
          <div role="alert" className="bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 rounded-xl p-3 flex items-start justify-between gap-3 text-sm text-red-600 dark:text-red-300">
            <span>{importError}</span>
            <button type="button" onClick={() => setImportError(null)} aria-label="Fechar aviso de erro" className="flex-shrink-0 min-h-11 min-w-11 flex items-center justify-center rounded-lg hover:bg-red-100 dark:hover:bg-red-900/50 font-bold">×</button>
          </div>
        )}

        {/* Metric Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-4 sm:p-5 rounded-2xl shadow-sm border border-rose-100 dark:border-gray-700 flex items-center justify-between">
            <div>
              <p className="text-xs font-bold uppercase tracking-wider text-brand-light-text dark:text-gray-400">
                Total Investido
              </p>
              <p className="text-2xl sm:text-3xl font-bold text-brand-primary dark:text-rose-300 mt-1">
                {formatCurrency(totalInvestment)}
              </p>
            </div>
            <div className="p-3 bg-rose-50 dark:bg-gray-700 text-brand-primary rounded-xl">
              <EquipmentIcon className="w-6 h-6" />
            </div>
          </div>

          <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-4 sm:p-5 rounded-2xl shadow-sm border border-rose-100 dark:border-gray-700 flex items-center justify-between">
            <div>
              <p className="text-xs font-bold uppercase tracking-wider text-brand-light-text dark:text-gray-400">
                Total de Modelos
              </p>
              <p className="text-2xl sm:text-3xl font-bold text-brand-text dark:text-white mt-1">
                {equipment.length}
              </p>
            </div>
            <div className="p-3 bg-blue-50 dark:bg-blue-950/40 text-blue-500 rounded-xl">
              <span className="text-lg font-bold">#</span>
            </div>
          </div>

          <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-4 sm:p-5 rounded-2xl shadow-sm border border-rose-100 dark:border-gray-700 flex items-center justify-between">
            <div>
              <p className="text-xs font-bold uppercase tracking-wider text-brand-light-text dark:text-gray-400">
                Total de Peças
              </p>
              <p className="text-2xl sm:text-3xl font-bold text-brand-text dark:text-white mt-1">
                {totalUnits} un
              </p>
            </div>
            <div className="p-3 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-500 rounded-xl">
              <span className="text-lg font-bold">✓</span>
            </div>
          </div>
        </div>

        {/* Lista de Equipamentos */}
        <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-4 sm:p-6 rounded-2xl shadow-lg border border-rose-100 dark:border-gray-700">
          <div className="flex justify-between items-center mb-5 flex-wrap gap-3">
            <h2 className="font-display text-xl sm:text-2xl font-bold text-brand-text dark:text-rose-100">
              Itens Cadastrados
            </h2>
            <div className="relative w-full sm:w-72">
              <input
                type="search"
                placeholder="Buscar por forma, batedeira, loja..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="pl-10 pr-4 py-2 w-full text-xs sm:text-sm border border-rose-200 dark:border-gray-600 rounded-xl bg-white dark:bg-gray-700 dark:text-gray-200 focus:ring-2 focus:ring-brand-primary/40 focus:border-brand-primary outline-none"
              />
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <SearchIcon className="w-4 h-4 text-gray-400" />
              </div>
            </div>
          </div>

          {filteredEquipment.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {filteredEquipment.map((item) => {
                const unitPrice = (item.quantity && item.quantity > 1) ? (item.price / item.quantity) : item.price;

                return (
                  <div
                    key={item.id}
                    className="bg-white dark:bg-gray-750 p-4 rounded-xl border border-rose-100 dark:border-gray-600 shadow-xs hover:shadow-md transition flex flex-col justify-between"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <h3 className="font-bold text-sm sm:text-base text-brand-text dark:text-white truncate" title={item.name}>
                            {item.name}
                          </h3>
                          <p className="text-xs text-brand-light-text dark:text-gray-400 mt-0.5">
                            Qtd: <strong className="text-brand-text dark:text-gray-200">{item.quantity || 1} un</strong>
                            {item.quantity && item.quantity > 1 && (
                              <span className="ml-1 text-[11px] text-gray-400">
                                ({formatCurrency(unitPrice)}/un)
                              </span>
                            )}
                          </p>
                        </div>

                        <div className="text-right flex-shrink-0">
                          <span className="text-base font-bold text-brand-primary dark:text-rose-300">
                            {formatCurrency(item.price)}
                          </span>
                        </div>
                      </div>

                      {/* Informações complementares */}
                      <div className="mt-3 pt-3 border-t border-rose-50 dark:border-gray-700 space-y-1 text-xs">
                        {item.supplier && (
                          <p className="text-brand-light-text dark:text-gray-400 truncate">
                            <span className="font-semibold text-gray-600 dark:text-gray-300">Loja:</span> {item.supplier}
                          </p>
                        )}
                        {item.purchaseDate && (
                          <p className="text-brand-light-text dark:text-gray-400">
                            <span className="font-semibold text-gray-600 dark:text-gray-300">Comprado em:</span> {item.purchaseDate.split('-').reverse().join('/')}
                          </p>
                        )}
                        {item.notes && (
                          <p className="text-[11px] text-gray-500 dark:text-gray-400 italic line-clamp-2 mt-1 bg-rose-50/50 dark:bg-gray-700/50 p-1.5 rounded-lg">
                            "{item.notes}"
                          </p>
                        )}
                      </div>
                    </div>

                    {/* Botões de Ação */}
                    <div className="mt-4 pt-3 border-t border-rose-100 dark:border-gray-700 flex items-center justify-end gap-3">
                      <button
                        type="button"
                        onClick={() => onDuplicate(item)}
                        title="Duplicar Equipamento"
                        className="text-emerald-600 hover:text-emerald-700 dark:text-emerald-400 p-1.5 min-h-11 min-w-11 flex items-center justify-center rounded-lg hover:bg-emerald-50 dark:hover:bg-gray-700 transition"
                      >
                        <DocumentDuplicateIcon className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onEdit(item)}
                        title="Editar Equipamento"
                        className="text-blue-600 hover:text-blue-700 dark:text-blue-400 p-1.5 min-h-11 min-w-11 flex items-center justify-center rounded-lg hover:bg-blue-50 dark:hover:bg-gray-700 transition"
                      >
                        <PencilIcon className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => triggerDelete(item.id)}
                        title="Excluir Equipamento"
                        className="text-rose-500 hover:text-red-700 dark:text-rose-400 p-1.5 min-h-11 min-w-11 flex items-center justify-center rounded-lg hover:bg-rose-50 dark:hover:bg-gray-700 transition"
                      >
                        <TrashIcon className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="text-center py-12 px-4 border-2 border-dashed border-rose-200 dark:border-gray-700 rounded-2xl">
              <div className="mx-auto w-12 h-12 bg-rose-100 dark:bg-gray-700 text-brand-primary rounded-2xl flex items-center justify-center mb-3">
                <EquipmentIcon className="w-6 h-6" />
              </div>
              <h3 className="font-bold text-base text-brand-text dark:text-white">
                {searchTerm ? 'Nenhum equipamento encontrado' : 'Nenhum equipamento cadastrado ainda'}
              </h3>
              <p className="text-xs sm:text-sm text-brand-light-text dark:text-gray-400 mt-1 max-w-md mx-auto">
                {searchTerm
                  ? 'Tente buscar com outros termos.'
                  : 'Cadastre suas formas, batedeiras, espátulas e utensílios para manter o controle dos investimentos da sua confeitaria.'}
              </p>
              {!searchTerm && (
                <button
                  type="button"
                  onClick={onAddNew}
                  className="mt-4 px-4 py-2 bg-brand-primary hover:bg-rose-700 text-white text-sm min-h-11 font-bold rounded-xl shadow-md transition transform hover:scale-105"
                >
                  + Cadastrar Primeiro Equipamento
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Hidden File Input for Import */}
      <input
        type="file"
        ref={fileInputRef}
        onChange={handleFileChange}
        accept=".json"
        className="hidden"
      />

      {/* Modal de Confirmação de Exclusão */}
      <ConfirmModal
        isOpen={!!equipmentIdToDelete}
        onCancel={() => setEquipmentIdToDelete(null)}
        onConfirm={confirmDelete}
        title="Excluir Equipamento"
        message={`Tem certeza que deseja excluir "${equipmentToDelete?.name}"? Esta ação não pode ser desfeita.${recipesUsingEquipment.length > 0 ? ` Atenção: usado nas receitas: ${recipesUsingEquipment.join(', ')}. Excluir pode deixar o custo dessas receitas incorreto.` : ''}`}
      />

      {/* Modal de Confirmação de Importação */}
      {dataToImport && (
        <ConfirmModal
          isOpen={true}
          onCancel={() => setDataToImport(null)}
          onConfirm={confirmImport}
          title="Importar Equipamentos"
          message="A importação substituirá TODOS os seus equipamentos atuais. Esta ação não pode ser desfeita. Deseja continuar?"
        />
      )}
    </>
  );
};
