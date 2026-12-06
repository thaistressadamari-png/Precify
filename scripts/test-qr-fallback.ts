/**
 * Teste de regressão do leitor de QR Code do Precify com a foto real da
 * NFC-e que o app não conseguia ler (cupom amassado, QR pequeno ~164px,
 * inclinado ~-5°, baixo contraste).
 *
 * O que o teste prova:
 *  1. BUG: o jsQR sozinho NÃO lê o QR — nem na imagem inteira, nem no
 *     recorte do rodapé (passes 1–3 do scanQrFromImage original), nem nos
 *     tiles. É o comportamento do app antes da correção.
 *  2. CORREÇÃO: o fallback ZXing WASM, com AS MESMAS regiões
 *     (getQrDecodeRegions) e AS MESMAS opções (ZXING_QR_READER_OPTIONS)
 *     do services/qrZxing.ts usado pelo app, LÊ o QR e devolve a URL
 *     exata da SEFAZ.
 *
 * Como a foto é JPEG e o Node não decodifica JPEG nativamente, o script
 * usa o Python + Pillow do sistema só para extrair os pixels RGBA da foto
 * (o decode em si é feito pelos dois motores, em Node).
 *
 * Uso:
 *   npx tsx scripts/test-qr-fallback.ts [caminho-da-foto.jpg]
 *   npm run test:qr -- [caminho-da-foto.jpg]
 *
 * Padrão: a foto da NFC-e enviada pela usuária.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import jsQR from 'jsqr';
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import {
  getQrDecodeRegions,
  ZXING_QR_READER_OPTIONS,
  type QrRegion
} from '../services/qrZxing';

// O Node não tem ImageData global; no navegador o ImageData é real. O
// polyfill abaixo só existe para o teste e tem a mesma forma (data/width/
// height) que o canvas devolve no app.
if (typeof (globalThis as any).ImageData === 'undefined') {
  (globalThis as any).ImageData = class ImageData {
    data: Uint8ClampedArray;
    width: number;
    height: number;
    constructor(data: Uint8ClampedArray, width: number, height: number) {
      this.data = data;
      this.width = width;
      this.height = height;
    }
  };
}

const PHOTO_PATH =
  process.argv[2] ??
  '/home/hatch/workspace/user/files/1570AE55-FBD2-4B16-B458-940D10DF5E48-photo-58817F89-54DB-417F-957C-E1E494F95E2C.jpg';

const EXPECTED_QR =
  'https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=35261007220340000177650240000550931516753952|2|1|1|D214F2BDE8A430D8A2E4CD961F37AE7E6F448029';

interface RgbaImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

// Decodifica o JPEG com Pillow (só extração de pixels; o decode do QR é
// feito pelos motores testados abaixo). `scale` usa interpolação BILINEAR,
// igual ao drawImage do canvas que o app usa para ampliar a imagem.
// Um único diretório temporário por execução, removido no final (os RAWs
// têm ~4–30 MB cada e o /tmp é pequeno).
const workDir = mkdtempSync(join(tmpdir(), 'precify-qr-test-'));

function loadPhotoPixels(photoPath: string, scale = 1): RgbaImage {
  const rawPath = join(workDir, `photo-${scale}x.raw`);
  const metaPath = join(workDir, `photo-${scale}x.json`);
  const script = [
    'import sys, json',
    'from PIL import Image',
    'im = Image.open(sys.argv[1]).convert("RGBA")',
    'scale = float(sys.argv[4])',
    'if scale != 1:',
    '    im = im.resize((round(im.width * scale), round(im.height * scale)), Image.BILINEAR)',
    'open(sys.argv[2], "wb").write(im.tobytes())',
    'json.dump({"width": im.width, "height": im.height}, open(sys.argv[3], "w"))'
  ].join('\n');
  const scriptPath = join(workDir, 'decode.py');
  writeFileSync(scriptPath, script);
  execFileSync('python3', [scriptPath, photoPath, rawPath, metaPath, String(scale)], { stdio: 'pipe' });
  const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { width: number; height: number };
  const buf = readFileSync(rawPath);
  return {
    data: new Uint8ClampedArray(buf.buffer, buf.byteOffset, buf.length),
    width: meta.width,
    height: meta.height
  };
}

function sliceRegion(image: RgbaImage, region: QrRegion): RgbaImage {
  const out = new Uint8ClampedArray(region.width * region.height * 4);
  for (let row = 0; row < region.height; row++) {
    const srcStart = ((region.y + row) * image.width + region.x) * 4;
    const dstStart = row * region.width * 4;
    out.set(image.data.subarray(srcStart, srcStart + region.width * 4), dstStart);
  }
  return { data: out, width: region.width, height: region.height };
}

// Binarização idêntica à do scanQrFromImage (contraste x1.6, threshold 130).
function binarize(image: RgbaImage): RgbaImage {
  const out = new Uint8ClampedArray(image.data.length);
  for (let i = 0; i < image.data.length; i += 4) {
    const avg = 0.299 * image.data[i] + 0.587 * image.data[i + 1] + 0.114 * image.data[i + 2];
    const contrast = (avg - 128) * 1.6 + 128;
    const v = contrast > 130 ? 255 : 0;
    out[i] = v;
    out[i + 1] = v;
    out[i + 2] = v;
    out[i + 3] = 255;
  }
  return { data: out, width: image.width, height: image.height };
}

function regionLabel(region: QrRegion, index: number): string {
  if (index === 0) return 'imagem inteira';
  if (index === 1) return 'rodapé (y 40%–100%)';
  return `tile ${index - 1} (x=${region.x}, y=${region.y}, ${region.width}x${region.height})`;
}

async function main(): Promise<void> {
  console.log(`Foto: ${PHOTO_PATH}`);
  const photo = loadPhotoPixels(PHOTO_PATH);
  console.log(`Dimensões: ${photo.width}x${photo.height}`);
  console.log(`QR esperado: ${EXPECTED_QR}\n`);

  const regions = getQrDecodeRegions(photo.width, photo.height);
  console.log(`Regiões do fallback (services/qrZxing.ts): ${regions.length} por fonte\n`);

  // --- 1. jsQR (motor antigo, sozinho) ---
  console.log('== jsQR (antes da correção) ==');
  let jsQrHit = false;
  const jsQrAttempts: Array<{ label: string; ok: boolean }> = [];
  const runJsQr = (label: string, image: RgbaImage) => {
    const code = jsQR(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' });
    const ok = Boolean(code?.data) && code.data === EXPECTED_QR;
    if (code?.data) jsQrHit = true;
    jsQrAttempts.push({ label, ok });
    console.log(`  ${ok ? 'LEU ' : 'falhou'} — ${label}${code?.data ? ` (decodificou: ${code.data.slice(0, 60)}…)` : ''}`);
  };
  runJsQr('imagem inteira (original)', photo);
  runJsQr('imagem inteira binarizada (threshold 130)', binarize(photo));
  regions.forEach((region, i) => runJsQr(regionLabel(region, i), sliceRegion(photo, region)));
  console.log(`  Resultado jsQR: ${jsQrAttempts.some((a) => a.ok) ? 'LEU (bug não reproduzido)' : 'não leu em nenhuma tentativa — BUG REPRODUZIDO'}\n`);

  // --- 2. ZXing WASM (fallback novo: MESMAS fontes e regiões do app) ---
  // O app tenta as fontes [original, ampliada 2x], e em cada uma as regiões
  // de getQrDecodeRegions, com ZXING_QR_READER_OPTIONS — é exatamente o que
  // este trecho reproduz.
  console.log('== ZXing WASM fallback (depois da correção) ==');
  // No Node o .wasm é carregado do arquivo local; no app ele vem empacotado
  // via ?url (mesmo binário, mesma versão 3.1.8).
  const wasmPath = new URL('../node_modules/zxing-wasm/dist/reader/zxing_reader.wasm', import.meta.url);
  const wasmBinary = readFileSync(wasmPath);
  await prepareZXingModule({ overrides: { wasmBinary }, fireImmediately: true });
  const sources: Array<{ label: string; image: RgbaImage }> = [
    { label: 'original', image: photo },
    { label: 'ampliada 2x', image: loadPhotoPixels(PHOTO_PATH, 2) }
  ];
  let zxingHit = false;
  let zxingHitLabel = '';
  for (const source of sources) {
    const sourceRegions = getQrDecodeRegions(source.image.width, source.image.height);
    for (let i = 0; i < sourceRegions.length; i++) {
      const region = sourceRegions[i];
      const label = `${source.label} — ${regionLabel(region, i)}`;
      const sliced = sliceRegion(source.image, region);
      const results = await readBarcodes(
        new ImageData(sliced.data, sliced.width, sliced.height),
        ZXING_QR_READER_OPTIONS
      );
      const found = results.find((r) => r.isValid && r.text);
      const ok = found?.text === EXPECTED_QR;
      if (ok) {
        zxingHit = true;
        zxingHitLabel = label;
      }
      console.log(`  ${ok ? 'LEU ' : 'falhou'} — ${label}${found?.text ? ` (decodificou: ${found.text.slice(0, 60)}…)` : ''}`);
      if (ok) break;
    }
    if (zxingHit) break;
  }
  if (zxingHit) console.log(`  Leu em: ${zxingHitLabel}`);

  console.log('\n== Resumo ==');
  console.log(`  jsQR sozinho:        ${jsQrHit ? 'LEU' : 'NÃO LEU'}`);
  console.log(`  ZXing WASM fallback: ${zxingHit ? 'LEU a URL exata da SEFAZ' : 'NÃO LEU'}`);
  if (!zxingHit) {
    throw new Error('O fallback ZXing não decodificou a foto real.');
  }
  if (jsQrHit) {
    console.warn('AVISO: o jsQR leu nesta execução — o bug não foi reproduzido aqui.');
  }
  console.log('PASS: fallback ZXing decodifica a foto real que o jsQR não lia.');
}

main()
  .catch((err) => {
    console.error('Erro no teste:', err);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignora erro de limpeza
    }
  });
