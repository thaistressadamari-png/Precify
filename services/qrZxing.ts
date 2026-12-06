// Fallback de leitura de QR Code com ZXing (C++) compilado para WebAssembly.
//
// Por que existe este fallback?
// O leitor principal do app usa jsQR, que é rápido e leve, mas falha em fotos
// de cupom reais: QR Code pequeno na foto (~160px), inclinado, em papel
// amassado e com baixo contraste. Nesses casos o jsQR não encontra o código
// mesmo após reescala, binarização e recorte. O ZXing C++ (mesmo motor do
// zxing-cpp) lê esses QRs — mas só com recortes e/ou ampliação: na foto
// inteira, em resolução original, o QR ocupa uma fração muito pequena e
// nem o ZXing o encontra. Por isso este fallback tenta, em ordem, cada
// fonte (original e ampliada 2x) nas regiões: imagem inteira, rodapé da
// foto (onde fica o QR do cupom) e grade 3x3 de tiles sobrepostos.
//
// O WASM (~1 MB) é carregado sob demanda, via import() dinâmico, e o
// arquivo .wasm é empacotado junto com o app (import ?url), sem depender
// de CDN. Se o carregamento falhar (offline etc.), as funções retornam
// null silenciosamente e o fluxo atual do app não é quebrado.
import type { ReaderOptions } from 'zxing-wasm/reader';

export interface QrRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

// Opções de leitura: só QR Code, com todas as tentativas extras do ZXing
// (rotação, inversão e downscale) — é o que permite ler QR inclinado,
// em papel amassado e com pouco contraste.
export const ZXING_QR_READER_OPTIONS: ReaderOptions = {
  formats: ['QRCode'],
  tryHarder: true,
  tryRotate: true,
  tryInvert: true,
  tryDownscale: true,
};

// Regiões de decodificação, em ordem de tentativa, para uma imagem de
// width x height:
//   1. Imagem inteira (QR grande e nítido — caso fácil, resolve rápido).
//   2. Metade inferior (y 40%–100%): é onde fica o QR Code do cupom fiscal.
//   3. Grade 3x3 de tiles sobrepostos (50% de overlap): o QR é pequeno
//      na foto, então em cada tile ele ocupa uma fração bem maior da imagem
//      e o decodificador consegue localizá-lo. O overlap de 50% garante
//      que um QR na borda entre dois tiles caiba inteiro (com a margem
//      branca ao redor, que o detector precisa) em pelo menos um deles.
//      Grade 2x2 NÃO funciona: o tile fica grande demais, o QR vira ~20%
//      do tile e nem o ZXing o encontra — verificado na foto real da NFC-e
//      (scripts/test-qr-fallback.ts).
export function getQrDecodeRegions(width: number, height: number): QrRegion[] {
  const regions: QrRegion[] = [];
  const push = (x: number, y: number, w: number, h: number) => {
    const rx = Math.max(0, Math.round(x));
    const ry = Math.max(0, Math.round(y));
    const rw = Math.min(width - rx, Math.round(w));
    const rh = Math.min(height - ry, Math.round(h));
    if (rw < 40 || rh < 40) return;
    if (!regions.some((r) => r.x === rx && r.y === ry && r.width === rw && r.height === rh)) {
      regions.push({ x: rx, y: ry, width: rw, height: rh });
    }
  };

  // 1. Imagem inteira
  push(0, 0, width, height);
  // 2. Metade inferior (rodapé do cupom)
  push(0, height * 0.4, width, height * 0.6);
  // 3. Grade 3x3 com overlap de 50%
  const cols = 3;
  const rows = 3;
  const overlap = 0.5;
  const tileW = width / (cols - (cols - 1) * overlap);
  const tileH = height / (rows - (rows - 1) * overlap);
  const stepX = tileW * (1 - overlap);
  const stepY = tileH * (1 - overlap);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      push(c * stepX, r * stepY, tileW, tileH);
    }
  }
  return regions;
}

// Carregamento lazy do módulo ZXing (JS + WASM), com cache. Retorna false
// se não foi possível carregar (ex.: offline) — o chamador trata como
// "não foi possível ler" e o fluxo do app segue normalmente.
let zxingLoadPromise: Promise<boolean> | null = null;

const loadZxingReader = (): Promise<boolean> => {
  if (!zxingLoadPromise) {
    zxingLoadPromise = (async () => {
      try {
        const [{ prepareZXingModule }, { default: wasmUrl }] = await Promise.all([
          import('zxing-wasm/reader'),
          // O ?url faz o Vite emitir o .wasm como asset do próprio app,
          // sem depender de CDN em tempo de execução.
          import('zxing-wasm/reader/zxing_reader.wasm?url')
        ]);
        await prepareZXingModule({
          overrides: { locateFile: () => wasmUrl },
          fireImmediately: true
        });
        return true;
      } catch (err) {
        console.warn('[ZXing] Falha ao carregar o decodificador WASM:', err);
        // Permite tentar de novo numa próxima chamada (ex.: voltou a internet).
        zxingLoadPromise = null;
        return false;
      }
    })();
  }
  return zxingLoadPromise;
};

// Uma tentativa de decode ZXing sobre um único ImageData.
const tryZxingImageData = async (imageData: ImageData): Promise<string | null> => {
  try {
    const { readBarcodes } = await import('zxing-wasm/reader');
    const results = await readBarcodes(imageData, ZXING_QR_READER_OPTIONS);
    const found = results.find((r) => r.isValid && r.text && r.text.trim().length > 0);
    return found ? found.text : null;
  } catch {
    return null;
  }
};

// Uma "fonte" é uma imagem completa (canvas) sobre a qual as regiões de
// getQrDecodeRegions são tentadas, em ordem. O fallback usa duas fontes:
// a imagem em resolução original e a mesma imagem ampliada 2x.
//
// Por que ampliar? Na foto real da NFC-e, o decode é extremamente sensível
// ao alinhamento de 1px: o mesmo tile lido com x=292 lê, com x=293 não lê
// (o downscale interno do ZXing amostra pixels diferentes e o papel
// amassado já danificou alguns módulos). Ampliar 2x com interpolação
// bilinear suaviza o amassado e deixa os módulos maiores, e aí o decode
// passa a funcionar de forma robusta — imagem inteira 2x, rodapé 2x e
// tile 2x leram, todos, na foto real (ver scripts/test-qr-fallback.ts).
// Sem a ampliação, só 1 tile em 9 da grade 3x3 lia, por sorte de alinhamento.
export interface QrSource {
  label: string;
  width: number;
  height: number;
  getRegionImageData: (region: QrRegion) => ImageData | null;
}

const canvasQrSource = (canvas: HTMLCanvasElement, label: string): QrSource | null => {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  return {
    label,
    width: canvas.width,
    height: canvas.height,
    getRegionImageData: (region) => {
      try {
        return ctx.getImageData(region.x, region.y, region.width, region.height);
      } catch {
        return null;
      }
    }
  };
};

// Fonte ampliada: desenha o canvas de origem num canvas novo com o dobro
// do tamanho (drawImage com interpolação bilinear, igual ao teste).
const scaledCanvasQrSource = (
  canvas: HTMLCanvasElement,
  scale: number,
  label: string
): QrSource | null => {
  const scaled = document.createElement('canvas');
  scaled.width = Math.round(canvas.width * scale);
  scaled.height = Math.round(canvas.height * scale);
  const ctx = scaled.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(canvas, 0, 0, scaled.width, scaled.height);
  return canvasQrSource(scaled, label);
};

// Núcleo do fallback: percorre as fontes e, em cada uma, as regiões
// (imagem inteira, rodapé e tiles) e tenta decodificar cada uma com o ZXing.
// Para na primeira leitura válida.
export const decodeQrWithZxingSources = async (sources: QrSource[]): Promise<string | null> => {
  if (!(await loadZxingReader())) return null;
  for (const source of sources) {
    for (const region of getQrDecodeRegions(source.width, source.height)) {
      let imageData: ImageData | null = null;
      try {
        imageData = source.getRegionImageData(region);
      } catch {
        imageData = null;
      }
      if (!imageData) continue;
      const found = await tryZxingImageData(imageData);
      if (found) {
        console.log(`[ZXing] QR Code decodificado (${source.label}, região`, region, ')');
        return found;
      }
    }
  }
  return null;
};

// Fallback ZXing a partir de um canvas (ex.: foto carregada em resolução
// original). Reutiliza o canvas que o chamador já desenhou e tenta também
// a versão ampliada 2x.
export const decodeQrWithZxingFromCanvas = async (
  canvas: HTMLCanvasElement
): Promise<string | null> => {
  const sources: QrSource[] = [];
  const nativeSource = canvasQrSource(canvas, 'original');
  if (nativeSource) sources.push(nativeSource);
  const scaledSource = scaledCanvasQrSource(canvas, 2, 'ampliada 2x');
  if (scaledSource) sources.push(scaledSource);
  if (sources.length === 0) return null;
  return decodeQrWithZxingSources(sources);
};

// Fallback ZXing a partir de um ImageData já capturado (ex.: frame da câmera
// ao vivo). O snapshot é copiado para um canvas antes, então o canvas de
// vídeo pode ser reutilizado pelo loop enquanto o WASM trabalha.
export const decodeQrWithZxingImageData = async (
  imageData: ImageData
): Promise<string | null> => {
  const base = document.createElement('canvas');
  base.width = imageData.width;
  base.height = imageData.height;
  const bctx = base.getContext('2d');
  if (!bctx) return null;
  bctx.putImageData(imageData, 0, 0);
  return decodeQrWithZxingFromCanvas(base);
};
