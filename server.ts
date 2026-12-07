import express from 'express';
import cors from 'cors';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, Type } from '@google/genai';
// Parser/detecção da NFC-e compartilhados com a versão Vercel (M8/L24/L25/L26/M13/M31).
import {
  AKAMAI_BLOCK_WARNING,
  CAPTCHA_WARNING,
  EMPTY_HASH_ERROR,
  GENERIC_EMPTY_WARNING,
  SEFAZ_FETCH_TIMEOUT_MS,
  cleanSefazHtml,
  detectSefazBlock,
  hasEmptySefazHash,
  isAllowedSefazUrl,
  parseNfceHtml,
  validateGeminiNfceResult
} from './api/fetch-nfce-url';

// Lazy load Gemini AI instance
let aiClient: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('A chave de API GEMINI_API_KEY não foi encontrada nas variáveis de ambiente do servidor.');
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

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Middlewares
  app.use(cors());
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));

  // API Routes
  app.get('/api/health', (req, res) => {
    res.json({
      status: 'ok',
      hasApiKey: Boolean(process.env.GEMINI_API_KEY)
    });
  });

  // Fetch and parse NFC-e URL from SEFAZ
  app.post('/api/fetch-nfce-url', async (req, res) => {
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

      // Parser regex tolerante + detecção de bloqueio compartilhados com a
      // versão Vercel (api/fetch-nfce-url.ts) — M8/L24/L26/M13/M31.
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
      // Fallback to Gemini AI with HTML text. M8: com try/catch próprio, como
      // na Vercel — se o Gemini falhar, a resposta é 200 com items: [] e
      // aviso, nunca HTTP 500.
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

      // Regex e Gemini não encontraram itens: 200 com lista vazia e aviso,
      // igual à versão Vercel (nunca 500 por falha do fallback).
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
  });

  // Parse Receipt Image with Gemini API with resilient model fallback
  app.post('/api/parse-receipt', async (req, res) => {
    try {
      const { imageBase64, mimeType = 'image/jpeg', textContent } = req.body;

      // M11: aceita texto colado (textContent) como a produção
      // (api/parse-receipt.ts) — o fallback "Colar Texto" da revisão usa
      // só texto, sem imagem.
      if (!imageBase64 && !textContent) {
        return res.status(400).json({ error: 'Nenhuma imagem, texto ou documento foi enviado.' });
      }

      const ai = getGeminiClient();

      const prompt = `Você é um assistente especializado em digitalização e extração ultrarrápida de Cupons Fiscais (NFC-e, NF-e, SAT, CF-e, recibos, fotos de comprovantes e capturas de tela/prints de consulta pública da SEFAZ) do Brasil.
Analise o documento fiscal/screenshot/imagem fornecida com extrema precisão e extraia todos os itens e metadados.

Regras de Extração:
1. Extraia o nome do estabelecimento/supermercado/loja (supplier).
2. Extraia o CNPJ, se visível.
3. Extraia a data da compra no formato "YYYY-MM-DD" (apenas ano-mês-dia).
4. Extraia a Chave de Acesso (CHAVE DE ACESSO com 44 dígitos numéricos, mesmo que esteja impressa com espaços em blocos de 4 dígitos como "3526 0807 2203..."). Retorne apenas os 44 dígitos numéricos sem espaços.
5. Extraia o Número do cupom (NFC-e ou Controle) e Série se houver.
6. Extraia o Valor Total pago (totalAmount em número float, ex: 18.86 ou 4.95).
7. Extraia a Forma de Pagamento (ex: "Cartão de Crédito", "Cartão de Débito", "Dinheiro", "Pix").
8. Extraia cada item da compra:
   - rawName: descrição exata do item (ex: "CAIXA 1 CUPCAKE C TAMPA 1UND C5038 IDEIA", "FITA CETIM NAJAR COR 25 10MX22MM", "SACOLA KRAFT P CROMUS", "LEITE CONDENSADO MOÇA 395G").
   - code: código do produto, código de barras ou EAN se houver (ex: 7908015136574).
   - quantity: quantidade comprada em número float (ex: 1, 2, ou 0.895 para peso).
   - unit: unidade impressa na nota (ex: "UN", "Kg", "g", "L", "Cx", "Pct").
   - unitPrice: valor unitário impresso (ex: 2.15 ou 7.29).
   - totalPrice: valor total do item (ex: 2.15 ou 4.78).
   - category: 'ingredient' (se for alimento, fruta, laticínio, farinha, açúcar, fermento, chocolate, etc.) ou 'packaging' (se for embalagem, caixa, fita de cetim, sacola kraft, forma, fita, copo, saco, prato, etc.).
   - suggestedPackageAmount: tamanho da embalagem ou quantidade líquida em número (ex: para 40G coloque 40; para 10MX22MM coloque 10; para 1UND coloque 1; para 395G coloque 395; para 1KG coloque 1000).
   - suggestedUnit: uma das unidades: 'g', 'kg', 'ml', 'l', 'un', 'pacote', 'rolo', 'm'.

Retorne ESTRITAMENTE o JSON de acordo com o esquema solicitado.`;

      const candidateModels = ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.7-flash'];
      let lastError: any = null;
      let responseText = '';

      // Partes enviadas ao Gemini: texto colado e/ou imagem (como a produção).
      const parts: any[] = [{ text: prompt }];
      if (textContent) {
        parts.push({ text: `\n\nTexto do Cupom / SEFAZ:\n${textContent}` });
      }
      if (imageBase64) {
        parts.push({
          inlineData: {
            data: imageBase64,
            mimeType: mimeType
          }
        });
      }

      for (const modelName of candidateModels) {
        // Try up to 2 times per model in case of temporary 503
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            if (attempt > 0) {
              await new Promise(resolve => setTimeout(resolve, 800));
            }
            const response = await ai.models.generateContent({
              model: modelName,
              contents: [
                {
                  role: 'user',
                  parts
                }
              ],
              config: {
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    supplier: { type: Type.STRING, description: 'Nome do fornecedor / supermercado' },
                    cnpj: { type: Type.STRING, description: 'CNPJ do estabelecimento' },
                    date: { type: Type.STRING, description: 'Data da compra no formato YYYY-MM-DD' },
                    accessKey: { type: Type.STRING, description: 'Chave de acesso de 44 dígitos' },
                    nfcNumber: { type: Type.STRING, description: 'Número do cupom fiscal' },
                    series: { type: Type.STRING, description: 'Série do cupom' },
                    totalAmount: { type: Type.NUMBER, description: 'Valor total do cupom' },
                    paymentMethod: { type: Type.STRING, description: 'Forma de pagamento utilizada' },
                    items: {
                      type: Type.ARRAY,
                      description: 'Lista de itens adquiridos',
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          rawName: { type: Type.STRING, description: 'Nome original do item' },
                          code: { type: Type.STRING, description: 'Código do item ou EAN' },
                          quantity: { type: Type.NUMBER, description: 'Quantidade comprada' },
                          unit: { type: Type.STRING, description: 'Unidade impressa na nota' },
                          unitPrice: { type: Type.NUMBER, description: 'Preço unitário' },
                          totalPrice: { type: Type.NUMBER, description: 'Preço total do item' },
                          category: { type: Type.STRING, description: 'ingredient ou packaging' },
                          suggestedPackageAmount: { type: Type.NUMBER, description: 'Quantidade líquida do pacote' },
                          suggestedUnit: { type: Type.STRING, description: 'Unidade padrão g, kg, ml, l, un, pacote, rolo, m' }
                        },
                        required: ['rawName', 'quantity', 'unitPrice', 'totalPrice']
                      }
                    }
                  },
                  required: ['supplier', 'totalAmount', 'items']
                }
              }
            });

            if (response.text) {
              responseText = response.text;
              break; // Success!
            }
          } catch (err: any) {
            console.warn(`Tentativa com o modelo ${modelName} (tentativa ${attempt + 1}) falhou:`, err?.message || err);
            lastError = err;
          }
        }
        if (responseText) {
          break;
        }
      }

      if (!responseText) {
        throw lastError || new Error('Não foi possível obter resposta de nenhum dos modelos de IA.');
      }

      let parsedData;
      try {
        parsedData = JSON.parse(responseText);
      } catch (e) {
        const cleaned = responseText.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
        parsedData = JSON.parse(cleaned);
      }

      return res.json(parsedData);
    } catch (err: any) {
      console.error('Erro no processamento da nota fiscal via Gemini:', err);
      let message = 'Falha ao processar o cupom fiscal.';
      if (err?.message) {
        try {
          const parsed = JSON.parse(err.message);
          if (parsed?.error?.message) {
            message = parsed.error.message;
          } else {
            message = err.message;
          }
        } catch {
          message = err.message;
        }
      }
      return res.status(500).json({
        error: message
      });
    }
  });

  // Vite middleware for development vs static build in production
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*all', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Erro fatal ao iniciar servidor:', err);
  process.exit(1);
});

