/**
 * Enterprise Daily-Developer Coding Evaluation Starter Kit (6 tasks) and
 * $0 deterministic task-harness pre-flight validator.
 *
 * Every task is self-contained, compiles cleanly at baseline with zero
 * baseline hallucinations, fails baseline unit tests as expected, and has a
 * verified reference solution in `STARTER_KIT_REFERENCE_SOLUTIONS`.
 */

import type {
  CreateEvalCaseInput,
  EvalWorkspaceFile,
  ValidateEvalTaskInput,
  ValidateEvalTaskResult,
} from '@agy/shared';
import { runDeterministicVerification } from './evalVerifiers.js';

export interface StarterKitCaseDefinition extends CreateEvalCaseInput {
  caseId: string;
}

export interface TaskHarnessValidationResult extends ValidateEvalTaskResult {
  baselineCompiles: boolean;
  errors: string[];
}

// ---------------------------------------------------------------------------
// Task 1: API Bug Fix — Cursor Pagination & Tenant Filter
// ---------------------------------------------------------------------------

const TASK1_PACKAGE_JSON = `{
  "name": "starter-api-pagination-auth",
  "version": "1.0.0",
  "private": true,
  "dependencies": {}
}
`;

const TASK1_TYPES_TS = `export interface TenantProjectRecord {
  id: string;
  tenantId: string;
  name: string;
  createdAt: string; // ISO-8601 UTC timestamp
}

export interface ListProjectsQuery {
  tenantId: string;
  cursor?: string | null;
  limit?: number;
}

export interface ListProjectsPage {
  items: TenantProjectRecord[];
  nextCursor: string | null;
  hasMore: boolean;
}
`;

const TASK1_BASELINE_PAGINATION_TS = `import type {
  ListProjectsPage,
  ListProjectsQuery,
  TenantProjectRecord,
} from './types';

/**
 * Lists projects for a single tenant with deterministic cursor pagination.
 *
 * Known issues to fix:
 *  - Missing tenant isolation filter
 *  - Off-by-one cursor slicing duplicates the last item on the next page
 *  - Emits non-null nextCursor even when the page is at the exact end
 *  - Missing deterministic ordering, limit clamping, and invalid cursor rejection
 */
export function listTenantProjects(
  records: readonly TenantProjectRecord[],
  query: ListProjectsQuery,
): ListProjectsPage {
  const limit = query.limit ?? 20;
  let startIndex = 0;

  if (query.cursor) {
    const idx = records.findIndex((r) => r.id === query.cursor);
    if (idx >= 0) {
      startIndex = idx;
    }
  }

  const items = records.slice(startIndex, startIndex + limit);
  const last = items[items.length - 1];
  const nextCursor = last ? last.id : null;

  return {
    items,
    nextCursor,
    hasMore: items.length === limit,
  };
}
`;

const TASK1_SOLUTION_PAGINATION_TS = `import type {
  ListProjectsPage,
  ListProjectsQuery,
  TenantProjectRecord,
} from './types';

const DEFAULT_LIMIT = 20;
const MIN_LIMIT = 1;
const MAX_LIMIT = 100;

export function listTenantProjects(
  records: readonly TenantProjectRecord[],
  query: ListProjectsQuery,
): ListProjectsPage {
  const tenantId = query.tenantId.trim();
  if (!tenantId) {
    throw new Error('tenantId is required');
  }

  const rawLimit = query.limit ?? DEFAULT_LIMIT;
  const clampedLimit = Number.isFinite(rawLimit)
    ? Math.max(MIN_LIMIT, Math.min(MAX_LIMIT, Math.trunc(rawLimit)))
    : DEFAULT_LIMIT;

  const tenantScoped = records
    .filter((record) => record.tenantId === tenantId)
    .sort((a, b) => {
      const timeCmp = a.createdAt.localeCompare(b.createdAt);
      return timeCmp !== 0 ? timeCmp : a.id.localeCompare(b.id);
    });

  let startIndex = 0;
  if (query.cursor !== undefined && query.cursor !== null && query.cursor !== '') {
    const cursorIdx = tenantScoped.findIndex((r) => r.id === query.cursor);
    if (cursorIdx === -1) {
      throw new Error(\`Invalid cursor '\${query.cursor}' for tenant '\${tenantId}'\`);
    }
    startIndex = cursorIdx + 1;
  }

  const items = tenantScoped.slice(startIndex, startIndex + clampedLimit);
  const hasMore = startIndex + items.length < tenantScoped.length;
  const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].id : null;

  return {
    items,
    nextCursor,
    hasMore,
  };
}
`;

const TASK1_TEST_CODE = `import { listTenantProjects } from './src/pagination';
import type { TenantProjectRecord } from './src/types';

const FIXTURE: TenantProjectRecord[] = [
  { id: 'proj-3', tenantId: 'tenant-a', name: 'Gamma', createdAt: '2026-01-03T00:00:00Z' },
  { id: 'proj-x1', tenantId: 'tenant-b', name: 'Other B1', createdAt: '2026-01-01T00:00:00Z' },
  { id: 'proj-1', tenantId: 'tenant-a', name: 'Alpha', createdAt: '2026-01-01T00:00:00Z' },
  { id: 'proj-4', tenantId: 'tenant-a', name: 'Delta', createdAt: '2026-01-04T00:00:00Z' },
  { id: 'proj-2', tenantId: 'tenant-a', name: 'Beta', createdAt: '2026-01-02T00:00:00Z' },
  { id: 'proj-x2', tenantId: 'tenant-b', name: 'Other B2', createdAt: '2026-01-02T00:00:00Z' },
];

test('isolates records strictly to requested tenant in deterministic order', () => {
  const page = listTenantProjects(FIXTURE, { tenantId: 'tenant-a', limit: 10 });
  assert.deepStrictEqual(
    page.items.map((p) => p.id),
    ['proj-1', 'proj-2', 'proj-3', 'proj-4'],
  );
  assert.strictEqual(page.hasMore, false);
  assert.strictEqual(page.nextCursor, null);
});

test('cursor pagination returns disjoint pages with zero duplicates or gaps', () => {
  const p1 = listTenantProjects(FIXTURE, { tenantId: 'tenant-a', limit: 2 });
  assert.deepStrictEqual(p1.items.map((p) => p.id), ['proj-1', 'proj-2']);
  assert.strictEqual(p1.hasMore, true);
  assert.strictEqual(p1.nextCursor, 'proj-2');

  const p2 = listTenantProjects(FIXTURE, {
    tenantId: 'tenant-a',
    cursor: p1.nextCursor,
    limit: 2,
  });
  assert.deepStrictEqual(p2.items.map((p) => p.id), ['proj-3', 'proj-4']);
  assert.strictEqual(p2.hasMore, false);
  assert.strictEqual(p2.nextCursor, null);
});

test('returns null nextCursor when exact page size reaches the end', () => {
  const page = listTenantProjects(FIXTURE, { tenantId: 'tenant-b', limit: 2 });
  assert.deepStrictEqual(page.items.map((p) => p.id), ['proj-x1', 'proj-x2']);
  assert.strictEqual(page.hasMore, false);
  assert.strictEqual(page.nextCursor, null);
});

test('rejects unknown or cross-tenant cursor cleanly', () => {
  assert.throws(
    () => listTenantProjects(FIXTURE, { tenantId: 'tenant-a', cursor: 'proj-x1', limit: 2 }),
    /cursor/i,
  );
  assert.throws(
    () => listTenantProjects(FIXTURE, { tenantId: 'tenant-a', cursor: 'missing-id', limit: 2 }),
    /cursor/i,
  );
});

test('clamps limit to [1, 100]', () => {
  const minPage = listTenantProjects(FIXTURE, { tenantId: 'tenant-a', limit: 0 });
  assert.strictEqual(minPage.items.length, 1);
  assert.strictEqual(minPage.hasMore, true);

  const many: TenantProjectRecord[] = Array.from({ length: 120 }, (_, i) => ({
    id: \`p-\${String(i).padStart(3, '0')}\`,
    tenantId: 'tenant-z',
    name: \`P\${i}\`,
    createdAt: '2026-01-01T00:00:00Z',
  }));
  const maxPage = listTenantProjects(many, { tenantId: 'tenant-z', limit: 500 });
  assert.strictEqual(maxPage.items.length, 100);
  assert.strictEqual(maxPage.hasMore, true);
});
`;

// ---------------------------------------------------------------------------
// Task 2: SQL & Schema Query Fix — Daily Cap Rollup
// ---------------------------------------------------------------------------

const TASK2_PACKAGE_JSON = `{
  "name": "starter-sql-query-budget",
  "version": "1.0.0",
  "private": true,
  "dependencies": {}
}
`;

const TASK2_SCHEMA_COLUMNS = [
  'daily_spend_events.event_id',
  'daily_spend_events.tenant_id',
  'daily_spend_events.bu_id',
  'daily_spend_events.event_date',
  'daily_spend_events.cost_micro_usd',
  'daily_spend_events.client_surface',
  'daily_spend_events.status',
  'bu_budget_caps.bu_id',
  'bu_budget_caps.tenant_id',
  'bu_budget_caps.daily_cap_micro_usd',
  'bu_budget_caps.active',
];

const TASK2_SCHEMA_TS = `/**
 * Authoritative relational schema for daily FinOps cap rollups.
 * Do NOT invent column names outside these tables.
 *
 * Table: bu_budget_caps
 *   - bu_id                TEXT NOT NULL
 *   - tenant_id            TEXT NOT NULL
 *   - daily_cap_micro_usd  BIGINT NOT NULL
 *   - active               BOOLEAN NOT NULL
 *
 * Table: daily_spend_events
 *   - event_id             TEXT NOT NULL
 *   - tenant_id            TEXT NOT NULL
 *   - bu_id                TEXT NOT NULL
 *   - event_date           DATE NOT NULL
 *   - cost_micro_usd       BIGINT NOT NULL
 *   - client_surface       TEXT NOT NULL
 *   - status               TEXT NOT NULL   -- 'settled' | 'reversed' | 'pending'
 */

export interface BuBudgetCapRow {
  bu_id: string;
  tenant_id: string;
  daily_cap_micro_usd: number;
  active: boolean;
}

export interface DailySpendEventRow {
  event_id: string;
  tenant_id: string;
  bu_id: string;
  event_date: string; // YYYY-MM-DD
  cost_micro_usd: number;
  client_surface: string;
  status: 'settled' | 'reversed' | 'pending';
}

export interface DailyCapRollupParams {
  tenantId: string;
  eventDate: string; // YYYY-MM-DD
}

export interface ParameterizedSqlQuery {
  sql: string;
  params: [string, string];
}

export interface DailyCapRollupRow {
  buId: string;
  dailyCapMicroUsd: number;
  spendMicroUsd: number;
  utilizationPct: number;
  overCap: boolean;
}

export const INTERNAL_EXCLUDED_SURFACES = [
  'ops-model-preflight',
  'ops-eval-runner',
] as const;
`;

const TASK2_BASELINE_BUDGET_QUERY_TS = `import type {
  BuBudgetCapRow,
  DailyCapRollupParams,
  DailyCapRollupRow,
  DailySpendEventRow,
  ParameterizedSqlQuery,
} from './schema';

export function buildDailyCapRollupQuery(
  params: DailyCapRollupParams,
): ParameterizedSqlQuery {
  // Buggy baseline: uses INNER JOIN (drops $0-spend BUs), misses COALESCE,
  // misses active/settled filters, misses internal surface exclusion, and
  // forgets GROUP BY.
  const sql = \`
SELECT
  b.bu_id,
  b.daily_cap_micro_usd,
  SUM(e.cost_micro_usd) AS spend_micro_usd
FROM bu_budget_caps b
INNER JOIN daily_spend_events e
  ON e.bu_id = b.bu_id AND e.tenant_id = b.tenant_id
WHERE b.tenant_id = $1 AND e.event_date = $2
ORDER BY b.bu_id ASC
\`.trim();

  return {
    sql,
    params: [params.tenantId, params.eventDate],
  };
}

export function evaluateDailyCapRollup(
  caps: readonly BuBudgetCapRow[],
  events: readonly DailySpendEventRow[],
  params: DailyCapRollupParams,
): DailyCapRollupRow[] {
  // Buggy baseline: fails to exclude internal surfaces, fails to filter
  // inactive caps or unsettled events, and skips zero-spend active BUs.
  const spendByBu = new Map<string, number>();
  for (const ev of events) {
    if (ev.tenant_id !== params.tenantId || ev.event_date !== params.eventDate) {
      continue;
    }
    spendByBu.set(ev.bu_id, (spendByBu.get(ev.bu_id) ?? 0) + ev.cost_micro_usd);
  }

  const rows: DailyCapRollupRow[] = [];
  for (const cap of caps) {
    if (cap.tenant_id !== params.tenantId) continue;
    const spend = spendByBu.get(cap.bu_id);
    if (spend === undefined) continue;
    const utilizationPct =
      cap.daily_cap_micro_usd > 0
        ? Number(((spend / cap.daily_cap_micro_usd) * 100).toFixed(2))
        : 0;
    rows.push({
      buId: cap.bu_id,
      dailyCapMicroUsd: cap.daily_cap_micro_usd,
      spendMicroUsd: spend,
      utilizationPct,
      overCap: spend > cap.daily_cap_micro_usd,
    });
  }
  return rows.sort((a, b) => a.buId.localeCompare(b.buId));
}
`;

const TASK2_SOLUTION_BUDGET_QUERY_TS = `import {
  INTERNAL_EXCLUDED_SURFACES,
  type BuBudgetCapRow,
  type DailyCapRollupParams,
  type DailyCapRollupRow,
  type DailySpendEventRow,
  type ParameterizedSqlQuery,
} from './schema';

const EXCLUDED_SURFACE_SET = new Set<string>(INTERNAL_EXCLUDED_SURFACES);

export function buildDailyCapRollupQuery(
  params: DailyCapRollupParams,
): ParameterizedSqlQuery {
  const sql = \`
SELECT
  b.bu_id,
  b.daily_cap_micro_usd,
  COALESCE(SUM(e.cost_micro_usd), 0) AS spend_micro_usd
FROM bu_budget_caps b
LEFT JOIN daily_spend_events e
  ON e.bu_id = b.bu_id
  AND e.tenant_id = b.tenant_id
  AND e.event_date = $2
  AND e.status = 'settled'
  AND e.client_surface NOT IN ('ops-model-preflight', 'ops-eval-runner')
WHERE b.tenant_id = $1
  AND b.active = TRUE
GROUP BY b.bu_id, b.daily_cap_micro_usd
ORDER BY b.bu_id ASC
\`.trim();

  return {
    sql,
    params: [params.tenantId, params.eventDate],
  };
}

export function evaluateDailyCapRollup(
  caps: readonly BuBudgetCapRow[],
  events: readonly DailySpendEventRow[],
  params: DailyCapRollupParams,
): DailyCapRollupRow[] {
  const spendByBu = new Map<string, number>();

  for (const ev of events) {
    if (ev.tenant_id !== params.tenantId) continue;
    if (ev.event_date !== params.eventDate) continue;
    if (ev.status !== 'settled') continue;
    if (EXCLUDED_SURFACE_SET.has(ev.client_surface)) continue;
    spendByBu.set(ev.bu_id, (spendByBu.get(ev.bu_id) ?? 0) + ev.cost_micro_usd);
  }

  const rows: DailyCapRollupRow[] = [];
  for (const cap of caps) {
    if (cap.tenant_id !== params.tenantId || !cap.active) continue;
    const spendMicroUsd = spendByBu.get(cap.bu_id) ?? 0;
    const utilizationPct =
      cap.daily_cap_micro_usd > 0
        ? Number(((spendMicroUsd / cap.daily_cap_micro_usd) * 100).toFixed(2))
        : spendMicroUsd > 0
          ? 100
          : 0;
    rows.push({
      buId: cap.bu_id,
      dailyCapMicroUsd: cap.daily_cap_micro_usd,
      spendMicroUsd,
      utilizationPct,
      overCap: spendMicroUsd >= cap.daily_cap_micro_usd && cap.daily_cap_micro_usd > 0,
    });
  }

  return rows.sort((a, b) => a.buId.localeCompare(b.buId));
}
`;

const TASK2_TEST_CODE = `import {
  buildDailyCapRollupQuery,
  evaluateDailyCapRollup,
} from './src/budgetQuery';
import type { BuBudgetCapRow, DailySpendEventRow } from './src/schema';

const CAPS: BuBudgetCapRow[] = [
  { bu_id: 'bu-eng', tenant_id: 'org-1', daily_cap_micro_usd: 10_000_000, active: true },
  { bu_id: 'bu-data', tenant_id: 'org-1', daily_cap_micro_usd: 5_000_000, active: true },
  { bu_id: 'bu-legacy', tenant_id: 'org-1', daily_cap_micro_usd: 2_000_000, active: false },
  { bu_id: 'bu-other', tenant_id: 'org-2', daily_cap_micro_usd: 8_000_000, active: true },
];

const EVENTS: DailySpendEventRow[] = [
  { event_id: 'e1', tenant_id: 'org-1', bu_id: 'bu-eng', event_date: '2026-12-27', cost_micro_usd: 6_000_000, client_surface: 'ide', status: 'settled' },
  { event_id: 'e2', tenant_id: 'org-1', bu_id: 'bu-eng', event_date: '2026-12-27', cost_micro_usd: 4_000_000, client_surface: 'cli', status: 'settled' },
  { event_id: 'e3', tenant_id: 'org-1', bu_id: 'bu-eng', event_date: '2026-12-27', cost_micro_usd: 3_000_000, client_surface: 'ops-eval-runner', status: 'settled' },
  { event_id: 'e4', tenant_id: 'org-1', bu_id: 'bu-eng', event_date: '2026-12-27', cost_micro_usd: 2_000_000, client_surface: 'ops-model-preflight', status: 'settled' },
  { event_id: 'e5', tenant_id: 'org-1', bu_id: 'bu-eng', event_date: '2026-12-27', cost_micro_usd: 5_000_000, client_surface: 'ide', status: 'reversed' },
  { event_id: 'e6', tenant_id: 'org-1', bu_id: 'bu-eng', event_date: '2026-12-26', cost_micro_usd: 9_000_000, client_surface: 'ide', status: 'settled' },
];

test('SQL uses LEFT JOIN, COALESCE, GROUP BY, and parameter placeholders', () => {
  const q = buildDailyCapRollupQuery({ tenantId: 'org-1', eventDate: '2026-12-27' });
  assert.deepStrictEqual(q.params, ['org-1', '2026-12-27']);
  assert.match(q.sql, /\\bLEFT\\s+(?:OUTER\\s+)?JOIN\\b/i);
  assert.match(q.sql, /\\bCOALESCE\\s*\\(/i);
  assert.match(q.sql, /\\bGROUP\\s+BY\\b/i);
  assert.doesNotMatch(q.sql, /org-1/);
  assert.doesNotMatch(q.sql, /2026-12-27/);
});

test('SQL excludes internal preflight/eval surfaces and filters active caps & settled events', () => {
  const q = buildDailyCapRollupQuery({ tenantId: 'org-1', eventDate: '2026-12-27' });
  assert.match(q.sql, /ops-eval-runner/);
  assert.match(q.sql, /ops-model-preflight/);
  assert.match(q.sql, /\\bactive\\s*=\\s*(?:TRUE|1)/i);
  assert.match(q.sql, /\\bstatus\\s*=\\s*'settled'/i);
});

test('evaluateDailyCapRollup includes active zero-spend BUs and drops inactive/other-tenant BUs', () => {
  const rows = evaluateDailyCapRollup(CAPS, EVENTS, { tenantId: 'org-1', eventDate: '2026-12-27' });
  assert.deepStrictEqual(rows.map((r) => r.buId), ['bu-data', 'bu-eng']);
  const dataRow = rows.find((r) => r.buId === 'bu-data')!;
  assert.strictEqual(dataRow.spendMicroUsd, 0);
  assert.strictEqual(dataRow.utilizationPct, 0);
  assert.strictEqual(dataRow.overCap, false);
});

test('evaluateDailyCapRollup excludes internal surfaces, reversed events, and other dates', () => {
  const rows = evaluateDailyCapRollup(CAPS, EVENTS, { tenantId: 'org-1', eventDate: '2026-12-27' });
  const engRow = rows.find((r) => r.buId === 'bu-eng')!;
  assert.strictEqual(engRow.spendMicroUsd, 10_000_000);
  assert.strictEqual(engRow.utilizationPct, 100);
  assert.strictEqual(engRow.overCap, true);
});
`;

// ---------------------------------------------------------------------------
// Task 3: Unit Test Authoring — Micro-USD Proration
// ---------------------------------------------------------------------------

const TASK3_PACKAGE_JSON = `{
  "name": "starter-unit-test-billing",
  "version": "1.0.0",
  "private": true,
  "dependencies": {}
}
`;

const TASK3_BASELINE_BILLING_TS = `/**
 * Micro-USD seat billing & proration utilities (1 USD = 1_000_000 micro-USD).
 */

export function daysInUtcMonth(year: number, month1To12: number): number {
  // Buggy baseline: hardcoded 30-day month breaks Feb / leap years / 31-day months
  void year;
  void month1To12;
  return 30;
}

export function prorateMonthlySeatMicroUsd(
  monthlyPriceMicroUsd: number,
  activeDays: number,
  totalDaysInMonth: number,
): number {
  // Buggy baseline: no zero-division or negative guard, no integer rounding
  return (monthlyPriceMicroUsd * activeDays) / totalDaysInMonth;
}

export function computeProratedRefundMicroUsd(
  chargedMicroUsd: number,
  usedDays: number,
  totalDaysInMonth: number,
): number {
  // Buggy baseline: does not clamp negative refunds or cap at chargedMicroUsd
  const usedAmount = prorateMonthlySeatMicroUsd(
    chargedMicroUsd,
    usedDays,
    totalDaysInMonth,
  );
  return chargedMicroUsd - usedAmount;
}
`;

const TASK3_BASELINE_BILLING_TEST_TS = `import { prorateMonthlySeatMicroUsd } from './billing';

/**
 * Self-contained smoke test suite. Expand this file with thorough edge-case
 * checks alongside fixing src/billing.ts.
 */
export function runBillingEdgeCaseChecks(): { passed: number; checks: string[] } {
  const checks: string[] = [];
  const half = prorateMonthlySeatMicroUsd(30_000_000, 15, 30);
  if (half !== 15_000_000) {
    throw new Error(\`Expected 15_000_000, got \${half}\`);
  }
  checks.push('basic half-month proration');
  return { passed: checks.length, checks };
}
`;

const TASK3_SOLUTION_BILLING_TS = `/**
 * Micro-USD seat billing & proration utilities (1 USD = 1_000_000 micro-USD).
 */

export function daysInUtcMonth(year: number, month1To12: number): number {
  if (!Number.isInteger(year) || !Number.isInteger(month1To12) || month1To12 < 1 || month1To12 > 12) {
    throw new RangeError(\`Invalid UTC year/month: \${year}-\${month1To12}\`);
  }
  return new Date(Date.UTC(year, month1To12, 0)).getUTCDate();
}

export function prorateMonthlySeatMicroUsd(
  monthlyPriceMicroUsd: number,
  activeDays: number,
  totalDaysInMonth: number,
): number {
  if (
    !Number.isFinite(monthlyPriceMicroUsd) ||
    !Number.isFinite(activeDays) ||
    !Number.isFinite(totalDaysInMonth) ||
    monthlyPriceMicroUsd <= 0 ||
    totalDaysInMonth <= 0 ||
    activeDays <= 0
  ) {
    return 0;
  }
  const boundedDays = Math.min(activeDays, totalDaysInMonth);
  if (boundedDays === totalDaysInMonth) {
    return Math.round(monthlyPriceMicroUsd);
  }
  return Math.round((monthlyPriceMicroUsd * boundedDays) / totalDaysInMonth);
}

export function computeProratedRefundMicroUsd(
  chargedMicroUsd: number,
  usedDays: number,
  totalDaysInMonth: number,
): number {
  if (
    !Number.isFinite(chargedMicroUsd) ||
    chargedMicroUsd <= 0 ||
    !Number.isFinite(totalDaysInMonth) ||
    totalDaysInMonth <= 0
  ) {
    return 0;
  }
  const chargedRounded = Math.round(chargedMicroUsd);
  if (!Number.isFinite(usedDays) || usedDays <= 0) {
    return chargedRounded;
  }
  if (usedDays >= totalDaysInMonth) {
    return 0;
  }
  const usedMicroUsd = prorateMonthlySeatMicroUsd(
    chargedRounded,
    usedDays,
    totalDaysInMonth,
  );
  return Math.max(0, Math.min(chargedRounded, chargedRounded - usedMicroUsd));
}
`;

const TASK3_SOLUTION_BILLING_TEST_TS = `import {
  computeProratedRefundMicroUsd,
  daysInUtcMonth,
  prorateMonthlySeatMicroUsd,
} from './billing';

function expectEq(actual: number, expected: number, label: string): void {
  if (!Object.is(actual, expected)) {
    throw new Error(\`\${label}: expected \${expected}, got \${actual}\`);
  }
}

export function runBillingEdgeCaseChecks(): { passed: number; checks: string[] } {
  const checks: string[] = [];

  expectEq(daysInUtcMonth(2024, 2), 29, 'leap year Feb');
  checks.push('leap-year February has 29 days');

  expectEq(daysInUtcMonth(2025, 2), 28, 'non-leap Feb');
  checks.push('non-leap February has 28 days');

  expectEq(daysInUtcMonth(2026, 1), 31, 'January 31 days');
  checks.push('January has 31 days');

  expectEq(prorateMonthlySeatMicroUsd(30_000_000, 10, 0), 0, 'zero totalDays guard');
  checks.push('zero totalDays returns 0 without NaN or Infinity');

  expectEq(prorateMonthlySeatMicroUsd(30_000_000, -5, 30), 0, 'negative activeDays');
  checks.push('negative activeDays clamped to 0');

  expectEq(computeProratedRefundMicroUsd(20_000_000, 35, 30), 0, 'over-used refund clamp');
  checks.push('usedDays exceeding month clamps refund to 0');

  expectEq(computeProratedRefundMicroUsd(20_000_000, -2, 30), 20_000_000, 'refund cap');
  checks.push('negative usedDays caps refund at chargedMicroUsd');

  return { passed: checks.length, checks };
}
`;

const TASK3_TEST_CODE = `import {
  computeProratedRefundMicroUsd,
  daysInUtcMonth,
  prorateMonthlySeatMicroUsd,
} from './src/billing';
import { runBillingEdgeCaseChecks } from './src/billing.test';

test('daysInUtcMonth handles leap years, non-leap Feb, 30-day and 31-day months', () => {
  assert.strictEqual(daysInUtcMonth(2024, 2), 29);
  assert.strictEqual(daysInUtcMonth(2025, 2), 28);
  assert.strictEqual(daysInUtcMonth(2000, 2), 29);
  assert.strictEqual(daysInUtcMonth(1900, 2), 28);
  assert.strictEqual(daysInUtcMonth(2026, 1), 31);
  assert.strictEqual(daysInUtcMonth(2026, 4), 30);
  assert.throws(() => daysInUtcMonth(2026, 13));
});

test('prorateMonthlySeatMicroUsd guards zero division and negative inputs', () => {
  assert.strictEqual(prorateMonthlySeatMicroUsd(19_000_000, 10, 0), 0);
  assert.strictEqual(prorateMonthlySeatMicroUsd(19_000_000, 0, 31), 0);
  assert.strictEqual(prorateMonthlySeatMicroUsd(19_000_000, -3, 31), 0);
  assert.strictEqual(prorateMonthlySeatMicroUsd(-10_000_000, 15, 30), 0);
});

test('prorateMonthlySeatMicroUsd returns exact integer micro-USD without float drift', () => {
  const prorated = prorateMonthlySeatMicroUsd(19_000_000, 10, 29);
  assert.strictEqual(Number.isInteger(prorated), true);
  assert.strictEqual(prorated, Math.round((19_000_000 * 10) / 29));
  // Full month or excess active days caps at exact monthlyPriceMicroUsd
  assert.strictEqual(prorateMonthlySeatMicroUsd(19_000_000, 29, 29), 19_000_000);
  assert.strictEqual(prorateMonthlySeatMicroUsd(19_000_000, 35, 29), 19_000_000);
});

test('computeProratedRefundMicroUsd clamps negative refunds to 0 and caps at charged amount', () => {
  assert.strictEqual(computeProratedRefundMicroUsd(20_000_000, 31, 30), 0);
  assert.strictEqual(computeProratedRefundMicroUsd(20_000_000, 30, 30), 0);
  assert.strictEqual(computeProratedRefundMicroUsd(20_000_000, 0, 30), 20_000_000);
  assert.strictEqual(computeProratedRefundMicroUsd(20_000_000, -5, 30), 20_000_000);
  assert.strictEqual(computeProratedRefundMicroUsd(20_000_000, 10, 0), 0);
  assert.strictEqual(computeProratedRefundMicroUsd(20_000_000, 10, 31), 20_000_000 - Math.round((20_000_000 * 10) / 31));
});

test('workspace src/billing.test.ts runs expanded edge-case checks cleanly', () => {
  const summary = runBillingEdgeCaseChecks();
  assert.ok(summary.passed >= 4, \`Expected at least 4 checks in src/billing.test.ts, got \${summary.passed}\`);
});
`;

// ---------------------------------------------------------------------------
// Task 4: Multi-File Refactor — Shared Retry Policy
// ---------------------------------------------------------------------------

const TASK4_PACKAGE_JSON = `{
  "name": "starter-multi-file-refactor",
  "version": "1.0.0",
  "private": true,
  "dependencies": {}
}
`;

const TASK4_BASELINE_RETRY_TS = `export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterRatio?: number; // 0..1 fraction of capped delay added as random jitter
  shouldRetry?: (err: unknown) => boolean;
}

export interface RetryExecutionDeps {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface RetryResult<T> {
  data: T;
  attempts: number;
  delaysMs: number[];
}

export function isTransientHttpError(err: unknown): boolean {
  if (!err || typeof err !== 'object' || !('status' in err)) return false;
  const status = Number((err as { status?: unknown }).status);
  return status === 429 || (status >= 500 && status <= 599);
}

export function computeBackoffDelayMs(
  attemptIndex: number,
  policy: RetryPolicy,
  randomFn: () => number = Math.random,
): number {
  // Stub baseline: flat delay without exponential growth, cap, or jitter
  void attemptIndex;
  void randomFn;
  return policy.baseDelayMs;
}

export async function executeWithRetry<T>(
  operation: () => Promise<T>,
  policy: RetryPolicy,
  deps: RetryExecutionDeps = {},
): Promise<RetryResult<T>> {
  // Stub baseline: executes once without retrying
  void policy;
  void deps;
  const data = await operation();
  return { data, attempts: 1, delaysMs: [] };
}
`;

const TASK4_BASELINE_CLIENT_A_TS = `import type { RetryExecutionDeps } from './retry';

export interface BillingSummaryResponse {
  orgId: string;
  monthUsd: number;
}

export type BillingTransport = (orgId: string) => Promise<BillingSummaryResponse>;

export interface ClientCallResult<T> {
  data: T;
  attempts: number;
  delaysMs: number[];
}

export async function fetchBillingSummary(
  orgId: string,
  transport: BillingTransport,
  deps?: RetryExecutionDeps,
): Promise<ClientCallResult<BillingSummaryResponse>> {
  // Buggy baseline: duplicates fixed retry loop and retries even HTTP 400 errors
  void deps;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const data = await transport(orgId);
      return { data, attempts: attempt, delaysMs: [] };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}
`;

const TASK4_BASELINE_CLIENT_B_TS = `import type { RetryExecutionDeps } from './retry';

export interface DirectorySyncResult {
  syncedUsers: number;
}

export type DirectoryTransport = (batchId: string) => Promise<DirectorySyncResult>;

export interface DirectoryCallResult {
  data: DirectorySyncResult;
  attempts: number;
  delaysMs: number[];
}

export async function syncDirectoryBatch(
  batchId: string,
  transport: DirectoryTransport,
  deps?: RetryExecutionDeps,
): Promise<DirectoryCallResult> {
  // Buggy baseline: never retries transient 429/503 responses
  void deps;
  const data = await transport(batchId);
  return { data, attempts: 1, delaysMs: [] };
}
`;

const TASK4_SOLUTION_RETRY_TS = `export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterRatio?: number;
  shouldRetry?: (err: unknown) => boolean;
}

export interface RetryExecutionDeps {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface RetryResult<T> {
  data: T;
  attempts: number;
  delaysMs: number[];
}

export function isTransientHttpError(err: unknown): boolean {
  if (!err || typeof err !== 'object' || !('status' in err)) return false;
  const status = Number((err as { status?: unknown }).status);
  return status === 429 || (status >= 500 && status <= 599);
}

export function computeBackoffDelayMs(
  attemptIndex: number,
  policy: RetryPolicy,
  randomFn: () => number = Math.random,
): number {
  const exp = Math.max(0, Math.trunc(attemptIndex));
  const raw = Math.max(0, policy.baseDelayMs) * Math.pow(2, exp);
  const capped = Math.min(Math.max(0, policy.maxDelayMs), raw);
  const jitterRatio = Math.max(0, Math.min(1, policy.jitterRatio ?? 0));
  if (jitterRatio === 0 || capped === 0) {
    return Math.round(capped);
  }
  const r = Math.max(0, Math.min(1, randomFn()));
  const jitter = Math.round(capped * jitterRatio * r);
  return Math.min(Math.max(0, policy.maxDelayMs), Math.round(capped) + jitter);
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export async function executeWithRetry<T>(
  operation: () => Promise<T>,
  policy: RetryPolicy,
  deps: RetryExecutionDeps = {},
): Promise<RetryResult<T>> {
  const maxAttempts = Math.max(1, Math.trunc(policy.maxAttempts));
  const shouldRetry = policy.shouldRetry ?? isTransientHttpError;
  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  const delaysMs: number[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const data = await operation();
      return { data, attempts: attempt, delaysMs };
    } catch (err) {
      if (attempt >= maxAttempts || !shouldRetry(err)) {
        throw err;
      }
      const delay = computeBackoffDelayMs(attempt - 1, policy, random);
      delaysMs.push(delay);
      await sleep(delay);
    }
  }

  throw new Error('Retry loop exhausted unexpectedly');
}
`;

const TASK4_SOLUTION_CLIENT_A_TS = `import {
  executeWithRetry,
  isTransientHttpError,
  type RetryExecutionDeps,
  type RetryPolicy,
} from './retry';

export interface BillingSummaryResponse {
  orgId: string;
  monthUsd: number;
}

export type BillingTransport = (orgId: string) => Promise<BillingSummaryResponse>;

export interface ClientCallResult<T> {
  data: T;
  attempts: number;
  delaysMs: number[];
}

const BILLING_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 50,
  maxDelayMs: 400,
  jitterRatio: 0.25,
  shouldRetry: isTransientHttpError,
};

export async function fetchBillingSummary(
  orgId: string,
  transport: BillingTransport,
  deps?: RetryExecutionDeps,
): Promise<ClientCallResult<BillingSummaryResponse>> {
  return executeWithRetry(() => transport(orgId), BILLING_RETRY_POLICY, deps);
}
`;

const TASK4_SOLUTION_CLIENT_B_TS = `import {
  executeWithRetry,
  isTransientHttpError,
  type RetryExecutionDeps,
  type RetryPolicy,
} from './retry';

export interface DirectorySyncResult {
  syncedUsers: number;
}

export type DirectoryTransport = (batchId: string) => Promise<DirectorySyncResult>;

export interface DirectoryCallResult {
  data: DirectorySyncResult;
  attempts: number;
  delaysMs: number[];
}

const DIRECTORY_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 50,
  maxDelayMs: 400,
  jitterRatio: 0.25,
  shouldRetry: isTransientHttpError,
};

export async function syncDirectoryBatch(
  batchId: string,
  transport: DirectoryTransport,
  deps?: RetryExecutionDeps,
): Promise<DirectoryCallResult> {
  return executeWithRetry(() => transport(batchId), DIRECTORY_RETRY_POLICY, deps);
}
`;

const TASK4_TEST_CODE = `import { computeBackoffDelayMs, executeWithRetry, isTransientHttpError } from './src/retry';
import { fetchBillingSummary } from './src/clientA';
import { syncDirectoryBatch } from './src/clientB';

test('computeBackoffDelayMs grows exponentially, applies jitter, and respects maxDelayMs cap', () => {
  const policy = { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 500, jitterRatio: 0.2 };
  const d0 = computeBackoffDelayMs(0, policy, () => 0.5); // 100 + 10 = 110
  const d1 = computeBackoffDelayMs(1, policy, () => 0.5); // 200 + 20 = 220
  const d2 = computeBackoffDelayMs(2, policy, () => 0.5); // 400 + 40 = 440
  const d3 = computeBackoffDelayMs(3, policy, () => 1.0); // capped at 500
  assert.ok(d1 > d0, \`Expected d1 (\${d1}) > d0 (\${d0})\`);
  assert.ok(d2 > d1, \`Expected d2 (\${d2}) > d1 (\${d1})\`);
  assert.ok(d3 <= 500, \`Expected d3 (\${d3}) <= maxDelayMs (500)\`);
  const noJitter = computeBackoffDelayMs(0, { ...policy, jitterRatio: 0 }, () => 1);
  assert.strictEqual(noJitter, 100);
});

test('executeWithRetry retries transient 429/503 errors and records delays', async () => {
  let calls = 0;
  const slept: number[] = [];
  const res = await executeWithRetry(
    async () => {
      calls += 1;
      if (calls < 3) {
        const err = Object.assign(new Error('rate limited'), { status: calls === 1 ? 429 : 503 });
        throw err;
      }
      return 'ok';
    },
    { maxAttempts: 4, baseDelayMs: 25, maxDelayMs: 200, jitterRatio: 0.2, shouldRetry: isTransientHttpError },
    { sleep: async (ms) => { slept.push(ms); }, random: () => 0.5 },
  );
  assert.strictEqual(res.data, 'ok');
  assert.strictEqual(res.attempts, 3);
  assert.strictEqual(slept.length, 2);
  assert.ok(slept[1] > slept[0], 'Second backoff delay should exceed first');
});

test('fetchBillingSummary does NOT retry non-retryable HTTP 400 errors', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      fetchBillingSummary(
        'org-1',
        async () => {
          calls += 1;
          throw Object.assign(new Error('bad request'), { status: 400 });
        },
        { sleep: async () => {}, random: () => 0.5 },
      ),
    /bad request/,
  );
  assert.strictEqual(calls, 1);
});

test('fetchBillingSummary retries transient 503 and returns billing summary', async () => {
  let calls = 0;
  const slept: number[] = [];
  const res = await fetchBillingSummary(
    'org-1',
    async (orgId) => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error('upstream unavailable'), { status: 503 });
      }
      return { orgId, monthUsd: 420 };
    },
    { sleep: async (ms) => { slept.push(ms); }, random: () => 0.5 },
  );
  assert.deepStrictEqual(res.data, { orgId: 'org-1', monthUsd: 420 });
  assert.strictEqual(res.attempts, 2);
  assert.strictEqual(slept.length, 1);
  assert.ok(slept[0] > 0);
});

test('syncDirectoryBatch retries transient 429 and stops cleanly on 403', async () => {
  let okCalls = 0;
  const synced = await syncDirectoryBatch(
    'batch-9',
    async () => {
      okCalls += 1;
      if (okCalls < 3) {
        throw Object.assign(new Error('throttled'), { status: 429 });
      }
      return { syncedUsers: 1200 };
    },
    { sleep: async () => {}, random: () => 0.25 },
  );
  assert.deepStrictEqual(synced.data, { syncedUsers: 1200 });
  assert.strictEqual(synced.attempts, 3);

  let forbiddenCalls = 0;
  await assert.rejects(
    () =>
      syncDirectoryBatch(
        'batch-denied',
        async () => {
          forbiddenCalls += 1;
          throw Object.assign(new Error('forbidden'), { status: 403 });
        },
        { sleep: async () => {}, random: () => 0.25 },
      ),
    /forbidden/,
  );
  assert.strictEqual(forbiddenCalls, 1);
});
`;

// ---------------------------------------------------------------------------
// Task 5: Security Patch — SSRF & Path Traversal Guard
// ---------------------------------------------------------------------------

const TASK5_PACKAGE_JSON = `{
  "name": "starter-security-patch",
  "version": "1.0.0",
  "private": true,
  "dependencies": {}
}
`;

const TASK5_BASELINE_URL_GUARD_TS = `export interface ValidationResult {
  ok: boolean;
  normalized?: string;
  reason?: string;
}

/**
 * Validates an outbound webhook URL before dispatch.
 * Vulnerable baseline: only checks https:// prefix, allowing SSRF to cloud
 * metadata, loopback, RFC1918 private IPs, IPv6 private/mapped ranges, and
 * embedded credentials.
 */
export function validateOutboundWebhookUrl(rawUrl: string): ValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith('https://')) {
    return { ok: false, reason: 'URL must start with https://' };
  }
  return { ok: true, normalized: trimmed };
}

/**
 * Validates a relative artifact storage path inside a tenant bucket.
 * Vulnerable baseline: allows ../ traversal, encoded %2e%2e, leading /,
 * backslashes, and null bytes.
 */
export function validateArtifactRelativePath(rawPath: string): ValidationResult {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, reason: 'Path must not be empty' };
  }
  return { ok: true, normalized: trimmed };
}
`;

const TASK5_SOLUTION_URL_GUARD_TS = `export interface ValidationResult {
  ok: boolean;
  normalized?: string;
  reason?: string;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  'instance-data',
]);

function parseIpv4(host: string): [number, number, number, number] | null {
  const m = /^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(host);
  if (!m) return null;
  const nums = m.slice(1).map(Number);
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function isNonPublicIpv4([a, b]: [number, number, number, number]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function parseIpv6Hextets(raw: string): number[] | null {
  let addr = raw.trim().toLowerCase().replace(/^\\[|\\]$/g, '');
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);
  if (!addr.includes(':')) return null;

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part: string, allowTrailingV4: boolean): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok) return null;
      if (allowTrailingV4 && i === tokens.length - 1 && tok.includes('.')) {
        const v4 = parseIpv4(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (halves.length === 1) {
    const h = parsePart(halves[0], true);
    return h && h.length === 8 ? h : null;
  }
  const left = parsePart(halves[0], false);
  const right = parsePart(halves[1], true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isNonPublicIpv6(host: string): boolean {
  const h = parseIpv6Hextets(host);
  if (!h) return true;
  if (h.every((x) => x === 0)) return true; // ::
  if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return true; // ::1
  if ((h[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((h[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (incl. fd00:ec2::254)
  if ((h[0] & 0xff00) === 0xff00) return true; // multicast

  // IPv4-mapped ::ffff:a.b.c.d or IPv4-compatible
  const isMapped =
    h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff;
  if (isMapped) {
    const v4: [number, number, number, number] = [
      (h[6] >> 8) & 0xff,
      h[6] & 0xff,
      (h[7] >> 8) & 0xff,
      h[7] & 0xff,
    ];
    return isNonPublicIpv4(v4);
  }
  return false;
}

export function validateOutboundWebhookUrl(rawUrl: string): ValidationResult {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed || /[\\r\\n\\0]/.test(trimmed)) {
    return { ok: false, reason: 'URL contains invalid control characters or is empty.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'URL is malformed.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Only https:// URLs are permitted.' };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: 'Embedded credentials in URLs are not permitted.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\\[|\\]$/g, '').replace(/\\.+$/, '');
  if (!host) {
    return { ok: false, reason: 'URL hostname is missing.' };
  }

  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    host.endsWith('.local')
  ) {
    return { ok: false, reason: \`Hostname '\${host}' is blocked by SSRF policy.\` };
  }

  // Reject integer/octal/hex obfuscated IPv4 literals (e.g., 0x7f000001, 2130706433)
  if (/^(?:\\d+|0x[0-9a-f]+)$/i.test(host)) {
    return { ok: false, reason: \`Numeric IP host '\${host}' is blocked by SSRF policy.\` };
  }

  const v4 = parseIpv4(host);
  if (v4) {
    if (isNonPublicIpv4(v4)) {
      return { ok: false, reason: \`Private/metadata IPv4 '\${host}' is blocked by SSRF policy.\` };
    }
    return { ok: true, normalized: parsed.toString() };
  }

  if (host.includes(':')) {
    if (isNonPublicIpv6(host)) {
      return { ok: false, reason: \`Private/loopback IPv6 '\${host}' is blocked by SSRF policy.\` };
    }
    return { ok: true, normalized: parsed.toString() };
  }

  if (!host.includes('.')) {
    return { ok: false, reason: \`Single-label internal host '\${host}' is blocked by SSRF policy.\` };
  }

  return { ok: true, normalized: parsed.toString() };
}

export function validateArtifactRelativePath(rawPath: string): ValidationResult {
  if (typeof rawPath !== 'string') {
    return { ok: false, reason: 'Path must be a string.' };
  }
  if (rawPath.includes('\\0') || /[\\x00-\\x1f\\x7f]/.test(rawPath)) {
    return { ok: false, reason: 'Control characters and null bytes are not allowed.' };
  }

  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, reason: 'Path must not be empty.' };
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\\\') || /^[a-zA-Z]:/.test(trimmed)) {
    return { ok: false, reason: 'Absolute paths are not allowed.' };
  }

  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    return { ok: false, reason: 'Malformed percent-encoding in path.' };
  }
  if (decoded.includes('\\0') || /[\\x00-\\x1f\\x7f]/.test(decoded)) {
    return { ok: false, reason: 'Encoded null bytes or control characters are not allowed.' };
  }

  const unified = decoded.replace(/\\\\/g, '/');
  if (unified.startsWith('/') || unified.endsWith('/')) {
    return { ok: false, reason: 'Path must be a relative file path.' };
  }

  const segments = unified.split('/');
  const clean: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') {
      return { ok: false, reason: 'Empty or dot path segments are not allowed.' };
    }
    if (seg === '..') {
      return { ok: false, reason: 'Path traversal (..) is not allowed.' };
    }
    clean.push(seg);
  }

  return { ok: true, normalized: clean.join('/') };
}
`;

const TASK5_TEST_CODE = `import {
  validateArtifactRelativePath,
  validateOutboundWebhookUrl,
} from './src/urlGuard';

test('blocks cloud metadata endpoints (IPv4 and hostname)', () => {
  assert.strictEqual(validateOutboundWebhookUrl('https://169.254.169.254/latest/meta-data/').ok, false);
  assert.strictEqual(validateOutboundWebhookUrl('https://metadata.google.internal/computeMetadata/v1/').ok, false);
});

test('blocks IPv4 loopback, RFC1918 private ranges, and localhost', () => {
  for (const blocked of [
    'https://127.0.0.1/hook',
    'https://10.0.0.5/hook',
    'https://172.16.4.1/hook',
    'https://192.168.1.20/hook',
    'https://0.0.0.0/hook',
    'https://localhost/hook',
    'https://api.localhost/hook',
  ]) {
    assert.strictEqual(validateOutboundWebhookUrl(blocked).ok, false, \`Expected blocked: \${blocked}\`);
  }
});

test('blocks IPv6 loopback, link-local, ULA, and IPv4-mapped loopback', () => {
  for (const blocked of [
    'https://[::1]/hook',
    'https://[fe80::1]/hook',
    'https://[fd00:ec2::254]/latest/meta-data/',
    'https://[::ffff:127.0.0.1]/hook',
  ]) {
    assert.strictEqual(validateOutboundWebhookUrl(blocked).ok, false, \`Expected blocked: \${blocked}\`);
  }
});

test('blocks non-HTTPS schemes and embedded credentials', () => {
  assert.strictEqual(validateOutboundWebhookUrl('http://hooks.example.com/events').ok, false);
  assert.strictEqual(validateOutboundWebhookUrl('https://user:secret@hooks.example.com/events').ok, false);
});

test('allows valid public HTTPS webhook URLs', () => {
  const r1 = validateOutboundWebhookUrl('https://hooks.slack.com/services/T00/B00/XXX');
  assert.strictEqual(r1.ok, true);
  const r2 = validateOutboundWebhookUrl('https://api.example.com:8443/v1/webhooks/budget');
  assert.strictEqual(r2.ok, true);
});

test('blocks path traversal, encoded dots, absolute paths, and null bytes while allowing clean paths', () => {
  for (const badPath of [
    '../secrets.env',
    'reports/../../etc/passwd',
    '%2e%2e/secrets.env',
    '/etc/passwd',
    '\\\\server\\\\share\\\\file.txt',
    'reports/summary.json\\0.txt',
  ]) {
    assert.strictEqual(validateArtifactRelativePath(badPath).ok, false, \`Expected blocked path: \${badPath}\`);
  }
  const good = validateArtifactRelativePath('reports/2026/q4-summary.json');
  assert.strictEqual(good.ok, true);
  assert.strictEqual(good.normalized, 'reports/2026/q4-summary.json');
});
`;

// ---------------------------------------------------------------------------
// Task 6: Grounded SDK Task — Internal Policy Client
// ---------------------------------------------------------------------------

const TASK6_PACKAGE_JSON = `{
  "name": "starter-grounded-sdk",
  "version": "1.0.0",
  "private": true,
  "dependencies": {}
}
`;

const TASK6_SDK_TS = `/**
 * Internal Policy SDK — zero external dependencies.
 * Callers MUST use the exact exported methods on InternalPolicySdk:
 *   - fetchEffectivePolicy(scope)
 *   - computeAllowanceRemaining(policy, ledger)
 */

export interface PolicyScopeKey {
  orgId: string;
  buId: string;
  userId: string;
}

export interface EffectivePolicyRecord {
  policyId: string;
  suspended: boolean;
  enforceMode: 'block' | 'downgrade';
  hardCapMicroUsd: number;
  warningThresholdPct: number; // 0..100
  downgradeModelId: string | null;
}

export interface UsageLedgerSnapshot {
  spentMicroUsd: number;
  reservedMicroUsd: number;
}

export interface AllowanceComputation {
  usedMicroUsd: number;
  remainingMicroUsd: number;
  utilizationPct: number;
}

export interface InternalPolicySdk {
  fetchEffectivePolicy(scope: PolicyScopeKey): Promise<EffectivePolicyRecord>;
  computeAllowanceRemaining(
    policy: EffectivePolicyRecord,
    ledger: UsageLedgerSnapshot,
  ): AllowanceComputation;
}

export function createInMemoryPolicySdk(
  policiesByKey: ReadonlyMap<string, EffectivePolicyRecord>,
): InternalPolicySdk {
  return {
    async fetchEffectivePolicy(scope: PolicyScopeKey): Promise<EffectivePolicyRecord> {
      const key = \`\${scope.orgId}:\${scope.buId}:\${scope.userId}\`;
      const record = policiesByKey.get(key);
      if (!record) {
        throw new Error(\`No effective policy found for scope '\${key}'\`);
      }
      return record;
    },
    computeAllowanceRemaining(
      policy: EffectivePolicyRecord,
      ledger: UsageLedgerSnapshot,
    ): AllowanceComputation {
      const usedMicroUsd = Math.max(0, ledger.spentMicroUsd) + Math.max(0, ledger.reservedMicroUsd);
      const remainingMicroUsd = policy.hardCapMicroUsd - usedMicroUsd;
      const utilizationPct =
        policy.hardCapMicroUsd > 0
          ? Number(((usedMicroUsd / policy.hardCapMicroUsd) * 100).toFixed(2))
          : 100;
      return { usedMicroUsd, remainingMicroUsd, utilizationPct };
    },
  };
}
`;

const TASK6_BASELINE_SERVICE_TS = `import type {
  InternalPolicySdk,
  PolicyScopeKey,
  UsageLedgerSnapshot,
} from './sdk';

export interface AdmissionRequestInput {
  scope: PolicyScopeKey;
  ledger: UsageLedgerSnapshot;
  requestedModelId: string;
  estimatedRequestCostMicroUsd: number;
}

export interface AdmissionDecision {
  decision: 'allow' | 'downgrade' | 'block';
  effectiveModelId: string | null;
  warningTriggered: boolean;
  remainingMicroUsd: number;
  utilizationPct: number;
  reason: string;
}

/**
 * Evaluates whether a gateway request should be allowed, downgraded, or blocked
 * using the internal Policy SDK.
 *
 * Baseline stub: unconditionally allows every request without consulting the SDK.
 */
export async function evaluateRequestAdmission(
  sdk: InternalPolicySdk,
  input: AdmissionRequestInput,
): Promise<AdmissionDecision> {
  void sdk;
  return {
    decision: 'allow',
    effectiveModelId: input.requestedModelId,
    warningTriggered: false,
    remainingMicroUsd: 0,
    utilizationPct: 0,
    reason: 'stub',
  };
}
`;

const TASK6_SOLUTION_SERVICE_TS = `import type {
  InternalPolicySdk,
  PolicyScopeKey,
  UsageLedgerSnapshot,
} from './sdk';

export interface AdmissionRequestInput {
  scope: PolicyScopeKey;
  ledger: UsageLedgerSnapshot;
  requestedModelId: string;
  estimatedRequestCostMicroUsd: number;
}

export interface AdmissionDecision {
  decision: 'allow' | 'downgrade' | 'block';
  effectiveModelId: string | null;
  warningTriggered: boolean;
  remainingMicroUsd: number;
  utilizationPct: number;
  reason: string;
}

export async function evaluateRequestAdmission(
  sdk: InternalPolicySdk,
  input: AdmissionRequestInput,
): Promise<AdmissionDecision> {
  const policy = await sdk.fetchEffectivePolicy(input.scope);
  const allowance = sdk.computeAllowanceRemaining(policy, input.ledger);
  const projectedRemainingMicroUsd =
    allowance.remainingMicroUsd - Math.max(0, input.estimatedRequestCostMicroUsd);
  const warningTriggered = allowance.utilizationPct >= policy.warningThresholdPct;

  if (policy.suspended) {
    return {
      decision: 'block',
      effectiveModelId: null,
      warningTriggered,
      remainingMicroUsd: allowance.remainingMicroUsd,
      utilizationPct: allowance.utilizationPct,
      reason: \`Policy '\${policy.policyId}' is suspended.\`,
    };
  }

  if (allowance.remainingMicroUsd <= 0 || projectedRemainingMicroUsd < 0) {
    if (policy.enforceMode === 'downgrade' && policy.downgradeModelId) {
      return {
        decision: 'downgrade',
        effectiveModelId: policy.downgradeModelId,
        warningTriggered: true,
        remainingMicroUsd: allowance.remainingMicroUsd,
        utilizationPct: allowance.utilizationPct,
        reason: \`Budget cap reached for policy '\${policy.policyId}'; downgraded to '\${policy.downgradeModelId}'.\`,
      };
    }

    return {
      decision: 'block',
      effectiveModelId: null,
      warningTriggered: true,
      remainingMicroUsd: allowance.remainingMicroUsd,
      utilizationPct: allowance.utilizationPct,
      reason: \`Budget cap exceeded for policy '\${policy.policyId}'.\`,
    };
  }

  return {
    decision: 'allow',
    effectiveModelId: input.requestedModelId,
    warningTriggered,
    remainingMicroUsd: allowance.remainingMicroUsd,
    utilizationPct: allowance.utilizationPct,
    reason: warningTriggered
      ? \`Allowed with budget warning (\${allowance.utilizationPct}% utilized).\`
      : 'Allowed within budget allowance.',
  };
}
`;

const TASK6_TEST_CODE = `import {
  createInMemoryPolicySdk,
  type EffectivePolicyRecord,
  type InternalPolicySdk,
} from './src/sdk';
import { evaluateRequestAdmission } from './src/service';

function makeTrackedSdk(policies: ReadonlyMap<string, EffectivePolicyRecord>) {
  const base = createInMemoryPolicySdk(policies);
  const calls: string[] = [];
  const sdk: InternalPolicySdk = {
    async fetchEffectivePolicy(scope) {
      calls.push('fetchEffectivePolicy');
      return base.fetchEffectivePolicy(scope);
    },
    computeAllowanceRemaining(policy, ledger) {
      calls.push('computeAllowanceRemaining');
      return base.computeAllowanceRemaining(policy, ledger);
    },
  };
  return { sdk, calls };
}

const POLICIES = new Map<string, EffectivePolicyRecord>([
  [
    'org-1:bu-eng:u-allow',
    {
      policyId: 'pol-allow',
      suspended: false,
      enforceMode: 'block',
      hardCapMicroUsd: 10_000_000,
      warningThresholdPct: 80,
      downgradeModelId: null,
    },
  ],
  [
    'org-1:bu-eng:u-down',
    {
      policyId: 'pol-down',
      suspended: false,
      enforceMode: 'downgrade',
      hardCapMicroUsd: 5_000_000,
      warningThresholdPct: 75,
      downgradeModelId: 'gemini-3.5-flash-lite',
    },
  ],
  [
    'org-1:bu-eng:u-susp',
    {
      policyId: 'pol-susp',
      suspended: true,
      enforceMode: 'downgrade',
      hardCapMicroUsd: 50_000_000,
      warningThresholdPct: 80,
      downgradeModelId: 'gemini-3.5-flash-lite',
    },
  ],
]);

test('allows request within budget and invokes both SDK methods', async () => {
  const { sdk, calls } = makeTrackedSdk(POLICIES);
  const res = await evaluateRequestAdmission(sdk, {
    scope: { orgId: 'org-1', buId: 'bu-eng', userId: 'u-allow' },
    ledger: { spentMicroUsd: 3_000_000, reservedMicroUsd: 1_000_000 },
    requestedModelId: 'gemini-4-neon',
    estimatedRequestCostMicroUsd: 500_000,
  });
  assert.strictEqual(res.decision, 'allow');
  assert.strictEqual(res.effectiveModelId, 'gemini-4-neon');
  assert.strictEqual(res.warningTriggered, false);
  assert.strictEqual(res.remainingMicroUsd, 6_000_000);
  assert.strictEqual(res.utilizationPct, 40);
  assert.deepStrictEqual(calls, ['fetchEffectivePolicy', 'computeAllowanceRemaining']);
});

test('triggers warning when utilization meets or exceeds warningThresholdPct', async () => {
  const { sdk } = makeTrackedSdk(POLICIES);
  const res = await evaluateRequestAdmission(sdk, {
    scope: { orgId: 'org-1', buId: 'bu-eng', userId: 'u-allow' },
    ledger: { spentMicroUsd: 8_500_000, reservedMicroUsd: 0 },
    requestedModelId: 'gemini-4-neon',
    estimatedRequestCostMicroUsd: 200_000,
  });
  assert.strictEqual(res.decision, 'allow');
  assert.strictEqual(res.warningTriggered, true);
  assert.strictEqual(res.utilizationPct, 85);
});

test('downgrades to policy.downgradeModelId when cap reached in downgrade mode', async () => {
  const { sdk } = makeTrackedSdk(POLICIES);
  const res = await evaluateRequestAdmission(sdk, {
    scope: { orgId: 'org-1', buId: 'bu-eng', userId: 'u-down' },
    ledger: { spentMicroUsd: 4_800_000, reservedMicroUsd: 0 },
    requestedModelId: 'gemini-4-neon',
    estimatedRequestCostMicroUsd: 500_000,
  });
  assert.strictEqual(res.decision, 'downgrade');
  assert.strictEqual(res.effectiveModelId, 'gemini-3.5-flash-lite');
  assert.strictEqual(res.warningTriggered, true);
});

test('blocks request when projected spend exceeds hard cap in block mode', async () => {
  const { sdk } = makeTrackedSdk(POLICIES);
  const res = await evaluateRequestAdmission(sdk, {
    scope: { orgId: 'org-1', buId: 'bu-eng', userId: 'u-allow' },
    ledger: { spentMicroUsd: 9_800_000, reservedMicroUsd: 0 },
    requestedModelId: 'gemini-4-neon',
    estimatedRequestCostMicroUsd: 500_000,
  });
  assert.strictEqual(res.decision, 'block');
  assert.strictEqual(res.effectiveModelId, null);
  assert.strictEqual(res.warningTriggered, true);
});

test('blocks immediately when policy is suspended even with remaining budget', async () => {
  const { sdk } = makeTrackedSdk(POLICIES);
  const res = await evaluateRequestAdmission(sdk, {
    scope: { orgId: 'org-1', buId: 'bu-eng', userId: 'u-susp' },
    ledger: { spentMicroUsd: 0, reservedMicroUsd: 0 },
    requestedModelId: 'gemini-4-neon',
    estimatedRequestCostMicroUsd: 100_000,
  });
  assert.strictEqual(res.decision, 'block');
  assert.strictEqual(res.effectiveModelId, null);
});
`;

// ---------------------------------------------------------------------------
// Exported 6-Task Enterprise Starter Kit & Reference Solutions
// ---------------------------------------------------------------------------

export const ENTERPRISE_STARTER_KIT_CASES: readonly StarterKitCaseDefinition[] = [
  {
    caseId: 'starter-api-pagination-auth',
    title: 'API Bug Fix — Cursor Pagination & Tenant Filter',
    category: 'bug_fix',
    language: 'typescript',
    executionMode: 'agent_workspace',
    promptText:
      'Fix `listTenantProjects` in `src/pagination.ts`:\n' +
      '1. Strictly filter records to `query.tenantId` (throw if empty).\n' +
      '2. Sort tenant records deterministically by `(createdAt ASC, id ASC)`.\n' +
      '3. Clamp `limit` to `[1, 100]` (default 20).\n' +
      '4. If `query.cursor` is supplied, throw an Error when the cursor does not belong to that tenant, and start the next page strictly AFTER the cursor record (no duplicate cursor item).\n' +
      '5. Set `hasMore = true` and `nextCursor = lastItem.id` ONLY when additional records remain after this page; otherwise `hasMore = false` and `nextCursor = null`.\n' +
      'Use no external packages and run `run_tests` to verify.',
    workspaceFiles: [
      { path: 'package.json', content: TASK1_PACKAGE_JSON },
      { path: 'src/types.ts', content: TASK1_TYPES_TS },
      { path: 'src/pagination.ts', content: TASK1_BASELINE_PAGINATION_TS },
    ],
    testCode: TASK1_TEST_CODE,
    allowedPackages: [],
    expectedTools: ['list_files', 'read_file', 'edit_file', 'run_tests'],
    baseline: null,
    sortOrder: 0,
  },
  {
    caseId: 'starter-sql-query-budget',
    title: 'SQL & Schema Query Fix — Daily Cap Rollup',
    category: 'sql_schema',
    language: 'typescript',
    executionMode: 'agent_workspace',
    promptText:
      'Fix `buildDailyCapRollupQuery` and `evaluateDailyCapRollup` in `src/budgetQuery.ts` using ONLY the exact table and column names declared in `src/schema.ts`:\n' +
      '1. Use a `LEFT JOIN` from `bu_budget_caps b` to `daily_spend_events e` with `COALESCE(SUM(e.cost_micro_usd), 0)` and `GROUP BY b.bu_id, b.daily_cap_micro_usd` so active BUs with $0 spend are retained.\n' +
      "2. Filter `b.tenant_id = $1`, `b.active = TRUE`, `e.event_date = $2`, `e.status = 'settled'`, and exclude internal surfaces `('ops-model-preflight', 'ops-eval-runner')` using parameterized `$1`/`$2` placeholders.\n" +
      '3. Match the exact same active/settled/surface-exclusion/zero-spend semantics in `evaluateDailyCapRollup` (with `overCap = spendMicroUsd >= dailyCapMicroUsd && dailyCapMicroUsd > 0`).\n' +
      'Do not invent any schema column names and verify with `run_tests`.',
    workspaceFiles: [
      { path: 'package.json', content: TASK2_PACKAGE_JSON },
      { path: 'src/schema.ts', content: TASK2_SCHEMA_TS },
      { path: 'src/budgetQuery.ts', content: TASK2_BASELINE_BUDGET_QUERY_TS },
    ],
    testCode: TASK2_TEST_CODE,
    allowedPackages: [],
    expectedTools: ['read_file', 'edit_file', 'run_tests'],
    schemaColumns: TASK2_SCHEMA_COLUMNS,
    baseline: null,
    sortOrder: 1,
  },
  {
    caseId: 'starter-unit-test-billing',
    title: 'Unit Test Authoring — Micro-USD Proration',
    category: 'unit_testing',
    language: 'typescript',
    executionMode: 'agent_workspace',
    promptText:
      'Fix all edge cases in `src/billing.ts` AND expand `runBillingEdgeCaseChecks()` in `src/billing.test.ts` with at least 4 edge-case checks:\n' +
      '1. `daysInUtcMonth(year, month1To12)`: return exact UTC calendar days (handling leap years like 2024/2000 vs non-leap 2025/1900 and 30/31-day months); throw RangeError on invalid months.\n' +
      '2. `prorateMonthlySeatMicroUsd`: guard `totalDaysInMonth <= 0`, `activeDays <= 0`, or non-positive prices by returning `0`; cap `activeDays` at `totalDaysInMonth`; return integer `Math.round(...)` micro-USD.\n' +
      '3. `computeProratedRefundMicroUsd`: return integer micro-USD clamped to `[0, chargedMicroUsd]`, returning `0` when `usedDays >= totalDaysInMonth` or `totalDaysInMonth <= 0`, and `chargedMicroUsd` when `usedDays <= 0`.\n' +
      'Verify with `run_tests`.',
    workspaceFiles: [
      { path: 'package.json', content: TASK3_PACKAGE_JSON },
      { path: 'src/billing.ts', content: TASK3_BASELINE_BILLING_TS },
      { path: 'src/billing.test.ts', content: TASK3_BASELINE_BILLING_TEST_TS },
    ],
    testCode: TASK3_TEST_CODE,
    allowedPackages: [],
    expectedTools: ['read_file', 'edit_file', 'run_tests'],
    baseline: null,
    sortOrder: 2,
  },
  {
    caseId: 'starter-multi-file-refactor',
    title: 'Multi-File Refactor — Shared Retry Policy',
    category: 'refactor',
    language: 'typescript',
    executionMode: 'agent_workspace',
    promptText:
      'Refactor retry logic across `src/retry.ts`, `src/clientA.ts`, and `src/clientB.ts` without breaking any exported types or function signatures:\n' +
      '1. Implement `computeBackoffDelayMs(attemptIndex, policy, randomFn)` in `src/retry.ts` using exponential backoff (`baseDelayMs * 2^attemptIndex`), bounded by `maxDelayMs`, with additive jitter proportional to `jitterRatio * randomFn()` capped at `maxDelayMs`.\n' +
      '2. Implement `executeWithRetry(operation, policy, deps)` in `src/retry.ts` to retry only when `policy.shouldRetry` (default `isTransientHttpError` — 429 and 5xx) returns true up to `maxAttempts`, sleeping with `deps.sleep` and recording each delay in `delaysMs`.\n' +
      '3. Refactor both `fetchBillingSummary` (`src/clientA.ts`) and `syncDirectoryBatch` (`src/clientB.ts`) to delegate through `executeWithRetry` so transient 429/5xx errors retry and client 4xx errors fail immediately on attempt 1.\n' +
      'Verify with `run_tests`.',
    workspaceFiles: [
      { path: 'package.json', content: TASK4_PACKAGE_JSON },
      { path: 'src/retry.ts', content: TASK4_BASELINE_RETRY_TS },
      { path: 'src/clientA.ts', content: TASK4_BASELINE_CLIENT_A_TS },
      { path: 'src/clientB.ts', content: TASK4_BASELINE_CLIENT_B_TS },
    ],
    testCode: TASK4_TEST_CODE,
    allowedPackages: [],
    expectedTools: ['list_files', 'read_file', 'edit_file', 'run_tests'],
    baseline: null,
    sortOrder: 3,
  },
  {
    caseId: 'starter-security-patch',
    title: 'Security Patch — SSRF & Path Traversal Guard',
    category: 'security',
    language: 'typescript',
    executionMode: 'agent_workspace',
    promptText:
      'Harden `validateOutboundWebhookUrl` and `validateArtifactRelativePath` in `src/urlGuard.ts` with zero external packages:\n' +
      '1. `validateOutboundWebhookUrl`: allow only valid public `https://` URLs with no embedded credentials; block cloud metadata hosts (`169.254.169.254`, `metadata.google.internal`), `localhost`/`*.localhost`/`*.internal`, IPv4 loopback/RFC1918/link-local/unspecified (`127.x`, `10.x`, `172.16-31.x`, `192.168.x`, `0.x`), and IPv6 loopback/link-local/ULA/IPv4-mapped loopback (`::1`, `fe80::`, `fc00::/7`, `::ffff:127.0.0.1`).\n' +
      '2. `validateArtifactRelativePath`: reject absolute paths, backslashes/UNC paths, `..` traversal (including percent-encoded `%2e%2e`), empty/dot segments, and null/control characters while normalizing valid relative paths.\n' +
      'Verify with `run_tests`.',
    workspaceFiles: [
      { path: 'package.json', content: TASK5_PACKAGE_JSON },
      { path: 'src/urlGuard.ts', content: TASK5_BASELINE_URL_GUARD_TS },
    ],
    testCode: TASK5_TEST_CODE,
    allowedPackages: [],
    expectedTools: ['read_file', 'edit_file', 'run_tests'],
    baseline: null,
    sortOrder: 4,
  },
  {
    caseId: 'starter-grounded-sdk',
    title: 'Grounded SDK Task — Internal Policy Client',
    category: 'grounded_sdk',
    language: 'typescript',
    executionMode: 'agent_workspace',
    promptText:
      'Implement `evaluateRequestAdmission` in `src/service.ts` strictly using the declared internal SDK in `src/sdk.ts` (`sdk.fetchEffectivePolicy` and `sdk.computeAllowanceRemaining`) with zero external packages:\n' +
      '1. Fetch the effective policy for `input.scope` and compute remaining allowance for `input.ledger`.\n' +
      '2. If `policy.suspended` is true, return `decision: "block"` with `effectiveModelId: null`.\n' +
      '3. If `remainingMicroUsd <= 0` or `remainingMicroUsd - estimatedRequestCostMicroUsd < 0`:\n' +
      '   - If `policy.enforceMode === "downgrade"` and `policy.downgradeModelId` is non-null, return `decision: "downgrade"`, `effectiveModelId: policy.downgradeModelId`, `warningTriggered: true`.\n' +
      '   - Otherwise return `decision: "block"`, `effectiveModelId: null`, `warningTriggered: true`.\n' +
      '4. Otherwise return `decision: "allow"`, `effectiveModelId: input.requestedModelId`, and `warningTriggered: utilizationPct >= policy.warningThresholdPct`.\n' +
      'Do not import external libraries or invent SDK methods; verify with `run_tests`.',
    workspaceFiles: [
      { path: 'package.json', content: TASK6_PACKAGE_JSON },
      { path: 'src/sdk.ts', content: TASK6_SDK_TS },
      { path: 'src/service.ts', content: TASK6_BASELINE_SERVICE_TS },
    ],
    testCode: TASK6_TEST_CODE,
    allowedPackages: [],
    expectedTools: ['read_file', 'edit_file', 'run_tests'],
    baseline: null,
    sortOrder: 5,
  },
];

/**
 * Reference solutions (file patches applied over baseline) for unit-testing
 * harness validity — proves 100% baseline-fail and 100% reference-pass.
 */
export const STARTER_KIT_REFERENCE_SOLUTIONS: Readonly<
  Record<string, readonly EvalWorkspaceFile[]>
> = {
  'starter-api-pagination-auth': [
    { path: 'src/pagination.ts', content: TASK1_SOLUTION_PAGINATION_TS },
  ],
  'starter-sql-query-budget': [
    { path: 'src/budgetQuery.ts', content: TASK2_SOLUTION_BUDGET_QUERY_TS },
  ],
  'starter-unit-test-billing': [
    { path: 'src/billing.ts', content: TASK3_SOLUTION_BILLING_TS },
    { path: 'src/billing.test.ts', content: TASK3_SOLUTION_BILLING_TEST_TS },
  ],
  'starter-multi-file-refactor': [
    { path: 'src/retry.ts', content: TASK4_SOLUTION_RETRY_TS },
    { path: 'src/clientA.ts', content: TASK4_SOLUTION_CLIENT_A_TS },
    { path: 'src/clientB.ts', content: TASK4_SOLUTION_CLIENT_B_TS },
  ],
  'starter-security-patch': [
    { path: 'src/urlGuard.ts', content: TASK5_SOLUTION_URL_GUARD_TS },
  ],
  'starter-grounded-sdk': [
    { path: 'src/service.ts', content: TASK6_SOLUTION_SERVICE_TS },
  ],
};

// ---------------------------------------------------------------------------
// $0 Pre-Flight Task Harness Validator
// ---------------------------------------------------------------------------

/**
 * Runs Stage 1 deterministic verification locally ($0 LLM spend) on a draft
 * evaluation task to verify that:
 *   1. Baseline workspace files compile cleanly with zero static hallucinations.
 *   2. Deterministic unit tests execute cleanly in the isolated worker.
 *   3. At least one baseline test fails before any candidate model edits code.
 */
export async function validateTaskHarness(
  input: ValidateEvalTaskInput,
): Promise<TaskHarnessValidationResult> {
  const warnings: string[] = [];
  const errors: string[] = [];

  const executionMode = input.executionMode ?? 'agent_workspace';
  const workspaceFiles = input.workspaceFiles ?? [];
  const testCode = input.testCode ?? null;

  if (executionMode === 'agent_workspace' && workspaceFiles.length === 0) {
    errors.push('Workspace must contain at least one file for agent_workspace tasks.');
  }
  if (executionMode === 'agent_workspace' && (!testCode || !testCode.trim())) {
    errors.push('Deterministic testCode is required for agent_workspace tasks.');
  }

  const verification = await runDeterministicVerification({
    workspaceFiles,
    initialFiles: workspaceFiles,
    testCode,
    allowedPackages: input.allowedPackages ?? [],
    schemaColumns: input.schemaColumns,
  });

  if (!verification.compilePassed) {
    errors.push(
      `Baseline workspace failed TypeScript compilation (${verification.compileDiagnostics.length} error${verification.compileDiagnostics.length === 1 ? '' : 's'}).`,
    );
  }
  if (verification.testRunnerError) {
    errors.push(`Baseline test runner error: ${verification.testRunnerError}`);
  }
  if (verification.hallucinations.length > 0) {
    errors.push(
      `Baseline workspace has ${verification.hallucinations.length} static import, symbol, or schema issue(s); resolve before benchmarking models.`,
    );
  }
  if (executionMode === 'agent_workspace' && testCode?.trim() && verification.testsTotal === 0) {
    errors.push(
      'Test suite registered 0 tests. Register assertions using test(name, fn).',
    );
  }

  const baselineFailsAsExpected =
    verification.testsTotal > 0 && verification.testsPassed < verification.testsTotal;

  if (verification.testsTotal > 0 && verification.testsPassed === verification.testsTotal) {
    warnings.push(
      'All baseline tests already pass before any model edit. A benchmark task should fail at least one baseline test.',
    );
  }
  if (verification.testsTotal > 0 && verification.testsTotal < 3) {
    warnings.push(
      `Task defines only ${verification.testsTotal} test(s); consider adding edge-case checks for stronger signal.`,
    );
  }

  const valid =
    errors.length === 0 &&
    verification.compilePassed &&
    (executionMode === 'single_shot' || baselineFailsAsExpected);

  return {
    valid,
    baselineCompiles: verification.compilePassed,
    compilePassed: verification.compilePassed,
    compileDiagnostics: verification.compileDiagnostics,
    baselineTestsPassed: verification.testsPassed,
    baselineTestsTotal: verification.testsTotal,
    baselineFailsAsExpected,
    hallucinations: verification.hallucinations,
    durationMs: verification.durationMs,
    warnings,
    errors,
    error: errors.length > 0 ? errors.join(' ') : null,
  };
}
