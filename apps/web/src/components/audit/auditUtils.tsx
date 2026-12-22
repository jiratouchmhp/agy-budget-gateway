import React from 'react';
import type { FinOpsAnomaly, ModelCatalogEntry } from '@agy/shared';
import { formatDateTime, formatShortDate } from '../../utils/format';

export type AuditTimeRange = '24h' | '7d' | '30d' | 'all';

export const AUDIT_TIME_RANGES: ReadonlyArray<{
  id: AuditTimeRange;
  label: string;
  hours: number | null;
}> = [
  { id: '24h', label: '24 hours', hours: 24 },
  { id: '7d', label: '7 days', hours: 24 * 7 },
  { id: '30d', label: '30 days', hours: 24 * 30 },
  { id: 'all', label: 'All time', hours: null },
];

export function parseAuditTimeRange(
  raw: string | undefined,
  fallback: AuditTimeRange = '7d',
): AuditTimeRange {
  if (raw === '24h' || raw === '7d' || raw === '30d' || raw === 'all') return raw;
  return fallback;
}

export function computeAuditFromIso(range: AuditTimeRange): string | undefined {
  const entry = AUDIT_TIME_RANGES.find((r) => r.id === range);
  if (!entry || entry.hours === null) return undefined;
  return new Date(Date.now() - entry.hours * 3_600_000).toISOString();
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

export function describeAnomalySpendTime(anomaly: FinOpsAnomaly): string {
  if (anomaly.anomalyType === 'daily_spike') {
    try {
      const parsed = JSON.parse(anomaly.detailJson ?? '{}') as { date?: unknown };
      if (typeof parsed.date === 'string') return formatShortDate(parsed.date);
    } catch {
      // Fallback to detection timestamp below
    }
  }
  return formatDateTime(anomaly.detectedAt);
}

const ADMIN_ACTION_LABELS: Readonly<Record<string, string>> = {
  'budget.policy_update': 'Budget cap updated',
  'budget.bulk_apply': 'Bulk budget updated',
  'budget.rebalance': 'Budget rebalanced',
  'topup.create': 'Budget request created',
  'topup.decide': 'Budget request decided',
  'topup.emergency': 'Emergency budget granted',
  'topup.cancel': 'Budget request canceled',
  'topup.revoke': 'Budget grant revoked',
  'user.create': 'Person added',
  'user.update': 'Account updated',
  'user.delete': 'Account removed',
  'user.revoke': 'Access revoked',
  'user.bulk_assign': 'People reassigned',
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
  'idp.config_update': 'Sign-in settings updated',
  'idp.source_create': 'Sign-in source added',
  'idp.source_update': 'Sign-in source updated',
  'idp.source_delete': 'Sign-in source removed',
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
      return 'Sign-in source';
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
