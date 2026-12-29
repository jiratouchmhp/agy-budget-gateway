import { buildInvoice } from './invoice.ts';
import type { Books, CloseResult, Invoice, Month } from './types.ts';
import { BillingError } from './usage.ts';

/** The invoice that closing the month now would give. */
export function previewInvoice(books: Books, contractId: string, month: Month): Invoice {
  const contract = books.contracts.find((c) => c.id === contractId);
  if (!contract) throw new BillingError(`There is no contract ${contractId}`);
  const stored = books.invoices.find((i) => !i.voided && i.contractId === contractId && i.month === month);
  if (stored) return structuredClone(stored);
  const sim: Books = { ...books, credits: structuredClone(books.credits) };
  for (const earlier of books.contracts) {
    if (earlier.id === contractId) break;
    if (earlier.customerId !== contract.customerId) continue;
    if (books.invoices.some((i) => !i.voided && i.contractId === earlier.id && i.month === month)) continue;
    try {
      const inv = buildInvoice(sim, earlier, month);
      for (const { creditId, cents } of inv.creditsUsed) {
        sim.credits.find((credit) => credit.customerId === earlier.customerId && credit.id === creditId)!.remainingCents -= cents;
      }
    } catch (error) {
      if (!(error instanceof BillingError)) throw error;
    }
  }
  return buildInvoice(sim, contract, month);
}

/** Makes and stores the invoices of a month. */
export function closeMonth(books: Books, month: Month): CloseResult {
  const result: CloseResult = { invoices: [], failed: [] };
  for (const contract of books.contracts) {
    let invoice = books.invoices.find((i) => !i.voided && i.contractId === contract.id && i.month === month);
    if (!invoice) {
      try {
        invoice = buildInvoice(books, contract, month);
      } catch (error) {
        if (!(error instanceof BillingError)) throw error;
        result.failed.push({ contractId: contract.id, reason: error.message });
        continue;
      }
      books.invoices.push(invoice);
      for (const { creditId, cents } of invoice.creditsUsed) {
        books.credits.find((credit) => credit.customerId === contract.customerId && credit.id === creditId)!.remainingCents -= cents;
      }
    }
    // A copy, because callers may change what they get.
    result.invoices.push(structuredClone(invoice));
  }
  return result;
}
