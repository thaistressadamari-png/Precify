// Detecção de duplicatas de cupons (H2 — rodada 2; R9 — rodada 3) e
// normalização centralizada de nomes de fornecedor.
//
// Antes, `handleSaveReceipt` só evitava duplicar por `id` (sempre novo),
// então o mesmo cupom podia ser importado várias vezes. Uma duplicata é:
//
// (a) a mesma chave de acesso (44 dígitos, quando presente nos dois); OU
// (b) o mesmo fornecedor normalizado + a mesma data + o mesmo total
// (tolerância de R$ 0,01); OU
// (c) o mesmo CNPJ + a mesma data + o mesmo total (tolerância de R$ 0,01)
// — apelido vs razão social: 'ALPHA' e 'ALPHA CENTRO COMERCIO DE DOCES
// E SALGADO' com o mesmo CNPJ são o mesmo estabelecimento.
//
// Cupons não-fiscais não têm chave — os critérios (b)/(c) cobrem esses. A
// data é obrigatória em (b) e (c): sem data nos dois lados não há como
// afirmar que é o mesmo cupom (dois cupons do mesmo fornecedor e valor em
// dias diferentes são compras diferentes).
//
// O `ReviewReceiptModal` usa este helper para AVISAR antes da confirmação
// (prop opcional `existingReceipts`); o bloqueio final do salvamento fica
// no `handleConfirmReview` do PurchasesManager, que usa o mesmo helper
// antes de salvar e de atualizar o catálogo.
//
// `normalizeSupplierName` é a ÚNICA normalização de fornecedor do app
// (rodada 3): PurchasesManager importa daqui — antes havia duas cópias com
// contratos diferentes (uma com acento, outra sem), o que dividia
// fornecedores em dois grupos e deixava duplicata passar.

/** Só os dígitos — para comparar chaves de acesso e CNPJs sem formatação. */
export const cleanAccessKey = (key?: string | null): string => (key || '').replace(/\D/g, '');

/** CNPJ só com dígitos, para agrupamento e detecção de duplicata. */
export const cleanCnpj = (cnpj?: string | null): string => (cnpj || '').replace(/\D/g, '');

/** Normaliza o nome do fornecedor para comparação: trim, minúsculas, sem
 * acentos (`NFD` + remover diacríticos), sem TODOS os pontos ("S.A." =
 * "SA", não só o ponto final) e com espaços colapsados. "Supermercados
 * Cavicchiolli Ltda." e "Supermercados Cavicchiolli Ltda" viram o mesmo
 * fornecedor; "VAREJÃO PARANÁ" vira "varejao parana". Devolve "" para
 * `undefined`/vazio (nunca lança TypeError). */
export function normalizeSupplierName(name?: string | null): string {
  return (name || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\./g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface DuplicateReceiptCandidate {
  accessKey?: string;
  supplier: string;
  cnpj?: string;
  date?: string;
  totalAmount: number;
}

export function findDuplicateReceipt(
  candidate: DuplicateReceiptCandidate,
  existing: DuplicateReceiptCandidate[]
): DuplicateReceiptCandidate | null {
  // (a) Mesma chave de acesso (44 dígitos, presente nos dois lados).
  // Comparação LIMPA (só dígitos): a chave reimportada formatada com
  // espaços é a mesma chave.
  const candidateKey = cleanAccessKey(candidate.accessKey);
  if (/^\d{44}$/.test(candidateKey)) {
    const byKey = existing.find((r) => cleanAccessKey(r.accessKey) === candidateKey);
    if (byKey) return byKey;
  }

  const date = (candidate.date || '').trim();
  const totalMatches = (r: DuplicateReceiptCandidate) =>
    Math.abs((r.totalAmount || 0) - (candidate.totalAmount || 0)) <= 0.01 + 1e-9;

  // (b) Mesmo fornecedor normalizado + mesma data + mesmo total (R$ 0,01).
  const supplier = normalizeSupplierName(candidate.supplier);
  if (supplier && date) {
    const byData = existing.find((r) => {
      if (normalizeSupplierName(r.supplier) !== supplier) return false;
      if ((r.date || '').trim() !== date) return false;
      return totalMatches(r);
    });
    if (byData) return byData;
  }

  // (c) Mesmo CNPJ + mesma data + mesmo total (R$ 0,01). Duas lojas com o
  // mesmo nome e CNPJs distintos NÃO são duplicatas uma da outra — e o
  // mesmo CNPJ com grafias diferentes (apelido vs razão social) é.
  const cnpj = cleanCnpj(candidate.cnpj);
  if (cnpj && date) {
    const byCnpj = existing.find((r) => {
      if (cleanCnpj(r.cnpj) !== cnpj) return false;
      if ((r.date || '').trim() !== date) return false;
      return totalMatches(r);
    });
    if (byCnpj) return byCnpj;
  }

  return null;
}
