import jsQR from 'jsqr';
import { decodeQrWithZxingFromCanvas } from './qrZxing';
import { safeParseFloat } from '../components/utils';
import type { Ingredient, Packaging, InvoiceReceipt, InvoicePurchaseItem, Unit, PackagingUnit } from '../types';

// Data YYYY-MM-DD no fuso horário LOCAL (não UTC: `toISOString()` erra o
// dia perto da meia-noite no Brasil). Mesmo padrão de PurchasesManager.
const getLocalDateString = (d: Date): string => {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

export interface ParsedReceiptData {
  supplier: string;
  cnpj?: string;
  date?: string;
  accessKey?: string;
  nfcNumber?: string;
  series?: string;
  totalAmount: number;
  paymentMethod?: string;
  isCaptchaRequired?: boolean;
  warning?: string;
  items: Array<{
    rawName: string;
    code?: string;
    quantity: number;
    unit: string;
    unitPrice: number;
    totalPrice: number;
    category?: 'ingredient' | 'packaging' | 'equipment';
    suggestedPackageAmount?: number;
    suggestedUnit?: Unit | PackagingUnit;
  }>;
}

// Lista canônica de palavras-chave de EMBALAGEM (M31): união da lista do
// cliente (receiptScanner.ts) com a do servidor (server.ts /
// api/fetch-nfce-url.ts), mais filme, cake board, papel arroz, papel, kraft e
// fitilho. O pacote F espelha esta lista no servidor — ao alterar aqui,
// avisar para espelhar lá. Palavras avaliadas com `includes` (substring).
// "forma"/"forminha" ficam em EMBALAGEM por decisão da dona: na confeitaria
// dela são moldes descartáveis (forma de panetone, forminha de docinho),
// não equipamento. "luva" e "bem casado" (rodada 2, F5): itens que a dona
// compra com frequência e caíam como ingrediente — "EMB BEM CASADO" casa
// por "bem casado" após normalização. "emb" sozinho NÃO entra na lista:
// casa com qualquer palavra que contenha "emb" (ex.: novembro) — a
// abreviatura "EMB" é tratada em guessCategory como palavra inteira
// (/\bemb\b/), que não casa com novembro/dezembro.
export const PACKAGING_KEYWORDS = [
  'acetato', 'adesivo', 'bandeja', 'bem casado', 'blister', 'bobina', 'caixa', 'cake board',
  'canudo', 'cetim', 'copo', 'embalag', 'embalagem', 'etiqueta', 'filme',
  'fita', 'fitilho', 'forma', 'forminha', 'kraft', 'laco', 'laço', 'luva', 'papel',
  'papel arroz', 'pote', 'prato', 'rolo', 'saco', 'sacola', 'tabuleiro',
  'tag', 'tampa', 'tubete'
];

// Palavras-chave de EQUIPAMENTO (M31): utensílios e aparelhos de cozinha /
// confeitaria. Avaliadas antes das de embalagem (não há sobreposição hoje,
// mas equipamento é a categoria mais específica).
export const EQUIPMENT_KEYWORDS = [
  'batedeira', 'batedor', 'balanca', 'balança', 'cortador', 'espátula',
  'espatula', 'forno', 'fouet', 'frigideira', 'liquidificador', 'mixer',
  'panela', 'pincel', 'processador', 'termometro', 'termômetro'
];

// Nome da UF pelo código de 2 dígitos da chave de acesso (M12).
export const ACCESS_KEY_UF_NAMES: Record<string, string> = {
  '11': 'Rondônia (RO)', '12': 'Acre (AC)', '13': 'Amazonas (AM)',
  '14': 'Roraima (RR)', '15': 'Amapá (AP)', '16': 'Tocantins (TO)',
  '17': 'Pará (PA)', '21': 'Maranhão (MA)', '22': 'Piauí (PI)',
  '23': 'Ceará (CE)', '24': 'Rio Grande do Norte (RN)', '25': 'Paraíba (PB)',
  '26': 'Pernambuco (PE)', '27': 'Alagoas (AL)', '28': 'Sergipe (SE)',
  '29': 'Bahia (BA)', '31': 'Minas Gerais (MG)', '32': 'Espírito Santo (ES)',
  '33': 'Rio de Janeiro (RJ)', '35': 'São Paulo (SP)', '41': 'Paraná (PR)',
  '42': 'Santa Catarina (SC)', '43': 'Rio Grande do Sul (RS)',
  '50': 'Mato Grosso do Sul (MS)', '51': 'Mato Grosso (MT)',
  '52': 'Goiás (GO)', '53': 'Distrito Federal (DF)'
};

// Validação mod-11 do dígito verificador da chave de acesso de 44 dígitos
// (M12). Algoritmo padrão da SEFAZ: soma dos 43 primeiros dígitos com pesos
// 2..9 (cíclico, da direita para a esquerda); DV = 11 - (soma % 11), e
// DV 10 ou 11 vira 0. Retorna false para qualquer chave que não tenha 44
// dígitos numéricos.
export const validateAccessKeyMod11 = (accessKey: string): boolean => {
  const clean = (accessKey || '').replace(/[\s.-]/g, '');
  if (!/^\d{44}$/.test(clean)) return false;
  const digits = clean.split('').map(Number);
  let sum = 0;
  let weight = 2;
  for (let i = 42; i >= 0; i--) {
    sum += digits[i] * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  let dv = 11 - (sum % 11);
  if (dv >= 10) dv = 0;
  return dv === digits[43];
};

// Código da UF (2 primeiros dígitos) da chave de acesso, ou null.
export const getAccessKeyUfCode = (accessKey: string): string | null => {
  const clean = (accessKey || '').replace(/[\s.-]/g, '');
  return /^\d{44}$/.test(clean) ? clean.substring(0, 2) : null;
};

// Fast client-side image compression to speed up OCR and network transfers from ~15MB to ~250KB
export const compressImageForOcr = async (
  imageFileOrBase64: File | string,
  maxDimension: number = 1600,
  quality: number = 0.82
): Promise<string> => {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'Anonymous';
    img.onload = () => {
      try {
        let { width, height } = img;
        if (width > maxDimension || height > maxDimension) {
          if (width > height) {
            height = Math.round((height * maxDimension) / width);
            width = maxDimension;
          } else {
            width = Math.round((width * maxDimension) / height);
            height = maxDimension;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          throw new Error('Canvas 2D context não disponível');
        }
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        const compressedDataUrl = canvas.toDataURL('image/jpeg', quality);
        const base64Only = compressedDataUrl.split(',')[1];
        resolve(base64Only);
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = (err) => reject(err);

    if (typeof imageFileOrBase64 === 'string') {
      img.src = imageFileOrBase64.startsWith('data:')
        ? imageFileOrBase64
        : `data:image/jpeg;base64,${imageFileOrBase64}`;
    } else {
      img.src = URL.createObjectURL(imageFileOrBase64);
    }
  });
};

// Convert file or image to base64
export const fileToBase64 = (file: File): Promise<string> => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onload = () => {
      const base64String = (reader.result as string).split(',')[1];
      resolve(base64String);
    };
    reader.onerror = (error) => reject(error);
  });
};

// Helper to run jsQR on image data with options
const tryDecodeImageData = (ctx: CanvasRenderingContext2D, width: number, height: number): string | null => {
  try {
    const imageData = ctx.getImageData(0, 0, width, height);
    const code = jsQR(imageData.data, imageData.width, imageData.height, {
      inversionAttempts: 'attemptBoth'
    });
    return code && code.data && code.data.trim().length > 0 ? code.data : null;
  } catch {
    return null;
  }
};

// Multi-pass high-accuracy QR code scanner for receipts and photos
export const scanQrFromImage = async (imageFileOrBase64: File | string): Promise<string | null> => {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'Anonymous';
    img.onload = async () => {
      try {
        const originalWidth = img.width;
        const originalHeight = img.height;

        // Pass 1: Try multiple target scales (1000px, 600px, full scale)
        const targetScales = [1000, 600, 1400, originalWidth];
        for (const targetMax of targetScales) {
          let w = originalWidth;
          let h = originalHeight;
          if (w > targetMax || h > targetMax) {
            if (w > h) {
              h = Math.round((h * targetMax) / w);
              w = targetMax;
            } else {
              w = Math.round((w * targetMax) / h);
              h = targetMax;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (!ctx) continue;

          ctx.drawImage(img, 0, 0, w, h);
          const found = tryDecodeImageData(ctx, w, h);
          if (found) {
            resolve(found);
            return;
          }

          // Pass 2: High contrast and binarization filter
          const imgData = ctx.getImageData(0, 0, w, h);
          const data = imgData.data;
          for (let i = 0; i < data.length; i += 4) {
            // Convert to grayscale
            const avg = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
            // High contrast stretch
            const contrast = (avg - 128) * 1.6 + 128;
            const finalVal = contrast > 130 ? 255 : 0; // threshold
            data[i] = finalVal;
            data[i + 1] = finalVal;
            data[i + 2] = finalVal;
          }
          ctx.putImageData(imgData, 0, 0);
          const foundBinarized = tryDecodeImageData(ctx, w, h);
          if (foundBinarized) {
            resolve(foundBinarized);
            return;
          }

          // Pass 3: Center & Bottom crop (receipt QR codes are usually centered or at the bottom)
          const cropH = Math.round(h * 0.6);
          const cropY = Math.round(h * 0.4);
          const cropCanvas = document.createElement('canvas');
          cropCanvas.width = w;
          cropCanvas.height = cropH;
          const cropCtx = cropCanvas.getContext('2d', { willReadFrequently: true });
          if (cropCtx) {
            cropCtx.drawImage(img, 0, cropY, w, cropH, 0, 0, w, cropH);
            const foundCrop = tryDecodeImageData(cropCtx, w, cropH);
            if (foundCrop) {
              resolve(foundCrop);
              return;
            }
          }
        }

        // Pass 4 (fallback): ZXing WASM. O jsQR falha em fotos reais de cupom
        // quando o QR é pequeno na foto, está inclinado ou em papel amassado
        // — o ZXing C++ lê esses QRs, mas precisa de recortes (imagem inteira,
        // rodapé e tiles sobrepostos), porque na foto inteira o QR ocupa uma
        // fração muito pequena. Usa a imagem em resolução original (limitada
        // a 2000px) e só roda depois que todas as tentativas jsQR falharam.
        // Se o WASM não carregar (offline etc.), retorna null como antes.
        try {
          const maxDim = 2000;
          let fw = originalWidth;
          let fh = originalHeight;
          if (fw > maxDim || fh > maxDim) {
            if (fw > fh) {
              fh = Math.round((fh * maxDim) / fw);
              fw = maxDim;
            } else {
              fw = Math.round((fw * maxDim) / fh);
              fh = maxDim;
            }
          }
          const fullCanvas = document.createElement('canvas');
          fullCanvas.width = fw;
          fullCanvas.height = fh;
          const fullCtx = fullCanvas.getContext('2d', { willReadFrequently: true });
          if (fullCtx) {
            fullCtx.drawImage(img, 0, 0, fw, fh);
            const foundZxing = await decodeQrWithZxingFromCanvas(fullCanvas);
            if (foundZxing) {
              console.log('✅ [QR SCANNER] QR Code decodificado via fallback ZXing.');
              resolve(foundZxing);
              return;
            }
          }
        } catch (zxErr) {
          console.warn('Fallback ZXing indisponível:', zxErr);
        }

        resolve(null);
      } catch (err) {
        console.warn('Erro ao decodificar QR na imagem:', err);
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);

    if (typeof imageFileOrBase64 === 'string') {
      img.src = imageFileOrBase64.startsWith('data:') 
        ? imageFileOrBase64 
        : `data:image/jpeg;base64,${imageFileOrBase64}`;
    } else {
      img.src = URL.createObjectURL(imageFileOrBase64);
    }
  });
};

// Heuristic to detect if a product name is likely packaging vs ingredient
// vs equipment. Usa as listas canônicas exportadas acima (M31).
export const guessCategory = (name: string): 'ingredient' | 'packaging' | 'equipment' => {
  const lower = name.toLowerCase();
  if (EQUIPMENT_KEYWORDS.some(kw => lower.includes(kw))) return 'equipment';
  // "EMB" é a abreviatura de embalagem no cupom (EMB BEM CASADO, EMB BOLO
  // GELADO) — só como palavra inteira: "emb" solto casaria com "novembro"
  // ou "dezembro" (rodada 2, F5).
  if (/\bemb\b/.test(lower)) return 'packaging';
  return PACKAGING_KEYWORDS.some(kw => lower.includes(kw)) ? 'packaging' : 'ingredient';
};

// Smart unit and package amount extractor (e.g. "NATA FRIMESA 300G" -> 300g, "LEITE CONDENSADO 395G" -> 395g, "FARINHA TRIGO 1KG" -> 1kg)
export const guessPackageSpecs = (
  name: string,
  rawUnit: string,
  quantity: number,
  unitPrice: number,
  totalPrice: number
): { amount: number; unit: Unit | PackagingUnit; price: number } => {
  const lower = name.toLowerCase();
  const normalizedRawUnit = (rawUnit || '').trim().toLowerCase();

  // Look for unit numbers in title (e.g., 300g, 395g, 500g, 1kg, 5kg, 1l, 900ml)
  const gramMatch = lower.match(/(\d+(?:[.,]\d+)?)\s*(g|gr|gramas)\b/);
  const kgMatch = lower.match(/(\d+(?:[.,]\d+)?)\s*(kg|kilos?|quilos?)\b/);
  const mlMatch = lower.match(/(\d+(?:[.,]\d+)?)\s*(ml|mls)\b/);
  const lMatch = lower.match(/(\d+(?:[.,]\d+)?)\s*(l|lt|litros?)\b/);
  const unMatch = lower.match(/(\d+)\s*(un|und|unid|unidades|pecas?|peças?)\b/);

  // 1. Grams matched in title (e.g. 200g, 300g, 395g, 500g)
  if (gramMatch) {
    const val = safeParseFloat(gramMatch[1]);
    if (!isNaN(val) && val > 0) {
      return {
        amount: val,
        unit: 'g',
        price: unitPrice > 0 ? unitPrice : (quantity > 0 ? totalPrice / quantity : totalPrice)
      };
    }
  }

  // 2. Kg matched in title (e.g. 1kg, 5kg, 0.5kg)
  if (kgMatch) {
    const val = safeParseFloat(kgMatch[1]);
    if (!isNaN(val) && val > 0) {
      return {
        amount: val,
        unit: 'kg',
        price: unitPrice > 0 ? unitPrice : (quantity > 0 ? totalPrice / quantity : totalPrice)
      };
    }
  }

  // 3. ML matched in title (e.g. 200ml, 900ml)
  if (mlMatch) {
    const val = safeParseFloat(mlMatch[1]);
    if (!isNaN(val) && val > 0) {
      return {
        amount: val,
        unit: 'ml',
        price: unitPrice > 0 ? unitPrice : (quantity > 0 ? totalPrice / quantity : totalPrice)
      };
    }
  }

  // 4. Liters matched in title (e.g. 1l, 2l, 5l)
  if (lMatch) {
    const val = safeParseFloat(lMatch[1]);
    if (!isNaN(val) && val > 0) {
      return {
        amount: val,
        unit: 'l',
        price: unitPrice > 0 ? unitPrice : (quantity > 0 ? totalPrice / quantity : totalPrice)
      };
    }
  }

  // 5. Units matched in title (e.g. 12un, 1un)
  if (unMatch) {
    const val = parseInt(unMatch[1], 10);
    if (!isNaN(val) && val > 0) {
      return {
        amount: val,
        unit: 'un',
        price: unitPrice > 0 ? unitPrice : totalPrice
      };
    }
  }

  // 6. Check explicit raw unit from receipt line
  if (normalizedRawUnit === 'kg' || lower.endsWith(' k') || lower.endsWith(' kg') || lower.includes('/kg') || lower.includes(' kg ')) {
    return {
      amount: quantity > 0 ? quantity : 1,
      unit: 'kg',
      price: totalPrice > 0 ? totalPrice : unitPrice
    };
  }

  if (['g', 'gr'].includes(normalizedRawUnit)) {
    return { amount: quantity > 0 ? quantity : 1000, unit: 'g', price: totalPrice > 0 ? totalPrice : unitPrice };
  }
  if (['l', 'lt', 'litro', 'litros'].includes(normalizedRawUnit)) {
    return { amount: quantity > 0 ? quantity : 1, unit: 'l', price: totalPrice > 0 ? totalPrice : unitPrice };
  }
  if (['ml'].includes(normalizedRawUnit)) {
    return { amount: quantity > 0 ? quantity : 1000, unit: 'ml', price: totalPrice > 0 ? totalPrice : unitPrice };
  }
  if (['m', 'metro', 'metros'].includes(normalizedRawUnit)) {
    return { amount: quantity > 0 ? quantity : 1, unit: 'm', price: totalPrice > 0 ? totalPrice : unitPrice };
  }
  if (['pct', 'pacote'].includes(normalizedRawUnit)) {
    return { amount: quantity > 0 ? quantity : 1, unit: 'pacote', price: totalPrice > 0 ? totalPrice : unitPrice };
  }
  if (['rolo'].includes(normalizedRawUnit)) {
    return { amount: quantity > 0 ? quantity : 1, unit: 'rolo', price: totalPrice > 0 ? totalPrice : unitPrice };
  }

  // Default to 'un' — uma unidade de venda custa o preço UNITÁRIO.
  // Rodada 2 (N1, inverso do C1): antes `amount = quantidade comprada`
  // com `price = unitPrice` — fita 4x R$ 3,19 virava pacote "4 un a
  // R$ 3,19" = R$ 0,80/un (e creme 7x R$ 3,79 virava R$ 0,54/un). O par
  // (amount, price) tem que descrever a MESMA embalagem: sem tamanho no
  // nome, a embalagem é 1 unidade e o preço é o unitário da nota.
  // Os demais ramos já estão consistentes e não mudam: com tamanho no
  // nome (1 kg, 100 un) amount = tamanho e price = unitário; com unidade
  // explícita no cupom (kg, g, l...) amount = quantidade comprada e
  // price = total pago por essa quantidade.
  return {
    amount: 1,
    unit: 'un',
    price: unitPrice > 0 ? unitPrice : (quantity > 0 ? totalPrice / quantity : totalPrice)
  };
};

// Parse NFC-e QR Code String or 44-digit Access Key (e.g. from camera scanner or manual entry)
export const parseNfceQrCode = (qrCodeString: string): Partial<ParsedReceiptData> => {
  const result: Partial<ParsedReceiptData> = {
    items: []
  };

  const rawClean = qrCodeString.replace(/[\s.-]/g, '');

  // Check for 44-digit access key inside URL or text or clean digits
  const accessKeyMatch = rawClean.match(/\b\d{44}\b/) || 
                         qrCodeString.match(/[?&]p=([0-9]{44})/i) || 
                         qrCodeString.match(/p=([0-9]{44})/i) || 
                         qrCodeString.match(/[?&]chNFe=([0-9]{44})/i) ||
                         qrCodeString.match(/chNFe=([0-9]{44})/i) ||
                         qrCodeString.match(/[?&]chave=([0-9]{44})/i) ||
                         (rawClean.length === 44 && /^\d+$/.test(rawClean) ? [rawClean, rawClean] : null);

  if (accessKeyMatch) {
    result.accessKey = accessKeyMatch[1] || accessKeyMatch[0];

    // Parse key parts (UF: 2, AAMM: 4, CNPJ: 14, Mod: 2, Serie: 3, Num: 9, Tipo: 1, Cod: 8, DV: 1)
    if (result.accessKey && result.accessKey.length === 44) {
      // M13: a chave só traz ano/mês — NÃO derivar a data como dia 01, que
      // é uma data inventada. Sem data de emissão conhecida, a data fica
      // indefinida e quem chama decide o padrão (a revisão usa o dia atual).
      const rawCnpj = result.accessKey.substring(6, 20);
      result.cnpj = rawCnpj.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5");
      result.series = result.accessKey.substring(22, 25).replace(/^0+/, '');
      result.nfcNumber = result.accessKey.substring(25, 34).replace(/^0+/, '');
    }
  }

  // L20: no formato pipe da SEFAZ (p=chave|2|1|1|hash) o 5º segmento é o
  // HASH de validação, não o total — nunca usá-lo como totalAmount.
  // O total só vem do parâmetro de consulta (?vNF= / ?total= / ?valor=).

  // Check query parameter total (ex: &vNF=24.04 or &total=24.04)
  const vnfMatch = qrCodeString.match(/[?&](?:vNF|total|valor)=([0-9.,]+)/i);
  if (vnfMatch && !result.totalAmount) {
    const vnf = safeParseFloat(vnfMatch[1]);
    if (vnf > 0) result.totalAmount = vnf;
  }

  result.supplier = "Cupom Fiscal NFC-e";
  return result;
};

// Parse NF-e / NFC-e XML string directly
export const parseNfeXml = (xmlText: string): ParsedReceiptData => {
  const parser = new DOMParser();
  const xmlDoc = parser.parseFromString(xmlText, "text/xml");

  const supplier = xmlDoc.querySelector("emit > xNome")?.textContent || 
                   xmlDoc.querySelector("emit > xFant")?.textContent || 
                   "Fornecedor / Supermercado";
  const cnpjRaw = xmlDoc.querySelector("emit > CNPJ")?.textContent || "";
  const cnpj = cnpjRaw ? cnpjRaw.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5") : undefined;
  
  const dhEmi = xmlDoc.querySelector("ide > dhEmi")?.textContent || 
                xmlDoc.querySelector("ide > dEmi")?.textContent || "";
  const date = dhEmi ? dhEmi.substring(0, 10) : getLocalDateString(new Date());
  
  const nfcNumber = xmlDoc.querySelector("ide > nNF")?.textContent || "";
  const series = xmlDoc.querySelector("ide > serie")?.textContent || "";
  
  const infNFe = xmlDoc.querySelector("infNFe");
  const accessKey = infNFe?.getAttribute("Id")?.replace(/^NFe/, "") || "";
  
  const vNF = xmlDoc.querySelector("total > ICMSTot > vNF")?.textContent || 
              xmlDoc.querySelector("vNF")?.textContent || "0";
  const totalAmount = safeParseFloat(vNF);

  const tPagMap: Record<string, string> = {
    '01': 'Dinheiro',
    '02': 'Cheque',
    '03': 'Cartão de Crédito',
    '04': 'Cartão de Débito',
    '05': 'Crédito Loja',
    '10': 'Vale Alimentação',
    '11': 'Vale Refeição',
    '15': 'Boleto Bancário',
    '17': 'PIX',
    '99': 'Outros'
  };
  const tPag = xmlDoc.querySelector("detPag > tPag")?.textContent || 
               xmlDoc.querySelector("pag > tPag")?.textContent || "";
  const paymentMethod = tPagMap[tPag] || (tPag ? `Forma ${tPag}` : 'Não informado');

  const detNodes = xmlDoc.querySelectorAll("det");
  const items: ParsedReceiptData['items'] = [];

  detNodes.forEach(det => {
    const rawName = det.querySelector("prod > xProd")?.textContent || "Item sem descrição";
    const code = det.querySelector("prod > cProd")?.textContent || 
                 det.querySelector("prod > cEAN")?.textContent || "";
    const qCom = safeParseFloat(det.querySelector("prod > qCom")?.textContent || "1") || 1;
    const uCom = det.querySelector("prod > uCom")?.textContent || "UN";
    const vUnCom = safeParseFloat(det.querySelector("prod > vUnCom")?.textContent || "0");
    const vProd = safeParseFloat(det.querySelector("prod > vProd")?.textContent || "0") || (qCom * vUnCom);

    const category = guessCategory(rawName);
    const specs = guessPackageSpecs(rawName, uCom, qCom, vUnCom, vProd);

    items.push({
      rawName,
      code,
      quantity: qCom,
      unit: uCom,
      unitPrice: vUnCom > 0 ? vUnCom : (qCom > 0 ? vProd / qCom : vProd),
      totalPrice: vProd,
      category,
      suggestedPackageAmount: specs.amount,
      suggestedUnit: specs.unit
    });
  });

  return {
    supplier,
    cnpj,
    date,
    accessKey,
    nfcNumber,
    series,
    totalAmount,
    paymentMethod,
    items
  };
};

// Fetch & parse NFC-e URL from SEFAZ using server-side endpoint (/api/fetch-nfce-url)
export const fetchNfceFromUrl = async (url: string): Promise<ParsedReceiptData> => {
  console.log('📡 [RECEIPT SCANNER] Iniciando requisição para /api/fetch-nfce-url...');
  console.log('🔗 [RECEIPT SCANNER] URL do cupom:', url);
  let response: globalThis.Response;
  try {
    response = await fetch('/api/fetch-nfce-url', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ url })
    });
  } catch (err: any) {
    console.error('❌ [RECEIPT SCANNER] Erro de rede ao chamar /api/fetch-nfce-url:', err);
    throw new Error('Não foi possível conectar ao servidor para consultar o QR Code da SEFAZ.');
  }

  console.log(`📡 [RECEIPT SCANNER] Resposta recebida da API: Status ${response.status}`);

  if (!response.ok) {
    let errorDetail = 'Falha ao consultar a nota fiscal no servidor da SEFAZ.';
    try {
      const errJson = await response.json();
      errorDetail = errJson.error || errorDetail;
    } catch {
      errorDetail = `Erro (${response.status}): ${response.statusText}`;
    }
    console.error('❌ [RECEIPT SCANNER] Erro retornado pela API da SEFAZ:', errorDetail);
    throw new Error(errorDetail);
  }

  const data = await response.json();
  console.log('✅ [RECEIPT SCANNER] Dados fiscais e itens obtidos com sucesso:', data);
  return data as ParsedReceiptData;
};

// Parse Receipt Photo / Document using Server-Side Gemini API Proxy (/api/parse-receipt)
export const parseReceiptImageWithGemini = async (imageBase64: string, mimeType: string = 'image/jpeg'): Promise<ParsedReceiptData> => {
  let response: globalThis.Response;
  
  // Compress image if large (e.g. > 500KB base64 string) to make network transfer instantaneous
  let payloadBase64 = imageBase64;
  try {
    if (payloadBase64.length > 300000) {
      payloadBase64 = await compressImageForOcr(imageBase64, 1600, 0.82);
    }
  } catch (compErr) {
    console.warn('Erro ao comprimir imagem localmente, enviando original:', compErr);
  }

  try {
    response = await fetch('/api/parse-receipt', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        imageBase64: payloadBase64,
        mimeType: 'image/jpeg'
      })
    });
  } catch (netErr: any) {
    throw new Error('Não foi possível conectar ao servidor de processamento. Verifique sua conexão.');
  }

  if (!response.ok) {
    let errorDetail = 'Erro ao processar o cupom fiscal.';
    if (response.status === 404) {
      errorDetail = 'A rota /api/parse-receipt não foi encontrada (404). Se estiver na Vercel, certifique-se de que a variável GEMINI_API_KEY está configurada no painel da Vercel e o arquivo vercel.json foi implantado.';
    } else {
      try {
        const errJson = await response.json();
        errorDetail = errJson.error || errJson.message || errorDetail;
      } catch {
        errorDetail = `Erro no servidor (${response.status}): ${response.statusText}`;
      }
    }
    throw new Error(errorDetail);
  }

  const data = await response.json();
  return data as ParsedReceiptData;
};

// Parse plain text or copied content from SEFAZ portal / NFC-e websites
export const parseNfceTextContent = (textContent: string): ParsedReceiptData => {
  // Pre-process & re-stitch line-broken fields from SEFAZ table copies
  const normalizedText = textContent
    .replace(/Vl\.\s*Total:?\s*[\r\n]+\s*([\d.,]+)/gi, 'Vl. Total: $1')
    .replace(/Vl\.\s*Total:?\s*[\r\n]+/gi, 'Vl. Total: ')
    .replace(/Vl\.\s*Unit\.?:?\s*[\r\n]+\s*([\d.,]+)/gi, 'Vl. Unit.: $1')
    .replace(/UN:?\s*[\r\n]+\s*([A-Za-z0-9]+)/gi, 'UN: $1')
    .replace(/Qtde\.?:?\s*[\r\n]+\s*([\d.,]+)/gi, 'Qtde.: $1');

  const lines = normalizedText.split('\n').map((l) => l.trim()).filter(Boolean);
  let supplier = 'Fornecedor / NFC-e';
  let cnpj: string | undefined;
  let totalAmount = 0;
  let accessKey: string | undefined;
  // M13: sem linha "Emissão:" a data fica indefinida — não forçar dia 01 a
  // partir da chave (a chave só traz ano/mês) e não assumir "hoje". Quem
  // chama decide o padrão (a revisão usa o dia atual, local).
  let date: string | undefined;
  let nfcNumber: string | undefined;
  let series: string | undefined;
  let paymentMethod = 'Não informado';
  const items: ParsedReceiptData['items'] = [];

  // Check 44-digit access key
  const cleanAll = textContent.replace(/[\s.-]/g, '');
  const keyMatch = cleanAll.match(/\b\d{44}\b/) || textContent.match(/Chave\s*(?:de\s*Acesso)?:?\s*([\d\s.-]{44,60})/i);
  if (keyMatch) {
    accessKey = (keyMatch[1] || keyMatch[0]).replace(/[\s.-]/g, '');
    if (accessKey.length === 44) {
      const rawCnpj = accessKey.substring(6, 20);
      cnpj = rawCnpj.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
      series = accessKey.substring(22, 25).replace(/^0+/, '');
      nfcNumber = accessKey.substring(25, 34).replace(/^0+/, '');
    }
  }

  // Find Supplier and CNPJ in text headers
  for (let i = 0; i < Math.min(lines.length, 15); i++) {
    const l = lines[i];
    const cnpjMatch = l.match(/\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/);
    if (cnpjMatch) {
      cnpj = cnpjMatch[0];
      if (i > 0) {
        const candidate = lines[i - 1];
        if (
          !candidate.toLowerCase().includes('documento') &&
          !candidate.toLowerCase().includes('nfc-e') &&
          !candidate.toLowerCase().includes('secretaria')
        ) {
          supplier = candidate;
        }
      }
    }
    const dateMatch = l.match(/(?:Emiss[aã]o|Data):\s*(\d{2})\/(\d{2})\/(\d{4})/i);
    if (dateMatch) {
      date = `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}`;
    }
  }

  // Parse SEFAZ items pattern:
  // ITEM NAME (Código: ...)
  // Qtde.: 1 UN: UN Vl. Unit.: 2,15 Vl. Total: 2,15
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const itemDetailsMatch = line.match(
      /Qtde\.?:?\s*([\d.,]+)\s*UN:?\s*([A-Za-z0-9]+)\s*Vl\.\s*Unit\.?:?\s*([\d.,]+)(?:\s*Vl\.\s*Total:?\s*([\d.,]+)?)?/i
    );

    if (itemDetailsMatch) {
      // Find item name by checking previous lines
      let rawName = 'Item sem descrição';
      let code = '';

      for (let k = i - 1; k >= Math.max(0, i - 3); k--) {
        const candidate = lines[k];
        if (
          !candidate.toLowerCase().includes('qtde') &&
          !candidate.toLowerCase().includes('vl. total') &&
          !candidate.toLowerCase().includes('documento')
        ) {
          const codeMatch = candidate.match(/\(C[oó]digo:\s*([^\)]+)\)/i);
          if (codeMatch) code = codeMatch[1].trim();
          const cleanCandidate = candidate.replace(/\(C[oó]digo:[^\)]+\)/i, '').trim();
          if (cleanCandidate) {
            rawName = cleanCandidate;
            break;
          }
        }
      }

      const quantity = safeParseFloat(itemDetailsMatch[1]) || 1;
      const unit = itemDetailsMatch[2] || 'UN';
      const unitPrice = safeParseFloat(itemDetailsMatch[3]);

      let totalPrice = itemDetailsMatch[4] ? safeParseFloat(itemDetailsMatch[4]) : 0;

      // If totalPrice was on the next line (e.g. line i+1 is "5,39")
      if (!totalPrice && i + 1 < lines.length) {
        const nextLineVal = lines[i + 1].trim();
        if (/^[\d.,]+$/.test(nextLineVal)) {
          totalPrice = safeParseFloat(nextLineVal);
        }
      }

      if (!totalPrice) {
        totalPrice = quantity * unitPrice;
      }

      const category = guessCategory(rawName);
      const specs = guessPackageSpecs(rawName, unit, quantity, unitPrice, totalPrice);

      items.push({
        rawName,
        code,
        quantity,
        unit,
        unitPrice: unitPrice > 0 ? unitPrice : (quantity > 0 ? totalPrice / quantity : totalPrice),
        totalPrice,
        category,
        suggestedPackageAmount: specs.amount,
        suggestedUnit: specs.unit
      });
    }

    // Secondary table format (Code Name Qty Unit Price Total)
    const genericTableMatch = line.match(/^([A-Za-z0-9\s/._-]+?)\s+([\d.,]+)\s+(KG|G|UN|UND|L|ML|CX|PCT|ROLO|M)\s+X?\s*([\d.,]+)\s+([\d.,]+)$/i);
    if (!itemDetailsMatch && genericTableMatch) {
      const rawName = genericTableMatch[1].trim();
      const quantity = safeParseFloat(genericTableMatch[2]) || 1;
      const unit = genericTableMatch[3];
      const unitPrice = safeParseFloat(genericTableMatch[4]);
      const totalPrice = safeParseFloat(genericTableMatch[5]) || quantity * unitPrice;

      const category = guessCategory(rawName);
      const specs = guessPackageSpecs(rawName, unit, quantity, unitPrice, totalPrice);

      items.push({
        rawName,
        quantity,
        unit,
        unitPrice: unitPrice > 0 ? unitPrice : (quantity > 0 ? totalPrice / quantity : totalPrice),
        totalPrice,
        category,
        suggestedPackageAmount: specs.amount,
        suggestedUnit: specs.unit
      });
    }

    // Check payment & total
    // M4: "Vl. Total:" é o total de UM item (linha de detalhe), nunca o
    // total do cupom — o regex de total do cupom não pode casar com ele.
    // Sem essa guarda, o total do cupom virava o total do primeiro item.
    const isItemTotalLine = /Vl\.\s*Total/i.test(line);
    const totalMatch = !isItemTotalLine
      ? line.match(/(?:Valor\s+a\s+pagar|Valor\s+Total|Total\s+R\$|TOTAL)\s*R?\$?:?\s*([\d.,]+)/i)
      : null;
    if (totalMatch && !totalAmount) {
      totalAmount = safeParseFloat(totalMatch[1]);
    }
    const payMatch = line.match(/Forma\s+de\s+pagamento:?\s*([A-Za-zÀ-ÿ\s]+)/i);
    if (payMatch) {
      paymentMethod = payMatch[1].trim();
    }
  }

  if (totalAmount === 0 && items.length > 0) {
    totalAmount = items.reduce((sum, item) => sum + item.totalPrice, 0);
  }

  return {
    supplier,
    cnpj,
    date,
    accessKey,
    nfcNumber,
    series,
    totalAmount,
    paymentMethod,
    items
  };
};

// Unidades e palavras que não diferenciam produtos — removidas na
// tokenização dos DOIS lados (L29). Números e cores/tamanhos NÃO são
// descartados: são justamente o que diferencia as variantes (H1).
const FIND_MATCH_DROP_TOKENS = new Set([
  'kg', 'g', 'gr', 'grama', 'gramas', 'ml', 'l', 'lt', 'litro', 'litros',
  'un', 'und', 'unid', 'unidade', 'unidades', 'pct', 'cx', 'm', 'mm', 'cm',
  'mx', 'x'
]);
const FIND_MATCH_STOPWORDS = new Set([
  'de', 'do', 'da', 'dos', 'das', 'e', 'com', 'para', 'a', 'o', 'em', 'no', 'na'
]);

// Normalização base compartilhada pela tokenização e pela detecção de
// dimensões: minúsculas, sem acento, só letras/dígitos separados por espaço.
const cleanProductName = (name: string): string =>
  name
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ');

// Tokeniza um nome de produto da mesma forma nos dois lados da comparação:
// minúsculas, sem acento, números separados das letras ("300g" -> "300",
// "20x29" -> "20", "29", "10mx22mm" -> "10", "22") e sem unidades /
// stopwords. "1" sozinho é quantidade, não variante, e é mantido mas não
// conta como discriminador (ver abaixo).
const tokenizeProductName = (name: string): string[] => {
  const cleaned = cleanProductName(name);
  // Letras curtas (1-3) grudadas num número ("TAB200", "COR25") são
  // qualificadores de formato/tamanho, não o nome do produto — o número é
  // que discrimina. Sem isso, "TAB" virava token e derrubava o recall de
  // "MANT CATUPIRY TAB200" vs "Manteiga Catupiry 200g" (0,75 < 0,8).
  const withoutGluedQualifiers = cleaned.replace(/\b[a-z]{1,3}(?=\d)/g, ' ');
  // Separa corridas de letras e de dígitos: "300g" -> ["300","g"].
  const rawTokens = withoutGluedQualifiers.match(/[a-z]+|\d+/g) || [];
  return rawTokens.filter((tok) => {
    if (/^\d+$/.test(tok)) return true; // números sempre ficam
    if (tok.length === 1) return false; // letra solta ("c", "l") é ruído
    if (FIND_MATCH_DROP_TOKENS.has(tok)) return false;
    if (FIND_MATCH_STOPWORDS.has(tok)) return false;
    return true;
  });
};

// Números que são DIMENSÃO no nome original (10M, 22MM, 10MX22MM, 20X29):
// o número vem grudado (ou quase) em m/mm/cm/mx/X. São medidas, não
// variantes — não entram no escore (recall/extra), para a dimensão do
// cupom não bloquear o vínculo quando o cadastro não a repete (ex.: fita
// 10MX22MM vs cadastro "Fita Cetim Cor 25"). CONTINUAM valendo na
// checagem de números conflitantes abaixo (20x29 vs 15x22 rejeita), e
// números seguidos de outra unidade (350g, 200g, 1kg) NÃO são dimensão.
const extractDimensionNumbers = (name: string): Set<string> => {
  const cleaned = cleanProductName(name);
  const dims = new Set<string>();
  const re = /(\d+)\s*(?:mx|mm|cm|m|x)(?=\d|\s|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) dims.add(m[1]);
  return dims;
};

// Tokens usados no escore: os tokens do nome, menos os números de
// dimensão (ver acima). Os números de variante (cor 25, 350g) ficam.
const scoringTokens = (name: string): string[] => {
  const dims = extractDimensionNumbers(name);
  return tokenizeProductName(name).filter(
    (tok) => !(/^\d+$/.test(tok) && dims.has(tok))
  );
};

// Um token do cupom casa com o cadastro por igualdade exata, ou — para
// abreviações do cupom ("cond" -> "condensado", "venturel" -> "venturelli")
// — por substring, só para tokens com 4+ letras. Abreviações CURTAS
// (2-3 letras: "cr" -> "creme", "far" -> "farinha", "mant" -> "manteiga")
// casam por PREFIXO, nos dois sentidos (o cadastro também pode trazer a
// forma abreviada). Números só casam exatos. Prefixo curto + limiar 0,8 +
// checagem de números continuam barrando os falsos positivos da rodada 1.
const tokenMatches = (rawTok: string, targetTokens: string[]): boolean => {
  if (targetTokens.includes(rawTok)) return true;
  if (/^\d+$/.test(rawTok)) return false; // número só casa exato
  return targetTokens.some((tt) => {
    if (/^\d+$/.test(tt)) return false;
    if (rawTok.length < 4 || tt.length < 4) {
      return tt.startsWith(rawTok) || rawTok.startsWith(tt);
    }
    return tt.includes(rawTok) || rawTok.includes(tt);
  });
};

// Automatic Fuzzy Matching to link with existing ingredients or packaging.
// Regras (H1, rodada 2): limiar 0,8 (era 0,4); números são discriminadores
// fortes — se o CADASTRO traz um número que o cupom não tem (cor 71 vs
// cupom cor 24, saco 15x22 vs 20x29), não casa de jeito nenhum. Antes a
// checagem era no sentido contrário (todo número do cupom no cadastro), o
// que rejeitava dimensões que só o cupom traz (fita 10MX22MM vs cadastro
// "Fita Cetim Cor 25") e abreviações com número. Números de dimensão não
// entram no escore (ver scoringTokens); palavras que diferem penalizam o
// escore (palavras a mais no cadastro, como marca/tamanho, penalizam
// pouco; palavra divergente no cupom já derruba o recall e, com o limiar
// 0,8, impede o vínculo errado).
export const findBestMatch = (
  rawName: string,
  category: 'ingredient' | 'packaging',
  ingredients: Ingredient[],
  packagingList: Packaging[]
): { id: string; name: string; score: number } | null => {
  const rawTokens = tokenizeProductName(rawName);
  if (rawTokens.length === 0) return null;

  // Tokens do escore (sem números de dimensão).
  const rawScoringTokens = scoringTokens(rawName);
  if (rawScoringTokens.length === 0) return null;

  const targetList = category === 'ingredient'
    ? ingredients.map(i => ({ id: i.id, name: i.name }))
    : packagingList.map(p => ({ id: p.id, name: p.name }));

  let bestMatch: { id: string; name: string; score: number } | null = null;

  for (const item of targetList) {
    const targetTokens = tokenizeProductName(item.name);
    if (targetTokens.length === 0) continue;

    // Números do cadastro (exceto "1", que é só quantidade) têm que
    // existir no cupom — variante diferente não pode ser vinculada.
    const targetNumbers = targetTokens.filter((t) => /^\d+$/.test(t) && t !== '1');
    if (targetNumbers.some((n) => !rawTokens.includes(n))) continue;

    const targetScoringTokens = scoringTokens(item.name);
    if (targetScoringTokens.length === 0) continue;

    const matchedCount = rawScoringTokens.filter((t) => tokenMatches(t, targetScoringTokens)).length;
    const recall = matchedCount / rawScoringTokens.length;
    // Palavras a mais no cadastro penalizam (0,25 x fração): marca/tamanho
    // extra ("Moça", "395") custa pouco; palavra divergente no cupom já
    // derruba o recall e, com o limiar 0,8, impede o vínculo errado.
    const extraCount = targetScoringTokens.filter((t) => !tokenMatches(t, rawScoringTokens)).length;
    const score = recall - 0.25 * (extraCount / targetScoringTokens.length);

    if (score >= 0.8 && (!bestMatch || score > bestMatch.score)) {
      bestMatch = { id: item.id, name: item.name, score };
    }
  }

  return bestMatch;
};
