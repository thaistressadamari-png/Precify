// Detecção de duplicatas de cupons (H2 — rodada 2).
//
// Antes, `handleSaveReceipt` só evitava duplicar por `id` (sempre novo),
// então o mesmo cupom podia ser importado várias vezes. Uma duplicata é:
//
// (a) a mesma chave de acesso (44 dígitos, quando presente nos dois); OU
// (b) o mesmo fornecedor normalizado + a mesma data + o mesmo total
// (tolerância de R$ 0,01).
//
// Cupons não-fiscais não têm chave — o critério (b) cobre esses. A data é
// obrigatória no critério (b): sem data nos dois lados não há como afirmar
// que é o mesmo cupom (dois cupons do mesmo fornecedor e valor em dias
// diferentes são compras diferentes).
//
// O `ReviewReceiptModal` usa este helper para AVISAR antes da confirmação
// (prop opcional `existingReceipts`); o bloqueio final do salvamento fica
// no `handleConfirmReview` do PurchasesManager, que usa o mesmo helper
// antes de salvar e de atualizar o catálogo.

/** Normaliza o nome do fornecedor para comparação: trim, minúsculas, sem
 * ponto final e com espaços colapsados — "Supermercados Cavicchiolli
 * Ltda." e "Supermercados Cavicchiolli Ltda" viram o mesmo fornecedor. */
export function normalizeSupplierName(name: string): string {
  return (name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\.+$/, '')
    .trim();
}

const cleanAccessKey = (key?: string): string => (key || '').replace(/\D/g, '');

export function findDuplicateReceipt(
  candidate: { accessKey?: string; supplier: string; date?: string; totalAmount: number },
  existing: { accessKey?: string; supplier: string; date?: string; totalAmount: number }[]
): { accessKey?: string; supplier: string; date?: string; totalAmount: number } | null {
  // (a) Mesma chave de acesso (44 dígitos, presente nos dois lados).
  const candidateKey = cleanAccessKey(candidate.accessKey);
  if (/^\d{44}$/.test(candidateKey)) {
    const byKey = existing.find((r) => cleanAccessKey(r.accessKey) === candidateKey);
    if (byKey) return byKey;
  }

  // (b) Mesmo fornecedor normalizado + mesma data + mesmo total (R$ 0,01).
  const supplier = normalizeSupplierName(candidate.supplier);
  const date = (candidate.date || '').trim();
  if (supplier && date) {
    const byData = existing.find((r) => {
      if (normalizeSupplierName(r.supplier) !== supplier) return false;
      if ((r.date || '').trim() !== date) return false;
      return Math.abs((r.totalAmount || 0) - (candidate.totalAmount || 0)) <= 0.01 + 1e-9;
    });
    if (byData) return byData;
  }

  return null;
}
