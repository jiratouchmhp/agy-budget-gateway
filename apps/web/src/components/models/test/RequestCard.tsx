import { useState } from 'react';
import { ChevronDown, Play, Plus, RefreshCw, Send, ShieldCheck, Wrench, X } from 'lucide-react';
import { cn } from '../../../utils/cn';
import { formatModelRate, formatProviderLabel, formatTokens } from '../../../utils/format';
import { AsyncScopePicker } from '../../AsyncScopePicker';
import { Card } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import { VendorMark } from '../../ui/Face';
import { linkClass } from '../../ui/Page';
import { SearchableSelect } from '../../ui/SearchableSelect';
import { TEST_PRESETS } from './presets';
import { modelDisplayName, type ModelTestState, type TestPerson } from './useModelTest';

const TOKENS = [
  { id: 'input', label: 'Input tokens', min: 100, step: 1000 },
  { id: 'cached', label: 'Cached tokens', min: 0, step: 1000 },
  { id: 'output', label: 'Output tokens', min: 50, step: 500 },
  { id: 'thinking', label: 'Reasoning tokens', min: 0, step: 500 },
] as const;

const compactTokenCount = (n: number) => formatTokens(n).replace(/\.0([KMB])$/, '$1');

/** Who asks, which model, prompt, and optional simulated tools/MCP declarations. */
export function RequestCard({
  test,
  person,
  isAuditor = false,
}: {
  test: ModelTestState;
  person: TestPerson;
  isAuditor?: boolean;
}) {
  const { isLiveGateway, model, models, running, suiteRunning, burstStep, tokens, declaredTools } = test;
  const [showTokens, setShowTokens] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [toolNameDraft, setToolNameDraft] = useState('');
  const [mcpServerDraft, setMcpServerDraft] = useState('');
  const busy = running || suiteRunning;
  const cheaper = model?.downgradeTargetModelId ? modelDisplayName(models, model.downgradeTargetModelId) : null;

  // Quick-add tool/MCP probes derived from active org policy + safe defaults
  const quickTools = (() => {
    const out: Array<{ label: string; name: string; mcpServer?: string }> = [];
    for (const srv of (person.org.policy.blockedMcpServers ?? []).slice(0, 2)) {
      out.push({ label: `${srv} · probe_tool`, name: 'probe_tool', mcpServer: srv });
    }
    for (const rule of (person.org.policy.blockedTools ?? []).slice(0, 2)) {
      const concrete = rule.replace(/\*/g, 'sample').replace(/\?/g, '1');
      out.push({ label: concrete, name: concrete });
    }
    if (out.length === 0) {
      out.push(
        { label: 'shell-exec · run_command', name: 'run_command', mcpServer: 'shell-exec' },
        { label: 'delete_database', name: 'delete_database' },
      );
    }
    return out;
  })();

  function handleAddTool() {
    const clean = toolNameDraft.trim();
    if (!clean) return;
    test.addDeclaredTool({
      name: clean,
      ...(mcpServerDraft.trim() ? { mcpServer: mcpServerDraft.trim() } : {}),
    });
    setToolNameDraft('');
    setMcpServerDraft('');
  }

  return (
    <Card
      span={5}
      wide
      icon={Send}
      title="Custom simulation"
      info={
        isLiveGateway
          ? 'The live gateway is connected. Simulated requests evaluate prompt protection, tool rules, budget thresholds, and model routing against live policies.'
          : 'No live gateway connected. Evaluates prompt protection, tool rules, budget thresholds, and model routing locally without calling an upstream provider.'
      }
      action={
        <span data-testid="model-test-mode-notice">
          <Chip tone={isLiveGateway ? 'good' : 'plain'}>{isLiveGateway ? 'Live gateway' : 'Local'}</Chip>
        </span>
      }
      testId="model-test-request"
    >
      <div className="space-y-4">
        {/* User identity — self-locked for security_auditor to match backend self-clamp */}
        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label
              htmlFor={isAuditor ? undefined : 'scope-picker-trigger'}
              className="text-small font-medium text-mid"
            >
              Simulate as user
            </label>
            {isAuditor || test.isSelf ? (
              <span className="text-caption text-muted">You</span>
            ) : test.canReturnToSelf ? (
              <button
                type="button"
                id="sim-run-as-me-btn"
                data-testid="sim-run-as-me-btn"
                onClick={test.testAsMyself}
                className={cn(linkClass, 'text-small')}
              >
                Test as myself
              </button>
            ) : null}
          </div>

          {isAuditor ? (
            <div
              data-testid="simulator-auditor-self-lock"
              className="flex items-center justify-between gap-3 rounded-xl border border-line bg-paper/70 px-3 py-2.5"
            >
              <div className="min-w-0">
                <p className="truncate text-small font-semibold text-ink">
                  {person.user.displayName}
                </p>
                <p className="truncate text-caption text-muted">
                  {person.team.name}, {person.bu.name}
                </p>
              </div>
              <Chip tone="blue" icon={ShieldCheck}>
                Auditor mode
              </Chip>
            </div>
          ) : (
            <>
              <AsyncScopePicker
                tree={test.tree!}
                value={{ scopeType: 'user', scopeId: person.user.userId, label: person.user.displayName }}
                allowedScopeTypes={['user']}
                onChange={(next) => next.user && test.selectPerson(next.user)}
              />
              <p className="mt-1 text-caption text-muted">
                {person.team.name}, {person.bu.name}
              </p>
            </>
          )}

          {isAuditor ? (
            <p className="mt-1.5 text-caption text-muted">
              Running as yourself (auditor mode). Cross-user simulation and budget overrides are disabled.
            </p>
          ) : null}
          {!isAuditor && test.isOther ? (
            <div
              role="alert"
              data-testid="simulator-impersonation-notice"
              className="anim-fade mt-2.5 rounded-xl bg-warn-soft px-3 py-2 text-small text-warn"
            >
              Counts toward the budgets of <b className="font-semibold">{person.user.displayName}</b> and is recorded in Admin changes.
            </div>
          ) : null}
        </div>

        {/* Model selection */}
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
            <SearchableSelect
              id="sim-model-select"
              testId="sim-model-select"
              ariaLabel="Model"
              value={test.selectedModelId}
              onChange={(nextId) => test.selectModel(nextId)}
              searchPlaceholder="Search models..."
              className="min-w-0 flex-1"
              options={models.map((m) => {
                const badge =
                  m.lifecycleStatus === 'pilot'
                    ? ' (Pilot)'
                    : m.lifecycleStatus === 'deprecated'
                      ? ' (Deprecated)'
                      : '';
                return {
                  value: m.modelId,
                  label: `${m.displayName}, ${formatProviderLabel(m.provider)}${badge}`,
                  searchText: `${m.modelId} ${m.provider}`,
                };
              })}
            />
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

        {/* Prompt + 5 sample presets */}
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
                onClick={() => {
                  test.applyPreset(preset);
                  if (preset.id === 'blocked-tool') setShowTools(true);
                }}
                className={cn(
                  'min-h-10 rounded-full border px-2.5 text-caption font-medium whitespace-nowrap transition-colors sm:min-h-7',
                  test.prompt === preset.prompt
                    ? 'border-plot bg-accent-subtle text-plot'
                    : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
                )}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>

        {/* Collapsible Attach simulated tool / MCP picker */}
        <div className="rounded-xl bg-paper px-3 py-2.5">
          <button
            type="button"
            id="sim-toggle-tools"
            data-testid="sim-toggle-tools"
            aria-expanded={showTools}
            onClick={() => setShowTools((v) => !v)}
            className="flex min-h-7 w-full items-center justify-between gap-2 text-left text-small text-mid hover:text-ink"
          >
            <span className="flex min-w-0 items-center gap-2">
              <Wrench className="size-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
              <span className="truncate font-medium text-ink">Attach simulated tool / MCP</span>
              {declaredTools.length > 0 ? (
                <Chip tone="blue">{declaredTools.length} attached</Chip>
              ) : null}
            </span>
            <ChevronDown
              className={cn('size-4 shrink-0 transition-transform', showTools && 'rotate-180')}
              aria-hidden="true"
            />
          </button>

          {showTools ? (
            <div className="anim-fade mt-2.5 space-y-2.5 border-t border-line pt-2.5" data-testid="sim-tools-panel">
              {declaredTools.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {declaredTools.map((tool, idx) => (
                    <span
                      key={`${tool.mcpServer ?? ''}:${tool.name}:${idx}`}
                      className="inline-flex items-center gap-1 rounded-full border border-plot/40 bg-accent-subtle px-2.5 py-0.5 font-code text-caption font-medium text-plot"
                    >
                      <span>{tool.mcpServer ? `${tool.mcpServer} · ${tool.name}` : tool.name}</span>
                      <button
                        type="button"
                        aria-label={`Remove ${tool.name}`}
                        onClick={() => test.removeDeclaredTool(idx)}
                        className="rounded-full p-0.5 hover:bg-black/10 dark:hover:bg-white/10"
                      >
                        <X className="size-3" strokeWidth={2} aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                  <button
                    type="button"
                    onClick={() => test.setDeclaredTools([])}
                    className={cn(linkClass, 'text-caption')}
                  >
                    Clear
                  </button>
                </div>
              ) : (
                <p className="text-caption text-muted">
                  Attach a tool or MCP server declaration to test gateway block rules.
                </p>
              )}

              <div className="flex flex-wrap gap-1.5">
                {quickTools.map((qt) => (
                  <button
                    key={qt.label}
                    type="button"
                    onClick={() =>
                      test.addDeclaredTool({
                        name: qt.name,
                        ...(qt.mcpServer ? { mcpServer: qt.mcpServer } : {}),
                      })
                    }
                    className="inline-flex items-center gap-1 rounded-full border border-line bg-card px-2 py-0.5 font-code text-caption text-mid transition-colors hover:border-line-strong hover:text-ink"
                  >
                    <Plus className="size-3" strokeWidth={2} aria-hidden="true" />
                    {qt.label}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_auto]">
                <input
                  type="text"
                  data-testid="sim-tool-name-input"
                  value={toolNameDraft}
                  onChange={(e) => setToolNameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddTool();
                    }
                  }}
                  placeholder="Tool name (e.g. run_command)"
                  aria-label="Simulated tool name"
                  className="ledger-input font-code text-caption"
                />
                <input
                  type="text"
                  data-testid="sim-tool-mcp-input"
                  value={mcpServerDraft}
                  onChange={(e) => setMcpServerDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddTool();
                    }
                  }}
                  placeholder="MCP server (optional)"
                  aria-label="Simulated MCP server"
                  className="ledger-input font-code text-caption"
                />
                <button
                  type="button"
                  data-testid="sim-tool-add-btn"
                  disabled={!toolNameDraft.trim()}
                  onClick={handleAddTool}
                  className="ledger-btn-secondary h-9 px-3"
                >
                  Add
                </button>
              </div>
            </div>
          ) : null}
        </div>

        {/* Simulated token counts (local mode only) */}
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
              <ChevronDown
                className={cn('size-4 shrink-0 transition-transform', showTokens && 'rotate-180')}
                aria-hidden="true"
              />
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
          <button
            type="button"
            id="sim-send-btn"
            data-testid="sim-send-btn"
            disabled={busy}
            onClick={() => void test.send()}
            className="ledger-btn-primary"
          >
            {running ? <RefreshCw className="size-3.5 animate-spin" aria-hidden="true" /> : <Play className="size-3.5" aria-hidden="true" />}
            {running && !burstStep ? 'Sending…' : 'Send test'}
          </button>
          {!isLiveGateway ? (
            <button
              type="button"
              id="sim-burst-btn"
              data-testid="sim-burst-btn"
              disabled={busy}
              onClick={() => void test.sendThree()}
              className="ledger-btn-secondary"
            >
              {burstStep ?? 'Run 3x burst'}
            </button>
          ) : null}
        </div>
      </div>
    </Card>
  );
}
