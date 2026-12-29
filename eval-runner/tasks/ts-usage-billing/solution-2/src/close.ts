import { buildInvoice } from './invoice.ts';
import type { Books, CloseResult, Invoice, Month } from './types.ts';
import { BillingError, buildUsageIndex, type UsageIndex } from './usage.ts';

function cloneInvoice(invoice: Invoice): Invoice {
  return {
    ...invoice,
    lines: invoice.lines.map((line) => ({ ...line })),
    creditsUsed: invoice.creditsUsed.map((entry) => ({ ...entry })),
    recordIds: [...invoice.recordIds],
  };
}

function activeInvoice(index: UsageIndex, contractId: string, month: Month): Invoice | undefined {
  return index.activeByContract.get(contractId)?.get(month);
}

function recordActive(index: UsageIndex, invoice: Invoice): void {
  let byMonth = index.activeByContract.get(invoice.contractId);
  if (!byMonth) {
    byMonth = new Map<Month, Invoice>();
    index.activeByContract.set(invoice.contractId, byMonth);
  }
  byMonth.set(invoice.month, invoice);
}

function monthlyCreditUsage(books: Books, month: Month, customerId: string): Map<string, bigint> {
  const customerByContract = new Map(books.contracts.map((c) => [c.id, c.customerId]));
  const used = new Map<string, bigint>();
  for (const invoice of books.invoices) {
    if (invoice.voided || invoice.month !== month) continue;
    const owner = customerByContract.get(invoice.contractId);
    if (owner !== undefined && owner !== customerId) continue;
    for (const entry of invoice.creditsUsed) {
      used.set(entry.creditId, (used.get(entry.creditId) ?? 0n) + BigInt(entry.cents));
    }
  }
  return used;
}

/** The exact invoice that closing `month` now would store (or the stored invoice if closed), without modifying `books`. */
export function previewInvoice(books: Books, contractId: string, month: Month): Invoice {
  const contract = books.contracts.find((c) => c.id === contractId);
  if (!contract) throw new BillingError(`There is no contract ${contractId}`);

  const existing = books.invoices.find(
    (invoice) => !invoice.voided && invoice.contractId === contractId && invoice.month === month,
  );
  if (existing) return cloneInvoice(existing);

  const index = buildUsageIndex(books);
  const credits = books.credits.map((credit) => ({ ...credit }));
  const usedInMonth = monthlyCreditUsage(books, month, contract.customerId);

  for (const other of books.contracts) {
    if (other === contract || other.id === contract.id) break;
    if (other.customerId !== contract.customerId) continue;
    if (activeInvoice(index, other.id, month)) continue;
    try {
      const invoice = buildInvoice(credits, usedInMonth, other, month, index);
      recordActive(index, invoice);
    } catch (error) {
      if (!(error instanceof BillingError)) throw error;
    }
  }

  return buildInvoice(credits, usedInMonth, contract, month, index);
}

/** Makes and stores the invoices of a month in contract order, returning clones so callers cannot mutate stored invoices. */
export function closeMonth(books: Books, month: Month): CloseResult {
  const index = buildUsageIndex(books);
  const usedByCustomer = new Map<string, Map<string, bigint>>();
  const customerByContract = new Map(books.contracts.map((c) => [c.id, c.customerId]));
  const unattributed = new Map<string, bigint>();

  for (const invoice of books.invoices) {
    if (invoice.voided || invoice.month !== month) continue;
    const owner = customerByContract.get(invoice.contractId);
    let target: Map<string, bigint>;
    if (owner === undefined) {
      target = unattributed;
    } else {
      let byCredit = usedByCustomer.get(owner);
      if (!byCredit) {
        byCredit = new Map<string, bigint>();
        usedByCustomer.set(owner, byCredit);
      }
      target = byCredit;
    }
    for (const entry of invoice.creditsUsed) {
      target.set(entry.creditId, (target.get(entry.creditId) ?? 0n) + BigInt(entry.cents));
    }
  }

  if (unattributed.size > 0) {
    for (const byCredit of usedByCustomer.values()) {
      for (const [id, cents] of unattributed) {
        byCredit.set(id, (byCredit.get(id) ?? 0n) + cents);
      }
    }
  }

  const getUsed = (customerId: string): Map<string, bigint> => {
    let byCredit = usedByCustomer.get(customerId);
    if (!byCredit) {
      byCredit = new Map<string, bigint>(unattributed);
      usedByCustomer.set(customerId, byCredit);
    }
    return byCredit;
  };

  const result: CloseResult = { invoices: [], failed: [] };
  for (const contract of books.contracts) {
    const stored = activeInvoice(index, contract.id, month);
    if (stored) {
      result.invoices.push(cloneInvoice(stored));
      continue;
    }
    try {
      const invoice = buildInvoice(books.credits, getUsed(contract.customerId), contract, month, index);
      books.invoices.push(invoice);
      recordActive(index, invoice);
      result.invoices.push(cloneInvoice(invoice));
    } catch (error) {
      if (!(error instanceof BillingError)) throw error;
      result.failed.push({ contractId: contract.id, reason: error.message });
    }
  }
  return result;
}
