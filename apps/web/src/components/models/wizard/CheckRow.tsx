import type { ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, MinusCircle, XCircle, type LucideIcon } from 'lucide-react';
import type { ModelCandidateTestCheck } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { formatLatency } from '../../../utils/format';
import { InfoButton } from '../../ui/Card';
import { Chip, IconTile } from '../../ui/Chip';
import type { Tone } from '../../ui/tones';
import { CHECK_LABEL } from './constants';

export const ROW_LOOK: Record<ModelCandidateTestCheck['status'], { icon: LucideIcon; tone: Tone; label: string }> = {
  pass: { icon: CheckCircle2, tone: 'good', label: 'Passed' },
  warn: { icon: AlertTriangle, tone: 'warn', label: 'Warning' },
  fail: { icon: XCircle, tone: 'bad', label: 'Failed' },
  skipped: { icon: MinusCircle, tone: 'plain', label: 'Skipped' },
};

export type RichCheck = ModelCandidateTestCheck & {
  errorCode?: string | null;
};

export function extractCheckErrorCode(check: RichCheck): string | null {
  if (typeof check.errorCode === 'string' && check.errorCode.trim()) return check.errorCode.trim();
  const match = /\b([A-Z][A-Z0-9_]{3,40})\b/.exec(check.detail);
  if (
    match &&
    /^(VERTEX_|SECRET_|AUTH_|ENDPOINT_|AZURE_|BEDROCK_|MODEL_|TIMEOUT|SSRF_|GATEWAY_|RATE_LIMIT|QUOTA_|PERMISSION_)/.test(
      match[1],
    )
  ) {
    return match[1];
  }
  return null;
}

/** One check of a model: its result, how long it took, error code, and remediation when it did not pass. */
export function CheckRow({ check, action }: { check: RichCheck; action?: ReactNode }) {
  const look = ROW_LOOK[check.status];
  const label = CHECK_LABEL[check.id] ?? check.label;
  const quiet = check.status === 'pass';
  const errorCode = check.status === 'fail' || check.status === 'warn' ? extractCheckErrorCode(check) : null;

  return (
    <li className="flex items-start gap-3 px-[18px] py-3">
      <IconTile icon={look.icon} tone={look.tone} size="sm" />
      <div className="min-w-0 flex-1">
        <div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-small font-semibold text-ink">{label}</span>
          {errorCode ? (
            <span className="rounded-md border border-status-blocked-border bg-bad-soft px-1.5 py-0.5 font-mono-tabular text-caption font-medium text-bad">
              {errorCode}
            </span>
          ) : null}
          {quiet ? <InfoButton label={`About: ${label}`} text={<span className="break-words">{check.detail}</span>} /> : null}
          <span className="ml-auto flex items-center gap-2">
            {typeof check.latencyMs === 'number' ? (
              <span className="font-mono-tabular text-caption text-muted">{formatLatency(check.latencyMs)}</span>
            ) : null}
            <span className="hidden text-caption text-muted sm:inline">
              {check.severity === 'critical' ? 'Required' : 'Advisory'}
            </span>
            <Chip tone={look.tone}>{look.label}</Chip>
          </span>
        </div>
        {quiet ? null : <p className="mt-0.5 text-small break-words text-mid">{check.detail}</p>}
        {check.remediation || action ? (
          <div
            className={cn(
              'mt-2 space-y-2 rounded-lg px-3 py-2 text-small break-words text-ink',
              check.status === 'fail' ? 'bg-bad-soft' : 'bg-warn-soft',
            )}
          >
            {check.remediation ? (
              <p>
                <span className="font-semibold">Recommended action: </span>
                {check.remediation}
              </p>
            ) : null}
            {action ? <div className="flex flex-wrap items-center gap-2">{action}</div> : null}
          </div>
        ) : null}
      </div>
    </li>
  );
}
