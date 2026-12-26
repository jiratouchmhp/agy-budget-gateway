import type {
  BudgetDecision,
  BudgetStatus,
  ModelArmorVerdict,
  ReconciliationStatus,
  TopUpStatus,
  UserStatus,
} from '@agy/shared';
import type { LucideIcon } from 'lucide-react';
import { cn } from '../utils/cn';
import { TONE_SOFT } from './ui/tones';

export type TagTone = 'healthy' | 'alert' | 'downgraded' | 'blocked' | 'neutral' | 'cobalt';

const TONE_CLASSES: Record<TagTone, string> = {
  healthy: TONE_SOFT.good,
  alert: TONE_SOFT.warn,
  downgraded: TONE_SOFT.hot,
  blocked: TONE_SOFT.bad,
  neutral: TONE_SOFT.plain,
  cobalt: TONE_SOFT.blue,
};

interface StatusTagProps {
  label: string;
  tone: TagTone;
  mono?: boolean;
  icon?: LucideIcon;
  title?: string;
  className?: string;
}

export function StatusTag({ label, tone, mono = false, icon: Icon, title, className }: StatusTagProps) {
  return (
    <span
      title={title}
      className={cn(
        'inline-flex min-h-[22px] items-center gap-1 rounded-full px-2 py-[3px] text-caption font-semibold whitespace-nowrap',
        mono && 'font-mono-tabular',
        TONE_CLASSES[tone],
        className,
      )}
    >
      {Icon ? <Icon className="size-3 shrink-0" strokeWidth={2} aria-hidden="true" /> : null}
      {label}
    </span>
  );
}

export function BudgetStatusTag({ status }: { status: BudgetStatus }) {
  switch (status) {
    case 'healthy':
      return <StatusTag label="On track" tone="healthy" />;
    case 'alert':
      return <StatusTag label="Near limit" tone="alert" />;
    case 'downgraded':
      return <StatusTag label="Downgraded" tone="downgraded" />;
    case 'blocked':
      return <StatusTag label="Limit reached" tone="blocked" />;
  }
}

export interface BudgetDecisionTagProps {
  decision: BudgetDecision;
  httpStatus?: number | null;
  errorCode?: string | null;
}

export function BudgetDecisionTag({
  decision,
  httpStatus,
  errorCode,
}: BudgetDecisionTagProps) {
  const code = (errorCode ?? '').toUpperCase();

  if (
    httpStatus === 503 ||
    code.includes('FAIL_CLOSED') ||
    code.includes('REDIS_UNAVAILABLE') ||
    code.includes('BUDGET_SERVICE_UNAVAILABLE')
  ) {
    return <StatusTag label="Service unavailable" tone="blocked" />;
  }

  if (
    httpStatus === 400 ||
    code.includes('MODEL_ARMOR') ||
    code.includes('PROMPT_BLOCKED') ||
    code.includes('CONTENT_BLOCKED')
  ) {
    return <StatusTag label="Blocked by Model Armor" tone="blocked" />;
  }

  if (
    httpStatus === 403 ||
    code.includes('POLICY') ||
    code.includes('MODEL_NOT_ALLOWED') ||
    code.includes('FORBIDDEN') ||
    code.includes('CLIENT_ONLY') ||
    code.includes('SUSPENDED') ||
    code.includes('OFFBOARDED')
  ) {
    return <StatusTag label="Denied by policy" tone="alert" />;
  }

  if (httpStatus === 429) {
    const isUpstreamRateLimit =
      code.includes('UPSTREAM') ||
      code.includes('VERTEX') ||
      code.includes('RATE_LIMIT') ||
      code.includes('RESOURCE_EXHAUSTED') ||
      (code.includes('QUOTA') && !code.includes('BUDGET')) ||
      (decision !== 'BLOCK' && !code.includes('BUDGET'));
    if (isUpstreamRateLimit) {
      return <StatusTag label="Provider rate limit" tone="alert" />;
    }
    return <StatusTag label="Blocked (limit)" tone="blocked" />;
  }

  if (typeof httpStatus === 'number' && httpStatus >= 500) {
    return <StatusTag label="Provider error" title={`Status ${httpStatus}`} tone="blocked" />;
  }

  switch (decision) {
    case 'ALLOW':
      return <StatusTag label="Allowed" tone="healthy" />;
    case 'DOWNGRADE':
      return <StatusTag label="Downgraded" tone="downgraded" />;
    case 'BLOCK':
      return <StatusTag label="Blocked (limit)" tone="blocked" />;
  }
}

export function ModelArmorVerdictTag({ verdict }: { verdict: ModelArmorVerdict }) {
  switch (verdict) {
    case 'PASS':
      return <StatusTag label="Passed" tone="healthy" />;
    case 'MASKED':
      return <StatusTag label="Masked" tone="alert" />;
    case 'BLOCKED':
      return <StatusTag label="Blocked" tone="blocked" />;
  }
}

export function TopUpStatusTag({ status }: { status: TopUpStatus }) {
  switch (status) {
    case 'pending':
      return <StatusTag label="Pending" tone="alert" />;
    case 'approved':
      return <StatusTag label="Approved" tone="healthy" />;
    case 'rejected':
      return <StatusTag label="Declined" tone="blocked" />;
    case 'expired':
      return <StatusTag label="Expired" tone="neutral" />;
  }
}

export function UserStatusTag({ status }: { status: UserStatus }) {
  switch (status) {
    case 'active':
      return <StatusTag label="Active" tone="healthy" />;
    case 'suspended':
      return <StatusTag label="Suspended" tone="alert" />;
    case 'offboarded':
      return <StatusTag label="Offboarded" tone="blocked" />;
  }
}

export function ReconciliationStatusTag({ status }: { status: ReconciliationStatus }) {
  switch (status) {
    case 'RECONCILED':
      return <StatusTag label="Reconciled" tone="healthy" />;
    case 'PENDING_BILLING_EXPORT':
      return <StatusTag label="Export pending" tone="neutral" />;
    case 'RATE_DRIFT_REVIEW':
      return <StatusTag label="Rate variance" tone="alert" />;
    case 'MISSING_BILLING_DATA':
      return <StatusTag label="Missing export" tone="blocked" />;
    case 'QUERY_FAILED':
      return <StatusTag label="Check failed" tone="blocked" />;
    case 'NOT_CONFIGURED':
      return <StatusTag label="Not configured" tone="neutral" />;
  }
}
