import type { DatabaseSync } from 'node:sqlite';
import { type AccountStatus, type Plan, resolveAccount } from './accounts.ts';

export interface AccountSummary {
  accountId: number;
  name: string;
  status: AccountStatus;
  plan: Plan;
  creditCents: number;
  activeMembers: number;
  openInvoiceCents: number;
}

/** Used by the billing dashboard to show the current state of an account. */
export function getAccountSummary(db: DatabaseSync, id: number): AccountSummary | null {
  const account = resolveAccount(db, id);
  if (!account) return null;
  const members = db
    .prepare("SELECT count(*) AS n FROM members WHERE account_id = ? AND status = 'active'")
    .get(account.id);
  const invoices = db
    .prepare("SELECT coalesce(sum(total_cents), 0) AS total FROM invoices WHERE account_id = ? AND status = 'open'")
    .get(account.id);
  return {
    accountId: account.id,
    name: account.name,
    status: account.status,
    plan: account.plan,
    creditCents: account.creditCents,
    activeMembers: Number(members?.n ?? 0),
    openInvoiceCents: Number(invoices?.total ?? 0),
  };
}
