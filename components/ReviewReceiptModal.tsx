import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { Ingredient, Packaging, Equipment, InvoiceReceipt, InvoicePurchaseItem, Unit, PackagingUnit } from '../types';
import { XMarkIcon } from './icons/XMarkIcon';
import { CheckCircleIcon } from './icons/CheckCircleIcon';
import { PlusIcon } from './icons/PlusIcon';
import { TrashIcon } from './icons/TrashIcon';
import { LinkIcon } from './icons/LinkIcon';
import { SearchIcon } from './icons/SearchIcon';
import { CameraIcon } from './icons/CameraIcon';
import { ArrowUpTrayIcon } from './icons/ArrowUpTrayIcon';
import { formatCurrency, safeParseFloat } from './utils';
import { findBestMatch, guessPackageSpecs, parseReceiptImageWithGemini, parseNfceTextContent, compressImageForOcr, parseNfceQrCode, validateAccessKeyMod11 } from '../services/receiptScanner';
import { findDuplicateReceipt } from '../services/duplicateReceipts';

// Data de hoje no fuso horário local (L30) — mesmo padrão de
// IngredientForm.tsx. `toISOString()` usa UTC e erra o dia perto da
// meia-noite no Brasil.
const getTodaysDateString = () => {
  const today = new Date();
  const year = today.getFullYear();
  const month = (today.getMonth() + 1).toString().padStart(2, '0');
  const day = today.getDate().toString().padStart(2, '0');
  return `${year}-${month}-${day}`;
};

interface ReviewReceiptModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialReceipt: Partial<InvoiceReceipt> & { warning?: string; isCaptchaRequired?: boolean };
  existingIngredients: Ingredient[];
  existingPackaging: Packaging[];
  existingEquipment?: Equipment[];
  // H2: cupons já salvos, para avisar de possível duplicata antes de
  // confirmar (o bloqueio final é no handleConfirmReview do
  // PurchasesManager). Se a prop não vier, o modal funciona como antes,
  // sem o aviso.
  existingReceipts?: InvoiceReceipt[];
  onConfirm: (
    receipt: InvoiceReceipt,
    newIngredients: Ingredient[],
    updatedIngredients: Ingredient[],
    newPackaging: Packaging[],
    updatedPackaging: Packaging[],
    newEquipment?: Equipment[],
    updatedEquipment?: Equipment[]
  ) => void;
}

// Preço de UMA embalagem a gravar no catálogo (C1). Regra: nunca o total
// do cupom; usa o preço já revisado, senão o unitário da nota (Vl. Unit.),
// senão total/quantidade. Exportada para teste unitário.
export const resolveCatalogPackagePrice = (item: {
  packagePrice?: number;
  unitPrice?: number;
  totalPrice?: number;
  quantity?: number;
}): number => {
  if (item.packagePrice && item.packagePrice > 0) return item.packagePrice;
  if (item.unitPrice && item.unitPrice > 0) return item.unitPrice;
  const qty = Number(item.quantity) || 1;
  if (item.totalPrice && item.totalPrice > 0 && qty > 0) return item.totalPrice / qty;
  return item.totalPrice || 0;
};

// Preço total pago e novo estoque ao importar um EQUIPAMENTO (rodada 2,
// N1 — inverso do C1 aplicado a equipamento). `Equipment.price` é o valor
// TOTAL pago, não o unitário: item novo grava o total da compra; item
// vinculado SOMA a quantidade comprada ao estoque e SOMA o total pago ao
// valor (antes o unitário sobrescrevia o preço e a quantidade ficava no
// estoque antigo — 5 un R$ 75,00 virava R$ 15,00 ao importar 2x R$ 15).
// Exportada para teste unitário.
export const resolveEquipmentImport = (
  item: { packagePrice?: number; unitPrice?: number; totalPrice?: number; quantity?: number; packageAmount?: number },
  existing?: { price?: number; quantity?: number }
): { price: number; quantity: number } => {
  const totalPaid =
    item.packagePrice && item.packagePrice > 0
      ? item.packagePrice
      : item.totalPrice && item.totalPrice > 0
        ? item.totalPrice
        : (item.unitPrice || 0) * (item.quantity || 1);
  if (existing) {
    return {
      price: (existing.price || 0) + totalPaid,
      quantity: (existing.quantity || 0) + (item.quantity || 0)
    };
  }
  return {
    price: totalPaid,
    quantity: item.packageAmount && item.packageAmount > 0 ? item.packageAmount : (item.quantity || 1)
  };
};

// Normalização de nomes para o vínculo de EQUIPAMENTO (rodada 3, R8/F8):
// minúsculas, sem acento, espaços/pontuação colapsados e "20 cm" → "20cm",
// para que "Batedeira Planetária 20 Cm" vincule "batedeira planetaria 20cm".
// Exportada para teste unitário.
export const normalizeEquipmentName = (name: string): string =>
  (name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/(\d)\s+(cm|mm|m|kg|g|l|ml|un|w)\b/g, '$1$2')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

// Campos derivados da chave de acesso de 44 dígitos (rodada 3, R8/F11):
// valida o DV (mod-11) e devolve número, série e CNPJ formatado, com a
// mesma decomposição de parseNfceQrCode. Retorna null quando a chave não
// tem 44 dígitos com DV válido. Exportada para teste unitário.
export const deriveAccessKeyFields = (
  accessKey: string
): { nfcNumber: string; series: string; cnpj: string } | null => {
  const clean = (accessKey || '').replace(/[\s.-]/g, '');
  if (!validateAccessKeyMod11(clean)) return null;
  const parsed = parseNfceQrCode(clean);
  if (!parsed.nfcNumber && !parsed.series && !parsed.cnpj) return null;
  return {
    nfcNumber: parsed.nfcNumber || '',
    series: parsed.series || '',
    cnpj: parsed.cnpj || ''
  };
};

// Total da linha fiscal após editar quantidade ou preço unitário (F5):
// qty × unit quando o unitário é conhecido; com unitário 0 (ou quantidade
// 0) o total atual é preservado, e um total explícito passado junto vence.
// Para equipamento, o total pago acompanha a linha (packagePrice = total);
// equipamento NOVO ainda sincroniza a quantidade do cadastro com a
// quantidade comprada. Exportada para teste unitário.
export const applyFiscalLineEdits = (
  updated: { category?: string; linkType?: string; quantity?: number; unitPrice?: number },
  updates: { quantity?: number; unitPrice?: number; totalPrice?: number }
): { totalPrice?: number; packagePrice?: number; packageAmount?: number } => {
  if (updates.quantity === undefined && updates.unitPrice === undefined) return {};
  if (updates.totalPrice !== undefined) return {};
  const quantity = updated.quantity || 0;
  const unitPrice = updated.unitPrice || 0;
  if (quantity <= 0 || unitPrice <= 0) return {};
  // Arredondar para centavos: 3 × 3,79 não pode virar 11,370000000000001.
  const totalPrice = Math.round(quantity * unitPrice * 100) / 100;
  const out: { totalPrice?: number; packagePrice?: number; packageAmount?: number } = { totalPrice };
  if (updated.category === 'equipment') {
    out.packagePrice = totalPrice;
    if (updated.linkType === 'new') out.packageAmount = quantity;
  }
  return out;
};

// Primeiro item NOVO sem preço no cartão (rodada 2, baixo): itens novos
// (incl. manuais) não podem ser salvos com preço R$ 0,00. Equipamento é
// exceção — R$ 0 é brinde (L28). Rodada 3 (R8/F6): a trava vale também para
// item MANUAL vinculado (id "manual-...") com preço R$ 0,00 — sem preço não
// há como registrar a compra vinculada. Exportada para teste unitário.
export const findNewItemWithoutPrice = (
  items: InvoicePurchaseItem[]
): InvoicePurchaseItem | undefined =>
  items
    .filter((i) => i.category !== 'ignore')
    .find(
      (i) =>
        i.category !== 'equipment' &&
        !(Number(i.packagePrice) > 0) &&
        (i.linkType === 'new' || (i.id || '').startsWith('manual-'))
    );

// Quantidade padrão do pacote ao trocar de categoria sem vínculo na nova
// categoria (F3 parcial, rodada 2): 1 para ingrediente/embalagem; para
// equipamento, a quantidade comprada (é o estoque que entra). Exportada
// para teste unitário.
export const defaultPackageAmountForCategory = (
  category: 'ingredient' | 'packaging' | 'equipment',
  item: { quantity?: number }
): number => (category === 'equipment' ? item.quantity || 1 : 1);

// Helper Combobox component for interactive search & selection when linking existing products
interface LinkItemComboboxProps {
  item: InvoicePurchaseItem;
  existingIngredients: Ingredient[];
  existingPackaging: Packaging[];
  existingEquipment: Equipment[];
  onSelect: (targetId: string, name: string, unit?: string, packageAmount?: number) => void;
}

const LinkItemCombobox: React.FC<LinkItemComboboxProps> = ({
  item,
  existingIngredients,
  existingPackaging,
  existingEquipment,
  onSelect
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const category = item.category || 'ingredient';

  const options = React.useMemo(() => {
    if (category === 'ingredient') {
      return existingIngredients.map((i) => ({
        id: i.id,
        name: i.name,
        unit: i.unit,
        amount: i.packageAmount,
        price: i.packagePrice
      }));
    }
    if (category === 'packaging') {
      return existingPackaging.map((p) => ({
        id: p.id,
        name: p.name,
        unit: p.unit,
        amount: p.amount,
        price: p.price
      }));
    }
    if (category === 'equipment') {
      return existingEquipment.map((e) => ({
        id: e.id,
        name: e.name,
        unit: 'un',
        amount: e.quantity || 1,
        price: e.price
      }));
    }
    return [];
  }, [category, existingIngredients, existingPackaging, existingEquipment]);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((opt) => opt.name.toLowerCase().includes(q));
  }, [options, query]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        containerRef.current &&
        !containerRef.current.contains(target) &&
        dropdownRef.current &&
        !dropdownRef.current.contains(target)
      ) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const [coords, setCoords] = useState<{ top: number; left: number; width: number }>({ top: 0, left: 0, width: 320 });

  const updateCoords = React.useCallback(() => {
    if (inputRef.current) {
      const rect = inputRef.current.getBoundingClientRect();
      setCoords({
        top: rect.bottom + 4,
        left: rect.left,
        width: Math.max(rect.width, 320)
      });
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      updateCoords();
      window.addEventListener('scroll', updateCoords, true);
      window.addEventListener('resize', updateCoords);
      return () => {
        window.removeEventListener('scroll', updateCoords, true);
        window.removeEventListener('resize', updateCoords);
      };
    }
  }, [isOpen, updateCoords]);

  const selectedOpt = options.find((o) => o.id === item.existingTargetId);

  const dropdownPortal = isOpen ? createPortal(
    <div
      ref={dropdownRef}
      style={{
        position: 'fixed',
        top: `${coords.top}px`,
        left: `${coords.left}px`,
        width: `${coords.width}px`,
        maxHeight: '260px'
      }}
      className="z-[999999] bg-white dark:bg-gray-800 border-2 border-blue-400 dark:border-blue-600 rounded-2xl shadow-2xl overflow-hidden overflow-y-auto p-1.5 animate-fade-in"
    >
      <div className="px-3 py-1.5 text-[10px] font-extrabold text-blue-600 dark:text-blue-400 uppercase tracking-wider border-b border-blue-100 dark:border-gray-700 mb-1 flex items-center justify-between bg-blue-50/80 dark:bg-gray-900/50 rounded-lg">
        <span>Produtos Cadastrados ({filtered.length})</span>
        {query && <span className="text-[9px] text-gray-500 font-normal">Filtro: "{query}"</span>}
      </div>

      {filtered.length === 0 ? (
        <div className="px-3 py-4 text-center text-xs text-gray-500 dark:text-gray-400 font-medium">
          Nenhum produto cadastrado com "{query}"
        </div>
      ) : (
        filtered.map((opt) => {
          const isSelected = opt.id === item.existingTargetId;
          return (
            <button
              type="button"
              key={opt.id}
              onClick={() => {
                onSelect(opt.id, opt.name, opt.unit, opt.amount);
                setIsOpen(false);
                setQuery('');
              }}
              className={`w-full text-left px-3 py-2 rounded-xl text-xs flex items-center justify-between gap-2 transition cursor-pointer my-0.5 ${
                isSelected
                  ? 'bg-blue-100 dark:bg-blue-900/80 font-bold text-blue-950 dark:text-blue-100'
                  : 'hover:bg-blue-50 dark:hover:bg-gray-700/80 text-gray-800 dark:text-gray-100'
              }`}
            >
              <div className="truncate font-semibold flex-1">
                {opt.name}
              </div>
              <div className="flex items-center gap-2 flex-shrink-0">
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-lg bg-blue-100 dark:bg-gray-700 border border-blue-300 dark:border-gray-600 text-blue-900 dark:text-blue-200">
                  {opt.amount} {opt.unit}
                </span>
                <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-400">
                  {formatCurrency(opt.price)}
                </span>
                {isSelected && (
                  <CheckCircleIcon className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                )}
              </div>
            </button>
          );
        })
      )}
    </div>,
    document.body
  ) : null;

  return (
    <div ref={containerRef} className="relative w-full">
      <div className="relative flex items-center">
        <SearchIcon className="w-3.5 h-3.5 text-blue-500 absolute left-2.5 pointer-events-none" />
        <input
          ref={inputRef}
          type="text"
          value={isOpen ? query : (selectedOpt ? selectedOpt.name : item.targetName || '')}
          onFocus={() => {
            updateCoords();
            setIsOpen(true);
            setQuery('');
          }}
          onChange={(e) => {
            setQuery(e.target.value);
            updateCoords();
            if (!isOpen) setIsOpen(true);
          }}
          placeholder="Pesquisar produto pelo nome..."
          className="w-full min-h-11 pl-8 pr-12 text-base bg-white dark:bg-gray-700 border border-blue-300 dark:border-blue-600 rounded-lg font-medium text-blue-950 dark:text-blue-100 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none truncate shadow-xs cursor-pointer"
        />
        {item.existingTargetId ? (
          <button
            type="button"
            onClick={() => {
              updateCoords();
              setQuery('');
              setIsOpen(!isOpen);
            }}
            title="Escolher outro produto"
            className="absolute right-1 min-h-11 min-w-11 p-1 text-blue-500 hover:text-blue-700 dark:hover:text-blue-300 rounded cursor-pointer flex items-center justify-center"
          >
            <CheckCircleIcon className="w-4 h-4 text-emerald-600" />
          </button>
        ) : (
          <div className="absolute right-2 pointer-events-none text-gray-400 text-[10px]">
            ▼
          </div>
        )}
      </div>

      {dropdownPortal}
    </div>
  );
};

export const ReviewReceiptModal: React.FC<ReviewReceiptModalProps> = ({
  isOpen,
  onClose,
  initialReceipt,
  existingIngredients,
  existingPackaging,
  existingEquipment = [],
  existingReceipts,
  onConfirm
}) => {
  const [supplier, setSupplier] = useState<string>(initialReceipt.supplier || 'Supermercado');
  const [date, setDate] = useState<string>(initialReceipt.date || getTodaysDateString());
  // F11: se a nota trouxe só a chave (sem número/série/CNPJ), derivar os
  // campos da própria chave quando o DV for válido.
  const initialKeyFields = deriveAccessKeyFields(initialReceipt.accessKey || '');
  const [accessKey, setAccessKey] = useState<string>(initialReceipt.accessKey || '');
  const [cnpj, setCnpj] = useState<string>(initialReceipt.cnpj || initialKeyFields?.cnpj || '');
  const [notes, setNotes] = useState<string>(initialReceipt.notes || '');
  // M5: número/série/forma de pagamento também são estado do modal, para
  // que um reprocessamento dentro da revisão consiga resetá-los junto com
  // a chave (antes vinham sempre de initialReceipt e ficavam presos).
  const [nfcNumber, setNfcNumber] = useState<string>(initialReceipt.nfcNumber || initialKeyFields?.nfcNumber || '');
  const [series, setSeries] = useState<string>(initialReceipt.series || initialKeyFields?.series || '');
  const [paymentMethod, setPaymentMethod] = useState<string>(initialReceipt.paymentMethod || '');

  // F11: ao digitar a chave de acesso, 44 dígitos com DV válido (mod-11)
  // derivam número, série e CNPJ da própria chave. DV inválido só avisa
  // (ver accessKeyDvInvalid) e não bloqueia a confirmação.
  const handleAccessKeyChange = (value: string) => {
    setAccessKey(value);
    const clean = value.replace(/[\s.-]/g, '');
    if (clean.length === 44) {
      const fields = deriveAccessKeyFields(value);
      if (fields) {
        if (fields.nfcNumber) setNfcNumber(fields.nfcNumber);
        if (fields.series) setSeries(fields.series);
        if (fields.cnpj) setCnpj(fields.cnpj);
      }
    }
  };
  const accessKeyDigits = (accessKey || '').replace(/\D/g, '');
  const accessKeyDvInvalid = accessKeyDigits.length === 44 && !validateAccessKeyMod11(accessKey);

  // Lock body scroll when modal is active
  useEffect(() => {
    if (isOpen) {
      const originalOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      return () => {
        document.body.style.overflow = originalOverflow;
      };
    }
  }, [isOpen]);

  // Helper map item specs
  const mapInitialItem = (item: any, index: number): InvoicePurchaseItem => {
    let isLinkExisting = false;
    let existingTargetId: string | undefined = undefined;
    let targetName = item.targetName || item.rawName;
    let category = item.category || 'ingredient';

    let matchedUnit: string | undefined;
    let matchedAmount: number | undefined;

    if (category === 'equipment') {
      // F8: vínculo por nome normalizado (acento, caixa, espaço e "20 cm"
      // vs "20cm") em vez de igualdade exata. findBestMatch não aceita a
      // categoria equipamento — só a normalização aqui.
      const equipMatch = existingEquipment.find(
        (e) => normalizeEquipmentName(e.name) === normalizeEquipmentName(item.rawName)
      );
      if (equipMatch) {
        isLinkExisting = true;
        existingTargetId = equipMatch.id;
        targetName = equipMatch.name;
        matchedUnit = 'un';
        matchedAmount = equipMatch.quantity || 1;
      }
    } else if (category === 'packaging') {
      const bestMatch = findBestMatch(item.rawName, 'packaging', existingIngredients, existingPackaging);
      if (bestMatch) {
        const pkgObj = existingPackaging.find((p) => p.id === bestMatch.id);
        isLinkExisting = true;
        existingTargetId = bestMatch.id;
        targetName = bestMatch.name;
        if (pkgObj) {
          matchedUnit = pkgObj.unit;
          matchedAmount = pkgObj.amount;
        }
      }
    } else {
      const bestMatch = findBestMatch(item.rawName, 'ingredient', existingIngredients, existingPackaging);
      if (bestMatch) {
        const ingObj = existingIngredients.find((i) => i.id === bestMatch.id);
        isLinkExisting = true;
        existingTargetId = bestMatch.id;
        targetName = bestMatch.name;
        if (ingObj) {
          matchedUnit = ingObj.unit;
          matchedAmount = ingObj.packageAmount;
        }
      }
    }

    const targetUnit = (
      matchedUnit ||
      item.targetUnit ||
      item.suggestedUnit ||
      (category === 'packaging' || category === 'equipment' ? 'un' : 'un')
    ) as Unit | PackagingUnit | 'un';

    const packageAmount =
      matchedAmount ||
      item.packageAmount ||
      item.suggestedPackageAmount ||
      (category === 'equipment' ? (item.quantity || 1) : 1);

    // C1: o preço gravado no catálogo é SEMPRE o preço de UMA embalagem.
    // Antes: packagePrice = item.packagePrice || item.totalPrice — com
    // quantidade > 1 o TOTAL era gravado como preço de uma embalagem
    // (ex.: 7x creme de leite a R$ 3,79 virava "R$ 26,53 / 200 g").
    // - Item VINCULADO: o pacote já cadastrado é 1 unidade de venda, então
    //   o preço é o unitPrice da nota (Vl. Unit.).
    // - Item NOVO: specs.price de guessPackageSpecs, coerente com
    //   specs.amount (preço de um pacote daquele tamanho; quando o nome não
    //   traz tamanho, amount = 1 e price = unitPrice — rodada 2, N1).
    // - EQUIPAMENTO: exceção — Equipment.price é o TOTAL pago, não o
    //   unitário (ver resolveEquipmentImport); o cartão mostra o total.
    // Se o item já trouxer packagePrice (revisão reaberta), respeita-o.
    const quantity = item.quantity || 1;
    const unitPrice =
      item.unitPrice > 0
        ? item.unitPrice
        : quantity > 0 && item.totalPrice > 0
        ? item.totalPrice / quantity
        : item.packagePrice || 0;
    const specs = guessPackageSpecs(
      item.rawName || '',
      item.unit || 'UN',
      quantity,
      unitPrice,
      item.totalPrice || 0
    );
    const totalPaid = item.totalPrice > 0 ? item.totalPrice : unitPrice * quantity;
    const packagePrice =
      item.packagePrice > 0
        ? item.packagePrice
        : category === 'equipment'
        ? totalPaid
        : isLinkExisting
        ? resolveCatalogPackagePrice({ unitPrice, totalPrice: item.totalPrice || 0, quantity })
        : specs.price;

    return {
      id: item.id || `item-${Date.now()}-${index}`,
      rawName: item.rawName,
      code: item.code || '',
      quantity: quantity,
      unit: item.unit || 'UN',
      unitPrice: unitPrice,
      totalPrice: item.totalPrice || item.packagePrice || 0,
      category: category,
      linkType: isLinkExisting ? 'existing' : 'new',
      existingTargetId: existingTargetId,
      targetName: targetName,
      packageAmount: packageAmount,
      targetUnit: targetUnit,
      packagePrice: packagePrice
    };
  };

  // Initialize review items
  const [items, setItems] = useState<InvoicePurchaseItem[]>(() => {
    const rawItems = initialReceipt.items || [];
    return rawItems.map((item, index) => mapInitialItem(item, index));
  });

  // H2: aviso de possível duplicata (não bloqueia aqui — o bloqueio final
  // é no handleConfirmReview do PurchasesManager). Usa fornecedor/data/total
  // atuais do modal, então o aviso some se a usuária corrigir os dados. Sem
  // a prop existingReceipts, não há aviso e o modal funciona como antes.
  const duplicateReceipt = React.useMemo(() => {
    if (!existingReceipts || existingReceipts.length === 0) return null;
    const total = items
      .filter((i) => i.category !== 'ignore')
      .reduce((sum, it) => sum + (it.totalPrice > 0 ? it.totalPrice : it.packagePrice), 0);
    return findDuplicateReceipt(
      { accessKey: accessKey || undefined, supplier, date, totalAmount: total },
      existingReceipts
    );
  }, [existingReceipts, accessKey, supplier, date, items]);

  // A duplicata foi por chave de acesso ou por fornecedor+data+total?
  const duplicateKeyDigits = (duplicateReceipt?.accessKey || '').replace(/\D/g, '');
  const duplicateIsSameKey =
    duplicateKeyDigits.length === 44 && duplicateKeyDigits === (accessKey || '').replace(/\D/g, '');

  if (!isOpen) return null;

  // Filter state for searching existing items per item card
  const [searchFilter, setSearchFilter] = useState<{ [itemId: string]: string }>({});

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isProcessingOcr, setIsProcessingOcr] = useState(false);
  const [ocrError, setOcrError] = useState('');
  const [confirmError, setConfirmError] = useState('');
  const [showPasteModal, setShowPasteModal] = useState(false);
  const [pastedText, setPastedText] = useState('');

  const handleImageFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setIsProcessingOcr(true);
    setOcrError('');
    try {
      const compressedBase64 = await compressImageForOcr(file);
      const parsed = await parseReceiptImageWithGemini(compressedBase64);
      if (parsed && parsed.items && parsed.items.length > 0) {
        const newMappedItems = parsed.items.map((item, index) => mapInitialItem(item, index));

        setItems(newMappedItems);
        if (parsed.supplier) setSupplier(parsed.supplier);
        if (parsed.cnpj) setCnpj(parsed.cnpj);
        if (parsed.date) setDate(parsed.date);
        // M5: re-ler a foto dentro da revisão descarta os dados da nota
        // anterior — a chave, o número, a série e o pagamento são da nova
        // leitura (ou vazios, se a nova leitura não trouxer).
        setAccessKey(parsed.accessKey || '');
        setNfcNumber(parsed.nfcNumber || '');
        setSeries(parsed.series || '');
        setPaymentMethod(parsed.paymentMethod || '');
      } else {
        setOcrError('Não foi possível identificar os produtos na foto. Tente enviar uma foto mais nítida do cupom.');
      }
    } catch (err: any) {
      console.error('Erro no OCR em modal:', err);
      setOcrError('Falha ao processar foto com IA: ' + (err.message || 'Tente novamente'));
    } finally {
      setIsProcessingOcr(false);
      if (e.target) e.target.value = '';
    }
  };

  const handleProcessPastedText = async () => {
    if (!pastedText.trim()) return;
    setIsProcessingOcr(true);
    setOcrError('');
    setShowPasteModal(false);

    try {
      let parsed = parseNfceTextContent(pastedText);

      // Fallback to Gemini AI if local regex didn't extract items
      if (!parsed || !parsed.items || parsed.items.length === 0) {
        try {
          const res = await fetch('/api/parse-receipt', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ textContent: pastedText })
          });
          if (res.ok) {
            parsed = await res.json();
          }
        } catch (aiErr) {
          console.warn('Fallback AI em texto falhou:', aiErr);
        }
      }

      if (parsed && parsed.items && parsed.items.length > 0) {
        const newMappedItems = parsed.items.map((item, index) => mapInitialItem(item, index));

        setItems(newMappedItems);
        if (parsed.supplier && parsed.supplier !== 'Fornecedor / NFC-e') setSupplier(parsed.supplier);
        if (parsed.cnpj) setCnpj(parsed.cnpj);
        if (parsed.date) setDate(parsed.date);
        // M5: re-colar o texto dentro da revisão descarta os dados da nota
        // anterior — a chave, o número, a série e o pagamento são da nova
        // leitura (ou vazios, se a nova leitura não trouxer).
        setAccessKey(parsed.accessKey || '');
        setNfcNumber(parsed.nfcNumber || '');
        setSeries(parsed.series || '');
        setPaymentMethod(parsed.paymentMethod || '');
        setPastedText('');
      } else {
        setOcrError('Não foi possível identificar produtos no texto colado. Tente enviar uma foto do cupom.');
      }
    } catch (err: any) {
      setOcrError('Erro ao processar texto: ' + (err.message || 'Tente novamente'));
    } finally {
      setIsProcessingOcr(false);
    }
  };

  const handleItemChange = (id: string, updates: Partial<InvoicePurchaseItem>) => {
    setItems((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;

        const updated = { ...item, ...updates };

        // If category changes, reset or re-evaluate link
        // M6: ao trocar a categoria, unidade e quantidade do pacote passam
        // a ser as do item vinculado (antes ficavam o padrão 'un'/'g' e a
        // quantidade antiga, dessincronizados do cadastro).
        if (updates.category && updates.category !== item.category) {
          if (updated.category === 'packaging') {
            const match = findBestMatch(updated.rawName, 'packaging', existingIngredients, existingPackaging);
            if (match) {
              const pkgObj = existingPackaging.find((p) => p.id === match.id);
              updated.linkType = 'existing';
              updated.existingTargetId = match.id;
              updated.targetName = match.name;
              updated.targetUnit = pkgObj?.unit || 'un';
              updated.packageAmount = pkgObj?.amount || updated.packageAmount;
            } else {
              updated.targetUnit = 'un';
              updated.linkType = 'new';
              updated.existingTargetId = undefined;
              // F3 parcial (rodada 2): sem vínculo na nova categoria, a
              // quantidade do pacote NÃO pode ficar a antiga (ex.: NATA
              // 300 g trocada para Embalagem virava "300 un a R$ 16,99").
              updated.packageAmount = defaultPackageAmountForCategory('packaging', updated);
            }
          } else if (updated.category === 'equipment') {
            // F8: idem — nome normalizado, não igualdade exata.
            const equipMatch = existingEquipment.find(
              (e) => normalizeEquipmentName(e.name) === normalizeEquipmentName(updated.rawName)
            );
            if (equipMatch) {
              updated.linkType = 'existing';
              updated.existingTargetId = equipMatch.id;
              updated.targetName = equipMatch.name;
              updated.targetUnit = 'un';
              updated.packageAmount = equipMatch.quantity || 1;
            } else {
              updated.targetUnit = 'un';
              updated.packageAmount = defaultPackageAmountForCategory('equipment', updated);
              updated.linkType = 'new';
              updated.existingTargetId = undefined;
            }
          } else if (updated.category === 'ingredient') {
            const match = findBestMatch(updated.rawName, 'ingredient', existingIngredients, existingPackaging);
            if (match) {
              const ingObj = existingIngredients.find((i) => i.id === match.id);
              updated.linkType = 'existing';
              updated.existingTargetId = match.id;
              updated.targetName = match.name;
              updated.targetUnit = ingObj?.unit || 'g';
              updated.packageAmount = ingObj?.packageAmount || updated.packageAmount;
            } else {
              updated.targetUnit = 'g';
              updated.linkType = 'new';
              updated.existingTargetId = undefined;
              // F3 parcial (rodada 2): idem — sem vínculo, resetar para o
              // padrão da nova categoria em vez de manter o antigo.
              updated.packageAmount = defaultPackageAmountForCategory('ingredient', updated);
            }
          }

          // O preço do cartão acompanha a categoria: equipamento grava o
          // TOTAL pago (item 2) — sem este reset, trocar para equipamento
          // manteria o preço unitário como "total", e trocar DE equipamento
          // levaria o total como preço de uma embalagem do ingrediente.
          const receiptTotal =
            updated.totalPrice > 0
              ? updated.totalPrice
              : updated.unitPrice * (updated.quantity || 1);
          if (updated.category === 'equipment') {
            updated.packagePrice = receiptTotal;
          } else if (updated.linkType === 'existing') {
            updated.packagePrice =
              updated.unitPrice > 0
                ? updated.unitPrice
                : updated.quantity > 0 && updated.totalPrice > 0
                ? updated.totalPrice / updated.quantity
                : updated.packagePrice;
          } else {
            updated.packagePrice = guessPackageSpecs(
              updated.rawName || '',
              updated.unit || 'UN',
              updated.quantity || 1,
              updated.unitPrice,
              updated.totalPrice || 0
            ).price;
          }
        }

        // If existingTargetId changes, update targetName and unit
        if (updates.existingTargetId) {
          if (updated.category === 'ingredient') {
            const found = existingIngredients.find((i) => i.id === updates.existingTargetId);
            if (found) {
              updated.targetName = found.name;
              updated.targetUnit = found.unit;
              if (!updates.packageAmount) {
                updated.packageAmount = found.packageAmount;
              }
            }
          } else if (updated.category === 'packaging') {
            const found = existingPackaging.find((p) => p.id === updates.existingTargetId);
            if (found) {
              updated.targetName = found.name;
              updated.targetUnit = found.unit;
              if (!updates.packageAmount) {
                updated.packageAmount = found.amount;
              }
            }
          } else if (updated.category === 'equipment') {
            const found = existingEquipment.find((e) => e.id === updates.existingTargetId);
            if (found) {
              updated.targetName = found.name;
              updated.targetUnit = 'un';
              if (!updates.packageAmount) {
                updated.packageAmount = found.quantity || 1;
              }
            }
          }
        }

        // F5: quantidade / preço unitário da linha fiscal editáveis — o
        // total da linha é qty × unit (ver applyFiscalLineEdits).
        Object.assign(updated, applyFiscalLineEdits(updated, updates));

        return updated;
      })
    );
  };

  const handleRemoveItem = (id: string) => {
    setItems((prev) => prev.filter((item) => item.id !== id));
  };

  const handleAddNewManualItem = () => {
    const newItem: InvoicePurchaseItem = {
      id: `manual-${Date.now()}`,
      rawName: 'Novo Item',
      quantity: 1,
      unit: 'UN',
      unitPrice: 0,
      totalPrice: 0,
      category: 'ingredient',
      linkType: 'new',
      targetName: 'Novo Ingrediente',
      packageAmount: 1000,
      targetUnit: 'g',
      packagePrice: 0
    };
    setItems((prev) => [...prev, newItem]);
  };

  const calculateTotalReceipt = items
    .filter((i) => i.category !== 'ignore')
    .reduce((sum, item) => sum + (item.totalPrice > 0 ? item.totalPrice : item.packagePrice), 0);

  // A4 (contrato C↔D): o total da SEFAZ chega em initialReceipt.totalAmount
  // (o pacote D preserva parsed.totalAmount); exibir para comparação quando
  // difere da soma dos itens. O total SALVO continua sendo a soma dos itens.
  const sefazTotal = Number(initialReceipt.totalAmount) || 0;
  const showSefazTotal = sefazTotal > 0 && Math.abs(sefazTotal - calculateTotalReceipt) > 0.005;

  const newIngredientsCount = items.filter((i) => i.category === 'ingredient' && i.linkType === 'new').length;
  const linkedIngredientsCount = items.filter((i) => i.category === 'ingredient' && i.linkType === 'existing').length;
  const newPackagingCount = items.filter((i) => i.category === 'packaging' && i.linkType === 'new').length;
  const linkedPackagingCount = items.filter((i) => i.category === 'packaging' && i.linkType === 'existing').length;
  const newEquipmentCount = items.filter((i) => i.category === 'equipment' && i.linkType === 'new').length;
  const linkedEquipmentCount = items.filter((i) => i.category === 'equipment' && i.linkType === 'existing').length;

  const handleConfirmAll = () => {
    setConfirmError('');
    const validItems = items.filter((i) => i.category !== 'ignore');

    if (validItems.length === 0) {
      setConfirmError('Nenhum item válido para importar.');
      return;
    }

    // M7: "Vincular" sem produto escolhido não pode confirmar — a escolha
    // do produto existente é explícita (o select de Ação não pré-escolhe
    // mais o primeiro da lista). Sem isso, o item cairia no ramo de "novo"
    // e duplicaria o cadastro silenciosamente.
    const unlinkedItem = validItems.find(
      (i) => i.linkType === 'existing' && !i.existingTargetId
    );
    if (unlinkedItem) {
      setConfirmError(
        `Escolha o produto existente para vincular em "${unlinkedItem.targetName || unlinkedItem.rawName}" (campo "Vincular Existente") ou mude a ação para "Novo".`
      );
      return;
    }

    // Rodada 2 (baixo) + rodada 3 (F6): item novo (incl. manual) e item
    // manual vinculado não podem ser salvos com preço R$ 0,00 — sem preço
    // não há como precificar o cadastro. A usuária preenche no cartão
    // ("Preço por embalagem") e confirma de novo. Equipamento aceita R$ 0
    // (brinde, L28).
    const zeroPriceItem = findNewItemWithoutPrice(validItems);
    if (zeroPriceItem) {
      setConfirmError(
        `Informe o preço de "${zeroPriceItem.targetName || zeroPriceItem.rawName}" no cartão do item (campo "Preço por embalagem") antes de confirmar — itens novos ou adicionados manualmente não podem ser salvos com preço R$ 0,00.`
      );
      return;
    }

    const newIngredients: Ingredient[] = [];
    const updatedIngredients: Ingredient[] = [];
    const newPackaging: Packaging[] = [];
    const updatedPackaging: Packaging[] = [];
    const newEquipment: Equipment[] = [];
    const updatedEquipment: Equipment[] = [];

    // Clone current lists
    const currentIngredientsMap = new Map<string, Ingredient>(existingIngredients.map((i) => [i.id, { ...i }]));
    const currentPackagingMap = new Map<string, Packaging>(existingPackaging.map((p) => [p.id, { ...p }]));
    const currentEquipmentMap = new Map<string, Equipment>(existingEquipment.map((e) => [e.id, { ...e }]));

    validItems.forEach((item) => {
      // C1: preço do catálogo = preço de UMA embalagem (ver
      // resolveCatalogPackagePrice). O total do cupom nunca pode ser usado
      // como preço unitário — com quantidade > 1 ele inflaria o preço
      // cadastrado.
      const packagePrice = resolveCatalogPackagePrice(item);
      const packageAmount = item.packageAmount > 0 ? item.packageAmount : 1;

      if (item.category === 'ingredient') {
        if (item.linkType === 'existing' && item.existingTargetId && currentIngredientsMap.has(item.existingTargetId)) {
          const ing = currentIngredientsMap.get(item.existingTargetId)!;
          const newPurchase = {
            id: `purch-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
            date: date,
            supplier: supplier || ing.supplier || '',
            packagePrice: packagePrice,
            packageAmount: packageAmount,
            unit: (item.targetUnit as Unit) || ing.unit
          };
          const updatedHistory = [...(ing.history || []), newPurchase];
          const sortedHistory = updatedHistory.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
          const latestPurchase = sortedHistory[0];

          const updatedIng: Ingredient = {
            ...ing,
            supplier: latestPurchase.supplier,
            packagePrice: latestPurchase.packagePrice,
            packageAmount: latestPurchase.packageAmount,
            unit: latestPurchase.unit,
            purchaseDate: latestPurchase.date,
            history: sortedHistory
          };
          currentIngredientsMap.set(item.existingTargetId, updatedIng);
          updatedIngredients.push(updatedIng);
        } else {
          // New Ingredient
          const newId = `ing-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
          const initialPurchase = {
            id: `purch-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
            date: date,
            supplier: supplier,
            packagePrice: packagePrice,
            packageAmount: packageAmount,
            unit: (item.targetUnit as Unit) || 'g'
          };
          const createdIng: Ingredient = {
            id: newId,
            name: item.targetName || item.rawName,
            supplier: supplier,
            packagePrice: packagePrice,
            packageAmount: packageAmount,
            unit: (item.targetUnit as Unit) || 'g',
            purchaseDate: date,
            history: [initialPurchase]
          };
          currentIngredientsMap.set(newId, createdIng);
          newIngredients.push(createdIng);
        }
      } else if (item.category === 'packaging') {
        if (item.linkType === 'existing' && item.existingTargetId && currentPackagingMap.has(item.existingTargetId)) {
          const pkg = currentPackagingMap.get(item.existingTargetId)!;
          const updatedPkg: Packaging = {
            ...pkg,
            price: packagePrice,
            amount: packageAmount,
            unit: (item.targetUnit as PackagingUnit) || pkg.unit
          };
          currentPackagingMap.set(item.existingTargetId, updatedPkg);
          updatedPackaging.push(updatedPkg);
        } else {
          // New Packaging
          const newId = `pkg-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
          const createdPkg: Packaging = {
            id: newId,
            name: item.targetName || item.rawName,
            price: packagePrice,
            amount: packageAmount,
            unit: (item.targetUnit as PackagingUnit) || 'un'
          };
          currentPackagingMap.set(newId, createdPkg);
          newPackaging.push(createdPkg);
        }
      } else if (item.category === 'equipment') {
        // Equipment.price é o valor TOTAL pago, não o unitário (rodada 2,
        // N1 — ver resolveEquipmentImport): item novo grava o total da
        // compra; item vinculado SOMA a quantidade comprada ao estoque e
        // SOMA o total pago ao valor.
        const equipImport = resolveEquipmentImport(
          item,
          item.linkType === 'existing' && item.existingTargetId
            ? currentEquipmentMap.get(item.existingTargetId)
            : undefined
        );
        if (item.linkType === 'existing' && item.existingTargetId && currentEquipmentMap.has(item.existingTargetId)) {
          const equip = currentEquipmentMap.get(item.existingTargetId)!;
          const updatedEquip: Equipment = {
            ...equip,
            price: equipImport.price,
            quantity: equipImport.quantity,
            supplier: supplier || equip.supplier,
            purchaseDate: date || equip.purchaseDate
          };
          currentEquipmentMap.set(item.existingTargetId, updatedEquip);
          updatedEquipment.push(updatedEquip);
        } else {
          // New Equipment
          const newId = `equip-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
          const createdEquip: Equipment = {
            id: newId,
            name: item.targetName || item.rawName,
            price: equipImport.price,
            quantity: equipImport.quantity,
            supplier: supplier,
            purchaseDate: date
          };
          currentEquipmentMap.set(newId, createdEquip);
          newEquipment.push(createdEquip);
        }
      }
    });

    const finalReceipt: InvoiceReceipt = {
      id: initialReceipt.id || `receipt-${Date.now()}`,
      supplier: supplier || 'Supermercado',
      date: date,
      cnpj: cnpj || '',
      accessKey: accessKey || '',
      nfcNumber: nfcNumber || '',
      series: series || '',
      totalAmount: calculateTotalReceipt,
      paymentMethod: paymentMethod || 'Não informado',
      items: validItems.map((it) => ({
        id: it.id,
        rawName: it.rawName || '',
        code: it.code || '',
        quantity: Number(it.quantity) || 1,
        unit: it.unit || 'UN',
        unitPrice: Number(it.unitPrice) || 0,
        totalPrice: Number(it.totalPrice) || 0,
        category: it.category || 'ingredient',
        linkType: it.linkType || 'new',
        existingTargetId: it.existingTargetId || '',
        targetName: it.targetName || it.rawName || '',
        packageAmount: Number(it.packageAmount) || 1,
        targetUnit: it.targetUnit || 'g',
        packagePrice: Number(it.packagePrice) || 0
      })),
      notes: notes || '',
      createdAt: new Date().toISOString()
    };

    onConfirm(finalReceipt, newIngredients, updatedIngredients, newPackaging, updatedPackaging, newEquipment, updatedEquipment);
  };

  return createPortal(
    <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/90 backdrop-blur-md p-0 sm:p-4 overflow-hidden animate-fade-in">
      <div className="bg-[#FAF3F5] dark:bg-gray-900 rounded-none sm:rounded-2xl shadow-2xl border-0 sm:border border-rose-200/80 dark:border-gray-700 w-full h-full sm:h-[95vh] sm:max-h-[920px] sm:max-w-4xl flex flex-col overflow-hidden">
        
        {/* =========================================================================
            HEADER (Compatível com Dynamic Island / iPhone Safe Area)
           ========================================================================= */}
        <div 
          style={{ paddingTop: 'max(env(safe-area-inset-top, 0px), 0.625rem)' }}
          className="bg-white dark:bg-gray-800 border-b border-rose-100 dark:border-gray-700 px-3.5 pb-2.5 sm:py-3 sm:px-4 flex items-center justify-between gap-2 flex-shrink-0 shadow-xs"
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="px-2 py-0.5 text-[10px] font-extrabold uppercase rounded bg-brand-primary text-white tracking-wider shadow-2xs">
                Conferência Fiscal
              </span>
              <h2 className="font-display text-xs sm:text-sm font-bold text-brand-text dark:text-rose-100 truncate">
                Revisar Itens do Cupom
              </h2>
            </div>
            {accessKey ? (
              <p className="text-[10px] text-brand-light-text dark:text-gray-400 font-mono truncate mt-0.5">
                NFC-e: {accessKey}
              </p>
            ) : (
              <p className="text-[10px] text-gray-400 dark:text-gray-500 italic mt-0.5">
                Cupom sem chave digital
              </p>
            )}
          </div>

          <button
            type="button"
            onClick={onClose}
            className="min-h-11 min-w-11 p-2 text-brand-light-text hover:text-brand-text dark:hover:text-rose-100 rounded-lg hover:bg-rose-50 dark:hover:bg-gray-700 transition flex-shrink-0 flex items-center justify-center"
            title="Fechar"
          >
            <XMarkIcon className="w-5 h-5" />
          </button>
        </div>

        {/* =========================================================================
            SCROLLABLE CONTENT (Metadados + Cards dos Itens + Botão Adicionar Item)
           ========================================================================= */}
        <div className="flex-1 min-h-0 overflow-y-auto p-2.5 sm:p-3.5 space-y-3 bg-rose-50/50 dark:bg-gray-900/90">

          {/* R6/B1: aviso do parser (ex.: chave com DV inválido, dois cupons
              no texto) — exibido na revisão mesmo quando há itens. Com 0
              itens o aviso aparece no banner abaixo, para não duplicar. */}
          {initialReceipt.warning && items.length > 0 && (
            <div
              role="alert"
              className="p-3 bg-amber-50 dark:bg-amber-950/40 border-2 border-amber-400 dark:border-amber-600 rounded-xl text-xs text-amber-800 dark:text-amber-300 font-medium"
            >
              ⚠️ {initialReceipt.warning}
            </div>
          )}

          {/* Top Metadata Fields (Fornecedor, Data, CNPJ, Total) */}
          <div className="bg-white dark:bg-gray-800 border border-rose-100 dark:border-gray-700 rounded-xl p-2.5 grid grid-cols-2 sm:grid-cols-4 gap-2 shadow-xs">
            {/* Fornecedor */}
            <div className="bg-rose-50/40 dark:bg-gray-750 border border-rose-100/80 dark:border-gray-600 rounded-lg px-2 py-1 flex flex-col justify-center">
              <span className="block text-[9px] uppercase font-bold text-brand-light-text dark:text-gray-400 leading-tight">
                Fornecedor
              </span>
              <input
                type="text"
                value={supplier}
                onChange={(e) => setSupplier(e.target.value)}
                className="bg-transparent text-base font-semibold text-brand-text dark:text-gray-100 outline-none w-full truncate min-h-11 placeholder:text-gray-400"
                placeholder="Supermercado..."
              />
            </div>

            {/* Data da Compra */}
            <div className="bg-rose-50/40 dark:bg-gray-750 border border-rose-100/80 dark:border-gray-600 rounded-lg px-2 py-1 flex flex-col justify-center">
              <span className="block text-[9px] uppercase font-bold text-brand-light-text dark:text-gray-400 leading-tight">
                Data Compra
              </span>
              <input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="bg-transparent text-base font-semibold text-brand-text dark:text-gray-100 outline-none w-full min-h-11"
              />
            </div>

            {/* CNPJ */}
            <div className="bg-rose-50/40 dark:bg-gray-750 border border-rose-100/80 dark:border-gray-600 rounded-lg px-2 py-1 flex flex-col justify-center">
              <span className="block text-[9px] uppercase font-bold text-brand-light-text dark:text-gray-400 leading-tight">
                CNPJ (Opcional)
              </span>
              <input
                type="text"
                value={cnpj}
                onChange={(e) => setCnpj(e.target.value)}
                className="bg-transparent text-base font-mono font-medium text-brand-text dark:text-gray-100 outline-none w-full truncate min-h-11 placeholder:text-gray-400"
                placeholder="00.000.000/0000-00"
              />
            </div>

            {/* Total do Cupom */}
            <div className="bg-rose-100/60 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 rounded-lg px-2 py-1 flex flex-col justify-center">
              <span className="block text-[9px] uppercase font-bold text-brand-primary dark:text-rose-300 leading-tight">
                Total do Cupom
              </span>
              <span className="text-base font-bold text-brand-primary dark:text-rose-300 truncate min-h-11 flex items-center">
                {formatCurrency(calculateTotalReceipt)}
              </span>
            </div>
          </div>

          {/* F11: chave de acesso, número, série e pagamento editáveis. Com
              44 dígitos e DV válido, número/série/CNPJ são derivados da
              própria chave; DV inválido só avisa, sem bloquear. */}
          <div className="bg-white dark:bg-gray-800 border border-rose-100 dark:border-gray-700 rounded-xl p-2.5 grid grid-cols-2 sm:grid-cols-5 gap-2 shadow-xs">
            {/* Chave de Acesso */}
            <div className="col-span-2 bg-rose-50/40 dark:bg-gray-750 border border-rose-100/80 dark:border-gray-600 rounded-lg px-2 py-1 flex flex-col justify-center">
              <span className="block text-[9px] uppercase font-bold text-brand-light-text dark:text-gray-400 leading-tight">
                Chave de Acesso
              </span>
              <input
                type="text"
                inputMode="numeric"
                value={accessKey}
                onChange={(e) => handleAccessKeyChange(e.target.value)}
                className="bg-transparent text-base font-mono font-medium text-brand-text dark:text-gray-100 outline-none w-full truncate min-h-11 placeholder:text-gray-400"
                placeholder="44 dígitos da chave..."
              />
              {accessKeyDvInvalid && (
                <span className="text-[11px] font-semibold text-amber-700 dark:text-amber-300 leading-tight pb-1">
                  ⚠️ Dígito verificador inválido — confira a chave no cupom. A confirmação não é bloqueada.
                </span>
              )}
            </div>

            {/* Número da NFC-e */}
            <div className="bg-rose-50/40 dark:bg-gray-750 border border-rose-100/80 dark:border-gray-600 rounded-lg px-2 py-1 flex flex-col justify-center">
              <span className="block text-[9px] uppercase font-bold text-brand-light-text dark:text-gray-400 leading-tight">
                Nº NFC-e
              </span>
              <input
                type="text"
                inputMode="numeric"
                value={nfcNumber}
                onChange={(e) => setNfcNumber(e.target.value)}
                className="bg-transparent text-base font-mono font-medium text-brand-text dark:text-gray-100 outline-none w-full truncate min-h-11 placeholder:text-gray-400"
                placeholder="Nº"
              />
            </div>

            {/* Série */}
            <div className="bg-rose-50/40 dark:bg-gray-750 border border-rose-100/80 dark:border-gray-600 rounded-lg px-2 py-1 flex flex-col justify-center">
              <span className="block text-[9px] uppercase font-bold text-brand-light-text dark:text-gray-400 leading-tight">
                Série
              </span>
              <input
                type="text"
                inputMode="numeric"
                value={series}
                onChange={(e) => setSeries(e.target.value)}
                className="bg-transparent text-base font-mono font-medium text-brand-text dark:text-gray-100 outline-none w-full truncate min-h-11 placeholder:text-gray-400"
                placeholder="Série"
              />
            </div>

            {/* Pagamento */}
            <div className="bg-rose-50/40 dark:bg-gray-750 border border-rose-100/80 dark:border-gray-600 rounded-lg px-2 py-1 flex flex-col justify-center">
              <span className="block text-[9px] uppercase font-bold text-brand-light-text dark:text-gray-400 leading-tight">
                Pagamento
              </span>
              <input
                type="text"
                value={paymentMethod}
                onChange={(e) => setPaymentMethod(e.target.value)}
                className="bg-transparent text-base font-semibold text-brand-text dark:text-gray-100 outline-none w-full truncate min-h-11 placeholder:text-gray-400"
                placeholder="Ex.: PIX, Cartão..."
              />
            </div>
          </div>

          {/* A4: total da SEFAZ para comparação — só quando difere da soma
              dos itens. O total salvo continua sendo a soma dos itens. */}
          {showSefazTotal && (
            <div className="px-3 py-2 bg-white dark:bg-gray-800 border border-rose-100 dark:border-gray-700 rounded-xl text-xs text-brand-text dark:text-gray-200 shadow-xs">
              Total na SEFAZ: <strong className="text-brand-primary dark:text-rose-300">{formatCurrency(sefazTotal)}</strong>
              {' '}(soma dos itens: {formatCurrency(calculateTotalReceipt)})
            </div>
          )}

          {/* H2: aviso de possível duplicata — ANTES da confirmação. Não
              bloqueia aqui (o bloqueio final é no handleConfirmReview do
              PurchasesManager); só pede conferência para não importar o mesmo
              cupom duas vezes. */}
          {duplicateReceipt && (
            <div
              role="alert"
              className="p-3 bg-amber-50 dark:bg-amber-950/40 border-2 border-amber-400 dark:border-amber-600 rounded-xl my-2"
            >
              <h4 className="text-xs font-bold text-amber-900 dark:text-amber-200">
                ⚠️ Este cupom pode já estar importado
              </h4>
              <p className="text-[11px] text-amber-800 dark:text-amber-300 mt-1 leading-relaxed">
                Já existe um cupom salvo com{' '}
                {duplicateIsSameKey
                  ? 'a mesma chave de acesso'
                  : 'o mesmo fornecedor, data e total'}
                . Confira antes de confirmar para não duplicar a compra.
              </p>
              <p className="text-[11px] font-semibold text-amber-900 dark:text-amber-100 mt-1">
                Cupom já salvo: {duplicateReceipt.supplier} ·{' '}
                {duplicateReceipt.date
                  ? duplicateReceipt.date.split('-').reverse().join('/')
                  : 'sem data'}{' '}
                · {formatCurrency(duplicateReceipt.totalAmount)}
                {duplicateReceipt.nfcNumber ? ` · NFC-e ${duplicateReceipt.nfcNumber}` : ''}
                {!duplicateReceipt.nfcNumber && duplicateReceipt.accessKey
                  ? ` · chave ...${duplicateReceipt.accessKey.slice(-4)}`
                  : ''}
              </p>
            </div>
          )}

          {/* Hidden File Input for Receipt Photo */}
          <input
            type="file"
            ref={fileInputRef}
            accept="image/*"
            className="hidden"
            onChange={handleImageFileSelected}
          />

          {/* Processing Banner */}
          {isProcessingOcr && (
            <div className="flex items-center justify-center gap-3 py-6 px-4 bg-brand-primary/10 border border-brand-primary/30 rounded-xl my-2 text-brand-primary animate-pulse">
              <div className="w-5 h-5 border-2 border-brand-primary border-t-transparent rounded-full animate-spin" />
              <span className="text-xs font-bold">Processando foto do cupom com Inteligência Artificial...</span>
            </div>
          )}

          {ocrError && (
            <div className="p-3 bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 rounded-xl text-xs text-red-600 dark:text-red-300 font-medium my-2">
              {ocrError}
            </div>
          )}

          {/* SEFAZ CAPTCHA / Zero items helpful guidance banner */}
          {items.length === 0 && !isProcessingOcr && (
            <div className="p-4 bg-amber-50/90 dark:bg-amber-950/40 border-2 border-dashed border-amber-300 dark:border-amber-700/80 rounded-2xl my-3 text-left">
              <div className="flex items-start gap-3">
                <div className="p-2 bg-amber-100 dark:bg-amber-900/60 rounded-xl text-amber-700 dark:text-amber-300 shrink-0">
                  <CameraIcon className="w-5 h-5" />
                </div>
                <div>
                  <h4 className="text-xs font-bold text-amber-900 dark:text-amber-200">
                    Nenhum produto importado automaticamente da SEFAZ
                  </h4>
                  <p className="text-[11px] text-amber-800/90 dark:text-amber-300/90 mt-1 leading-relaxed">
                    {initialReceipt.warning
                      ? initialReceipt.warning
                      : initialReceipt.isCaptchaRequired
                      ? 'A SEFAZ do estado (como a de SP) exige verificação de CAPTCHA no site para liberar os itens quando pesquisado apenas pela chave digitada.'
                      : 'A consulta à SEFAZ não retornou os itens — o site pode ter bloqueado a consulta automática. Confira os dados do cupom e carregue os produtos por foto, texto ou digitação.'}
                  </p>
                  <p className="text-[11px] font-semibold text-amber-900 dark:text-amber-100 mt-1">
                    Como você deseja carregar os produtos deste cupom?
                  </p>

                  <div className="flex flex-wrap gap-2 mt-3">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="min-h-11 px-3.5 bg-brand-primary hover:bg-rose-600 text-white text-sm font-bold rounded-xl shadow-xs transition flex items-center gap-1.5 cursor-pointer"
                    >
                      <CameraIcon className="w-4 h-4" />
                      📸 Ler Foto / Print do Cupom (IA)
                    </button>

                    <button
                      type="button"
                      onClick={() => setShowPasteModal(true)}
                      className="min-h-11 px-3.5 bg-amber-600 hover:bg-amber-700 text-white text-sm font-bold rounded-xl shadow-xs transition flex items-center gap-1.5 cursor-pointer"
                    >
                      <ArrowUpTrayIcon className="w-4 h-4" />
                      📋 Colar Texto da SEFAZ
                    </button>

                    <button
                      type="button"
                      onClick={handleAddNewManualItem}
                      className="min-h-11 px-3.5 bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-800 dark:text-gray-200 text-sm font-bold rounded-xl shadow-xs transition flex items-center gap-1.5"
                    >
                      + Digitar Manualmente
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Modal for pasting text copied from SEFAZ */}
          {showPasteModal && (
            <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
              <div className="bg-white dark:bg-gray-800 rounded-2xl max-w-md w-full p-5 shadow-2xl border border-gray-200 dark:border-gray-700 space-y-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-gray-900 dark:text-gray-100 flex items-center gap-2">
                    <span>📋</span> Colar Texto da SEFAZ
                  </h3>
                  <button
                    type="button"
                    onClick={() => setShowPasteModal(false)}
                    className="min-h-11 min-w-11 p-2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 rounded-lg flex items-center justify-center"
                  >
                    <XMarkIcon className="w-5 h-5" />
                  </button>
                </div>
                <p className="text-xs text-gray-600 dark:text-gray-300">
                  Abra a consulta da SEFAZ no seu navegador, selecione todo o texto da nota (Ctrl+A), copie (Ctrl+C) e cole abaixo:
                </p>
                <textarea
                  rows={6}
                  value={pastedText}
                  onChange={(e) => setPastedText(e.target.value)}
                  placeholder="Cole aqui o texto copiado da página da SEFAZ..."
                  className="w-full p-3 text-base bg-gray-50 dark:bg-gray-900 border border-gray-300 dark:border-gray-700 rounded-xl focus:ring-2 focus:ring-brand-primary outline-none font-mono text-gray-800 dark:text-gray-200"
                />
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setShowPasteModal(false)}
                    className="px-3 min-h-11 text-sm font-semibold text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-xl"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    onClick={handleProcessPastedText}
                    className="px-4 min-h-11 text-sm font-bold bg-brand-primary hover:bg-rose-600 text-white rounded-xl shadow-xs"
                  >
                    Extrair Produtos do Texto
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Product Cards com Alto Contraste, Cores do Sistema e Linha Fiscal Detalhada */}
          {items.map((item, idx) => {
            const isIgnore = item.category === 'ignore';
            const isIngredient = item.category === 'ingredient';
            const isEquipment = item.category === 'equipment';
            const searchVal = (searchFilter[item.id] || '').toLowerCase().trim();

            const filteredIngredients = existingIngredients.filter((ing) =>
              !searchVal || ing.name.toLowerCase().includes(searchVal)
            );
            const filteredPackaging = existingPackaging.filter((pkg) =>
              !searchVal || pkg.name.toLowerCase().includes(searchVal)
            );
            const filteredEquipment = existingEquipment.filter((equip) =>
              !searchVal || equip.name.toLowerCase().includes(searchVal)
            );

            return (
              <div
                key={item.id}
                className={`rounded-xl border shadow-xs transition-all ${
                  isIgnore
                    ? 'bg-gray-50/70 dark:bg-gray-900/60 border-gray-200 dark:border-gray-800 opacity-60'
                    : item.linkType === 'existing'
                    ? 'bg-white dark:bg-gray-800 border-blue-200 dark:border-blue-800 ring-1 ring-blue-200/60'
                    : 'bg-white dark:bg-gray-800 border-rose-100 dark:border-gray-700'
                }`}
              >
                {/* Linha 1: Número, Nome Completo do Item no Cupom e Lixeira */}
                <div className="bg-rose-50/70 dark:bg-gray-750/80 px-3 py-2 border-b border-rose-100 dark:border-gray-700 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <span className="w-5 h-5 rounded-full bg-brand-primary text-white text-[10px] font-bold flex items-center justify-center flex-shrink-0 shadow-2xs">
                      {idx + 1}
                    </span>
                    <span className="font-bold text-xs sm:text-sm text-brand-text dark:text-white truncate" title={item.rawName}>
                      {item.rawName || 'Item sem nome'}
                    </span>
                    {item.code && (
                      <span className="text-[9px] text-brand-light-text dark:text-gray-400 font-mono bg-rose-100/60 dark:bg-gray-700 px-1.5 py-0.5 rounded hidden sm:inline flex-shrink-0">
                        #{item.code}
                      </span>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => handleRemoveItem(item.id)}
                    className="min-h-11 min-w-11 p-2 text-gray-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-md transition flex-shrink-0 flex items-center justify-center"
                    title="Excluir item deste cupom"
                  >
                    <TrashIcon className="w-4 h-4" />
                  </button>
                </div>

                {/* Linha 2: Especificações Fiscais do Cupom (Qtde, UN, Vl. Unitário, Vl. Total) — F5: quantidade e preço unitário são editáveis; o total da linha é qty × unit. */}
                <div className="px-3 py-1.5 bg-rose-50/30 dark:bg-gray-800/80 border-b border-rose-100/70 dark:border-gray-700/70 flex flex-wrap items-center justify-between gap-1.5 sm:gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5 sm:gap-2.5 text-brand-light-text dark:text-gray-300">
                    <label className="inline-flex items-center gap-1 bg-white dark:bg-gray-700 px-2 py-0.5 rounded-md border border-rose-100 dark:border-gray-600 font-medium text-[11px] shadow-2xs">
                      <span className="text-brand-light-text dark:text-gray-400 text-[10px]">Qtde:</span>
                      <input
                        type="number"
                        step="any"
                        min="0"
                        value={item.quantity}
                        onChange={(e) => handleItemChange(item.id, { quantity: safeParseFloat(e.target.value) })}
                        className="w-16 min-h-11 px-1 text-base text-center font-bold text-brand-text dark:text-white bg-transparent outline-none"
                        aria-label="Quantidade fiscal"
                      />
                    </label>
                    <span className="inline-flex items-center gap-1 bg-white dark:bg-gray-700 px-2 py-0.5 rounded-md border border-rose-100 dark:border-gray-600 font-medium text-[11px] shadow-2xs min-h-11">
                      <span className="text-brand-light-text dark:text-gray-400 text-[10px]">UN:</span>
                      <strong className="text-brand-text dark:text-white font-bold">{item.unit || 'UN'}</strong>
                    </span>
                    <label className="inline-flex items-center gap-1 bg-white dark:bg-gray-700 px-2 py-0.5 rounded-md border border-rose-100 dark:border-gray-600 font-medium text-[11px] shadow-2xs">
                      <span className="text-brand-light-text dark:text-gray-400 text-[10px]">Vl. Unit.:</span>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={item.unitPrice}
                        onChange={(e) => handleItemChange(item.id, { unitPrice: safeParseFloat(e.target.value) })}
                        className="w-24 min-h-11 px-1 text-base text-right font-bold text-brand-text dark:text-white bg-transparent outline-none"
                        aria-label="Valor unitário fiscal"
                      />
                    </label>
                  </div>

                  <div className="inline-flex items-center gap-1.5 bg-rose-100/70 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-brand-primary dark:text-rose-300 px-2.5 py-0.5 rounded-md font-medium text-xs shadow-2xs min-h-11">
                    <span className="text-[10px] font-semibold text-rose-700/80 dark:text-rose-300">Vl. Total:</span>
                    <strong className="font-bold">{formatCurrency(item.totalPrice)}</strong>
                  </div>
                </div>

                {/* Linha 3: Form fields com DESTINO e AÇÃO LADO A LADO no mobile e desktop */}
                <div className="p-2.5 sm:p-3 grid grid-cols-12 gap-2 sm:gap-2.5 items-end">
                  
                  {/* Destino (col-span-6 no mobile, col-span-3 no desktop) */}
                  <div className={isIgnore ? 'col-span-12' : 'col-span-6 sm:col-span-3'}>
                    <label className="block text-[10px] font-bold uppercase text-brand-light-text dark:text-gray-400 tracking-wider mb-1">
                      Destino
                    </label>
                    <select
                      value={item.category}
                      onChange={(e) => handleItemChange(item.id, { category: e.target.value as any })}
                      className="w-full min-h-11 px-2 text-base bg-rose-50/40 dark:bg-gray-700 border border-rose-200 dark:border-gray-600 rounded-lg font-medium text-brand-text dark:text-gray-100 focus:bg-white focus:border-brand-primary focus:ring-1 focus:ring-brand-primary outline-none transition"
                    >
                      <option value="ingredient">🥣 Ingrediente</option>
                      <option value="packaging">📦 Embalagem</option>
                      <option value="equipment">🍳 Equipamento</option>
                      <option value="ignore">❌ Ignorar</option>
                    </select>
                  </div>

                  {!isIgnore && (
                    <>
                      {/* Ação (col-span-6 no mobile, col-span-2 no desktop) - LADO A LADO COM DESTINO */}
                      <div className="col-span-6 sm:col-span-2">
                        <label className="block text-[10px] font-bold uppercase text-brand-light-text dark:text-gray-400 tracking-wider mb-1">
                          Ação
                        </label>
                        <select
                          value={item.linkType}
                          onChange={(e) => {
                            const newLinkType = e.target.value as 'new' | 'existing';
                            // M7: "Vincular" NÃO pré-escolhe o primeiro item
                            // da lista — a escolha do produto existente é
                            // explícita, no campo "Vincular Existente". Sem
                            // escolha, a confirmação é bloqueada (ver
                            // handleConfirmAll).
                            handleItemChange(item.id, {
                              linkType: newLinkType,
                              existingTargetId: undefined,
                              targetName: newLinkType === 'existing' ? item.rawName : item.targetName
                            });
                          }}
                          className={`w-full min-h-11 px-2 text-base rounded-lg font-medium outline-none border transition ${
                            item.linkType === 'existing'
                              ? 'bg-blue-50 dark:bg-blue-900/30 border-blue-300 dark:border-blue-600 text-blue-900 dark:text-blue-200'
                              : 'bg-rose-50/40 dark:bg-gray-700 border-rose-200 dark:border-gray-600 text-brand-text dark:text-gray-100 focus:bg-white focus:border-brand-primary'
                          }`}
                        >
                          <option value="new">✨ Novo</option>
                          <option value="existing">🔗 Vincular</option>
                        </select>
                      </div>

                      {/* Nome no Sistema ou Seleção com Pesquisa (col-span-12 no mobile, col-span-4 no desktop) */}
                      <div className="col-span-12 sm:col-span-4">
                        <div className="text-[10px] font-bold uppercase text-brand-light-text dark:text-gray-400 tracking-wider mb-1 flex items-center justify-between">
                          <span>{item.linkType === 'new' ? 'Nome no Sistema' : 'Vincular Existente'}</span>
                          {item.linkType === 'existing' && item.existingTargetId && (
                            <span className="text-[9px] text-blue-600 dark:text-blue-400 font-bold flex items-center gap-0.5">
                              <LinkIcon className="w-2.5 h-2.5" /> Vinculado
                            </span>
                          )}
                        </div>

                        {item.linkType === 'new' ? (
                          <input
                            type="text"
                            value={item.targetName}
                            onChange={(e) => handleItemChange(item.id, { targetName: e.target.value })}
                            className="w-full min-h-11 px-2.5 text-base bg-rose-50/40 dark:bg-gray-700 border border-rose-200 dark:border-gray-600 rounded-lg font-medium text-brand-text dark:text-gray-100 focus:bg-white focus:border-brand-primary focus:ring-1 focus:ring-brand-primary outline-none transition placeholder:text-gray-400"
                            placeholder="Nome para cadastrar..."
                          />
                        ) : (
                          <LinkItemCombobox
                            item={item}
                            existingIngredients={existingIngredients}
                            existingPackaging={existingPackaging}
                            existingEquipment={existingEquipment}
                            onSelect={(targetId, name, unit, packageAmount) => {
                              handleItemChange(item.id, {
                                existingTargetId: targetId,
                                targetName: name,
                                targetUnit: (unit as any) || item.targetUnit,
                                packageAmount: packageAmount || item.packageAmount
                              });
                            }}
                          />
                        )}
                      </div>

                      {/* Qtd. Embalagem & Unidade (col-span-12 no mobile, col-span-3 no desktop) */}
                      <div className="col-span-12 sm:col-span-3">
                        <label className="block text-[10px] font-bold uppercase text-brand-light-text dark:text-gray-400 tracking-wider mb-1">
                          {isEquipment
                            ? item.linkType === 'existing'
                              ? 'Quantidade comprada'
                              : 'Quantidade'
                            : 'Qtd. Emb. & Unid.'}
                        </label>
                        <div className={isEquipment ? 'w-full' : 'grid grid-cols-2 gap-1.5'}>
                          <input
                            type="number"
                            step="any"
                            // F7: equipamento VINCULADO — o campo edita a
                            // quantidade da COMPRA (item.quantity, inicial =
                            // Qtde. fiscal), não o estoque (packageAmount).
                            // Equipamento NOVO continua editando packageAmount.
                            value={isEquipment && item.linkType === 'existing' ? item.quantity : item.packageAmount}
                            onChange={(e) => {
                              const v = safeParseFloat(e.target.value);
                              if (isEquipment && item.linkType === 'existing') {
                                handleItemChange(item.id, { quantity: v });
                              } else {
                                handleItemChange(item.id, { packageAmount: v });
                              }
                            }}
                            className="w-full min-h-11 px-2 text-base text-center bg-rose-50/40 dark:bg-gray-700 border border-rose-200 dark:border-gray-600 rounded-lg font-semibold text-brand-text dark:text-gray-100 focus:bg-white focus:border-brand-primary focus:ring-1 focus:ring-brand-primary outline-none transition"
                            placeholder="Qtd"
                          />
                          {!isEquipment && (
                            <select
                              value={item.targetUnit}
                              onChange={(e) => handleItemChange(item.id, { targetUnit: e.target.value as any })}
                              className="w-full min-h-11 px-2 text-base bg-rose-50/40 dark:bg-gray-700 border border-rose-200 dark:border-gray-600 rounded-lg font-semibold text-brand-text dark:text-gray-100 focus:bg-white focus:border-brand-primary focus:ring-1 focus:ring-brand-primary outline-none transition"
                            >
                              {isIngredient ? (
                                <>
                                  <option value="g">g</option>
                                  <option value="kg">kg</option>
                                  <option value="ml">ml</option>
                                  <option value="l">l</option>
                                  <option value="un">un</option>
                                </>
                              ) : (
                                <>
                                  <option value="un">un</option>
                                  <option value="pacote">pct</option>
                                  <option value="rolo">rolo</option>
                                  <option value="m">m</option>
                                </>
                              )}
                            </select>
                          )}
                        </div>
                      </div>
                    </>
                  )}
                </div>

                {/* Linha 4: Preço por embalagem (editável) — C1: o preço
                    gravado no catálogo é o de UMA embalagem, e o usuário
                    pode corrigi-lo aqui (antes o cartão não tinha campo de
                    preço e o item manual nascia com preço 0 sem como
                    editar). Para item manual (total 0), o preço digitado
                    alimenta também o total do cupom. Para EQUIPAMENTO o
                    campo é o VALOR TOTAL PAGO da compra (F12) — o rótulo
                    antigo induzia a digitar o unitário, gravado como total. */}
                {!isIgnore && (
                  <div className="px-2.5 sm:px-3 pt-2 pb-2.5 border-t border-rose-100/70 dark:border-gray-700/70 flex flex-wrap items-center gap-x-3 gap-y-1.5">
                    <label className="text-[10px] font-bold uppercase text-brand-light-text dark:text-gray-400 tracking-wider">
                      {isEquipment ? 'Valor total pago' : 'Preço por embalagem'}
                    </label>
                    <div className="flex items-center gap-1">
                      <span className="text-base font-bold text-brand-text dark:text-gray-100">R$</span>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={item.packagePrice}
                        onChange={(e) => {
                          const v = safeParseFloat(e.target.value);
                          if (isEquipment) {
                            // Total pago: acompanha a linha fiscal (total e
                            // unitário) para não divergir do cupom.
                            handleItemChange(item.id, {
                              packagePrice: v,
                              totalPrice: v,
                              unitPrice: (item.quantity || 1) > 0 ? v / (item.quantity || 1) : v
                            });
                          } else {
                            handleItemChange(item.id, {
                              packagePrice: v,
                              ...(item.totalPrice === 0
                                ? { unitPrice: v, totalPrice: v * (item.quantity || 1) }
                                : {})
                            });
                          }
                        }}
                        className="w-28 min-h-11 px-2 text-base text-right bg-rose-50/40 dark:bg-gray-700 border border-rose-200 dark:border-gray-600 rounded-lg font-semibold text-brand-text dark:text-gray-100 focus:bg-white focus:border-brand-primary focus:ring-1 focus:ring-brand-primary outline-none transition"
                        placeholder="0,00"
                      />
                    </div>
                    <span className="text-[10px] text-gray-500 dark:text-gray-400">
                      {isEquipment
                        ? `${item.quantity} ${item.quantity === 1 ? 'unidade comprada' : 'unidades compradas'} · total pago ${formatCurrency(item.packagePrice)} · este é o valor que vai para o cadastro`
                        : `1 embalagem (${item.packageAmount} ${item.targetUnit}) = ${formatCurrency(item.packagePrice)} · este é o preço que vai para o cadastro`}
                    </span>
                  </div>
                )}
              </div>
            );
          })}

          {/* Botão de Adicionar Item no final da rolagem */}
          <div className="pt-2 pb-4 flex justify-center">
            <button
              type="button"
              onClick={handleAddNewManualItem}
              className="min-h-11 px-4 bg-white dark:bg-gray-800 border-2 border-dashed border-rose-200 dark:border-gray-600 hover:border-brand-primary hover:bg-rose-50/70 dark:hover:bg-gray-700 text-brand-primary dark:text-rose-300 rounded-xl text-sm font-bold transition flex items-center gap-2 shadow-xs"
            >
              <PlusIcon className="w-4 h-4" />
              <span>+ Adicionar Outro Item ao Cupom</span>
            </button>
          </div>
        </div>

        {/* =========================================================================
            FOOTER BAR (Compatível com Barra Inferior do iPhone / Home Bar)
           ========================================================================= */}
        <div 
          style={{ paddingBottom: 'max(env(safe-area-inset-bottom, 0px), 0.75rem)' }}
          className="p-3 sm:p-3.5 bg-white dark:bg-gray-800 border-t border-rose-100 dark:border-gray-700 flex flex-wrap items-center justify-between gap-2 flex-shrink-0 shadow-xs"
        >
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="px-2 py-1 bg-rose-50 dark:bg-rose-950/40 text-brand-primary dark:text-rose-300 border border-rose-200 dark:border-rose-800 rounded-md font-bold text-[11px]">
              ✨ Novos: {newIngredientsCount + newPackagingCount + newEquipmentCount}
            </span>
            <span className="px-2 py-1 bg-blue-50 dark:bg-blue-950/40 text-blue-800 dark:text-blue-300 border border-blue-200 dark:border-blue-800 rounded-md font-bold text-[11px]">
              🔗 Vincular: {linkedIngredientsCount + linkedPackagingCount + linkedEquipmentCount}
            </span>
            <span className="font-bold text-brand-text dark:text-white text-xs sm:text-sm ml-1">
              Total: {formatCurrency(calculateTotalReceipt)}
            </span>
          </div>

          <div className="flex items-center gap-2.5 ml-auto">
            {confirmError && (
              <span role="alert" className="text-xs font-semibold text-red-600 dark:text-red-400 max-w-[280px] text-right">
                {confirmError}
              </span>
            )}
            <button
              type="button"
              onClick={onClose}
              className="min-h-11 px-3 text-sm font-semibold text-brand-light-text dark:text-gray-300 hover:text-brand-text transition"
            >
              Cancelar
            </button>
            <button
              type="button"
              onClick={handleConfirmAll}
              className="min-h-11 px-4 bg-brand-primary hover:bg-rose-600 text-white font-bold rounded-xl shadow-md shadow-rose-500/25 transition flex items-center gap-1.5 text-sm"
            >
              <CheckCircleIcon className="w-4 h-4" />
              <span>Confirmar & Atualizar</span>
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};
