import type { DatabaseSync } from 'node:sqlite';
import { MissingRateError } from './errors.ts';
import type { RevenueRow } from './types.ts';

interface Account {
  region: string;
  offsetMinutes: number;
}

interface PaidOrder {
  id: number;
  accountId: number;
  currency: string;
  paidDay: string;
}

const MILLION = 1_000_000n;

function localDay(utc: string, offsetMinutes: number): string {
  return new Date(Date.parse(utc) + offsetMinutes * 60_000).toISOString().slice(0, 10);
}

function monthsBetween(from: string, to: string): string[] {
  const months: string[] = [];
  let [year, month] = from.split('-').map(Number);
  for (;;) {
    const label = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
    if (label > to) return months;
    months.push(label);
    month += 1;
    if (month > 12) [year, month] = [year + 1, 1];
  }
}

/** Half a cent goes up, also below zero. */
function convert(cents: number, eurMicros: number): number {
  const micros = BigInt(cents) * BigInt(eurMicros) + MILLION / 2n;
  const rest = ((micros % MILLION) + MILLION) % MILLION;
  return Number((micros - rest) / MILLION);
}

export function monthlyRevenue(db: DatabaseSync, from: string, to: string): RevenueRow[] {
  const accounts = new Map<number, Account>();
  for (const row of db.prepare('SELECT id, region, utc_offset_minutes FROM accounts WHERE is_test = 0').all()) {
    accounts.set(Number(row.id), { region: String(row.region), offsetMinutes: Number(row.utc_offset_minutes) });
  }

  const regions = [...new Set([...accounts.values()].map((a) => a.region))].sort();
  const rows = monthsBetween(from, to).flatMap((month) =>
    regions.map((region) => ({ month, region, grossCents: 0, refundCents: 0, netCents: 0, payingAccounts: 0, newAccounts: 0 })),
  );
  const rowOf = new Map(rows.map((row) => [`${row.month} ${row.region}`, row]));

  const newestRate = db.prepare(
    'SELECT eur_micros FROM rates WHERE currency = ? AND day <= ? ORDER BY day DESC LIMIT 1',
  );
  const euros = (cents: number, order: PaidOrder): number => {
    if (order.currency === 'EUR') return cents;
    const rate = newestRate.get(order.currency, order.paidDay);
    if (!rate) throw new MissingRateError(order.id);
    return convert(cents, Number(rate.eur_micros));
  };

  const items = new Map<number, number>();
  for (const row of db.prepare('SELECT order_id, quantity, unit_price_cents FROM order_items').all()) {
    const id = Number(row.order_id);
    items.set(id, (items.get(id) ?? 0) + Number(row.quantity) * Number(row.unit_price_cents));
  }

  const orders = new Map<number, PaidOrder>();
  const paying = new Map<RevenueRow, Set<number>>(rows.map((row) => [row, new Set()]));
  const firstMonth = new Map<number, string>();
  for (const raw of db.prepare('SELECT id, account_id, currency, paid_at FROM orders WHERE paid_at IS NOT NULL').all()) {
    const account = accounts.get(Number(raw.account_id));
    if (!account) continue;
    const order: PaidOrder = {
      id: Number(raw.id),
      accountId: Number(raw.account_id),
      currency: String(raw.currency),
      paidDay: localDay(String(raw.paid_at), account.offsetMinutes),
    };
    orders.set(order.id, order);

    const month = order.paidDay.slice(0, 7);
    const first = firstMonth.get(order.accountId);
    if (first === undefined || month < first) firstMonth.set(order.accountId, month);

    const row = rowOf.get(`${month} ${account.region}`);
    if (!row) continue;
    row.grossCents += euros(items.get(order.id) ?? 0, order);
    if (items.has(order.id)) paying.get(row)?.add(order.accountId);
  }

  for (const raw of db.prepare('SELECT order_id, amount_cents, refunded_at FROM refunds').all()) {
    const order = orders.get(Number(raw.order_id));
    const account = order && accounts.get(order.accountId);
    if (!order || !account) continue;
    const month = localDay(String(raw.refunded_at), account.offsetMinutes).slice(0, 7);
    const row = rowOf.get(`${month} ${account.region}`);
    if (row) row.refundCents += euros(Number(raw.amount_cents), order);
  }

  for (const [accountId, month] of firstMonth) {
    const row = rowOf.get(`${month} ${accounts.get(accountId)?.region}`);
    if (row) row.newAccounts += 1;
  }
  for (const row of rows) {
    row.netCents = row.grossCents - row.refundCents;
    row.payingAccounts = paying.get(row)?.size ?? 0;
  }
  return rows;
}
