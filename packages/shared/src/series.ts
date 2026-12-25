/**
 * Daily and hourly breakdowns behind the charts: `GET /api/v1/analytics/series`.
 *
 * One request returns one or more breakdowns, so a page can ask for exactly what it draws. Every breakdown
 * follows the same scope and role rules as `/api/v1/analytics/usage`, uses settled cost, leaves out internal
 * probes, and uses the organization's time zone and billing month.
 */
import type { AdminChangeKind } from './adminChanges.js';
import type { ModelProvider, ScopeType, UserRole } from './types.js';

export const SERIES_KINDS = [
  'spend_by_child',
  'spend_by_person',
  'vendors_by_child',
  'spend_by_model',
  'spend_by_app',
  'outcomes_by_day',
  'outcomes_by_hour',
  'findings_by_day',
  'activity_by_day',
  'week_hours',
  'people_spread',
  'prompt_lengths',
  'access_summary',
  'spend_by_model_day',
  'alerts_by_day',
  'topups_by_day',
] as const;
export type SeriesKind = (typeof SERIES_KINDS)[number];

/**
 * Spend per day and month-end outlook for one unit or team. `values` lines up with `days`.
 *
 * The organization gives its units and also all of its teams, so add up only one `scopeType`.
 * A unit gives its teams. A team gives itself. A person gives nothing. Units and teams without
 * spend are included, and so is spend of units and teams that no longer exist.
 */
export interface ChildSpendRow {
  scopeType: 'bu' | 'team';
  scopeId: string;
  scopeName: string;
  parentId: string | null;
  values: number[];
  totalUsd: number;
  /** Null when there is no cap. */
  capUsd: number | null;
  /** Null for a finished month, or when there is not enough history to say. */
  projectedEndUsd: number | null;
  /** YYYY-MM-DD when requests start going to a cheaper model at the current pace. */
  cheaperFrom: string | null;
  /** YYYY-MM-DD when requests stop at the current pace. */
  stopsOn: string | null;
}

/**
 * Everything one person spent, also in a team they have left, like the usage report for that person.
 * Needs `userIds`, or a person as the scope. Rows come in the order the people were asked for.
 */
export interface PersonSpendRow {
  userId: string;
  values: number[];
  totalUsd: number;
}

/** Spend per day for one model or client app. Only those with spend are given, highest first. */
export interface KindSpendRow {
  /** The model ID, or the usual spelling of the app (`normalizeClientSurface`). */
  id: string;
  values: number[];
  totalUsd: number;
}

/** The units of the organization, the teams of a unit or the people of a team, highest spend first. */
export interface ChildVendorRow {
  scopeType: 'bu' | 'team' | 'user';
  scopeId: string;
  scopeName: string;
  totalUsd: number;
  vendors: Array<{ provider: ModelProvider; usd: number }>;
}

/**
 * What happened to requests. Each request is counted once:
 * failed (5xx), then blocked by prompt protection, then stopped by a budget or rule, then `other`, then moved
 * to a cheaper model, otherwise answered. The six lists together are all requests through the gateway.
 */
export interface OutcomeSeries {
  /**
   * YYYY-MM-DD, or the hour start as an ISO timestamp. Quiet days and hours are included as zero.
   * The first hour is usually a part of an hour, so that the hours add up to exactly 24 hours.
   */
  keys: string[];
  answered: number[];
  cheaper: number[];
  stopped: number[];
  protected: number[];
  failed: number[];
  /** Ended for another reason: the person stopped it, or the model refused the request (other 4xx). */
  other: number[];
  /** Response times of the requests that reached a model. Null when there were none. */
  p50Ms: Array<number | null>;
  p95Ms: Array<number | null>;
}

export interface FindingSeries {
  days: string[];
  /** Each prompt is counted once, under its most serious finding. Highest count first. */
  types: Array<{ code: string; label: string; blocked: boolean; values: number[] }>;
  /** Prompts that were cleaned before the model saw them, and prompts that were blocked. */
  hiddenCount: number;
  blockedCount: number;
}

/**
 * Records per day. A source this person may not read is null, not zero. `requests` are budget requests.
 * `changes` is also null for a team or person, because admin changes are kept per unit.
 */
export interface ActivitySeries {
  days: string[];
  security: number[] | null;
  alerts: number[] | null;
  requests: number[] | null;
  changes: number[] | null;
  /** The changes again, split by kind. The kinds of a day add up to `changes`. Kinds without changes are left out. */
  changeKinds: Array<{ kind: AdminChangeKind; values: number[] }> | null;
  /** Who made the most changes, highest first, at most 5. `total` counts everyone who made one. */
  changePeople: { total: number; top: Array<{ email: string; displayName: string | null; count: number }> } | null;
}

/** Requests by weekday (0 is Monday) and hour in the organization's time zone. */
export interface WeekHours {
  timezone: string;
  grid: number[][];
  /** Optional 7x24 settled spend (USD) matrix aligned with `grid`. */
  costGrid?: number[][];
  /** Optional 7x24 total token volume matrix aligned with `grid`. */
  tokensGrid?: number[][];
  /** Optional 7x24 p95 latency (ms) matrix aligned with `grid`. */
  p95LatencyGrid?: number[][];
}

/** How spend is spread over people, on a scale where each step is a fixed ratio. */
export interface PeopleSpread {
  bins: Array<{ fromUsd: number; toUsd: number; count: number }>;
  /** The highest spenders, highest first, at most 12. They are also counted in `bins`. */
  top: Array<{ userId: string; displayName: string; spendUsd: number }>;
  /** People with spend, also those whose account has been closed since. The counts in `bins` add up to it. */
  activeCount: number;
  medianUsd: number;
  totalUsd: number;
}

export type PromptLengthBucketId =
  | 'under_100k'
  | 'over_100k'
  | 'le_100k'
  | '100k_200k'
  | '200k_272k'
  | 'gt_272k';

export interface PromptLengthBucket {
  id: PromptLengthBucketId;
  label: string;
  requests: number;
  costUsd: number;
  surchargeUsd?: number;
}

export interface PromptLengthGranularBucket {
  id: 'le_100k' | '100k_200k' | '200k_272k' | 'gt_272k';
  label: string;
  requests: number;
  costUsd: number;
  surchargeUsd: number;
}

export interface PromptLengths {
  buckets: PromptLengthBucket[];
  /** Requests past the point where a model charges more per token. A part of the buckets above. */
  pastPriceStep: { requests: number; costUsd: number };
  /** Fine-grained 4-tier prompt-length buckets with long-context surcharges. */
  granularBuckets?: PromptLengthGranularBucket[];
}

export interface SpendByModelDayModelRow {
  modelId: string;
  displayName: string;
  provider: string;
  totalUsd: number;
  dailyUsd: number[];
}

export interface SpendByModelDaySeries {
  days: string[];
  models: SpendByModelDayModelRow[];
}

export interface AlertsByDaySeries {
  days: string[];
  budgetAlerts: number[];
  anomalies: number[];
  totalAlerts: number;
  totalAnomalies: number;
  unacknowledgedAlerts: number;
  openAnomalies: number;
  byThreshold: Array<{ pct: number; count: number }>;
}

export interface TopupsByDaySeries {
  days: string[];
  approvedCount: number[];
  deniedCount: number[];
  pendingCount: number[];
  requestedUsd: number[];
  approvedUsd: number[];
  totalCount: number;
  statusCounts: Record<string, number>;
  decisionLatencyBuckets: Array<{ label: string; count: number }>;
}

export interface AccessSummary {
  /** Active people. Names are listed for every role except developer, at most 50 for each role. */
  roles: Array<{ role: UserRole; count: number; people: Array<{ userId: string; displayName: string }> }>;
  devicesByOs: Array<{ os: string; count: number }>;
  /** By app version, most used first. The version is empty when a device did not say. */
  devicesByVersion: Array<{ version: string; count: number }>;
  /** By how long ago a device was last seen. Always all four, the most recent first. */
  devicesByLastSeen: Array<{ lastSeen: 'day' | 'week' | 'month' | 'older'; count: number }>;
  /** Active keys by the week they expire. The first entry is this week. The last collects everything later. */
  keysByWeek: Array<{ label: string; count: number }>;
  keysWithoutExpiry: number;
  /** False when this person may not read devices and keys. The lists above are then empty. */
  devicesAndKeysVisible: boolean;
}

export interface SeriesResponse {
  generatedAt: string;
  timezone: string;
  billingMonth: string | null;
  scope: { scopeType: ScopeType; scopeId: string; scopeName: string };
  /** The days of the selected period up to today. */
  days: string[];
  spendByChild?: ChildSpendRow[];
  spendByPerson?: PersonSpendRow[];
  vendorsByChild?: ChildVendorRow[];
  spendByModel?: KindSpendRow[];
  spendByModelDay?: SpendByModelDaySeries;
  spendByApp?: KindSpendRow[];
  outcomesByDay?: OutcomeSeries;
  /** Always the last 24 hours, whatever the period. */
  outcomesByHour?: OutcomeSeries;
  findingsByDay?: FindingSeries;
  activityByDay?: ActivitySeries;
  alertsByDay?: AlertsByDaySeries;
  topupsByDay?: TopupsByDaySeries;
  weekHours?: WeekHours;
  peopleSpread?: PeopleSpread;
  promptLengths?: PromptLengths;
  accessSummary?: AccessSummary;
  /** Breakdowns that could not be read. The rest of the answer is still valid. */
  unavailable: SeriesKind[];
}
