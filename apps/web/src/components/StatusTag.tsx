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
      className={`inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-[11.5px] font-medium leading-4 ${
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
      return <StatusTag label="Healthy" tone="healthy" />;
    case 'alert':
      return <StatusTag label="Alert (70–85%)" tone="alert" />;
    case 'downgraded':
      return <StatusTag label="Downgraded (90%)" tone="downgraded" />;
    case 'blocked':
      return <StatusTag label="Blocked (100%)" tone="blocked" />;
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
    return <StatusTag label="Fail-closed 503" tone="blocked" mono />;
  }

  if (
    httpStatus === 400 ||
    code.includes('MODEL_ARMOR') ||
    code.includes('PROMPT_BLOCKED') ||
    code.includes('CONTENT_BLOCKED')
  ) {
    return <StatusTag label="Model Armor 400" tone="blocked" mono />;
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
    return <StatusTag label="Policy 403" tone="alert" mono />;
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
      return <StatusTag label="Upstream 429" tone="alert" mono />;
    }
    return <StatusTag label="Budget 429" tone="blocked" mono />;
  }

  if (typeof httpStatus === 'number' && httpStatus >= 500) {
    return <StatusTag label={`Upstream ${httpStatus}`} tone="blocked" mono />;
  }

  switch (decision) {
    case 'ALLOW':
      return <StatusTag label="ALLOW" tone="healthy" mono />;
    case 'DOWNGRADE':
      return <StatusTag label="DOWNGRADE" tone="downgraded" mono />;
    case 'BLOCK':
      return <StatusTag label="Budget 429" tone="blocked" mono />;
  }
}

export function ModelArmorVerdictTag({ verdict }: { verdict: ModelArmorVerdict }) {
  switch (verdict) {
    case 'PASS':
      return <StatusTag label="PASS" tone="healthy" mono />;
    case 'MASKED':
      return <StatusTag label="SDP MASKED" tone="alert" mono />;
    case 'BLOCKED':
      return <StatusTag label="BLOCKED" tone="blocked" mono />;
  }
}

export function TopUpStatusTag({ status }: { status: TopUpStatus }) {
  switch (status) {
    case 'pending':
      return <StatusTag label="Pending" tone="alert" />;
    case 'approved':
      return <StatusTag label="Approved" tone="healthy" />;
    case 'rejected':
      return <StatusTag label="Rejected" tone="blocked" />;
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
      return <StatusTag label="Pending Export" tone="neutral" />;
    case 'RATE_DRIFT_REVIEW':
      return <StatusTag label="Rate Drift Review" tone="alert" />;
    case 'MISSING_BILLING_DATA':
      return <StatusTag label="Missing Data" tone="blocked" />;
    case 'QUERY_FAILED':
      return <StatusTag label="Query Failed" tone="blocked" />;
    case 'NOT_CONFIGURED':
      return <StatusTag label="Export Not Configured" tone="neutral" />;
  }
}
