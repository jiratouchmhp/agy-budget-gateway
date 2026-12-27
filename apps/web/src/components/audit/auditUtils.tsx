import React from 'react';
import {
  addDaysToDateKey,
  type FinOpsAnomaly,
  type HierarchyTreeResponse,
  type ModelCatalogEntry,
  type UsageTimeRange,
} from '@agy/shared';

export type AuditTimeRange = '24h' | '7d' | '30d' | 'all';

export const AUDIT_TIME_RANGES: ReadonlyArray<{
  id: AuditTimeRange;
  label: string;
}> = [
  { id: '24h', label: '24 hours' },
  { id: '7d', label: '7 days' },
  { id: '30d', label: '30 days' },
  { id: 'all', label: 'All time' },
];

export function parseAuditTimeRange(
  raw: string | undefined,
  fallback: AuditTimeRange = '7d',
): AuditTimeRange {
  if (raw === '24h' || raw === '7d' || raw === '30d' || raw === 'all') return raw;
  return fallback;
}

/** Days the chart shows for a period. A shorter period keeps a week, so that a day can be compared with others. */
export const RANGE_DAYS: Record<AuditTimeRange, number> = { '24h': 7, '7d': 7, '30d': 30, all: 90 };
export const SERIES_RANGE: Record<AuditTimeRange, UsageTimeRange> = { '24h': '7d', '7d': '7d', '30d': '30d', all: '90d' };

/** The day of a moment in the organization's time zone, as YYYY-MM-DD. */
export function dayOf(moment: string | number | Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(moment));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** The moment a day starts in the organization's time zone. */
export function startOfDay(day: string, timeZone: string): Date {
  const utc = Date.parse(`${day}T00:00:00Z`);
  const offsetAt = (ms: number) => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
    }).formatToParts(new Date(ms));
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - ms;
  };
  const guess = utc - offsetAt(utc);
  // Once more, for the days on which the clock changes.
  return new Date(utc - offsetAt(guess));
}

/** The last `count` days up to today, oldest first. */
export function lastDays(count: number, timeZone: string): string[] {
  const today = dayOf(Date.now(), timeZone);
  return Array.from({ length: count }, (_, i) => addDaysToDateKey(today, i - count + 1));
}

/**
 * From when and until when to list records. A day wins over a period. Periods start at midnight, like the
 * columns of the chart, so that both show the same records. Only "24 hours" is counted back from now.
 */
export function auditWindow(range: AuditTimeRange, day: string | null, timeZone: string): { from?: string; to?: string } {
  if (day) {
    const end = startOfDay(addDaysToDateKey(day, 1), timeZone).getTime() - 1;
    return { from: startOfDay(day, timeZone).toISOString(), to: new Date(end).toISOString() };
  }
  if (range === 'all') return {};
  if (range === '24h') return { from: new Date(Date.now() - 24 * 3_600_000).toISOString() };
  return { from: startOfDay(lastDays(RANGE_DAYS[range], timeZone)[0], timeZone).toISOString() };
}

/**
 * ISO `[from, to]` bounds combining a clicked chart day, optional custom `From`/`To` dates,
 * and the preset `AuditTimeRange`. A clicked day takes priority over custom dates and preset range.
 */
export function customAuditWindow(
  range: AuditTimeRange,
  day: string | null,
  timeZone: string,
  fromDate: string,
  toDate: string,
): { from?: string; to?: string } {
  if (day) return auditWindow(range, day, timeZone);
  const cleanFrom = /^\d{4}-\d{2}-\d{2}$/.test(fromDate) ? fromDate : '';
  const cleanTo = /^\d{4}-\d{2}-\d{2}$/.test(toDate) ? toDate : '';
  if (cleanFrom || cleanTo) {
    const [startYmd, endYmd] =
      cleanFrom && cleanTo && cleanFrom > cleanTo ? [cleanTo, cleanFrom] : [cleanFrom, cleanTo];
    return {
      from: startYmd ? startOfDay(startYmd, timeZone).toISOString() : undefined,
      to: endYmd
        ? new Date(startOfDay(addDaysToDateKey(endYmd, 1), timeZone).getTime() - 1).toISOString()
        : undefined,
    };
  }
  return auditWindow(range, null, timeZone);
}

/** Query parameters for `/api/v1/analytics/series`, honoring custom `From`/`To` date inputs. */
export function seriesWindowParams(
  range: AuditTimeRange,
  fromDate: string,
  toDate: string,
): { range: UsageTimeRange; from?: string; to?: string } {
  const cleanFrom = /^\d{4}-\d{2}-\d{2}$/.test(fromDate) ? fromDate : '';
  const cleanTo = /^\d{4}-\d{2}-\d{2}$/.test(toDate) ? toDate : '';
  if (cleanFrom || cleanTo) {
    const [startYmd, endYmd] =
      cleanFrom && cleanTo && cleanFrom > cleanTo ? [cleanTo, cleanFrom] : [cleanFrom, cleanTo];
    return {
      range: 'custom',
      from: startYmd || undefined,
      to: endYmd || undefined,
    };
  }
  return { range: SERIES_RANGE[range] };
}

/**
 * Returns true when an alert, anomaly, or top-up request is compatible with a selected BU filter.
 * Records explicitly scoped to another BU or another BU's team are excluded; user-level records
 * stay visible unless excluded by server scope filtering.
 */
export function belongsToSelectedUnit(
  scopeType: string,
  scopeId: string,
  unitId: string,
  tree: HierarchyTreeResponse | null,
): boolean {
  if (!unitId) return true;
  if (scopeType === 'bu' || scopeType === 'bu_monthly') {
    return scopeId === unitId;
  }
  if (scopeType === 'team' || scopeType === 'team_monthly') {
    const units = tree?.organizations?.[0]?.businessUnits ?? [];
    const selectedBu = units.find((u) => u.buId === unitId);
    if (!selectedBu) return true;
    const selectedTeams = new Set(selectedBu.teams.map((t) => t.teamId));
    if (selectedTeams.has(scopeId)) return true;
    const anyKnownTeam = units.some((u) => u.teams.some((t) => t.teamId === scopeId));
    return !anyKnownTeam;
  }
  return true;
}

const inWords = (day: string, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));

/** "Dec 22". */
export const shortDay = (day: string) => inWords(day, { day: 'numeric', month: 'short' });
/** "Tuesday, December 22". */
export const longDay = (day: string) => inWords(day, { weekday: 'long', day: 'numeric', month: 'long' });

/** "10:28" in the organization's time zone. */
export function clockTime(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }).format(new Date(iso));
}

/** A readable name for someone without an account in the console. */
export function nameFromEmail(email: string): string {
  const words = email.split('@')[0].split(/[._+-]+/).filter(Boolean);
  return words.length > 0 ? words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') : email;
}

/** "Jordan Kim (jordan@…)" as the server writes people, split in two. */
export function splitScopeName(scopeName: string): { name: string; email: string | null } {
  const match = /^(.*?)\s*\(([^()]+@[^()]+)\)$/.exec(scopeName.trim());
  return match ? { name: match[1].trim() || match[2].trim(), email: match[2].trim() } : { name: scopeName, email: null };
}

export function buildModelNameMap(models: readonly ModelCatalogEntry[]): Map<string, string> {
  return new Map(models.map((m) => [m.modelId, m.displayName]));
}

export function resolveFriendlyModelName(
  modelId: string | null | undefined,
  modelNames: ReadonlyMap<string, string>,
): string {
  if (!modelId) return 'Unknown model';
  const hit = modelNames.get(modelId);
  if (hit) return hit;
  return modelId
    .replace(/^vertex_ai\//i, '')
    .replace(/^anthropic\//i, '')
    .replace(/^openai\//i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/** The day the spend happened. A daily spike is only found the day after. */
export function anomalyDay(anomaly: FinOpsAnomaly, timeZone: string): string {
  if (anomaly.anomalyType === 'daily_spike') {
    try {
      const parsed = JSON.parse(anomaly.detailJson ?? '{}') as { date?: unknown };
      if (typeof parsed.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date)) return parsed.date;
    } catch {
      // Without a date the moment it was found is the best answer.
    }
  }
  return dayOf(anomaly.detectedAt, timeZone);
}

const ADMIN_ACTION_LABELS: Readonly<Record<string, string>> = {
  'budget.policy_update': 'Budget cap updated',
  'budget.bulk_apply': 'Bulk budget updated',
  'budget.rebalance': 'Budget rebalanced',
  'topup.create': 'Budget top-up requested',
  'topup.decide': 'Budget top-up decided',
  'topup.emergency': 'Budget top-up granted',
  'topup.cancel': 'Budget top-up canceled',
  'topup.revoke': 'Budget top-up revoked',
  'user.create': 'User added',
  'user.update': 'Account updated',
  'user.delete': 'Account removed',
  'user.revoke': 'Access revoked',
  'user.offboard': 'User offboarded',
  'user.suspend': 'User suspended',
  'user.reactivated': 'User access restored',
  'user.idp_offboarded': 'Offboarded by directory sync',
  'user.idp_reactivated': 'Restored by directory sync',
  'user.scim_offboarded': 'Offboarded via SCIM',
  'user.scim_reactivated': 'Restored via SCIM',
  'user.scim_created': 'Provisioned via SCIM',
  'user.scim_secondary_unlinked': 'Secondary identity unlinked via SCIM',
  'user.membership_added': 'Secondary team added',
  'user.membership_removed': 'Secondary team removed',
  'user.bulk_assign': 'Users reassigned',
  'team.create': 'Team created',
  'team.update': 'Team updated',
  'team.delete': 'Team removed',
  'bu.create': 'Business unit created',
  'bu.update': 'Business unit updated',
  'bu.delete': 'Business unit removed',
  'org.update': 'Organization updated',
  'model.create': 'Model added',
  'model.update': 'Model updated',
  'model.delete': 'Model removed',
  'idp.sync': 'Directory sync',
  'idp.config_update': 'SSO settings updated',
  'idp.source_create': 'Identity provider added',
  'idp.source_update': 'Identity provider updated',
  'idp.source_delete': 'Identity provider removed',
  'idp.mapping_create': 'Group mapping added',
  'idp.mapping_update': 'Group mapping updated',
  'idp.mapping_delete': 'Group mapping removed',
  'device.revoke': 'Device revoked',
  'key.revoke': 'Key revoked',
  'ops.settings_update': 'Settings updated',
  'soc.triage_update': 'Finding status updated',
  'soc.retention_enforce': 'Expired findings deleted',
  'access_review.create': 'Access review started',
  'access_review.decide': 'Access review decision',
};

export function formatAdminActionLabel(action: string): string {
  const known = ADMIN_ACTION_LABELS[action];
  if (known) return known;
  const cleaned = action.replace(/[._-]+/g, ' ').trim();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : action;
}

export function formatAdminTargetType(targetType: string): string {
  switch (targetType) {
    case 'budget_policy':
      return 'Budget policy';
    case 'topup_request':
      return 'Budget request';
    case 'idp':
    case 'idp_source':
      return 'Identity provider';
    case 'bu':
      return 'Business unit';
    case 'org':
      return 'Organization';
    default: {
      const cleaned = targetType.replace(/[_-]+/g, ' ').trim();
      return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : targetType;
    }
  }
}

const REDACTION_TOKEN_REGEX =
  /(\[BLOCKED_BY_MODEL_ARMOR:[^\]]+\]|\[(?:PASSPORT|[A-Z][A-Z0-9]*_[A-Z0-9_]+)\]|\[REDACTED\])/g;

export function HighlightedRedactedText({ text }: { text: string }) {
  const parts = text.split(REDACTION_TOKEN_REGEX);
  return (
    <>
      {parts.map((part, idx) => {
        if (part.startsWith('[BLOCKED_BY_MODEL_ARMOR:') && part.endsWith(']')) {
          return (
            <mark
              key={idx}
              className="mx-0.5 rounded border border-status-blocked-border bg-status-blocked-bg px-1 py-0.5 font-code text-caption font-semibold text-status-blocked"
            >
              {part}
            </mark>
          );
        }
        if (
          part === '[REDACTED]' ||
          /^\[(?:PASSPORT|[A-Z][A-Z0-9]*_[A-Z0-9_]+)\]$/.test(part)
        ) {
          return (
            <mark
              key={idx}
              className="mx-0.5 rounded border border-status-alert-border bg-status-alert-bg px-1 py-0.5 font-code text-caption font-semibold text-status-alert"
            >
              {part}
            </mark>
          );
        }
        return <React.Fragment key={idx}>{part}</React.Fragment>;
      })}
    </>
  );
}
