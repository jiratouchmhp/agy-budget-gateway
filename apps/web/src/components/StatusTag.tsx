import type {
  BudgetDecision,
  BudgetStatus,
  ModelArmorVerdict,
  ReconciliationStatus,
  TopUpStatus,
  UserStatus,
} from '@agy/shared';

export type TagTone = 'healthy' | 'alert' | 'downgraded' | 'blocked' | 'neutral' | 'cobalt';

const TONE_CLASSES: Record<TagTone, string> = {
  healthy: 'bg-positive-soft text-positive border-status-healthy-border',
  alert: 'bg-status-alert-bg text-status-alert border-status-alert-border',
  downgraded: 'bg-status-downgraded-bg text-status-downgraded border-status-downgraded-border',
  blocked: 'bg-status-blocked-bg text-status-blocked border-status-blocked-border',
  neutral: 'bg-well text-mid border-line',
  cobalt: 'bg-blue-1 text-blue-5 border-blue-2',
};

interface StatusTagProps {
  label: string;
  tone: TagTone;
  mono?: boolean;
  className?: string;
}

export function StatusTag({ label, tone, mono = false, className = '' }: StatusTagProps) {
  return (
    <span
      className={`inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-caption font-medium leading-4 ${
        mono ? 'font-mono-tabular' : ''
      } ${TONE_CLASSES[tone]} ${className}`}
    >
      {label}
    </span>
  );
}

export function BudgetStatusTag({ status }: { status: BudgetStatus }) {
  switch (status) {
    case 'healthy':
      return <StatusTag label="On track" tone="healthy" />;
    case 'alert':
      return <StatusTag label="Near cap" tone="alert" />;
    case 'downgraded':
      return <StatusTag label="Cheaper model" tone="downgraded" />;
    case 'blocked':
      return <StatusTag label="Stopped at cap" tone="blocked" />;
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
    return <StatusTag label="Not allowed" tone="alert" />;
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
    return <StatusTag label="Stopped at cap" tone="blocked" />;
  }

  if (typeof httpStatus === 'number' && httpStatus >= 500) {
    return <StatusTag label={`Provider error (${httpStatus})`} tone="blocked" mono />;
  }

  switch (decision) {
    case 'ALLOW':
      return <StatusTag label="Allowed" tone="healthy" />;
    case 'DOWNGRADE':
      return <StatusTag label="Cheaper model" tone="downgraded" />;
    case 'BLOCK':
      return <StatusTag label="Stopped at cap" tone="blocked" />;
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
      return <StatusTag label="Waiting" tone="alert" />;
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
      return <StatusTag label="Matched" tone="healthy" />;
    case 'PENDING_BILLING_EXPORT':
      return <StatusTag label="Waiting for billing export" tone="neutral" />;
    case 'RATE_DRIFT_REVIEW':
      return <StatusTag label="Rate difference" tone="alert" />;
    case 'MISSING_BILLING_DATA':
      return <StatusTag label="Missing billing data" tone="blocked" />;
    case 'QUERY_FAILED':
      return <StatusTag label="Could not check" tone="blocked" />;
    case 'NOT_CONFIGURED':
      return <StatusTag label="Billing export not set up" tone="neutral" />;
  }
}
