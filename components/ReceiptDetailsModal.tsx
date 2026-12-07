import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { InvoiceReceipt } from '../types';
import { XMarkIcon } from './icons/XMarkIcon';
import { TrashIcon } from './icons/TrashIcon';
import { formatCurrency } from './utils';

interface ReceiptDetailsModalProps {
  receipt: InvoiceReceipt | null;
  onClose: () => void;
  onDelete?: (id: string) => void;
}

export const ReceiptDetailsModal: React.FC<ReceiptDetailsModalProps> = ({
  receipt,
  onClose,
  onDelete
}) => {
  // Confirmação de exclusão dentro do próprio app (sem window.confirm,
  // que é dispensado automaticamente pela automação do navegador).
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  // Volta ao estado normal ao abrir outro cupom.
  useEffect(() => {
    setConfirmingDelete(false);
  }, [receipt?.id]);

  if (!receipt) return null;

  // Guarda para cupom legado sem `items` (rodada 3, R9): sem ela o modal
  // quebra em .length/.map.
  const receiptItems = receipt.items || [];

  const formattedDate = new Date(receipt.date + 'T12:00:00').toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  });

  // Série e número da NFC-e (rodada 3, R9): antes só a série aparecia.
  const seriesNumberLabel =
    receipt.series && receipt.nfcNumber
      ? `Série ${receipt.series} · NFC-e ${receipt.nfcNumber}`
      : receipt.nfcNumber
      ? `NFC-e ${receipt.nfcNumber}`
      : receipt.series
      ? `Série ${receipt.series}`
      : 'NFC-e';

  return createPortal(
    <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/90 backdrop-blur-md p-4 animate-fade-in">
      <div className="bg-white dark:bg-gray-800 rounded-3xl shadow-2xl border border-rose-100 dark:border-gray-700 w-full max-w-3xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="p-6 border-b border-rose-100 dark:border-gray-700 flex justify-between items-center bg-rose-50/60 dark:bg-gray-800/60">
          <div>
            <span className="text-xs font-bold uppercase tracking-wider text-brand-primary bg-rose-100 dark:bg-rose-900/40 px-2.5 py-0.5 rounded-full">
              Cupom Fiscal / Nota
            </span>
            <h2 className="font-display text-2xl font-bold text-brand-text dark:text-rose-100 mt-1">
              {receipt.supplier}
            </h2>
            <p className="text-xs text-brand-light-text dark:text-gray-400 mt-0.5">
              Emitido em {formattedDate} {receipt.cnpj ? `• CNPJ: ${receipt.cnpj}` : ''}
            </p>
          </div>
          <button
            onClick={onClose}
            className="min-h-11 min-w-11 p-2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 rounded-full hover:bg-rose-100 dark:hover:bg-gray-700 transition flex items-center justify-center"
          >
            <XMarkIcon className="w-6 h-6" />
          </button>
        </div>

        {/* Metadata Summary */}
        <div className="p-4 sm:p-6 grid grid-cols-2 sm:grid-cols-4 gap-4 bg-rose-50/30 dark:bg-gray-900/30 border-b border-rose-100 dark:border-gray-700 text-xs sm:text-sm">
          <div>
            <p className="text-gray-400 text-[11px] uppercase font-semibold">Valor Total</p>
            <p className="font-bold text-lg text-brand-primary">{formatCurrency(receipt.totalAmount)}</p>
          </div>
          <div>
            <p className="text-gray-400 text-[11px] uppercase font-semibold">Itens Registrados</p>
            <p className="font-bold text-base text-brand-text dark:text-gray-200">{receiptItems.length} itens</p>
          </div>
          <div>
            <p className="text-gray-400 text-[11px] uppercase font-semibold">Pagamento</p>
            <p className="font-medium text-brand-text dark:text-gray-200">{receipt.paymentMethod || 'Não especificado'}</p>
          </div>
          <div>
            <p className="text-gray-400 text-[11px] uppercase font-semibold">Série / Número</p>
            <p className="font-mono text-brand-text dark:text-gray-200">{seriesNumberLabel}</p>
          </div>
        </div>

        {/* Access key if present */}
        {receipt.accessKey && (
          <div className="px-6 py-2.5 bg-gray-50 dark:bg-gray-900/50 border-b border-rose-100/50 dark:border-gray-700 text-xs font-mono text-gray-500 dark:text-gray-400 break-all">
            <span className="font-bold text-gray-700 dark:text-gray-300 mr-2">Chave de Acesso:</span>
            {receipt.accessKey}
          </div>
        )}

        {/* Items List */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-3">
          <h3 className="font-semibold text-sm text-brand-text dark:text-gray-200 mb-2">Itens do Cupom</h3>
          <div className="border border-rose-100 dark:border-gray-700 rounded-2xl overflow-hidden">
            <table className="w-full text-left text-xs sm:text-sm">
              <thead className="bg-rose-50/60 dark:bg-gray-700/60 text-brand-light-text dark:text-gray-300 font-semibold border-b border-rose-100 dark:border-gray-700">
                <tr>
                  <th className="p-3">Descrição / Produto</th>
                  <th className="p-3">Tipo</th>
                  <th className="p-3 text-right">Qtd. / Un</th>
                  <th className="p-3 text-right">Unitário</th>
                  <th className="p-3 text-right">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-rose-100/60 dark:divide-gray-700/60">
                {receiptItems.map((item, i) => (
                  <tr key={item.id || i} className="hover:bg-rose-50/30 dark:hover:bg-gray-700/30">
                    <td className="p-3 font-medium text-brand-text dark:text-gray-200">
                      <div>{item.targetName || item.rawName}</div>
                      {item.rawName !== item.targetName && (
                        <div className="text-[11px] text-gray-400 font-mono">Original: {item.rawName}</div>
                      )}
                    </td>
                    <td className="p-3">
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                        item.category === 'ingredient'
                          ? 'bg-rose-100 dark:bg-rose-900/40 text-brand-primary dark:text-rose-200'
                          : item.category === 'packaging'
                          ? 'bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300'
                          : item.category === 'equipment'
                          ? 'bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300'
                          : 'bg-gray-100 text-gray-600'
                      }`}>
                        {item.category === 'ingredient'
                          ? '🥣 Ingrediente'
                          : item.category === 'packaging'
                          ? '📦 Embalagem'
                          : item.category === 'equipment'
                          ? '🍳 Equipamento'
                          : 'Ignorado'}
                      </span>
                    </td>
                    <td className="p-3 text-right text-gray-600 dark:text-gray-300">
                      {item.quantity} {item.unit}
                    </td>
                    <td className="p-3 text-right text-gray-600 dark:text-gray-300">
                      {formatCurrency(item.unitPrice)}
                    </td>
                    <td className="p-3 text-right font-bold text-brand-text dark:text-white">
                      {formatCurrency(item.totalPrice)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Footer */}
        <div className="p-4 sm:p-6 bg-rose-50/50 dark:bg-gray-800/80 border-t border-rose-100 dark:border-gray-700 flex justify-between items-center gap-3">
          {onDelete && !confirmingDelete && (
            <button
              onClick={() => setConfirmingDelete(true)}
              className="px-4 min-h-11 text-sm font-semibold text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/30 rounded-xl transition flex items-center gap-1.5"
            >
              <TrashIcon className="w-4 h-4" />
              Excluir Cupom
            </button>
          )}
          {onDelete && confirmingDelete && (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-semibold text-red-600 dark:text-red-400">
                Tem certeza que deseja excluir o registro deste cupom fiscal?
              </span>
              <button
                onClick={() => {
                  onDelete(receipt.id);
                  onClose();
                }}
                className="px-4 min-h-11 text-sm font-bold text-white bg-red-600 hover:bg-red-700 rounded-xl transition flex items-center gap-1.5"
              >
                <TrashIcon className="w-4 h-4" />
                Excluir mesmo?
              </button>
            </div>
          )}
          {confirmingDelete ? (
            <button
              onClick={() => setConfirmingDelete(false)}
              className="px-6 min-h-11 bg-gray-200 hover:bg-gray-300 dark:bg-gray-700 dark:hover:bg-gray-600 text-brand-text dark:text-gray-200 font-semibold rounded-xl transition ml-auto text-sm shrink-0"
            >
              Cancelar
            </button>
          ) : (
            <button
              onClick={onClose}
              className="px-6 min-h-11 bg-brand-primary hover:bg-rose-600 text-white font-semibold rounded-xl transition ml-auto text-sm"
            >
              Fechar
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
