import { useState } from 'react';
import { ChevronDown, Play, RefreshCw, Send } from 'lucide-react';
import { cn } from '../../../utils/cn';
import { formatModelRate, formatProviderLabel, formatTokens } from '../../../utils/format';
import { AsyncScopePicker } from '../../AsyncScopePicker';
import { Card } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import { VendorMark } from '../../ui/Face';
import { linkClass } from '../../ui/Page';
import { TEST_PRESETS } from './presets';
import { modelDisplayName, type ModelTestState, type TestPerson } from './useModelTest';

const TOKENS = [
  { id: 'input', label: 'Input tokens', min: 100, step: 1000 },
  { id: 'cached', label: 'Cached tokens', min: 0, step: 1000 },
  { id: 'output', label: 'Output tokens', min: 50, step: 500 },
  { id: 'thinking', label: 'Reasoning tokens', min: 0, step: 500 },
] as const;

const compactTokenCount = (n: number) => formatTokens(n).replace(/\.0([KMB])$/, '$1');

/** Who asks, which model, and the prompt. */
export function RequestCard({
  test,
  person,
  isAuditor = false,
}: {
  test: ModelTestState;
  person: TestPerson;
  isAuditor?: boolean;
}) {
  const { isLiveGateway, model, models, running, burstStep, tokens } = test;
  const [showTokens, setShowTokens] = useState(false);
  const cheaper = model?.downgradeTargetModelId ? modelDisplayName(models, model.downgradeTargetModelId) : null;

  return (
    <Card
      span={5}
      wide
      icon={Send}
      title="Policy simulator"
      info={
        isLiveGateway
          ? 'The live gateway is connected. Simulated requests evaluate prompt protection, budget thresholds, and model routing against live policies.'
          : 'No live gateway connected. Evaluates prompt protection, budget thresholds, and model routing locally without calling an upstream provider.'
      }
      action={
        <span data-testid="model-test-mode-notice">
          <Chip tone={isLiveGateway ? 'good' : 'plain'}>{isLiveGateway ? 'Live gateway' : 'Local'}</Chip>
        </span>
      }
      testId="model-test-request"
    >
      <div className="space-y-4">
        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label htmlFor="scope-picker-trigger" className="text-small font-medium text-mid">
              Simulate as user
            </label>
            {test.isSelf ? (
              <span className="text-caption text-muted">You</span>
            ) : test.canReturnToSelf ? (
              <button type="button" id="sim-run-as-me-btn" data-testid="sim-run-as-me-btn" onClick={test.testAsMyself} className={cn(linkClass, 'text-small')}>
                Test as myself
              </button>
            ) : null}
          </div>
          <AsyncScopePicker
            tree={test.tree!}
            value={{ scopeType: 'user', scopeId: person.user.userId, label: person.user.displayName }}
            allowedScopeTypes={['user']}
            onChange={(next) => next.user && test.selectPerson(next.user)}
          />
          <p className="mt-1 text-caption text-muted">
            {person.team.name}, {person.bu.name}
          </p>
          {isAuditor ? (
            <p className="mt-1.5 text-caption text-muted">
              Security auditor mode: test data masking and prompt screening rules. Budget overrides remain disabled.
            </p>
          ) : null}
          {test.isOther ? (
            <div role="alert" data-testid="simulator-impersonation-notice" className="anim-fade mt-2.5 rounded-xl bg-warn-soft px-3 py-2 text-small text-warn">
              Counts toward the budgets of <b className="font-semibold">{person.user.displayName}</b> and is recorded in Admin changes.
            </div>
          ) : null}
        </div>

        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label htmlFor="sim-model-select" className="ledger-label mb-0">
              Model
            </label>
            {model?.lifecycleStatus === 'pilot' ? (
              <Chip tone="blue">Pilot</Chip>
            ) : model?.lifecycleStatus === 'deprecated' ? (
              <Chip tone="warn">Deprecated</Chip>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            {model ? <VendorMark provider={model.provider} size={36} /> : null}
            <select id="sim-model-select" data-testid="sim-model-select" value={test.selectedModelId} onChange={(e) => test.selectModel(e.target.value)} className="ledger-input">
              {models.map((m) => {
                const badge =
                  m.lifecycleStatus === 'pilot'
                    ? ' (Pilot)'
                    : m.lifecycleStatus === 'deprecated'
                      ? ' (Deprecated)'
                      : '';
                return (
                  <option key={m.modelId} value={m.modelId}>
                    {m.displayName}, {formatProviderLabel(m.provider)}
                    {badge}
                  </option>
                );
              })}
            </select>
          </div>
          {model ? (
            <p className="mt-1.5 flex flex-wrap justify-between gap-x-3 text-caption text-muted">
              <span className="font-mono-tabular">
                {formatModelRate(model.inputUsdPer1m)} in, {formatModelRate(model.outputUsdPer1m)} out per 1M
              </span>
              <span>{cheaper ? `Budget downgrade: ${cheaper}` : 'No downgrade configured'}</span>
            </p>
          ) : null}
        </div>

        <div>
          <label htmlFor="sim-prompt-textarea" className="ledger-label">
            Prompt
          </label>
          <textarea
            id="sim-prompt-textarea"
            data-testid="sim-prompt-textarea"
            rows={4}
            value={test.prompt}
            onChange={(e) => test.setPrompt(e.target.value)}
            className="ledger-input resize-y leading-relaxed"
          />
          <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Sample prompts">
            {TEST_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                id={`sim-preset-${preset.id}`}
                data-testid={`sim-preset-${preset.id}`}
                aria-pressed={test.prompt === preset.prompt}
                onClick={() => test.applyPreset(preset)}
                className={cn(
                  'min-h-10 rounded-full border px-2.5 text-caption font-medium whitespace-nowrap transition-colors sm:min-h-7',
                  test.prompt === preset.prompt ? 'border-plot bg-accent-subtle text-plot' : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
                )}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>

        {!isLiveGateway ? (
          <div className="rounded-xl bg-paper px-3 py-2.5">
            <button
              type="button"
              id="sim-toggle-tokens"
              aria-expanded={showTokens}
              title="Simulated token counts"
              onClick={() => setShowTokens((v) => !v)}
              className="flex min-h-7 w-full items-center justify-between gap-2 text-left text-small text-mid hover:text-ink"
            >
              <span className="min-w-0 truncate whitespace-nowrap">
                Tokens:{' '}
                <span className="font-mono-tabular font-medium text-ink">
                  {compactTokenCount(tokens.input)} in · {compactTokenCount(tokens.cached)} cached · {compactTokenCount(tokens.output)} out
                </span>
              </span>
              <ChevronDown className={cn('size-4 shrink-0 transition-transform', showTokens && 'rotate-180')} aria-hidden="true" />
            </button>
            {showTokens ? (
              <div className="anim-fade mt-2.5 grid grid-cols-2 gap-3 pb-1.5">
                {TOKENS.map((t) => (
                  <div key={t.id}>
                    <label htmlFor={`sim-${t.id}-tokens`} className="ledger-label whitespace-normal">
                      {t.label}
                    </label>
                    <input
                      id={`sim-${t.id}-tokens`}
                      type="number"
                      min={t.min}
                      step={t.step}
                      value={tokens[t.id]}
                      onChange={(e) => test.setTokens[t.id](Number(e.target.value) || 0)}
                      className="ledger-input font-mono-tabular"
                    />
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2.5">
          <button type="button" id="sim-send-btn" data-testid="sim-send-btn" disabled={running} onClick={() => void test.send()} className="ledger-btn-primary">
            {running ? <RefreshCw className="size-3.5 animate-spin" aria-hidden="true" /> : <Play className="size-3.5" aria-hidden="true" />}
            {running && !burstStep ? 'Sending…' : 'Send test'}
          </button>
          {!isLiveGateway ? (
            <button type="button" id="sim-burst-btn" data-testid="sim-burst-btn" disabled={running} onClick={() => void test.sendThree()} className="ledger-btn-secondary">
              {burstStep ?? 'Run 3x burst'}
            </button>
          ) : null}
        </div>
      </div>
    </Card>
  );
}
