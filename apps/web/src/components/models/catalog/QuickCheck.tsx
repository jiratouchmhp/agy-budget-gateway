import { useEffect, useMemo, useRef, useState } from 'react';
import type { ModelCatalogEntry, ModelLiveTestResponse } from '@agy/shared';
import { Play, ShieldCheck } from 'lucide-react';
import { testModelLive } from '../../../api/client';
import { useSession } from '../../../session';
import { formatDisplayCurrency, formatLatency, formatTokens } from '../../../utils/format';
import { BudgetDecisionTag, ModelArmorVerdictTag } from '../../StatusTag';
import { useToast } from '../../ToastProvider';
import {
  EnableModelGardenDialog,
  detectModelGardenEnablementAction,
  extractModelGardenTargetFromModel,
  type EnableModelGardenTarget,
} from '../EnableModelGardenDialog';
import { DEFAULT_TEST_PROMPT } from './modelText';

type RichLiveTestResponse = ModelLiveTestResponse & {
  errorCode?: string | null;
  remediation?: string | null;
};

/** One short request to a model, right in its drawer. It starts as soon as it opens. */
export function QuickCheck({
  model,
  onClose,
  onRunning,
  onChecked,
}: {
  model: ModelCatalogEntry;
  onClose: () => void;
  onRunning: (running: boolean) => void;
  onChecked?: () => void | Promise<void>;
}) {
  const { pushToast } = useToast();
  const { capabilities } = useSession();
  const [prompt, setPrompt] = useState(DEFAULT_TEST_PROMPT);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<RichLiveTestResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [enableTarget, setEnableTarget] = useState<EnableModelGardenTarget | null>(null);

  async function run() {
    setRunning(true);
    onRunning(true);
    setError(null);
    try {
      const res = (await testModelLive(model.modelId, {
        prompt: prompt.trim() || DEFAULT_TEST_PROMPT,
        maxOutputTokens: 1024,
      })) as RichLiveTestResponse;
      setResult(res);
      if (!res.ok) {
        pushToast({
          variant: 'warning',
          title: `Model returned error (${res.httpStatus})`,
          description: res.error ?? 'The request could not be completed.',
        });
      }
      await onChecked?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not run quick check.');
      await onChecked?.();
    } finally {
      setRunning(false);
      onRunning(false);
    }
  }
  const started = useRef(false);
  const runRef = useRef(run);
  runRef.current = run;
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void runRef.current();
  }, []);

  const remediation = result && !result.ok ? (result.remediation ?? model.lastLiveTestRemediation ?? null) : null;

  const enablementFix = useMemo(() => {
    const failedDetail = error ?? (result && !result.ok ? (result.error ?? result.responseText) : null);
    const failedRemediation = error ? model.lastLiveTestRemediation : remediation;
    if (!failedDetail && !failedRemediation) return null;
    const action = detectModelGardenEnablementAction({
      errorCode: result?.errorCode,
      detail: failedDetail,
      remediation: failedRemediation,
      publisher: model.publisherId,
      provider: model.provider,
    });
    if (!action) return null;
    const target = extractModelGardenTargetFromModel(model, action, capabilities.gcpProjectId);
    if (!target) return null;
    return {
      action,
      target: {
        ...target,
        requiredActionMessage: failedRemediation ?? failedDetail,
      },
    };
  }, [error, result, remediation, model, capabilities.gcpProjectId]);

  return (
    <section className="anim-fade space-y-3 rounded-2xl border border-line bg-paper p-4 text-small">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-body font-semibold text-ink">Quick check</h3>
        <button type="button" aria-label="Hide quick check" onClick={onClose} className="rounded px-1 text-muted hover:text-ink">
          Hide
        </button>
      </div>
      <div className="flex gap-2">
        <input type="text" aria-label="Quick check prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} className="ledger-input" />
        <button type="button" data-testid="btn-rerun-model-test" disabled={running} onClick={() => void run()} className="ledger-btn-secondary shrink-0">
          <Play className="size-3.5" aria-hidden="true" />
          {running ? 'Running…' : 'Run'}
        </button>
      </div>
      {error ? (
        <div role="alert" className="space-y-2 rounded-xl bg-bad-soft px-3 py-2 text-bad">
          <p>{error}</p>
          {model.lastLiveTestRemediation ? (
            <p className="text-caption text-ink">
              <span className="font-semibold">Recommended action: </span>
              {model.lastLiveTestRemediation}
            </p>
          ) : null}
          {enablementFix ? (
            <button
              type="button"
              data-testid="btn-quickcheck-enable-model-garden"
              onClick={() => setEnableTarget(enablementFix.target)}
              className="ledger-btn-primary ledger-btn-sm"
            >
              <ShieldCheck className="size-3.5" aria-hidden="true" />
              {enablementFix.action.buttonLabel}
            </button>
          ) : null}
        </div>
      ) : result ? (
        <div data-testid="model-test-result" className="anim-fade space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <BudgetDecisionTag decision={result.budgetAction} httpStatus={result.httpStatus} />
            <ModelArmorVerdictTag verdict={result.modelArmorVerdict} />
            <span className="font-mono-tabular text-caption text-mid">
              {formatLatency(result.latencyMs)}, {formatDisplayCurrency(result.usage.estimatedUsd, { decimals: 4 })},{' '}
              {formatTokens(result.usage.inputTokens)} in, {formatTokens(result.usage.outputTokens)} out
            </span>
          </div>
          <div
            data-testid="model-test-response-text"
            className="max-h-40 overflow-y-auto rounded-xl border border-line bg-card p-3 text-body whitespace-pre-wrap text-ink"
          >
            {result.ok ? result.responseText || 'Empty response' : result.error || result.responseText || 'Request failed'}
          </div>
          {remediation || enablementFix ? (
            <div className="space-y-2 rounded-xl bg-bad-soft px-3 py-2 text-small text-ink">
              {remediation ? (
                <p>
                  <span className="font-semibold">Recommended action: </span>
                  {remediation}
                </p>
              ) : null}
              {enablementFix ? (
                <button
                  type="button"
                  data-testid="btn-quickcheck-enable-model-garden"
                  onClick={() => setEnableTarget(enablementFix.target)}
                  className="ledger-btn-primary ledger-btn-sm"
                >
                  <ShieldCheck className="size-3.5" aria-hidden="true" />
                  {enablementFix.action.buttonLabel}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <EnableModelGardenDialog
        open={enableTarget !== null}
        target={enableTarget}
        onClose={() => setEnableTarget(null)}
        afterEnabledActionLabel="Re-test now"
        onAfterEnabledAction={async () => {
          setEnableTarget(null);
          await run();
        }}
      />
    </section>
  );
}
