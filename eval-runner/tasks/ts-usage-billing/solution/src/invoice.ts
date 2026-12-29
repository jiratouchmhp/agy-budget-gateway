import { daysIn } from './calendar.ts';
import { freePools, minimumFor, usageCharge, usageLines } from './charges.ts';
import { useCredits } from './credits.ts';
import { divideRounded, split, sum } from './money.ts';
import type { Books, Contract, Invoice, InvoiceLine, Month } from './types.ts';
import { usageFor } from './usage.ts';

export function buildInvoice(books: Books, contract: Contract, month: Month): Invoice {
  const usage = usageFor(books, contract, month);
  const pools = freePools(contract, month, books.invoices);
  const charges = usageLines(contract, month, usage, pools);
  const { minimumCents, topUps } = minimumFor(contract, month, charges);
  const usageCents = sum(charges.map((line) => line.amountCents));
  const topUpCents = sum(topUps.map((line) => line.amountCents));
  const customerByContract = new Map(books.contracts.map((c) => [c.id, c.customerId]));
  const monthInvoices = books.invoices.filter(
    (i) => !i.voided && i.month === month && customerByContract.get(i.contractId) === contract.customerId,
  );

  const creditsUsed = useCredits(
    books.credits.filter((credit) => credit.customerId === contract.customerId),
    {
      month,
      days: daysIn(month),
      maxCredits: Math.max(0, usageCents + topUpCents - minimumCents),
      chargeUntil: (day) => usageCharge(contract, month, usage.filter((u) => u.day <= day), pools),
      usedThisMonth: (creditId) =>
        sum(
          monthInvoices
            .flatMap((i) => i.creditsUsed)
            .filter((entry) => entry.creditId === creditId)
            .map((entry) => entry.cents),
        ),
    },
  );
  const credited = split(sum(creditsUsed.map((use) => use.cents)), charges.map((line) => line.amountCents));
  charges.forEach((line, i) => {
    line.creditCents = credited[i];
    line.netCents = line.amountCents - credited[i];
  });

  const lines = [...charges, ...topUps];
  addTax(contract, lines);
  const netCents = sum(lines.map((line) => line.netCents));
  const taxCents = sum(lines.map((line) => line.taxCents));
  return {
    contractId: contract.id,
    month,
    lines,
    creditsUsed,
    recordIds: usage.map((u) => u.recordId),
    netCents,
    taxCents,
    totalCents: netCents + taxCents,
  };
}

/** One tax amount for each rate, split over the lines with that rate. */
function addTax(contract: Contract, lines: readonly InvoiceLine[]): void {
  const rateOf = (line: InvoiceLine) => contract.meters.find((m) => m.name === line.item)?.taxBps ?? contract.taxBps;
  for (const rate of new Set(lines.map(rateOf))) {
    const group = lines.filter((line) => rateOf(line) === rate);
    const net = group.map((line) => line.netCents);
    const tax = split(Number(divideRounded(BigInt(sum(net)) * BigInt(rate), 10_000n)), net);
    group.forEach((line, i) => (line.taxCents = tax[i]));
  }
}
