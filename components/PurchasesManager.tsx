import React, { useState, useMemo, useRef, useEffect } from 'react';
import type { Ingredient, Packaging, Equipment, InvoiceReceipt, InvoicePurchaseItem, Unit, PackagingUnit } from '../types';
import { CameraIcon } from './icons/CameraIcon';
import { QrCodeIcon } from './icons/QrCodeIcon';
import { ArrowUpTrayIcon } from './icons/ArrowUpTrayIcon';
import { PlusIcon } from './icons/PlusIcon';
import { DocumentArrowDownIcon } from './icons/DocumentArrowDownIcon';
import { SearchIcon } from './icons/SearchIcon';
import { ChartBarIcon } from './icons/ChartBarIcon';
import { ShoppingBagIcon } from './icons/ShoppingBagIcon';
import { BoxIcon } from './icons/BoxIcon';
import { CheckCircleIcon } from './icons/CheckCircleIcon';
import { SparklesIcon } from './icons/LinkIcon';
import { formatCurrency } from './utils';
import { CameraReceiptModal } from './CameraReceiptModal';
import { ReviewReceiptModal } from './ReviewReceiptModal';
import { ReceiptDetailsModal } from './ReceiptDetailsModal';
import { ConfirmModal } from './ConfirmModal';
import { buildPriceChangeAlerts } from '../services/priceChangeAlerts';
// H2 (rodada 2): detecção de duplicatas — a checagem acontece aqui, em
// handleConfirmReview, ANTES de onSaveReceipt e onBatchUpdateCatalog, para
// que um cupom duplicado não salve nem atualize o catálogo/alertas.
import { findDuplicateReceipt, normalizeSupplierName, cleanAccessKey } from '../services/duplicateReceipts';
import type { PriceChangeAlert } from '../types';
import {
  parseReceiptImageWithGemini,
  parseNfceQrCode,
  parseNfeXml,
  fetchNfceFromUrl,
  fileToBase64,
  scanQrFromImage,
  compressImageForOcr
} from '../services/receiptScanner';

// Normalização de nome de fornecedor centralizada em
// services/duplicateReceipts.ts (R9, rodada 3): a mesma função serve ao
// agrupamento, à busca e à detecção de duplicatas — antes havia duas cópias
// com contratos diferentes (aqui sem acento; lá com acento). Os dados
// armazenados NÃO são reescritos — a grafia duplicada continua sendo dado
// a desembaraçar à parte.

export interface GroupedSupplier {
  name: string;
  total: number;
  count: number;
}

// Nomes que não identificam um estabelecimento de verdade: fornecedor
// ausente e os placeholders da revisão ('Supermercado' — unificado pelo
// pacote C — e o legado 'Supermercado / Loja'). Todos caem no grupo
// "Outros", que não é um estabelecimento (fora do Top 4 e da contagem).
const PLACEHOLDER_SUPPLIER_NAMES = new Set(['', 'outros', 'supermercado', 'supermercado / loja']);

/**
 * Agrupa cupons por estabelecimento. A chave do grupo é o CNPJ (só dígitos)
 * quando o cupom tem CNPJ — apelido e razão social do mesmo CNPJ somam num
 * só grupo — e o nome normalizado quando não há CNPJ. Fornecedor ausente ou
 * placeholder cai no grupo "Outros". Exibe a grafia mais frequente do grupo
 * (empate: a primeira vista). Só exibição: os dados armazenados não são
 * reescritos.
 */
export const groupSuppliersByNormalizedName = (
  receipts: Array<{ supplier?: string; cnpj?: string; totalAmount?: number }>
): GroupedSupplier[] => {
  const groups = new Map<string, { name: string; spellings: Map<string, number>; total: number; count: number }>();
  receipts.forEach((r) => {
    const raw = (r.supplier || '').trim();
    const normalized = normalizeSupplierName(raw);
    const cnpjDigits = (r.cnpj || '').replace(/\D/g, '');
    // Sem CNPJ e com nome placeholder/ausente: grupo "Outros".
    const isPlaceholder = !cnpjDigits && PLACEHOLDER_SUPPLIER_NAMES.has(normalized);
    const key = isPlaceholder ? 'outros' : cnpjDigits ? `cnpj:${cnpjDigits}` : `nome:${normalized}`;
    let g = groups.get(key);
    if (!g) {
      g = { name: isPlaceholder ? 'Outros' : '', spellings: new Map(), total: 0, count: 0 };
      groups.set(key, g);
    }
    g.spellings.set(raw, (g.spellings.get(raw) ?? 0) + 1);
    g.total += r.totalAmount || 0;
    g.count += 1;
  });
  return Array.from(groups.values())
    .map((g) => ({
      name:
        g.name ||
        Array.from(g.spellings.entries()).sort((a, b) => b[1] - a[1])[0][0] ||
        'Outros',
      total: g.total,
      count: g.count,
    }))
    .sort((a, b) => b.total - a.total);
};

export interface ChartMonth {
  key: string;
  label: string;
  total: number;
  itemsCount: number;
}

/**
 * Mês pré-selecionado no detalhe do gráfico: o de maior valor — salvo
 * quando a janela está zerada (periodTotal === 0): aí NENHUM mês é
 * pré-selecionado e o detalhe mostra "sem compras". Uma escolha explícita
 * do usuário (selectedKey) sempre prevalece — mas se a chave selecionada
 * saiu da janela de 6 meses (o mês "andou"), volta para o mês de maior
 * valor em vez de exibir "Sem compras nos últimos 6 meses" (R18).
 */
export const resolveSelectedChartMonth = (
  months: ChartMonth[],
  selectedKey: string | null,
  periodTotal: number
): ChartMonth | null => {
  if (selectedKey) {
    const found = months.find((m) => m.key === selectedKey);
    if (found) return found;
    // Chave fora da janela: cair para o mês de maior valor (abaixo).
  }
  if (periodTotal <= 0 || months.length === 0) return null;
  return months.reduce((best, m) => (m.total > best.total ? m : best), months[0]);
};

/**
 * Data YYYY-MM-DD no fuso horário LOCAL (não UTC: `toISOString()` erra o
 * dia perto da meia-noite no Brasil). Mesmo padrão de ReviewReceiptModal /
 * IngredientForm (`getTodaysDateString`).
 */
export const getLocalDateString = (d: Date): string => {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

interface PurchasesManagerProps {
  receipts: InvoiceReceipt[];
  ingredients: Ingredient[];
  packaging: Packaging[];
  equipment?: Equipment[];
  onSaveReceipt: (receipt: InvoiceReceipt) => void;
  onDeleteReceipt: (receiptId: string) => void;
  onBatchUpdateCatalog: (
    newIngredients: Ingredient[],
    updatedIngredients: Ingredient[],
    newPackaging: Packaging[],
    updatedPackaging: Packaging[],
    newEquipment?: Equipment[],
    updatedEquipment?: Equipment[],
    priceChangeAlerts?: PriceChangeAlert[]
  ) => void;
}

export const PurchasesManager: React.FC<PurchasesManagerProps> = ({
  receipts,
  ingredients,
  packaging,
  equipment = [],
  onSaveReceipt,
  onDeleteReceipt,
  onBatchUpdateCatalog
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedMonth, setSelectedMonth] = useState<string>('all');

  // Evolução Mensal: estilo do gráfico aprovado (Barras é o padrão)
  type ChartStyle = 'barras' | 'area' | 'linha';
  const [chartStyle, setChartStyle] = useState<ChartStyle>('barras');
  const [showChartAverage, setShowChartAverage] = useState(true);
  const [showChartValues, setShowChartValues] = useState(true);
  const [selectedChartMonthKey, setSelectedChartMonthKey] = useState<string | null>(null);

  // Date period filter state in exact requested order: "hoje, ontem, esse mês e personalizado" (default: "esse mês")
  type PeriodFilter = 'hoje' | 'ontem' | 'this_month' | 'custom';
  const [periodFilter, setPeriodFilter] = useState<PeriodFilter>('this_month');
  const [isPeriodDropdownOpen, setIsPeriodDropdownOpen] = useState(false);
  const periodDropdownRef = useRef<HTMLDivElement | null>(null);

  const PERIOD_OPTIONS: { key: PeriodFilter; label: string }[] = [
    { key: 'hoje', label: 'Hoje' },
    { key: 'ontem', label: 'Ontem' },
    { key: 'this_month', label: 'Esse Mês' },
    { key: 'custom', label: 'Personalizado' },
  ];

  // Close period dropdown on click outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (periodDropdownRef.current && !periodDropdownRef.current.contains(event.target as Node)) {
        setIsPeriodDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Format date helper YYYY-MM-DD no fuso horário LOCAL (não UTC:
  // `toISOString()` erra o dia perto da meia-noite no Brasil — ver
  // ReviewReceiptModal/IngredientForm, mesmo padrão). Usado também como
  // data padrão de cupom novo (QR fallback e cupom manual).
  const formatYMD = (d: Date) => getLocalDateString(d);

  // Cupons antigos podem não ter data: sem data, ordenam por último (M13/M28).
  const receiptDateMs = (r: InvoiceReceipt) => {
    const t = r.date ? new Date(r.date).getTime() : NaN;
    return Number.isNaN(t) ? 0 : t;
  };

  // Rótulo curto de mês "YYYY-MM" -> "Dez/26" (L19d).
  const MONTH_ABBR_PT = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
  const formatMonthKeyLabel = (key: string) => {
    const [y, m] = key.split('-');
    const idx = Number(m) - 1;
    return idx >= 0 && idx < 12 ? `${MONTH_ABBR_PT[idx]}/${y.slice(2)}` : key;
  };

  const [customStartDate, setCustomStartDate] = useState<string>(() => {
    const d = new Date();
    d.setDate(1);
    return formatYMD(d);
  });
  const [customEndDate, setCustomEndDate] = useState<string>(() => {
    return formatYMD(new Date());
  });

  // Modals state
  const [isCameraModalOpen, setIsCameraModalOpen] = useState(false);
  const [isReviewModalOpen, setIsReviewModalOpen] = useState(false);
  const [isDetailsModalOpen, setIsDetailsModalOpen] = useState(false);
  const [activeReceiptForDetails, setActiveReceiptForDetails] = useState<InvoiceReceipt | null>(null);

  // R9/R3 (rodada 3): "salvar mesmo assim" da duplicata usa o ConfirmModal
  // embutido (nada de window.confirm, que a automação não confirma). O
  // cupom pendente fica guardado aqui até a usuária decidir; cancelar não
  // perde a revisão (o ReviewReceiptModal continua aberto por baixo).
  const [pendingDuplicateSave, setPendingDuplicateSave] = useState<{
    receipt: InvoiceReceipt;
    newIngs: Ingredient[];
    updatedIngs: Ingredient[];
    newPkgs: Packaging[];
    updatedPkgs: Packaging[];
    newEquips?: Equipment[];
    updatedEquips?: Equipment[];
  } | null>(null);

  const [currentParsedReceipt, setCurrentParsedReceipt] = useState<Partial<InvoiceReceipt> | null>(null);
  const [isLoadingOCR, setIsLoadingOCR] = useState(false);
  const [ocrStatusText, setOcrStatusText] = useState('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const xmlInputRef = useRef<HTMLInputElement | null>(null);

  // Current month string in YYYY-MM
  const now = new Date();
  const currentMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

  // Process & group receipts by month for dashboard
  // Cupons sem data são excluídos das estatísticas mensais (M13): não há
  // mês "mágico" para jogá-los. As contagens ingredient/packaging foram
  // removidas: eram calculadas aqui e nunca exibidas (L17).
  const monthlyStats = useMemo(() => {
    const monthsMap: Record<string, { total: number; count: number; itemsCount: number }> = {};

    receipts.forEach((r) => {
      if (!r.date) return;
      const monthKey = r.date.substring(0, 7);
      if (!monthsMap[monthKey]) {
        monthsMap[monthKey] = { total: 0, count: 0, itemsCount: 0 };
      }
      monthsMap[monthKey].total += r.totalAmount || 0;
      monthsMap[monthKey].count += 1;
      monthsMap[monthKey].itemsCount += (r.items || []).length;
    });

    return monthsMap;
  }, [receipts]);

  // Previous month calculation
  const prevMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevMonthKey = `${prevMonthDate.getFullYear()}-${String(prevMonthDate.getMonth() + 1).padStart(2, '0')}`;

  // Calculate stats for the selected period filter ("hoje", "ontem", "esse mês", "personalizado")
  const periodStats = useMemo(() => {
    const today = new Date();
    const todayStr = formatYMD(today);

    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayStr = formatYMD(yesterday);

    const firstDayThisMonth = formatYMD(new Date(today.getFullYear(), today.getMonth(), 1));
    const lastDayThisMonth = formatYMD(new Date(today.getFullYear(), today.getMonth() + 1, 0));

    let start = firstDayThisMonth;
    let end = lastDayThisMonth;
    let title = 'Compras no Mês';
    let itemsTitle = 'Insumos no Mês';
    let comparisonLabel = 'vs mês anterior';
    let prevPeriodTotal = 0;

    if (periodFilter === 'hoje') {
      start = todayStr;
      end = todayStr;
      title = 'Compras de Hoje';
      itemsTitle = 'Insumos de Hoje';
      comparisonLabel = 'vs ontem';
      prevPeriodTotal = receipts
        .filter(r => r.date && r.date.startsWith(yesterdayStr))
        .reduce((sum, r) => sum + (r.totalAmount || 0), 0);
    } else if (periodFilter === 'ontem') {
      start = yesterdayStr;
      end = yesterdayStr;
      title = 'Compras de Ontem';
      itemsTitle = 'Insumos de Ontem';
      comparisonLabel = 'vs anteontem';
      const dayBeforeYesterday = new Date(today);
      dayBeforeYesterday.setDate(dayBeforeYesterday.getDate() - 2);
      const dayBeforeYesterdayStr = formatYMD(dayBeforeYesterday);
      prevPeriodTotal = receipts
        .filter(r => r.date && r.date.startsWith(dayBeforeYesterdayStr))
        .reduce((sum, r) => sum + (r.totalAmount || 0), 0);
    } else if (periodFilter === 'custom') {
      start = customStartDate || firstDayThisMonth;
      end = customEndDate || todayStr;
      title = 'Compras no Período';
      itemsTitle = 'Insumos no Período';
      // Sem período anterior para comparar: o rótulo fica vazio e o cartão
      // mostra só a quantidade de notas (L19e).
      comparisonLabel = '';
      prevPeriodTotal = 0;
    } else {
      // this_month (padrão)
      start = firstDayThisMonth;
      end = lastDayThisMonth;
      title = 'Compras no Mês';
      itemsTitle = 'Insumos no Mês';
      comparisonLabel = 'vs mês anterior';
      prevPeriodTotal = monthlyStats[prevMonthKey]?.total || 0;
    }

    const matchingReceipts = receipts.filter(r => {
      if (!r.date) return false;
      const dStr = r.date.substring(0, 10);
      return dStr >= start && dStr <= end;
    });

    const total = matchingReceipts.reduce((sum, r) => sum + (r.totalAmount || 0), 0);
    const receiptsCount = matchingReceipts.length;
    // "Itens" aqui conta linhas de itens do cupom, não unidades (L18);
    // as contagens por categoria foram removidas: nunca eram exibidas (L17).
    let itemsCount = 0;

    matchingReceipts.forEach(r => {
      itemsCount += (r.items || []).length;
    });

    const growthPercent = prevPeriodTotal > 0 ? ((total - prevPeriodTotal) / prevPeriodTotal) * 100 : 0;

    return {
      start,
      end,
      title,
      itemsTitle,
      comparisonLabel,
      total,
      receiptsCount,
      itemsCount,
      prevPeriodTotal,
      growthPercent
    };
  }, [receipts, periodFilter, customStartDate, customEndDate, monthlyStats, prevMonthKey]);

  // Total all-time stats
  const totalAllTime = useMemo(() => {
    return receipts.reduce((sum, r) => sum + (r.totalAmount || 0), 0);
  }, [receipts]);

  const totalAllItems = useMemo(() => {
    return receipts.reduce((sum, r) => sum + (r.items || []).length, 0);
  }, [receipts]);

  // Ticket médio: cupons manuais de R$ 0,00 não entram no denominador,
  // senão um cupom vazio derruba a média (L19c).
  const paidReceiptsCount = receipts.filter((r) => (r.totalAmount || 0) > 0).length;
  const averageTicket = paidReceiptsCount > 0 ? totalAllTime / paidReceiptsCount : 0;

  // Top suppliers — agrupados por CNPJ quando presente, senão por nome
  // NORMALIZADO (rodada 2/3): as duas grafias de Cavicchiolli
  // ("...Ltda." / "...Ltda") somam num só grupo, e apelido + razão social
  // do mesmo CNPJ também. O grupo "Outros" (sem fornecedor / placeholder)
  // não é um estabelecimento: fora do Top 4 e da contagem (R9).
  // Só exibição: os dados armazenados não são reescritos.
  const supplierGroups = useMemo(() => groupSuppliersByNormalizedName(receipts), [receipts]);
  const topSuppliers = useMemo(
    () => supplierGroups.filter((g) => g.name !== 'Outros').slice(0, 4),
    [supplierGroups]
  );
  // Contagem de estabelecimentos usa EXATAMENTE o mesmo agrupamento do Top
  // (mesma normalização, mesmo mapeamento para "Outros") — antes o contador
  // usava outra normalização (sem trim) e divergia (R9).
  const supplierCount = useMemo(
    () => supplierGroups.filter((g) => g.name !== 'Outros').length,
    [supplierGroups]
  );

  // Last 6 months trend for the chart
  const last6Months = useMemo(() => {
    const list: Array<{ key: string; label: string; total: number; itemsCount: number }> = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const monthName = d.toLocaleDateString('pt-BR', { month: 'short' }).replace('.', '');
      const year = d.getFullYear().toString().substring(2);
      list.push({
        key,
        label: `${monthName}/${year}`,
        total: monthlyStats[key]?.total || 0,
        itemsCount: monthlyStats[key]?.itemsCount || 0
      });
    }
    return list;
  }, [monthlyStats, now]);

  const maxMonthValue = Math.max(...last6Months.map((m) => m.total), 100);

  // --- Evolução Mensal (modelo aprovado): tudo calculado a partir dos cupons ---
  // Média mensal = total DO PERÍODO (últimos 6 meses) / meses com compras
  // (> 0) na janela. Usar o total histórico no numerador inflava a média
  // quando há compras fora da janela (H8: em jan/2027, ~35% acima).
  const periodTotal = last6Months.reduce((sum, m) => sum + m.total, 0);
  const monthlyAverage =
    periodTotal / Math.max(last6Months.filter((m) => m.total > 0).length, 1);
  const maxMonth = last6Months.reduce((best, m) => (m.total > best.total ? m : best), last6Months[0]);

  // Escala dinâmica: degraus "redondos" e finos — o menor degrau cuja grade
  // caiba em no máximo 6 linhas, para o teto ficar logo acima do pico
  // (M30: pico de R$ 5.001 antes gerava teto de R$ 10.000 com só 3 linhas;
  // agora dá teto de R$ 6.000 com 4 linhas).
  const NICE_CHART_STEPS = [10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000, 20000, 25000, 50000, 100000];
  const chartStep =
    NICE_CHART_STEPS.find((s) => Math.ceil(maxMonthValue / s) <= 5) ??
    Math.ceil(maxMonthValue / 5 / 1000) * 1000;
  // Pico exato no teto sem folga (R18): quando o maior mês é múltiplo exato
  // do degrau, o teto coincide com o pico e a barra encosta no topo — subir
  // um degrau para dar respiro. A comparação usa tolerância (somas de
  // decimais raramente são exatas em ponto flutuante).
  const peakIsExactStepMultiple =
    maxMonth.total > 0 &&
    Math.abs(maxMonthValue / chartStep - Math.round(maxMonthValue / chartStep)) < 1e-9;
  const chartCeiling =
    Math.max(chartStep, Math.ceil(maxMonthValue / chartStep) * chartStep) +
    (peakIsExactStepMultiple ? chartStep : 0);
  const chartTicks = Array.from({ length: chartCeiling / chartStep + 1 }, (_, i) => i * chartStep);

  // Linha da média travada no teto do gráfico (M29): após a correção H8 a
  // média nunca passa do maior mês, mas a geometria usa o valor travado
  // por segurança — a linha nunca sai do gráfico.
  const chartAverage = Math.min(monthlyAverage, chartCeiling);

  // Geometria do gráfico SVG (sem dependências novas)
  const CHART_W = 600;
  const CHART_H = 260;
  const PLOT_LEFT = 56;
  const PLOT_RIGHT = 10;
  const PLOT_TOP = 18;
  const PLOT_BOTTOM = 36;
  const plotW = CHART_W - PLOT_LEFT - PLOT_RIGHT;
  const plotH = CHART_H - PLOT_TOP - PLOT_BOTTOM;
  const chartY = (v: number) => PLOT_TOP + plotH * (1 - Math.min(v, chartCeiling) / chartCeiling);
  const chartX = (i: number) => PLOT_LEFT + (plotW / last6Months.length) * i + plotW / last6Months.length / 2;

  // A pílula da média é ancorada à direita; quando o ÚLTIMO mês é o maior,
  // o rótulo da maior barra fica bem sob a pílula — nesse caso ela é
  // deslocada para a esquerda (R18).
  const isLastMonthMax =
    maxMonth.total > 0 && maxMonth.key === last6Months[last6Months.length - 1].key;
  const averagePillX = isLastMonthMax
    ? CHART_W - PLOT_RIGHT - 102 - 110
    : CHART_W - PLOT_RIGHT - 102;

  // Rótulo curto nas barras (ex.: R$ 1.080) — sem casas decimais para não sobrepor.
  const formatShortCurrency = (v: number) => `R$ ${Math.round(v).toLocaleString('pt-BR')}`;
  const formatTickLabel = (v: number) =>
    v === 0 ? 'R$ 0' : v >= 1000 ? `R$ ${(v / 1000).toLocaleString('pt-BR')} mil` : formatCurrency(v);

  // Mês selecionado no detalhe: padrão = mês de maior valor (como no modelo aprovado).
  // Com a janela zerada (periodTotal === 0), NENHUM mês é pré-selecionado:
  // o detalhe mostra "sem compras" em vez de Jul/26 — R$ 0,00 (rodada 2).
  const selectedChartMonth = resolveSelectedChartMonth(last6Months, selectedChartMonthKey, periodTotal);
  const selectedChartIndex = selectedChartMonth
    ? last6Months.findIndex((m) => m.key === selectedChartMonth.key)
    : -1;
  const prevChartMonth = selectedChartIndex > 0 ? last6Months[selectedChartIndex - 1] : null;
  const selectedChartShare =
    selectedChartMonth && periodTotal > 0 ? (selectedChartMonth.total / periodTotal) * 100 : 0;
  const selectedChartVsAverage = selectedChartMonth
    ? selectedChartMonth.total - monthlyAverage
    : 0;
  const selectedChartVariation =
    selectedChartMonth && prevChartMonth && prevChartMonth.total > 0
      ? ((selectedChartMonth.total - prevChartMonth.total) / prevChartMonth.total) * 100
      : null;
  // Sem mês anterior com compras não há base percentual: se o mês atual
  // voltou a ter compras após um mês zerado, é uma retomada — não "—" (L19a).
  const selectedChartVariationLabel =
    selectedChartVariation !== null
      ? `${selectedChartVariation >= 0 ? '▲' : '▼'} ${Math.abs(selectedChartVariation).toLocaleString('pt-BR', { maximumFractionDigits: 0 })}%`
      : prevChartMonth && prevChartMonth.total === 0 && selectedChartMonth !== null && selectedChartMonth.total > 0
        ? 'retomada'
        : '—';

  const chartLinePoints = last6Months.map((m, i) => `${chartX(i)},${chartY(m.total)}`).join(' L ');
  const chartAreaPath = `M ${chartLinePoints} L ${chartX(last6Months.length - 1)},${chartY(0)} L ${chartX(0)},${chartY(0)} Z`;

  // Filtered receipts list
  // Cupons antigos podem não ter data ou fornecedor: nada aqui assume
  // esses campos (M28). O filtro por fornecedor foi removido: o estado
  // existia, mas nenhum controle o alterava (L17).
  // Busca sem acento (R9): o termo e os alvos passam pela mesma
  // normalizeSupplierName — "varejao" acha "VAREJÃO PARANÁ". A busca por
  // chave ignora os espaços do termo e da chave; número da NFC-e e série
  // também entram na busca.
  const filteredReceipts = useMemo(() => {
    const term = searchTerm.trim();
    const normalizedTerm = normalizeSupplierName(term);
    const keyTerm = term.replace(/\s/g, '');
    return receipts
      .filter((r) => {
        const matchesSearch =
          normalizeSupplierName(r.supplier || '').includes(normalizedTerm) ||
          (keyTerm !== '' && (r.accessKey || '').replace(/\s/g, '').includes(keyTerm)) ||
          (r.nfcNumber || '').includes(term) ||
          (r.series || '').includes(term) ||
          (r.items || []).some((i) =>
            normalizeSupplierName(i.targetName || i.rawName || '').includes(normalizedTerm)
          );

        const matchesMonth = selectedMonth === 'all' || (r.date ? r.date.startsWith(selectedMonth) : false);

        return matchesSearch && matchesMonth;
      })
      .sort((a, b) => receiptDateMs(b) - receiptDateMs(a));
  }, [receipts, searchTerm, selectedMonth]);

  // Handlers for Receipt Ingestion
  const handleScanQrSuccess = async (decodedText: string) => {
    const rawInput = decodedText.trim();
    console.log('📱 [PURCHASES] QR Code recebido do leitor / input:', rawInput);
    setIsCameraModalOpen(false);

    // Normalize URL if it starts with www or http
    let targetUrl = '';
    if (rawInput.startsWith('http://') || rawInput.startsWith('https://')) {
      targetUrl = rawInput;
    } else if (rawInput.startsWith('www.')) {
      targetUrl = `https://${rawInput}`;
    } else if (rawInput.includes('nfce') && rawInput.includes('http')) {
      const match = rawInput.match(/https?:\/\/[^\s]+/i);
      if (match) targetUrl = match[0];
    }

    if (targetUrl) {
      console.log('🌐 [PURCHASES] URL de consulta identificada:', targetUrl);
      setIsLoadingOCR(true);
      setOcrStatusText('Consultando cupom fiscal diretamente na SEFAZ...');

      try {
        const parsed = await fetchNfceFromUrl(targetUrl);
        console.log('🎉 [PURCHASES] Itens extraídos com sucesso da SEFAZ:', parsed);
        // Contrato C ↔ D (rodada 3): o total da SEFAZ (parsed.totalAmount)
        // segue em initialReceipt.totalAmount para a revisão exibir
        // "Total na SEFAZ" — o total SALVO continua sendo a soma dos itens.
        setCurrentParsedReceipt({ ...parsed, totalAmount: parsed.totalAmount });
        setIsReviewModalOpen(true);
        return;
      } catch (err: any) {
        console.error('⚠️ [PURCHASES] Falha na consulta automática da URL da SEFAZ:', err);
        alert(`Aviso ao consultar SEFAZ: ${err.message || 'Não foi possível buscar os itens online'}. Abrindo formulário para conferência.`);
      } finally {
        setIsLoadingOCR(false);
        setOcrStatusText('');
      }
    }

    // Fallback if not URL or if direct fetch failed
    try {
      console.log('🔍 [PURCHASES] Processando texto/chave via parser local de metadados...');
      const parsed = parseNfceQrCode(rawInput);
      console.log('📋 [PURCHASES] Metadados obtidos:', parsed);
      setCurrentParsedReceipt({
        ...parsed,
        supplier: parsed.supplier || 'Supermercado (NFC-e QR Code)',
        date: parsed.date || formatYMD(new Date()),
        items: parsed.items || [],
        // Contrato C ↔ D (rodada 3): preservar o total do parser (vNF da
        // URL, quando presente) em initialReceipt.totalAmount — ver acima.
        totalAmount: parsed.totalAmount
      });
      setIsReviewModalOpen(true);
    } catch (err) {
      console.error('❌ [PURCHASES] Erro no parser de QR Code:', err);
      alert('QR Code lido, mas não foi possível extrair dados automaticamente. Você pode preencher os itens manualmente.');
    }
  };

  const handleCapturePhotoFromCamera = async (base64Image: string) => {
    setIsCameraModalOpen(false);
    setIsLoadingOCR(true);
    setOcrStatusText('Processando imagem com Inteligência Artificial...');

    try {
      const parsed = await parseReceiptImageWithGemini(base64Image, 'image/jpeg');
      setCurrentParsedReceipt(parsed);
      setIsReviewModalOpen(true);
    } catch (err: any) {
      console.error('Falha no OCR:', err);
      alert(`Não foi possível ler todos os itens automaticamente: ${err.message || 'Tente tirar uma foto mais nítida ou aproximada.'}`);
    } finally {
      setIsLoadingOCR(false);
      setOcrStatusText('');
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsLoadingOCR(true);
    setOcrStatusText(`Analisando imagem: ${file.name}...`);

    try {
      console.log('🖼️ [PURCHASES] Verificando se há QR Code na imagem enviada...');
      const qrData = await scanQrFromImage(file);
      if (qrData) {
        console.log('✅ [PURCHASES] QR Code identificado na foto:', qrData);
        await handleScanQrSuccess(qrData);
        return;
      }

      console.log('🤖 [PURCHASES] Nenhum QR Code detectado na foto. Acionando IA para extrair itens do cupom...');
      setOcrStatusText('Extraindo itens e preços com Inteligência Artificial...');
      const compressed = await compressImageForOcr(file, 1600, 0.82);
      const parsed = await parseReceiptImageWithGemini(compressed, 'image/jpeg');
      setCurrentParsedReceipt(parsed);
      setIsReviewModalOpen(true);
    } catch (err: any) {
      console.error('Erro ao processar arquivo:', err);
      alert(`Erro na leitura do cupom: ${err.message || 'Verifique o formato da imagem.'}`);
    } finally {
      setIsLoadingOCR(false);
      setOcrStatusText('');
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleXmlUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    try {
      const text = await file.text();
      const parsed = parseNfeXml(text);
      setCurrentParsedReceipt(parsed);
      setIsReviewModalOpen(true);
    } catch (err: any) {
      console.error('Erro ao ler XML de NF-e:', err);
      alert('Erro ao interpretar o arquivo XML da NF-e. Certifique-se de que é um XML válido.');
    } finally {
      if (xmlInputRef.current) xmlInputRef.current.value = '';
    }
  };

  const handleCreateManualReceipt = () => {
    setCurrentParsedReceipt({
      supplier: '',
      date: formatYMD(new Date()),
      totalAmount: 0,
      items: [
        {
          id: `item-${Date.now()}`,
          rawName: '',
          quantity: 1,
          unit: 'UN',
          unitPrice: 0,
          totalPrice: 0,
          category: 'ingredient',
          linkType: 'new',
          targetName: '',
          packageAmount: 1000,
          targetUnit: 'g',
          packagePrice: 0
        }
      ]
    });
    setIsReviewModalOpen(true);
  };

  const saveConfirmedReceipt = (
    finalReceipt: InvoiceReceipt,
    newIngs: Ingredient[],
    updatedIngs: Ingredient[],
    newPkgs: Packaging[],
    updatedPkgs: Packaging[],
    newEquips?: Equipment[],
    updatedEquips?: Equipment[]
  ) => {
    onSaveReceipt(finalReceipt);
    // Alertas de mudança de preço: comparam o preço cadastrado antes da nota
    // com o preço novo. Preço igual não gera alerta (ver priceChangeAlerts.ts).
    const priceChangeAlerts = buildPriceChangeAlerts({
      updatedIngredients: updatedIngs,
      currentIngredients: ingredients,
      updatedPackaging: updatedPkgs,
      currentPackaging: packaging,
      updatedEquipment: updatedEquips || [],
      currentEquipment: equipment,
      date: finalReceipt.date,
      supplier: finalReceipt.supplier,
      receiptId: finalReceipt.id,
      nfcNumber: finalReceipt.nfcNumber,
    });
    onBatchUpdateCatalog(newIngs, updatedIngs, newPkgs, updatedPkgs, newEquips, updatedEquips, priceChangeAlerts);
    setIsReviewModalOpen(false);
    setCurrentParsedReceipt(null);
  };

  const handleConfirmReview = (
    finalReceipt: InvoiceReceipt,
    newIngs: Ingredient[],
    updatedIngs: Ingredient[],
    newPkgs: Packaging[],
    updatedPkgs: Packaging[],
    newEquips?: Equipment[],
    updatedEquips?: Equipment[]
  ) => {
    // H2 (rodada 2): detecção de duplicatas ANTES de salvar ou atualizar o
    // catálogo. Editar um cupom já salvo (mesmo id) não é duplicata.
    const duplicate = findDuplicateReceipt(finalReceipt, receipts.filter((r) => r.id !== finalReceipt.id));
    if (duplicate) {
      // Chave de acesso idêntica (comparação LIMPA, só dígitos): a 121557
      // reimportada com a chave formatada com espaços também bloqueia —
      // antes a comparação crua deixava passar e caía no "salvar mesmo
      // assim" (R9). Chave ausente ou diferente nunca é "mesma chave".
      const candidateKey = cleanAccessKey(finalReceipt.accessKey);
      const duplicateKey = cleanAccessKey(duplicate.accessKey);
      const sameAccessKey = candidateKey.length === 44 && candidateKey === duplicateKey;
      if (sameAccessKey) {
        // Chave de acesso idêntica = duplicata certa: bloqueio total.
        window.alert('Este cupom já foi importado (mesma chave de acesso). O salvamento foi bloqueado para não duplicar a compra.');
        return;
      }
      // Mesmo fornecedor/CNPJ + data + total pode ser duas compras iguais no
      // mesmo dia — pergunta antes de salvar, no ConfirmModal embutido
      // (R3: nada de window.confirm). A decisão acontece no modal abaixo.
      setPendingDuplicateSave({
        receipt: finalReceipt,
        newIngs,
        updatedIngs,
        newPkgs,
        updatedPkgs,
        newEquips,
        updatedEquips,
      });
      return;
    }
    saveConfirmedReceipt(finalReceipt, newIngs, updatedIngs, newPkgs, updatedPkgs, newEquips, updatedEquips);
  };

  return (
    <div className="space-y-8 animate-fade-in">
      {/* Hidden file inputs for document and XML upload */}
      <input
        type="file"
        ref={fileInputRef}
        onChange={handleFileUpload}
        accept="image/*"
        className="hidden"
      />
      <input
        type="file"
        ref={xmlInputRef}
        onChange={handleXmlUpload}
        accept=".xml,text/xml"
        className="hidden"
      />

      {/* Header with Title and Quick Actions */}
      <div className="flex flex-col lg:flex-row justify-between items-start lg:items-center gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-4xl font-bold text-brand-text dark:text-rose-100">
            Compras & Notas Fiscais
          </h1>
          <p className="text-xs sm:text-sm text-brand-light-text dark:text-gray-400 mt-1">
            Escaneie cupons fiscais, suba fotos de notas e cadastre/vincule insumos automaticamente.
          </p>
        </div>

        {/* Action Buttons: 2-column grid on mobile, flex on desktop */}
        <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2.5 w-full lg:w-auto">
          <button
            type="button"
            onClick={() => setIsCameraModalOpen(true)}
            className="py-3 px-4 bg-brand-primary hover:bg-rose-600 text-white font-bold text-sm rounded-2xl shadow-lg shadow-rose-500/25 transition flex items-center justify-center gap-2"
          >
            <CameraIcon className="w-5 h-5 flex-shrink-0" />
            <span className="truncate">Escanear Cupom</span>
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="py-3 px-4 bg-white dark:bg-gray-800 hover:bg-rose-50 dark:hover:bg-gray-700 text-brand-text dark:text-rose-100 border border-rose-200 dark:border-gray-700 font-semibold text-sm rounded-2xl shadow-sm transition flex items-center justify-center gap-2"
          >
            <ArrowUpTrayIcon className="w-5 h-5 text-brand-primary flex-shrink-0" />
            <span className="truncate">Subir Foto</span>
          </button>

          <button
            type="button"
            onClick={() => xmlInputRef.current?.click()}
            className="py-3 px-4 bg-white dark:bg-gray-800 hover:bg-rose-50 dark:hover:bg-gray-700 text-brand-text dark:text-rose-100 border border-rose-200 dark:border-gray-700 font-semibold text-sm rounded-2xl shadow-sm transition flex items-center justify-center gap-2"
            title="Importar arquivo XML oficial da NF-e / NFC-e"
          >
            <DocumentArrowDownIcon className="w-5 h-5 text-purple-500 flex-shrink-0" />
            <span className="truncate">XML Nota</span>
          </button>

          <button
            type="button"
            onClick={handleCreateManualReceipt}
            className="py-3 px-4 bg-rose-100 dark:bg-gray-700 hover:bg-rose-200 dark:hover:bg-gray-600 text-brand-primary dark:text-rose-200 font-semibold text-sm rounded-2xl transition flex items-center justify-center gap-2"
            title="Lançamento Manual de Compra"
          >
            <PlusIcon className="w-5 h-5 flex-shrink-0" />
            <span className="truncate">Manual</span>
          </button>
        </div>
      </div>

      {/* Loading OCR State Banner */}
      {isLoadingOCR && (
        <div className="p-6 bg-gradient-to-r from-rose-500 to-pink-600 text-white rounded-3xl shadow-xl flex items-center gap-4 animate-pulse">
          <div className="p-3 bg-white/20 rounded-2xl">
            <SparklesIcon className="w-8 h-8 text-white" />
          </div>
          <div>
            <h3 className="font-display text-lg font-bold">Lendo Cupom Fiscal com Inteligência Artificial</h3>
            <p className="text-xs text-rose-100">{ocrStatusText || 'Extraindo itens, preços, CNPJ e quantidades...'}</p>
          </div>
        </div>
      )}

      {/* Dashboard KPI Metric Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
        {/* Card 1: Compras no Mês / Período with compact Tag Dropdown */}
        <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-6 rounded-2xl shadow-lg border border-rose-100 dark:border-gray-700 flex flex-col justify-between">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-bold uppercase tracking-wider text-brand-light-text dark:text-gray-400">
                {periodStats.title}
              </span>

              {/* Tag / Botão com Menu Pendente */}
              <div className="relative inline-block" ref={periodDropdownRef}>
                <button
                  type="button"
                  onClick={() => setIsPeriodDropdownOpen((prev) => !prev)}
                  className="inline-flex items-center gap-1 px-2.5 py-0.5 text-xs font-semibold rounded-full bg-rose-50 hover:bg-rose-100 dark:bg-gray-700 dark:hover:bg-gray-600 text-brand-primary dark:text-rose-300 transition border border-rose-200/70 dark:border-gray-600 shadow-xs"
                  title="Alterar período"
                >
                  <span>{PERIOD_OPTIONS.find((p) => p.key === periodFilter)?.label || 'Esse Mês'}</span>
                  <svg
                    className={`w-3 h-3 transition-transform duration-200 ${isPeriodDropdownOpen ? 'rotate-180' : ''}`}
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M19 9l-7 7-7-7" />
                  </svg>
                </button>

                {/* Dropdown Menu */}
                {isPeriodDropdownOpen && (
                  <div className="absolute left-0 mt-1.5 w-36 bg-white dark:bg-gray-800 rounded-xl shadow-xl border border-rose-100 dark:border-gray-700 py-1 z-30 animate-fade-in">
                    {PERIOD_OPTIONS.map((opt) => (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => {
                          setPeriodFilter(opt.key);
                          setIsPeriodDropdownOpen(false);
                        }}
                        className={`w-full text-left px-3 py-1.5 text-xs font-medium transition flex items-center justify-between ${
                          periodFilter === opt.key
                            ? 'bg-rose-50 dark:bg-gray-700/80 text-brand-primary dark:text-rose-300 font-bold'
                            : 'text-brand-text dark:text-gray-200 hover:bg-rose-50/60 dark:hover:bg-gray-700/50'
                        }`}
                      >
                        <span>{opt.label}</span>
                        {periodFilter === opt.key && <span className="text-brand-primary text-xs font-bold">✓</span>}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="p-2.5 bg-brand-primary/10 text-brand-primary rounded-xl flex-shrink-0">
              <ShoppingBagIcon className="w-5 h-5" />
            </div>
          </div>

          <div className="mt-4">
            <p className="text-3xl font-bold text-brand-text dark:text-white">
              {formatCurrency(periodStats.total)}
            </p>
            <div className="flex items-center gap-1.5 mt-1 text-xs">
              {periodStats.prevPeriodTotal > 0 ? (
                <>
                  <span
                    className={`font-semibold ${
                      periodStats.growthPercent <= 0 ? 'text-green-600 dark:text-green-400' : 'text-amber-600 dark:text-amber-400'
                    }`}
                  >
                    {periodStats.growthPercent > 0 ? `+${periodStats.growthPercent.toFixed(1)}%` : `${periodStats.growthPercent.toFixed(1)}%`}
                  </span>
                  <span className="text-brand-light-text dark:text-gray-400">{periodStats.comparisonLabel}</span>
                </>
              ) : periodFilter === 'custom' ? (
                <span className="text-gray-400">
                  {periodStats.receiptsCount} nota(s) no período selecionado
                </span>
              ) : periodStats.total > 0 ? (
                <>
                  <span className="font-semibold text-green-600 dark:text-green-400">retomada</span>
                  <span className="text-brand-light-text dark:text-gray-400">{periodStats.comparisonLabel}</span>
                </>
              ) : (
                <span className="text-gray-400">sem compras no período</span>
              )}
            </div>

            {/* If custom period is active, display compact date inputs inside card */}
            {periodFilter === 'custom' && (
              <div className="mt-3 pt-2.5 border-t border-rose-100 dark:border-gray-700 flex flex-wrap items-center gap-1.5 text-[11px] animate-fade-in">
                <span className="text-brand-light-text dark:text-gray-400 font-medium">De:</span>
                <input
                  type="date"
                  value={customStartDate}
                  onChange={(e) => setCustomStartDate(e.target.value)}
                  className="px-3 py-2 min-h-11 bg-rose-50 dark:bg-gray-700 border border-rose-200 dark:border-gray-600 rounded-md text-brand-text dark:text-gray-200 outline-none text-base focus:ring-1 focus:ring-brand-primary"
                />
                <span className="text-brand-light-text dark:text-gray-400 font-medium">Até:</span>
                <input
                  type="date"
                  value={customEndDate}
                  onChange={(e) => setCustomEndDate(e.target.value)}
                  className="px-3 py-2 min-h-11 bg-rose-50 dark:bg-gray-700 border border-rose-200 dark:border-gray-600 rounded-lg text-brand-text dark:text-gray-200 outline-none text-base focus:ring-1 focus:ring-brand-primary"
                />
              </div>
            )}
          </div>
        </div>

        {/* Card 2: Insumos Comprados no Período */}
        <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-6 rounded-2xl shadow-lg border border-rose-100 dark:border-gray-700 flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-brand-light-text dark:text-gray-400">
              {periodStats.itemsTitle}
            </span>
            <div className="p-2.5 bg-purple-500/10 text-purple-600 dark:text-purple-400 rounded-xl">
              <BoxIcon className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4">
            <p className="text-3xl font-bold text-brand-text dark:text-white">
              {periodStats.itemsCount}
            </p>
            <p className="text-xs text-brand-light-text dark:text-gray-400 mt-1">
              linhas de itens em {periodStats.receiptsCount} nota{periodStats.receiptsCount !== 1 ? 's' : ''}
            </p>
          </div>
        </div>

        {/* Card 3: Total Geral Acumulado */}
        <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-6 rounded-2xl shadow-lg border border-rose-100 dark:border-gray-700 flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-brand-light-text dark:text-gray-400">
              Total Histórico
            </span>
            <div className="p-2.5 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 rounded-xl">
              <ChartBarIcon className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4">
            <p className="text-3xl font-bold text-brand-text dark:text-white">
              {formatCurrency(totalAllTime)}
            </p>
            <p className="text-xs text-brand-light-text dark:text-gray-400 mt-1">
              {receipts.length} cupons / {totalAllItems} linhas de itens no total
            </p>
          </div>
        </div>

        {/* Card 4: Ticket Médio */}
        <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-6 rounded-2xl shadow-lg border border-rose-100 dark:border-gray-700 flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-brand-light-text dark:text-gray-400">
              Ticket Médio
            </span>
            <div className="p-2.5 bg-amber-500/10 text-amber-600 dark:text-amber-400 rounded-xl">
              <SparklesIcon className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4">
            <p className="text-3xl font-bold text-brand-text dark:text-white">
              {formatCurrency(averageTicket)}
            </p>
            <p className="text-xs text-brand-light-text dark:text-gray-400 mt-1">
              gasto médio por compra realizada (sem cupons de R$ 0,00)
            </p>
          </div>
        </div>
      </div>

      {/* Analytics Row: Monthly Evolution Chart + Top Suppliers */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 min-w-0 max-w-full">
        {/* Monthly Purchases Evolution Chart */}
        <div className="lg:col-span-2 bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-4 sm:p-6 rounded-3xl shadow-lg border border-rose-100 dark:border-gray-700 flex flex-col justify-between min-w-0 max-w-full overflow-hidden">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
              <h2 className="font-display text-lg sm:text-xl font-bold text-brand-text dark:text-rose-100 flex items-center gap-2">
                <ChartBarIcon className="w-5 h-5 text-brand-primary flex-shrink-0" />
                <span className="truncate">Evolução Mensal (6 Meses)</span>
              </h2>
              <span className="text-xs text-brand-light-text dark:text-gray-400">Valores em R$</span>
            </div>

            {/* Resumo do período (modelo aprovado) */}
            <div className="grid grid-cols-3 gap-2 sm:gap-3 mb-4">
              <div className="bg-rose-50/70 dark:bg-gray-700/50 rounded-2xl px-3 py-2.5 min-w-0">
                <p className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-brand-light-text dark:text-gray-400">
                  Total no período
                </p>
                <p className="text-sm sm:text-base font-bold text-brand-text dark:text-white truncate">
                  {formatCurrency(periodTotal)}
                </p>
                <p className="text-[10px] text-gray-400 truncate">
                  {last6Months[0].label} – {last6Months[last6Months.length - 1].label}
                </p>
              </div>
              <div className="bg-rose-50/70 dark:bg-gray-700/50 rounded-2xl px-3 py-2.5 min-w-0">
                <p className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-brand-light-text dark:text-gray-400">
                  Média mensal
                </p>
                <p className="text-sm sm:text-base font-bold text-brand-text dark:text-white truncate">
                  {formatCurrency(monthlyAverage)}
                </p>
                <p className="text-[10px] text-gray-400 truncate">meses com compras</p>
              </div>
              <div className="bg-rose-50/70 dark:bg-gray-700/50 rounded-2xl px-3 py-2.5 min-w-0">
                <p className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-brand-light-text dark:text-gray-400">
                  Maior mês
                </p>
                <p className="text-sm sm:text-base font-bold text-brand-primary truncate">
                  {maxMonth.total > 0 ? formatCurrency(maxMonth.total) : '—'}
                </p>
                <p className="text-[10px] text-gray-400 truncate">{maxMonth.total > 0 ? maxMonth.label : '—'}</p>
              </div>
            </div>

            {/* Controles do gráfico: estilo + toggles */}
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <div
                className="flex rounded-xl bg-rose-50 dark:bg-gray-700 p-1 gap-1"
                role="group"
                aria-label="Estilo do gráfico"
              >
                {(
                  [
                    { key: 'barras', label: 'Barras' },
                    { key: 'area', label: 'Área' },
                    { key: 'linha', label: 'Linha' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.key}
                    type="button"
                    aria-pressed={chartStyle === opt.key}
                    onClick={() => setChartStyle(opt.key)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${
                      chartStyle === opt.key
                        ? 'bg-brand-primary text-white shadow-sm'
                        : 'text-brand-light-text dark:text-gray-300 hover:bg-rose-100 dark:hover:bg-gray-600'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  aria-pressed={showChartAverage}
                  onClick={() => setShowChartAverage((v) => !v)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${
                    showChartAverage
                      ? 'bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200'
                      : 'bg-rose-50 dark:bg-gray-700 text-brand-light-text dark:text-gray-300'
                  }`}
                >
                  Média
                </button>
                <button
                  type="button"
                  aria-pressed={showChartValues}
                  onClick={() => setShowChartValues((v) => !v)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${
                    showChartValues
                      ? 'bg-rose-100 dark:bg-rose-900/50 text-brand-primary dark:text-rose-200'
                      : 'bg-rose-50 dark:bg-gray-700 text-brand-light-text dark:text-gray-300'
                  }`}
                >
                  Valores
                </button>
              </div>
            </div>

            {/* Gráfico SVG: escala real com origem em zero, sem trilha rosa fixa */}
            <svg
              viewBox={`0 0 ${CHART_W} ${CHART_H}`}
              className="w-full h-auto select-none"
              role="img"
              aria-label="Evolução mensal de compras dos últimos 6 meses"
            >
              <defs>
                <linearGradient id="precifyBarGradient" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#FB7185" />
                  <stop offset="100%" stopColor="#E11D48" />
                </linearGradient>
                <linearGradient id="precifyAreaFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#E11D48" stopOpacity="0.28" />
                  <stop offset="100%" stopColor="#E11D48" stopOpacity="0" />
                </linearGradient>
              </defs>

              {/* Grade + eixo Y */}
              {chartTicks.map((t) => (
                <g key={t}>
                  <line
                    x1={PLOT_LEFT}
                    x2={CHART_W - PLOT_RIGHT}
                    y1={chartY(t)}
                    y2={chartY(t)}
                    className="stroke-rose-100 dark:stroke-gray-700"
                    strokeWidth={t === 0 ? 1.5 : 1}
                  />
                  <text
                    x={PLOT_LEFT - 8}
                    y={chartY(t) + 3.5}
                    textAnchor="end"
                    className="fill-gray-400 text-[10px] font-medium"
                  >
                    {formatTickLabel(t)}
                  </text>
                </g>
              ))}

              {/* Linha tracejada da média */}
              {showChartAverage && monthlyAverage > 0 && (
                <g>
                  <line
                    x1={PLOT_LEFT}
                    x2={CHART_W - PLOT_RIGHT}
                    y1={chartY(chartAverage)}
                    y2={chartY(chartAverage)}
                    stroke="#D97706"
                    strokeWidth={1.5}
                    strokeDasharray="6 4"
                  />
                  <rect
                    x={averagePillX}
                    y={Math.max(0, chartY(chartAverage) - 25)}
                    width={102}
                    height={17}
                    rx={8.5}
                    className="fill-amber-100 dark:fill-amber-900/60"
                  />
                  <text
                    x={averagePillX + 51}
                    y={Math.max(0, chartY(chartAverage) - 25) + 12}
                    textAnchor="middle"
                    className="fill-amber-800 dark:fill-amber-200 text-[10px] font-bold"
                  >
                    média {formatShortCurrency(monthlyAverage)}
                  </text>
                </g>
              )}

              {/* Barras */}
              {chartStyle === 'barras' &&
                last6Months.map((m, i) => {
                  const cx = chartX(i);
                  const isSelected = selectedChartMonth !== null && m.key === selectedChartMonth.key;
                  const isMax = m.key === maxMonth.key && m.total > 0;
                  if (m.total <= 0) {
                    return (
                      <g
                        key={m.key}
                        onClick={() => setSelectedChartMonthKey(m.key)}
                        className="cursor-pointer"
                      >
                        {showChartValues && (
                          <text
                            x={cx}
                            y={chartY(0) - 16}
                            textAnchor="middle"
                            className="fill-gray-400 text-[10px] font-semibold"
                          >
                            sem compras
                          </text>
                        )}
                        <rect
                          x={cx - 22}
                          y={chartY(0) - 5}
                          width={44}
                          height={5}
                          rx={2.5}
                          className="fill-rose-100 dark:fill-gray-700"
                          stroke="#FDA4AF"
                          strokeWidth={1}
                          strokeDasharray="3 2"
                        />
                        {isSelected && (
                          <rect
                            x={cx - 26}
                            y={chartY(0) - 9}
                            width={52}
                            height={13}
                            rx={6.5}
                            fill="none"
                            stroke="#E11D48"
                            strokeWidth={1.5}
                          />
                        )}
                      </g>
                    );
                  }
                  return (
                    <g
                      key={m.key}
                      onClick={() => setSelectedChartMonthKey(m.key)}
                      className="cursor-pointer"
                    >
                      {showChartValues && (
                        <text
                          x={cx}
                          y={chartY(m.total) - 7}
                          textAnchor="middle"
                          className="fill-brand-text dark:fill-gray-200 text-[11px] font-bold stroke-white dark:stroke-gray-800"
                          style={{ paintOrder: 'stroke', strokeWidth: 3 }}
                        >
                          {formatShortCurrency(m.total)}
                        </text>
                      )}
                      <rect
                        x={cx - 22}
                        y={chartY(m.total)}
                        width={44}
                        height={chartY(0) - chartY(m.total)}
                        rx={6}
                        fill={isMax ? 'url(#precifyBarGradient)' : '#FDA4AF'}
                        stroke={isSelected ? '#E11D48' : 'none'}
                        strokeWidth={isSelected ? 2 : 0}
                      />
                    </g>
                  );
                })}

              {/* Área / Linha */}
              {(chartStyle === 'area' || chartStyle === 'linha') && (
                <g>
                  {chartStyle === 'area' && <path d={chartAreaPath} fill="url(#precifyAreaFill)" />}
                  <path
                    d={`M ${chartLinePoints}`}
                    fill="none"
                    stroke="#E11D48"
                    strokeWidth={2.5}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                  {last6Months.map((m, i) => {
                    const cx = chartX(i);
                    const cy = chartY(m.total);
                    const isSelected = selectedChartMonth !== null && m.key === selectedChartMonth.key;
                    return (
                      <g
                        key={m.key}
                        onClick={() => setSelectedChartMonthKey(m.key)}
                        className="cursor-pointer"
                      >
                        {showChartValues && m.total > 0 && (
                          <text
                            x={cx}
                            y={cy - 10}
                            textAnchor="middle"
                            className="fill-brand-text dark:fill-gray-200 text-[11px] font-bold stroke-white dark:stroke-gray-800"
                            style={{ paintOrder: 'stroke', strokeWidth: 3 }}
                          >
                            {formatShortCurrency(m.total)}
                          </text>
                        )}
                        {showChartValues && m.total <= 0 && (
                          <text
                            x={cx}
                            y={cy - 10}
                            textAnchor="middle"
                            className="fill-gray-400 text-[10px] font-semibold"
                          >
                            sem compras
                          </text>
                        )}
                        <circle
                          cx={cx}
                          cy={cy}
                          r={isSelected ? 6 : 4}
                          fill={m.total > 0 ? '#E11D48' : '#FFFFFF'}
                          stroke={m.total > 0 ? '#FFFFFF' : '#E11D48'}
                          strokeWidth={2}
                        />
                      </g>
                    );
                  })}
                </g>
              )}

              {/* Eixo X */}
              {last6Months.map((m, i) => (
                <text
                  key={m.key}
                  x={chartX(i)}
                  y={CHART_H - 14}
                  textAnchor="middle"
                  className={`text-[10px] sm:text-[11px] font-semibold uppercase ${
                    m.key === currentMonthKey
                      ? 'fill-brand-primary font-bold'
                      : 'fill-gray-400'
                  }`}
                >
                  {m.label}
                </text>
              ))}
            </svg>

            {/* Botões dos meses */}
            <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Selecionar mês">
              {last6Months.map((m) => (
                <button
                  key={m.key}
                  type="button"
                  aria-pressed={selectedChartMonth?.key === m.key}
                  onClick={() => setSelectedChartMonthKey(m.key)}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold uppercase transition ${
                    selectedChartMonth?.key === m.key
                      ? 'bg-brand-primary text-white shadow-sm'
                      : 'bg-rose-50 dark:bg-gray-700 text-brand-light-text dark:text-gray-300 hover:bg-rose-100 dark:hover:bg-gray-600'
                  }`}
                >
                  {m.label}
                  {m.key === currentMonthKey ? ' • atual' : ''}
                </button>
              ))}
            </div>
          </div>

          {/* Detalhe do mês selecionado — com a janela zerada nenhum mês
              vem pré-selecionado: mostra "sem compras" (rodada 2). */}
          <div className="mt-3 bg-rose-50/70 dark:bg-gray-700/50 rounded-2xl px-4 py-3">
            {selectedChartMonth === null ? (
              <p className="text-sm text-brand-light-text dark:text-gray-400 text-center py-2">
                Sem compras nos últimos 6 meses. Selecione um mês acima para ver o detalhe.
              </p>
            ) : (
              <>
            <div className="flex items-center justify-between gap-2">
              <p className="font-display font-bold text-brand-text dark:text-rose-100 flex items-center gap-2 flex-wrap">
                {selectedChartMonth.label.toUpperCase()}
                {selectedChartMonth.key === currentMonthKey && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-brand-primary text-white">
                    ATUAL
                  </span>
                )}
                {selectedChartMonth.key === maxMonth.key && selectedChartMonth.total > 0 && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200">
                    MAIOR MÊS
                  </span>
                )}
              </p>
              <p className="text-lg font-bold text-brand-primary whitespace-nowrap">
                {formatCurrency(selectedChartMonth.total)}
              </p>
            </div>
            <div className="mt-2 grid grid-cols-3 gap-2 text-center">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-wider text-brand-light-text dark:text-gray-400">
                  Do total
                </p>
                <p className="text-sm font-bold text-brand-text dark:text-gray-200">
                  {selectedChartShare.toLocaleString('pt-BR', {
                    minimumFractionDigits: 1,
                    maximumFractionDigits: 1,
                  })}
                  %
                </p>
              </div>
              <div>
                <p className="text-[10px] font-bold uppercase tracking-wider text-brand-light-text dark:text-gray-400">
                  Vs. média
                </p>
                <p className="text-sm font-bold text-brand-text dark:text-gray-200">
                  {selectedChartVsAverage > 0
                    ? `+ ${formatCurrency(selectedChartVsAverage)}`
                    : selectedChartVsAverage < 0
                      ? `− ${formatCurrency(Math.abs(selectedChartVsAverage))}`
                      : formatCurrency(0)}
                </p>
              </div>
              <div>
                <p className="text-[10px] font-bold uppercase tracking-wider text-brand-light-text dark:text-gray-400">
                  Variação
                </p>
                <p className="text-sm font-bold text-brand-text dark:text-gray-200">
                  {selectedChartVariationLabel}
                </p>
              </div>
            </div>
              </>
            )}
          </div>

          <div className="mt-3 text-xs text-brand-light-text dark:text-gray-400">
            <span className="text-[11px]">💡 Atualizado a cada cupom importado</span>
          </div>
        </div>

        {/* Top Suppliers Breakdown */}
        <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-4 sm:p-6 rounded-3xl shadow-lg border border-rose-100 dark:border-gray-700 flex flex-col justify-between min-w-0 max-w-full overflow-hidden">
          <div className="min-w-0">
            <h2 className="font-display text-lg sm:text-xl font-bold text-brand-text dark:text-rose-100 mb-4 flex items-center gap-2">
              <ShoppingBagIcon className="w-5 h-5 text-brand-primary flex-shrink-0" />
              <span className="truncate">Principais Fornecedores</span>
            </h2>
            {/* O Top Fornecedores é histórico, ao lado do gráfico de 6 meses
                (R18): deixar explícito que cobre todo o período. */}
            <p className="-mt-3 mb-4 text-[11px] text-gray-400">Todo o período (histórico)</p>

            {topSuppliers.length === 0 ? (
              <div className="py-8 text-center text-gray-400 text-xs">
                Nenhum fornecedor registrado ainda. Escaneie seu primeiro cupom fiscal para ver a distribuição!
              </div>
            ) : (
              <div className="space-y-4">
                {topSuppliers.map((supplier, idx) => {
                  const share = totalAllTime > 0 ? (supplier.total / totalAllTime) * 100 : 0;
                  return (
                    <div key={supplier.name} className="space-y-1.5">
                      <div className="flex justify-between text-xs font-semibold">
                        <span className="text-brand-text dark:text-gray-200 truncate max-w-[170px]">
                          {idx + 1}. {supplier.name}
                        </span>
                        <span className="text-brand-primary font-bold">{formatCurrency(supplier.total)}</span>
                      </div>
                      <div className="w-full bg-rose-100 dark:bg-gray-700 h-2 rounded-full overflow-hidden">
                        <div
                          style={{ width: `${share}%` }}
                          className="bg-brand-primary h-full rounded-full transition-all duration-500"
                        />
                      </div>
                      <div className="flex justify-between text-[10px] text-gray-400">
                        <span>{supplier.count} cupons</span>
                        <span>{share.toFixed(0)}% do total</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="mt-4 pt-3 border-t border-rose-100 dark:border-gray-700 text-xs text-center text-brand-light-text dark:text-gray-400">
            Total de {supplierCount} estabelecimentos cadastrados
          </div>
        </div>
      </div>

      {/* Receipts History Section */}
      <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-6 rounded-3xl shadow-lg border border-rose-100 dark:border-gray-700 space-y-6">
        <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
          <div>
            <h2 className="font-display text-2xl font-bold text-brand-text dark:text-rose-100">
              Histórico de Cupons Fiscais
            </h2>
            <p className="text-xs text-brand-light-text dark:text-gray-400">
              Consulte notas fiscais salvas, confira itens adquiridos e vincule produtos a cadastros existentes.
            </p>
          </div>

          {/* Filters & Search */}
          <div className="flex flex-wrap items-center gap-3 w-full md:w-auto">
            {/* Search Input */}
            <div className="relative flex-1 sm:w-64">
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Buscar fornecedor ou item..."
                className="w-full pl-9 pr-3 py-2 text-xs bg-rose-50/60 dark:bg-gray-700 border border-rose-200 dark:border-gray-600 rounded-xl focus:ring-2 focus:ring-brand-primary outline-none"
              />
              <SearchIcon className="w-4 h-4 text-gray-400 absolute left-3 top-2.5" />
            </div>

            {/* Month Filter */}
            <select
              value={selectedMonth}
              onChange={(e) => setSelectedMonth(e.target.value)}
              className="px-3 py-2 text-xs bg-rose-50/60 dark:bg-gray-700 border border-rose-200 dark:border-gray-600 rounded-xl font-medium focus:ring-2 focus:ring-brand-primary outline-none"
            >
              <option value="all">Todos os Meses</option>
              {Object.keys(monthlyStats)
                .sort((a, b) => b.localeCompare(a))
                .map((m) => (
                  <option key={m} value={m}>
                    {formatMonthKeyLabel(m)}
                  </option>
                ))}
            </select>
          </div>
        </div>

        {/* Empty State: "sem cupons" e "busca sem resultado" são estados
            diferentes (R9) — com cupons salvos mas filtro sem casa, mostrar
            "Nenhum cupom bate com essa busca" + botão de limpar o filtro. */}
        {filteredReceipts.length === 0 ? (
          receipts.length > 0 ? (
            <div className="py-12 border-2 border-dashed border-rose-200 dark:border-gray-700 rounded-3xl flex flex-col items-center justify-center text-center p-6 bg-rose-50/20 dark:bg-gray-900/20">
              <div className="p-4 bg-rose-100 dark:bg-gray-700 rounded-full text-brand-primary mb-4">
                <SearchIcon className="w-10 h-10" />
              </div>
              <h3 className="font-display text-xl font-bold text-brand-text dark:text-rose-100">
                Nenhum cupom bate com essa busca
              </h3>
              <p className="text-xs text-brand-light-text dark:text-gray-400 max-w-md mt-1 mb-6">
                Nenhum cupom corresponde ao termo ou ao mês selecionado. Tente outra busca ou limpe o filtro para ver todos os cupons.
              </p>
              <button
                type="button"
                onClick={() => {
                  setSearchTerm('');
                  setSelectedMonth('all');
                }}
                className="py-2.5 px-5 bg-brand-primary hover:bg-rose-600 text-white font-bold text-xs sm:text-sm rounded-xl shadow-md transition"
              >
                Limpar busca
              </button>
            </div>
          ) : (
          <div className="py-12 border-2 border-dashed border-rose-200 dark:border-gray-700 rounded-3xl flex flex-col items-center justify-center text-center p-6 bg-rose-50/20 dark:bg-gray-900/20">
            <div className="p-4 bg-rose-100 dark:bg-gray-700 rounded-full text-brand-primary mb-4">
              <QrCodeIcon className="w-10 h-10" />
            </div>
            <h3 className="font-display text-xl font-bold text-brand-text dark:text-rose-100">
              Nenhum cupom fiscal encontrado
            </h3>
            <p className="text-xs text-brand-light-text dark:text-gray-400 max-w-md mt-1 mb-6">
              Comece agora mesmo escaneando o QR Code da nota fiscal com a câmera do celular ou subindo uma foto/arquivo do cupom.
            </p>
            <div className="flex flex-wrap items-center justify-center gap-3">
              <button
                type="button"
                onClick={() => setIsCameraModalOpen(true)}
                className="py-2.5 px-5 bg-brand-primary hover:bg-rose-600 text-white font-bold text-xs sm:text-sm rounded-xl shadow-md transition flex items-center gap-2"
              >
                <CameraIcon className="w-4 h-4" />
                Escanear com Câmera
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="py-2.5 px-5 bg-white dark:bg-gray-700 border border-rose-200 dark:border-gray-600 text-brand-text dark:text-gray-200 font-semibold text-xs sm:text-sm rounded-xl shadow-sm transition flex items-center gap-2"
              >
                <ArrowUpTrayIcon className="w-4 h-4 text-brand-primary" />
                Subir Foto de Cupom
              </button>
            </div>
          </div>
          )
        ) : (
          <>
            {/* Mobile Cards View (< md) */}
            <div className="grid grid-cols-1 gap-3 md:hidden">
              {filteredReceipts.map((receipt) => {
                const formattedDate = receipt.date
                  ? new Date(receipt.date + 'T12:00:00').toLocaleDateString('pt-BR', {
                      day: '2-digit',
                      month: '2-digit',
                      year: 'numeric'
                    })
                  : 'Sem data';
                const itemLinesCount = (receipt.items || []).length;

                return (
                  <div
                    key={receipt.id}
                    onClick={() => {
                      setActiveReceiptForDetails(receipt);
                      setIsDetailsModalOpen(true);
                    }}
                    className="p-4 bg-rose-50/40 dark:bg-gray-700/50 rounded-2xl border border-rose-100 dark:border-gray-700 space-y-3 cursor-pointer active:scale-[0.99] transition"
                  >
                    <div className="flex justify-between items-start">
                      <div>
                        <h4 className="font-bold text-base text-brand-text dark:text-white leading-tight">
                          {receipt.supplier}
                        </h4>
                        <div className="text-xs text-brand-light-text dark:text-gray-400 mt-0.5">
                          {formattedDate} • {receipt.paymentMethod || 'Não informado'}
                        </div>
                      </div>
                      <span className="font-bold text-lg text-brand-primary">
                        {formatCurrency(receipt.totalAmount)}
                      </span>
                    </div>

                    <div className="flex justify-between items-center pt-2 border-t border-rose-100 dark:border-gray-600">
                      <span className="px-2.5 py-1 bg-white dark:bg-gray-800 text-brand-primary dark:text-rose-200 rounded-lg text-xs font-bold border border-rose-100 dark:border-gray-700">
                        {itemLinesCount} {itemLinesCount === 1 ? 'linha de item' : 'linhas de itens'}
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveReceiptForDetails(receipt);
                          setIsDetailsModalOpen(true);
                        }}
                        className="min-h-11 py-2 px-3 bg-brand-primary/10 hover:bg-brand-primary/20 text-brand-primary dark:text-rose-200 text-xs font-bold rounded-xl transition"
                      >
                        Ver Detalhes →
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Desktop Table View (>= md) */}
            <div className="hidden md:block overflow-x-auto rounded-2xl border border-rose-100 dark:border-gray-700">
              <table className="w-full text-left text-xs sm:text-sm">
                <thead className="bg-rose-50/60 dark:bg-gray-700/60 text-brand-light-text dark:text-gray-300 font-semibold border-b border-rose-100 dark:border-gray-700">
                  <tr>
                    <th className="p-3.5">Data</th>
                    <th className="p-3.5">Fornecedor / Loja</th>
                    <th className="p-3.5">Insumos</th>
                    <th className="p-3.5">Pagamento</th>
                    <th className="p-3.5 text-right">Valor Total</th>
                    <th className="p-3.5 text-center">Ações</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-rose-100/60 dark:divide-gray-700/60">
                  {filteredReceipts.map((receipt) => {
                    const formattedDate = receipt.date
                      ? new Date(receipt.date + 'T12:00:00').toLocaleDateString('pt-BR', {
                          day: '2-digit',
                          month: '2-digit',
                          year: 'numeric'
                        })
                      : 'Sem data';
                    const itemLinesCount = (receipt.items || []).length;

                    return (
                      <tr
                        key={receipt.id}
                        className="hover:bg-rose-50/40 dark:hover:bg-gray-700/40 transition cursor-pointer"
                        onClick={() => {
                          setActiveReceiptForDetails(receipt);
                          setIsDetailsModalOpen(true);
                        }}
                      >
                        <td className="p-3.5 font-mono text-xs text-brand-light-text dark:text-gray-400">
                          {formattedDate}
                        </td>
                        <td className="p-3.5 font-semibold text-brand-text dark:text-white">
                          <div>{receipt.supplier}</div>
                          {receipt.cnpj && (
                            <div className="text-[11px] text-gray-400 font-mono">{receipt.cnpj}</div>
                          )}
                        </td>
                        <td className="p-3.5">
                          <span className="px-2.5 py-1 bg-rose-100/70 dark:bg-gray-700 text-brand-primary dark:text-rose-200 rounded-lg text-xs font-bold">
                            {itemLinesCount} linhas de itens
                          </span>
                        </td>
                        <td className="p-3.5 text-gray-600 dark:text-gray-300 text-xs">
                          {receipt.paymentMethod || 'Não informado'}
                        </td>
                        <td className="p-3.5 text-right font-bold text-brand-primary text-sm sm:text-base">
                          {formatCurrency(receipt.totalAmount)}
                        </td>
                        <td
                          className="p-3.5 text-center"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            onClick={() => {
                              setActiveReceiptForDetails(receipt);
                              setIsDetailsModalOpen(true);
                            }}
                            className="py-1 px-3 bg-rose-50 hover:bg-rose-100 dark:bg-gray-700 dark:hover:bg-gray-600 text-brand-primary dark:text-rose-200 text-xs font-semibold rounded-lg transition mr-1.5"
                          >
                            Ver Detalhes
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* Camera Scanning & Snapshot Modal */}
      <CameraReceiptModal
        isOpen={isCameraModalOpen}
        onClose={() => setIsCameraModalOpen(false)}
        onScanSuccess={handleScanQrSuccess}
        onCapturePhoto={handleCapturePhotoFromCamera}
        onParsedReceipt={(parsed) => {
          setIsCameraModalOpen(false);
          setCurrentParsedReceipt(parsed);
          setIsReviewModalOpen(true);
        }}
      />

      {/* Review & Link Products Modal */}
      {isReviewModalOpen && currentParsedReceipt && (
        <ReviewReceiptModal
          isOpen={isReviewModalOpen}
          onClose={() => {
            setIsReviewModalOpen(false);
            setCurrentParsedReceipt(null);
          }}
          initialReceipt={currentParsedReceipt}
          existingReceipts={receipts}
          existingIngredients={ingredients}
          existingPackaging={packaging}
          existingEquipment={equipment}
          onConfirm={handleConfirmReview}
        />
      )}

      {/* Confirmação "salvar mesmo assim" da duplicata (R3/R9): o
          ConfirmModal tem z-50 e o ReviewReceiptModal z-[99999] — o wrapper
          com z superior o mantém acima da revisão, que continua aberta por
          baixo (cancelar volta para ela sem perder os dados). */}
      {pendingDuplicateSave && (
        <div className="relative z-[100000]">
          <ConfirmModal
            isOpen
            title="Cupom possivelmente duplicado"
            message={'Já existe um cupom do mesmo fornecedor, na mesma data e com o mesmo total. Toque em "Salvar mesmo assim" somente se forem duas compras iguais no mesmo dia.'}
            confirmText="Salvar mesmo assim"
            onConfirm={() => {
              const p = pendingDuplicateSave;
              setPendingDuplicateSave(null);
              saveConfirmedReceipt(p.receipt, p.newIngs, p.updatedIngs, p.newPkgs, p.updatedPkgs, p.newEquips, p.updatedEquips);
            }}
            onCancel={() => setPendingDuplicateSave(null)}
          />
        </div>
      )}

      {/* Receipt Details Modal */}
      {isDetailsModalOpen && activeReceiptForDetails && (
        <ReceiptDetailsModal
          receipt={activeReceiptForDetails}
          onClose={() => {
            setIsDetailsModalOpen(false);
            setActiveReceiptForDetails(null);
          }}
          onDelete={(id) => {
            onDeleteReceipt(id);
            setIsDetailsModalOpen(false);
            setActiveReceiptForDetails(null);
          }}
        />
      )}
    </div>
  );
};
