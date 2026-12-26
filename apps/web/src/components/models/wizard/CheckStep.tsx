import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  MessageSquareText,
  Pencil,
  Radio,
  RefreshCw,
  ShieldCheck,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import { useState } from 'react';
import { cn } from '../../../utils/cn';
import { formatDisplayCurrency, formatLatency, formatTokens } from '../../../utils/format';
import { SplitBar } from '../../ui/Bars';
import { Card } from '../../ui/Card';
import { Chip, IconTile } from '../../ui/Chip';
import { Skeleton } from '../../ui/Page';
import { TONE_FILL } from '../../ui/tones';
import {
  EnableModelGardenDialog,
  detectModelGardenEnablementAction,
  parsePublisherAndSlug,
  type EnableModelGardenTarget,
} from '../EnableModelGardenDialog';
import { CheckRow, ROW_LOOK, extractCheckErrorCode, type RichCheck } from './CheckRow';
import { FORMAT_LABEL } from './constants';
import { StepTitle } from './parts';
import type { CheckState } from './useModelCheck';
import type { ModelWizard } from './useModelWizard';

export const STATE_ICON: Record<CheckState, LucideIcon> = {
  running: RefreshCw,
  passed: CheckCircle2,
  failed: XCircle,
  error: XCircle,
  changed: AlertTriangle,
  expired: Clock,
  waiting: Clock,
};

/** Step 4: one real request through the gateway, and everything around it. */
export function CheckStep({ wizard }: { wizard: ModelWizard }) {
  const { form, check, saveAsDraft, sources } = wizard;
  const { state, summary, running, result, counts, passed } = check;
  const [editing, setEditing] = useState(false);
  const [enableTarget, setEnableTarget] = useState<EnableModelGardenTarget | null>(null);
  const parts = (['pass', 'warn', 'fail', 'skipped'] as const).map((status) => ({
    id: status,
    label: ROW_LOOK[status].label,
    value: counts[status],
    color: TONE_FILL[ROW_LOOK[status].tone],
    display: String(counts[status]),
  }));
  const usage = result?.probeUsage;
  const smokeCheck = result?.checks.find((c) => c.id === 'live_inference_smoke_test');
  const streamingOk = Boolean(smokeCheck?.status === 'pass' && /stream/i.test(smokeCheck.detail));
  const genaiCompatOk = Boolean(
    smokeCheck?.status === 'pass' &&
      (result?.detectedWireProtocol === 'genai' || /genai|compat/i.test(smokeCheck.detail)),
  );

  return (
    <div data-testid="model-wizard-panel-4" className="space-y-4">
      <StepTitle
        title="Verify connection"
        info="Sends a test prompt through the gateway and verifies routing, credentials, prompt protection, and budget integration. Models can only be enabled after verification passes."
        action={
          <>
            <button
              type="button"
              aria-expanded={editing}
              onClick={() => setEditing((now) => !now)}
              className="ledger-btn-secondary"
            >
              <Pencil className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              {editing ? 'Hide test message' : 'Test message'}
            </button>
            <button
              type="button"
              data-testid="model-wizard-rerun-checks-btn"
              disabled={running}
              onClick={() => void check.run()}
              className="ledger-btn-secondary"
            >
              <RefreshCw className={cn('size-3.5', running && 'animate-spin')} strokeWidth={1.75} aria-hidden="true" />
              {running ? 'Running…' : 'Run again'}
            </button>
          </>
        }
      />

      {editing ? (
        <div className="anim-rise rounded-2xl border border-line bg-card p-4">
          <label htmlFor="wiz-probe-prompt" className="ledger-label">
            Message sent to the model
          </label>
          <textarea
            id="wiz-probe-prompt"
            rows={2}
            value={check.probePrompt}
            onChange={(e) => check.setProbePrompt(e.target.value)}
            className="ledger-input"
          />
        </div>
      ) : null}

      <Card flush label="Checks">
        <div
          data-testid={running ? 'model-wizard-preflight-loading' : 'model-wizard-preflight-header'}
          role={state === 'error' ? 'alert' : 'status'}
          aria-busy={running}
          className="px-[18px] py-4"
        >
          <div className="flex flex-wrap items-center gap-x-3.5 gap-y-3">
            <IconTile
              icon={STATE_ICON[state]}
              tone={summary.tone}
              size="lg"
              className={running ? '[&>svg]:animate-spin' : undefined}
            />
            <div className="min-w-0 flex-[1_1_180px]">
              <p className="text-lead font-semibold text-secondary-ink">
                {running ? `Testing ${form.displayName.trim() || form.modelId.trim()}…` : summary.title}
              </p>
              <p className="text-small break-words text-mid">
                {state === 'error'
                  ? check.error
                  : state === 'passed'
                    ? 'Proceed to the next step to configure access.'
                    : summary.detail}
              </p>
            </div>
            {result && !running ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <Chip>{formatLatency(result.totalLatencyMs)} in total</Chip>
                {streamingOk ? (
                  <Chip tone="good" icon={Radio}>
                    Streaming verified
                  </Chip>
                ) : null}
                {genaiCompatOk ? (
                  <Chip tone="blue">
                    {FORMAT_LABEL[result.detectedWireProtocol] ?? result.detectedWireProtocol} ready
                  </Chip>
                ) : null}
                {passed && result.verificationExpiresAt ? (
                  <span data-testid="model-wizard-token-countdown">
                    <Chip tone="good" icon={Clock} className="font-mono-tabular">
                      Valid for {check.remaining}
                    </Chip>
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
          {result && !running ? <SplitBar label="Checks" parts={parts} height={8} className="mt-4" /> : null}
        </div>

        {running && !result ? (
          <div aria-hidden="true" className="space-y-4 border-t border-line px-[18px] py-4">
            {[0, 1, 2, 3, 4].map((i) => (
              <Skeleton key={i} className="h-7 rounded-lg" />
            ))}
          </div>
        ) : null}
        {result && result.checks.length > 0 ? (
          <ul
            data-testid="model-wizard-preflight-checks"
            className={cn('divide-y divide-line border-t border-line transition-opacity', running && 'opacity-50')}
          >
            {result.checks.map((row) => {
              const detected =
                form.sourceChoice === 'vertex_model_garden_maas' &&
                (row.status === 'fail' || row.status === 'warn')
                  ? detectModelGardenEnablementAction({
                      errorCode: extractCheckErrorCode(row as RichCheck),
                      detail: row.detail,
                      remediation: row.remediation,
                      publisher: form.publisherId,
                      provider: form.provider,
                    })
                  : null;
              const parsed = detected
                ? parsePublisherAndSlug({
                    publisher: form.publisherId,
                    provider: form.provider,
                    upstreamModelId: form.upstreamModelId,
                    modelId: form.modelId,
                  })
                : null;
              return (
                <CheckRow
                  key={row.id}
                  check={row}
                  action={
                    detected && parsed ? (
                      <button
                        type="button"
                        data-testid="btn-wizard-enable-model-garden"
                        onClick={() =>
                          setEnableTarget({
                            publisher: parsed.publisher,
                            modelSlug: parsed.modelSlug,
                            displayName: form.displayName.trim() || form.modelId.trim(),
                            provider: form.provider,
                            location: form.vertexLocation.trim() || 'global',
                            projectId:
                              form.vertexProject.trim() ||
                              sources.readiness?.defaultGcpProjectId ||
                              null,
                            partnerServiceName: detected.partnerServiceName,
                            requiresDataSharingProvider: detected.provider,
                            requiredActionCode: detected.code,
                            requiredActionMessage: row.remediation ?? row.detail,
                          })
                        }
                        className="ledger-btn-primary ledger-btn-sm"
                      >
                        <ShieldCheck className="size-3.5" aria-hidden="true" />
                        {detected.buttonLabel}
                      </button>
                    ) : undefined
                  }
                />
              );
            })}
          </ul>
        ) : null}
      </Card>

      {result && (result.probeResponseText || usage) ? (
        <Card
          icon={MessageSquareText}
          title="Model response"
          testId="model-wizard-probe-preview"
          className={cn('transition-opacity [--i:1]', running && 'opacity-50')}
          finding={
            usage
              ? `${formatTokens(usage.inputTokens)} tokens in, ${formatTokens(usage.outputTokens)} out, **${formatDisplayCurrency(usage.estimatedUsd, { decimals: 6 })}**`
              : null
          }
          action={<Chip>{FORMAT_LABEL[result.detectedWireProtocol] ?? result.detectedWireProtocol} format</Chip>}
        >
          {result.probeResponseText ? (
            <pre className="max-h-32 overflow-y-auto rounded-xl bg-paper p-3 font-mono-tabular text-small break-words whitespace-pre-wrap text-ink">
              {result.probeResponseText}
            </pre>
          ) : null}
        </Card>
      ) : null}

      {!passed ? (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-2xl border border-dashed border-line-strong px-4 py-3 text-small">
          <span className="text-mid">This model cannot be enabled for users until checks pass.</span>
          <button
            type="button"
            data-testid="model-wizard-save-draft-link"
            disabled={running}
            onClick={saveAsDraft}
            className="ledger-btn-secondary"
          >
            Save as a draft instead
          </button>
        </div>
      ) : null}

      <EnableModelGardenDialog
        open={enableTarget !== null}
        target={enableTarget}
        onClose={() => setEnableTarget(null)}
        afterEnabledActionLabel="Re-test now"
        onAfterEnabledAction={async () => {
          setEnableTarget(null);
          await check.run();
        }}
      />
    </div>
  );
}
