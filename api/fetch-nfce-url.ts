import type { Request, Response } from 'express';
import { GoogleGenAI, Type } from '@google/genai';
import { safeParseFloat } from '../components/utils';

let aiClient: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('A chave de API GEMINI_API_KEY não foi encontrada nas variáveis de ambiente.');
  }
  if (!aiClient) {
    aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build'
        }
      }
    });
  }
  return aiClient;
}

// ---------------------------------------------------------------------------
// Helpers compartilhados com o servidor local (server.ts), que importa
// destas funções para manter os dois parsers alinhados (M8).
// ---------------------------------------------------------------------------

/** Prazo máximo da consulta HTTP à SEFAZ (L25). */
export const SEFAZ_FETCH_TIMEOUT_MS = 15000;

/** Únicos domínios aceitos na consulta de NFC-e (L25 — proteção contra SSRF). */
const SEFAZ_ALLOWED_HOSTS = new Set(['nfce.fazenda.sp.gov.br', 'www.nfce.fazenda.sp.gov.br']);

/** Aceita só URLs https do portal da SEFAZ-SP (com ou sem `www`). */
export function isAllowedSefazUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    return SEFAZ_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export const EMPTY_HASH_ERROR =
  'A URL do QR code está incompleta: o código da NFC-e (hash) está vazio. Confira o QR code ou copie o link direto da página da SEFAZ.';

/**
 * Rejeição antecipada de URL com hash vazio (rodada 3, BAIXO): a SEFAZ
 * rejeita a consulta quando o parâmetro `p` (chave/hash da NFC-e) vem
 * vazio — ex.: `...ConsultaQRCode.aspx?p=` — ou quando a URL termina
 * num fragmento `#` vazio. Rejeitar antes do fetch poupa a requisição
 * e a chamada de IA do fallback.
 */
export function hasEmptySefazHash(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.searchParams.has('p')) {
      const p = parsed.searchParams.get('p');
      if (p === null || p.trim() === '') return true;
    }
    // Fragmento vazio: a URL termina em `#` sem nada depois.
    if (rawUrl.includes('#') && parsed.hash === '') return true;
    return false;
  } catch {
    return false;
  }
}

export interface SefazBlockInfo {
  /** Página de CAPTCHA / bloqueio genérico da SEFAZ. */
  isCaptchaOrBlocked: boolean;
  /** Página de 244 bytes da Akamai ("The requested URL was rejected..."). */
  isAkamaiBlocked: boolean;
}

/**
 * Detecta páginas de bloqueio da SEFAZ (L24).
 * A página da Akamai tem só 244 bytes e o texto "The requested URL was
 * rejected..." — sem esse casamento ela caía no fallback Gemini com a
 * página de erro e o aviso falava em CAPTCHA à toa.
 */
export function detectSefazBlock(html: string): SefazBlockInfo {
  const isAkamaiBlocked = /The requested URL was rejected/i.test(html);
  const isCaptchaOrBlocked =
    /g-recaptcha|hcaptcha|recaptcha|captcha|Acesso Restrito|bloqueio|robot|Consulte mais tarde/i.test(html) ||
    (/Consulta Publica/i.test(html) && !/Item/i.test(html));
  return { isCaptchaOrBlocked, isAkamaiBlocked };
}

/**
 * Classificação de item por palavras-chave (M31).
 * Definição canônica: `services/receiptScanner.ts` (pacote A) — esta lista é
 * um espelho dela (união das listas de cliente e servidor + extras) e deve
 * ser mantida consistente com ela na integração. `forma`/`forminha` ficam
 * em EMBALAGEM; `equipamento` cobre utensílios/equipamentos de cozinha.
 */
const EQUIPMENT_KEYWORDS = [
  // Lista canônica espelhada de services/receiptScanner.ts (M31) — manter
  // as duas sincronizadas na integração.
  'batedeira', 'batedor', 'balanca', 'balança', 'cortador', 'espátula',
  'espatula', 'forno', 'fouet', 'frigideira', 'liquidificador', 'mixer',
  'panela', 'pincel', 'processador', 'termometro', 'termômetro'
];

const PACKAGING_KEYWORDS = [
  // União das listas do cliente (services/receiptScanner.ts) e do servidor.
  // "luva" e "bem casado" (rodada 2, F5) — espelho da lista canônica; "emb"
  // sozinho NÃO entra (casa com qualquer palavra com "emb").
  'embalag', 'embalagem', 'caixa', 'sacola', 'saco', 'fita', 'laco', 'laço',
  'pote', 'copo', 'tampa', 'prato', 'bandeja', 'tabuleiro', 'forma', 'forminha',
  'papel arroz', 'papel', 'acetato', 'filme', 'etiqueta', 'tag', 'adesivo',
  'tubete', 'cake board', 'bobina', 'rolo', 'blister', 'canudo', 'kraft',
  'cetim', 'fitilho', 'luva', 'bem casado'
];

export function guessCategory(name: string): 'ingredient' | 'packaging' | 'equipment' {
  const lower = name.toLowerCase();
  if (EQUIPMENT_KEYWORDS.some((k) => lower.includes(k))) return 'equipment';
  // "EMB" é a abreviatura de embalagem no cupom (EMB BEM CASADO, EMB BOLO
  // GELADO) — só como palavra inteira: "emb" solto casaria com "novembro"
  // ou "dezembro" (rodada 2, F5). Espelho de services/receiptScanner.ts.
  if (/\bemb\b/.test(lower)) return 'packaging';
  if (PACKAGING_KEYWORDS.some((k) => lower.includes(k))) return 'packaging';
  return 'ingredient';
}

function guessPackageSpecs(rawName: string, unit: string, quantity: number, unitPrice: number, totalPrice: number) {
  const lower = rawName.toLowerCase();
  const gMatch = lower.match(/(\d+[\d.,]*)\s*(?:g|gr|gramas)\b/);
  if (gMatch) return { amount: safeParseFloat(gMatch[1]), unit: 'g' };
  const kgMatch = lower.match(/(\d+[\d.,]*)\s*(?:kg|quilos)\b/);
  if (kgMatch) return { amount: safeParseFloat(kgMatch[1]) * 1000, unit: 'g' };
  const mlMatch = lower.match(/(\d+[\d.,]*)\s*(?:ml|mls)\b/);
  if (mlMatch) return { amount: safeParseFloat(mlMatch[1]), unit: 'ml' };
  const lMatch = lower.match(/(\d+[\d.,]*)\s*(?:l|litros?)\b/);
  if (lMatch) return { amount: safeParseFloat(lMatch[1]) * 1000, unit: 'ml' };
  const mMatch = lower.match(/(\d+[\d.,]*)\s*(?:m|metros)\b/);
  if (mMatch) return { amount: safeParseFloat(mMatch[1]), unit: 'm' };
  const undMatch = lower.match(/(\d+[\d.,]*)\s*(?:und|un|unid)\b/);
  if (undMatch) return { amount: safeParseFloat(undMatch[1]), unit: 'un' };
  return { amount: 1, unit: unit.toLowerCase() === 'kg' ? 'kg' : 'un' };
}

/**
 * Data de emissão da NFC-e, SOMENTE da linha "Emissão:" (M13/L26).
 * Sem linha de emissão, devolve '' (sem data) — nunca inventa dia 01 nem
 * usa a primeira data qualquer do HTML (ex.: data de autorização).
 */
export function extractEmissionDate(html: string): string {
  const dateMatch =
    html.match(/Emiss[aã]o:\s*<\/strong>\s*(\d{2})\/(\d{2})\/(\d{4})/i) ||
    html.match(/Emiss[aã]o:\s*(?:<[^>]+>\s*)?(\d{2})\/(\d{2})\/(\d{4})/i);
  if (!dateMatch) return '';
  return `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}`;
}

/** Limpa o HTML da SEFAZ preservando quebras de linha para o fallback Gemini. */
export function cleanSefazHtml(html: string): string {
  return html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
    .replace(/<\/(tr|div|p|li|h\d|table)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n/g, '\n')
    .substring(0, 20000);
}

export interface ParsedNfceHtml {
  supplier: string;
  cnpj: string;
  /** Data de emissão (YYYY-MM-DD) ou '' quando a página não a informa. */
  date: string;
  accessKey: string;
  nfcNumber: string;
  series: string;
  totalAmount: number;
  items: any[];
}

/**
 * Parser regex tolerante da página de consulta pública da NFC-e (M8):
 * aceita atributos extras nas tags e variações de aspas/espaços
 * (ex.: `<tr id="Item + 1">`, `<tr class="x" id='Item_2'>`, spans com
 * atributos), em vez de exigir o atributo exato.
 */
export function parseNfceHtml(html: string, url: string): ParsedNfceHtml {
  let supplier = 'Fornecedor / NFC-e';
  const topoMatch =
    html.match(/<div[^>]*class=["']?txtTopo["']?[^>]*>([^<]+)<\/div>/i) ||
    html.match(/<div[^>]*class=["']?txtTit["']?[^>]*>([^<]+)<\/div>/i) ||
    html.match(/<span[^>]*class=["']?txtTopo["']?[^>]*>([^<]+)<\/span>/i);
  if (topoMatch) {
    supplier = topoMatch[1].trim();
  }

  let cnpj = '';
  const cnpjMatch = html.match(/CNPJ:\s*([\d.\/-]+)/i);
  if (cnpjMatch) {
    cnpj = cnpjMatch[1].trim();
  }

  const date = extractEmissionDate(html);

  let accessKey = '';
  const keyMatch =
    html.match(/<span[^>]*class=["']?chave["']?[^>]*>([^<]+)<\/span>/i) ||
    url.match(/[?&]p=([0-9]{44})/i) ||
    url.match(/p=([0-9]{44})/i) ||
    url.match(/([0-9]{44})/);
  if (keyMatch) {
    accessKey = (keyMatch[1] || keyMatch[0]).replace(/[\s.-]/g, '');
  }

  let nfcNumber = '';
  let series = '';
  const numMatch = html.match(/<strong>\s*N[uú]mero:\s*<\/strong>\s*(\d+)/i) || html.match(/nNF=(\d+)/i);
  if (numMatch) nfcNumber = numMatch[1];
  const serMatch = html.match(/<strong>\s*S[eé]rie:\s*<\/strong>\s*(\d+)/i);
  if (serMatch) series = serMatch[1];

  let totalAmount = 0;
  const totalMatch =
    html.match(/<label>Valor a pagar R\$:<\/label>\s*<span[^>]*class=["']?totalNumb txtMax["']?[^>]*>([^<]+)<\/span>/i) ||
    html.match(/<span[^>]*class=["']?totalNumb txtMax["']?[^>]*>([^<]+)<\/span>/i) ||
    html.match(/(?:Valor\s+a\s+pagar|Valor\s+Total)\s*R?\$?:?\s*([\d.,]+)/i);
  if (totalMatch) {
    totalAmount = safeParseFloat(totalMatch[1]);
  }

  const items: any[] = [];
  const rowRegex = /<tr[^>]*id=["']?Item\s*[\+_]?\s*\d+["']?[^>]*>([\s\S]*?)<\/tr>/gi;
  let match;
  while ((match = rowRegex.exec(html)) !== null) {
    const rowHtml = match[1];

    const nameMatch = rowHtml.match(/<span[^>]*class=["']?txtTit["']?[^>]*>([^<]+)<\/span>/i);
    const rawName = nameMatch ? nameMatch[1].trim() : 'Item sem nome';

    const codeMatch = rowHtml.match(/<span[^>]*class=["']?RCod["']?[^>]*>[\s\S]*?\(C[oó]digo:\s*([^\)]+)\)[\s\S]*?<\/span>/i);
    const code = codeMatch ? codeMatch[1].trim() : '';

    const qtdMatch = rowHtml.match(/<span[^>]*class=["']?Rqtd["']?[^>]*>[\s\S]*?Qtde\.:?(?:<\/strong>)?\s*([\d.,]+)<\/span>/i);
    const quantity = qtdMatch ? safeParseFloat(qtdMatch[1]) : 1;

    const unMatch = rowHtml.match(/<span[^>]*class=["']?RUN["']?[^>]*>[\s\S]*?UN:?\s*([^<]+)<\/span>/i);
    const unit = unMatch ? unMatch[1].trim() : 'UN';

    const vlUnitMatch = rowHtml.match(/<span[^>]*class=["']?RvlUnit["']?[^>]*>[\s\S]*?Vl\.\s*Unit\.:?[\s\S]*?([0-9.,]+)<\/span>/i);
    const unitPrice = vlUnitMatch ? safeParseFloat(vlUnitMatch[1]) : 0;

    const vlTotMatch = rowHtml.match(/<span[^>]*class=["']?valor["']?[^>]*>([^<]+)<\/span>/i);
    const totalPrice = vlTotMatch ? safeParseFloat(vlTotMatch[1]) : quantity * unitPrice;

    const category = guessCategory(rawName);
    const specs = guessPackageSpecs(rawName, unit, quantity, unitPrice, totalPrice);

    items.push({
      rawName,
      code,
      quantity,
      unit,
      unitPrice: unitPrice > 0 ? unitPrice : quantity > 0 ? totalPrice / quantity : totalPrice,
      totalPrice,
      category,
      suggestedPackageAmount: specs.amount,
      suggestedUnit: specs.unit
    });
  }

  return { supplier, cnpj, date, accessKey, nfcNumber, series, totalAmount, items };
}

export interface ValidatedGeminiNfceItem {
  rawName: string;
  code: string;
  quantity: number;
  unit: string;
  unitPrice: number;
  totalPrice: number;
  category: 'ingredient' | 'packaging' | 'equipment';
  suggestedPackageAmount?: number;
  suggestedUnit?: string;
}

export interface ValidatedGeminiNfce {
  supplier: string;
  cnpj: string;
  date: string;
  accessKey: string;
  nfcNumber: string;
  series: string;
  totalAmount: number;
  items: ValidatedGeminiNfceItem[];
}

/** Número finito ou null (string sem dígito não vira 0 em silêncio). */
function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && /[0-9]/.test(value)) {
    const n = safeParseFloat(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toOptionalString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Valida o JSON do fallback Gemini (rodada 3, R7 — MÉDIO): a IA pode
 * devolver lixo (item sem nome, quantidade 0/negativa, preços negativos,
 * total negativo, `items` que nem é lista) e o prompt nem pede pagamento
 * — `paymentMethod` vindo da IA é descartado (nunca inventar pagamento;
 * o objeto devolvido nem tem o campo). Retorna o objeto sanitizado ou
 * null quando inválido; nesse caso o handler trata como falha do fallback
 * (200 com items: [] e aviso), sem devolver o lixo ao cliente.
 */
export function validateGeminiNfceResult(data: unknown): ValidatedGeminiNfce | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  if (!Array.isArray(d.items) || d.items.length === 0) return null;
  const totalAmount = toFiniteNumber(d.totalAmount);
  if (totalAmount === null || totalAmount < 0) return null;

  const items: ValidatedGeminiNfceItem[] = [];
  for (const raw of d.items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const it = raw as Record<string, unknown>;
    const rawName = toOptionalString(it.rawName);
    if (!rawName) return null;
    const quantity = toFiniteNumber(it.quantity);
    if (quantity === null || quantity <= 0) return null;
    const unitPrice = toFiniteNumber(it.unitPrice);
    if (unitPrice === null || unitPrice < 0) return null;
    const totalPrice = toFiniteNumber(it.totalPrice);
    if (totalPrice === null || totalPrice < 0) return null;
    const category =
      it.category === 'packaging' || it.category === 'equipment'
        ? it.category
        : it.category === 'ingredient'
          ? 'ingredient'
          : guessCategory(rawName);
    const item: ValidatedGeminiNfceItem = {
      rawName,
      code: toOptionalString(it.code),
      quantity,
      unit: toOptionalString(it.unit) || 'UN',
      unitPrice,
      totalPrice,
      category
    };
    const suggestedPackageAmount = toFiniteNumber(it.suggestedPackageAmount);
    if (suggestedPackageAmount !== null && suggestedPackageAmount > 0) {
      item.suggestedPackageAmount = suggestedPackageAmount;
    }
    const suggestedUnit = toOptionalString(it.suggestedUnit);
    if (suggestedUnit) item.suggestedUnit = suggestedUnit;
    items.push(item);
  }

  return {
    supplier: toOptionalString(d.supplier),
    cnpj: toOptionalString(d.cnpj),
    date: toOptionalString(d.date),
    accessKey: toOptionalString(d.accessKey),
    nfcNumber: toOptionalString(d.nfcNumber),
    series: toOptionalString(d.series),
    totalAmount,
    items
  };
}

export const CAPTCHA_WARNING =
  'A SEFAZ do estado requer validação de CAPTCHA / robô no navegador para esta consulta. Tire uma foto do cupom impresso ou cole o texto da página da SEFAZ para carregar todos os itens.';
export const AKAMAI_BLOCK_WARNING =
  'A SEFAZ bloqueou a consulta automática (proteção anti-robô). Abra o link no navegador, copie o texto da página da SEFAZ e use "Colar Texto" para carregar todos os itens.';
export const GENERIC_EMPTY_WARNING =
  'Não foi possível extrair a lista de itens desta NFC-e. Tire uma foto do cupom impresso ou cole o texto da página da SEFAZ para carregar todos os itens.';

export default async function handler(req: Request, res: Response) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método não permitido.' });
  }

  try {
    const { url } = req.body;
    console.log('🔍 [SEFAZ API] Nova requisição de consulta recebida.');
    console.log('🔗 [SEFAZ API] URL recebida:', url);

    // L25: só o portal da SEFAZ-SP — qualquer outra URL é rejeitada (SSRF).
    if (!url || typeof url !== 'string' || !isAllowedSefazUrl(url)) {
      console.warn('⚠️ [SEFAZ API] URL inválida rejeitada:', url);
      return res.status(400).json({ error: 'URL do cupom fiscal inválida. Só são aceitas consultas do portal nfce.fazenda.sp.gov.br.' });
    }

    // Rodada 3, BAIXO: URL com hash vazio — a SEFAZ rejeita; sem fetch
    // nem chamada ao Gemini.
    if (hasEmptySefazHash(url)) {
      console.warn('⚠️ [SEFAZ API] URL com hash vazio rejeitada:', url);
      return res.status(400).json({ error: EMPTY_HASH_ERROR });
    }

    console.log('🌐 [SEFAZ API] Fazendo requisição HTTP para o portal da SEFAZ...');
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
        // A SEFAZ rejeita ("Request Rejected") requisições sem cabeçalhos
        // completos de navegação. Sem eles o servidor devolve uma página
        // vazia e nenhum item é importado.
        'Accept-Encoding': 'gzip, deflate, br',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Upgrade-Insecure-Requests': '1'
      },
      redirect: 'follow',
      // L25: sem timeout o fetch podia ficar pendurado indefinidamente.
      signal: AbortSignal.timeout(SEFAZ_FETCH_TIMEOUT_MS)
    });

    console.log(`📡 [SEFAZ API] Resposta da SEFAZ: Status ${response.status} ${response.statusText}`);

    // L25: redirecionamento para fora do domínio permitido não é aceito.
    if (response.url && !isAllowedSefazUrl(response.url)) {
      throw new Error('A SEFAZ redirecionou para um endereço fora do domínio permitido.');
    }

    if (!response.ok) {
      throw new Error(`Falha ao acessar o portal da SEFAZ (Status HTTP ${response.status} - ${response.statusText}).`);
    }

    const html = await response.text();
    console.log(`📄 [SEFAZ API] Conteúdo HTML obtido com sucesso! Tamanho: ${html.length} caracteres.`);

    const block = detectSefazBlock(html);
    const parsed = parseNfceHtml(html, url);
    const { supplier, cnpj, date, accessKey, nfcNumber, series, totalAmount, items } = parsed;

    if (items.length > 0) {
      console.log(`✅ [SEFAZ API] Sucesso! ${items.length} itens extraídos via parser HTML.`);
      console.log(`🏢 [SEFAZ API] Fornecedor: ${supplier} | CNPJ: ${cnpj} | Total: R$ ${totalAmount}`);
      items.forEach((it, idx) => {
        console.log(`   [${idx + 1}] ${it.quantity}x ${it.rawName} - Unit: R$ ${it.unitPrice} | Total: R$ ${it.totalPrice}`);
      });

      return res.json({
        supplier,
        cnpj,
        date,
        accessKey,
        nfcNumber,
        series,
        totalAmount: totalAmount || items.reduce((s, i) => s + i.totalPrice, 0),
        paymentMethod: undefined, // M8 (rodada 2): a SEFAZ não informa o meio de pagamento aqui — nunca inventar; sem ele, fica "Não informado" (undefined).
        items
      });
    }

    // L24: página de bloqueio (Akamai/CAPTCHA) não tem itens — não adianta
    // chamar o Gemini com a página de erro; devolve 200 com aviso próprio.
    if (block.isAkamaiBlocked || block.isCaptchaOrBlocked) {
      return res.json({
        supplier: supplier !== 'Fornecedor / NFC-e' ? supplier : 'Supermercado (NFC-e SEFAZ)',
        cnpj,
        date,
        accessKey,
        nfcNumber,
        series,
        totalAmount,
        paymentMethod: undefined, // M8 (rodada 2): a SEFAZ não informa o meio de pagamento aqui — nunca inventar; sem ele, fica "Não informado" (undefined).
        items: [],
        isCaptchaRequired: block.isCaptchaOrBlocked,
        isBlocked: true,
        warning: block.isAkamaiBlocked ? AKAMAI_BLOCK_WARNING : CAPTCHA_WARNING
      });
    }

    console.log('🤖 [SEFAZ API] Parser HTML padrão não localizou a tabela direta de itens. Acionando Gemini AI Fallback...');
    // Fallback to Gemini AI with formatted cleanText
    const cleanText = cleanSefazHtml(html);
    const prompt = `Analise o texto extraído da consulta pública da NFC-e da SEFAZ e retorne os dados fiscais e a lista de itens adquiridos com extrema precisão em JSON:
Texto da página:
${cleanText}`;

    try {
      const ai = getGeminiClient();
      const aiResponse = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              supplier: { type: Type.STRING },
              cnpj: { type: Type.STRING },
              date: { type: Type.STRING },
              accessKey: { type: Type.STRING },
              nfcNumber: { type: Type.STRING },
              series: { type: Type.STRING },
              totalAmount: { type: Type.NUMBER },
              items: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    rawName: { type: Type.STRING },
                    code: { type: Type.STRING },
                    quantity: { type: Type.NUMBER },
                    unit: { type: Type.STRING },
                    unitPrice: { type: Type.NUMBER },
                    totalPrice: { type: Type.NUMBER },
                    category: { type: Type.STRING },
                    suggestedPackageAmount: { type: Type.NUMBER },
                    suggestedUnit: { type: Type.STRING }
                  },
                  required: ['rawName', 'quantity', 'unitPrice', 'totalPrice']
                }
              }
            },
            required: ['supplier', 'totalAmount', 'items']
          }
        }
      });

      if (aiResponse.text) {
        const parsedJson = JSON.parse(aiResponse.text);
        // Rodada 3, R7 (MÉDIO): validar antes de devolver — JSON inválido
        // ou com pagamento inventado é descartado, não devolvido.
        const validated = validateGeminiNfceResult(parsedJson);
        if (validated) {
          console.log(`✅ [SEFAZ API] Sucesso via Gemini AI! ${validated.items.length} itens extraídos.`);
          return res.json({
            ...validated,
            accessKey: validated.accessKey || accessKey,
            cnpj: validated.cnpj || cnpj,
            supplier: validated.supplier || supplier
          });
        }
        console.warn('⚠️ [SEFAZ API] Resposta do Gemini inválida — descartada; devolvendo lista vazia com aviso.');
      }
    } catch (aiErr) {
      console.warn('⚠️ [SEFAZ API] Falha na chamada Gemini AI:', aiErr);
    }

    // If both Regex and Gemini found 0 items (e.g. SEFAZ SP CAPTCHA required or block)
    return res.json({
      supplier: supplier !== 'Fornecedor / NFC-e' ? supplier : 'Supermercado (NFC-e SEFAZ)',
      cnpj,
      date,
      accessKey,
      nfcNumber,
      series,
      totalAmount,
      paymentMethod: undefined, // M8 (rodada 2): a SEFAZ não informa o meio de pagamento aqui — nunca inventar; sem ele, fica "Não informado" (undefined).
      items: [],
      isCaptchaRequired: block.isCaptchaOrBlocked,
      warning: GENERIC_EMPTY_WARNING
    });
  } catch (err: any) {
    console.error('❌ [SEFAZ API] Erro ao consultar URL da SEFAZ:', err);
    return res.status(500).json({ error: err.message || 'Falha ao buscar dados na SEFAZ.' });
  }
}
