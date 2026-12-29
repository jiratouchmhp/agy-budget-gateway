import { topUpLines, usageLines } from './charges.ts';
import { payWithCredits } from './credits.ts';
import { roundCents, sum } from './money.ts';
import type { Books, Contract, Invoice, Month } from './types.ts';
import { usageFor } from './usage.ts';

export function buildInvoice(books: Books, contract: Contract, month: Month): Invoice {
  const records = usageFor(books, contract, month);
  const usage = usageLines(contract, records);
  const lines = [...usage, ...topUpLines(contract, month, usage)];
  const creditsUsed = payWithCredits(books.credits, contract.customerId, month, lines);
  for (const line of lines) {
    const meter = contract.meters.find((m) => m.name === line.item);
    line.taxCents = roundCents((line.netCents * (meter?.taxBps || contract.taxBps)) / 10_000);
  }
  const netCents = sum(lines.map((line) => line.netCents));
  const taxCents = sum(lines.map((line) => line.taxCents));
  return {
    contractId: contract.id,
    month,
    lines,
    creditsUsed,
    recordIds: records.map((record) => record.id),
    netCents,
    taxCents,
    totalCents: netCents + taxCents,
  };
}
