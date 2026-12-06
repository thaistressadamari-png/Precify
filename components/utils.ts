// Adiciona gtag à interface global Window para o TypeScript
declare global {
  interface Window {
    gtag: (...args: any[]) => void;
  }
}

/**
 * Envia um evento customizado para o Google Analytics.
 * @param action - O nome do evento (ex: 'login', 'click_register_cta').
 * @param params - Um objeto com parâmetros adicionais para o evento.
 */
export const trackEvent = (action: string, params?: Record<string, any>) => {
  if (typeof window.gtag === 'function') {
    window.gtag('event', action, params);
  } else {
    // Fallback para ambiente de desenvolvimento ou se o GA não carregar
    console.log(`[Analytics Event]: ${action}`, params);
  }
};


export const formatCurrency = (value: number) => {
    if (value === null || !isFinite(value)) {
        return 'N/A';
    }
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(value);
};

/**
 * Converte texto/número para float no formato pt-BR.
 * - "1.250,00" -> 1250 | "1.234,56" -> 1234,56 | "1,5" -> 1,5
 * - "1.000" -> 1000 (ponto com 3 dígitos = milhar, sem decimal)
 * - "1.5" -> 1,5 | "12.34" -> 12,34 (ponto decimal quando não é milhar)
 * - "R$ 1.250,00" -> 1250 | "" / inválido -> 0
 * Assinatura mantida: outros pacotes importam esta função.
 */
export const safeParseFloat = (value: string | number | undefined | null): number => {
    if (value === null || value === undefined) return 0;
    if (typeof value === 'number') {
        return isFinite(value) ? value : 0;
    }
    let text = String(value).trim();
    if (text === '') return 0;
    const negative = text.startsWith('-');
    // Mantém só dígitos e separadores (remove R$, espaços, etc.)
    text = text.replace(/[^0-9.,]/g, '');
    if (text === '') return 0;

    let num: number;
    if (text.includes(',')) {
        // pt-BR: a vírgula é o separador decimal; os pontos são milhares.
        const lastComma = text.lastIndexOf(',');
        const intPart = text.slice(0, lastComma).replace(/[.,]/g, '');
        const decPart = text.slice(lastComma + 1).replace(/,/g, '');
        num = parseFloat(`${intPart || '0'}.${decPart}`);
    } else if (/^\d{1,3}(\.\d{3})+$/.test(text)) {
        // "1.000" / "1.234.567": só milhares, sem parte decimal.
        num = parseFloat(text.replace(/\./g, ''));
    } else {
        num = parseFloat(text);
    }
    if (!isFinite(num)) return 0;
    return negative ? -Math.abs(num) : num;
};
