import { useMemo, useState, type FormEvent } from 'react';
import {
  isModelSelectableForRouting,
  normalizeClientSurface,
  type CodexReasoningEffort,
  type ModelCatalogEntry,
  type SurfaceUsageRow,
} from '@agy/shared';
import { AlertTriangle, Blocks, ChevronDown } from 'lucide-react';
import { cn } from '../../utils/cn';
import { pluralize } from '../../utils/format';
import { AntigravityLogo, ClaudeIcon, GitHubCopilotLogo, OpenAiIcon } from '../icons/BrandIcons';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { Field, OnOff } from './SettingsCard';
import { ToggleSwitch } from './SettingsShared';
import { useSettings, useSettingsCard, type SettingsPatch } from './settingsStore';

const CODEX_EFFORT_OPTIONS: ReadonlyArray<{ value: '' | CodexReasoningEffort; label: string }> = [
  { value: '', label: 'Default' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
];

const CODEX_EFFORT_LABELS = new Map<string, string>(
  CODEX_EFFORT_OPTIONS.map((option) => [option.value, option.label]),
);

function parseCodexReasoningEffort(value: string): CodexReasoningEffort | null {
  const match = CODEX_EFFORT_OPTIONS.find((option) => option.value === value);
  return match && match.value !== '' ? match.value : null;
}

interface UsageSegment {
  id: 'antigravity' | 'ide-extensions' | 'copilot' | 'claude-code' | 'codex' | 'other';
  label: string;
  count: number;
  pct: number;
  color: string;
}

const ANTIGRAVITY_SURFACES = new Set([
  'antigravity',
  'antigravity-ide',
  'antigravity-cli',
  'desktop',
]);

const IDE_EXTENSION_SURFACES = new Set(['vscode', 'visual-studio', 'jetbrains']);

const COPILOT_SURFACES = new Set(['copilot-vscode', 'copilot-cli']);
const CLAUDE_CODE_SURFACES = new Set(['claude-code', 'claude-code-cli', 'claude-code-vscode']);
const CODEX_SURFACES = new Set(['codex', 'codex-cli', 'codex-vscode', 'codex-cli-rs', 'openai-codex']);

export function buildUsageSegments(rows: readonly SurfaceUsageRow[] | undefined): {
  total: number;
  segments: UsageSegment[];
} {
  if (!rows || rows.length === 0) return { total: 0, segments: [] };
  const counts = {
    antigravity: 0,
    'ide-extensions': 0,
    copilot: 0,
    'claude-code': 0,
    codex: 0,
    other: 0,
  };
  for (const row of rows) {
    const count = Number.isFinite(row.requestCount) && row.requestCount > 0 ? row.requestCount : 0;
    if (count === 0) continue;
    const normalized = normalizeClientSurface(row.clientSurface);
    if (CODEX_SURFACES.has(normalized)) counts.codex += count;
    else if (CLAUDE_CODE_SURFACES.has(normalized)) counts['claude-code'] += count;
    else if (COPILOT_SURFACES.has(normalized)) counts.copilot += count;
    else if (IDE_EXTENSION_SURFACES.has(normalized)) counts['ide-extensions'] += count;
    else if (ANTIGRAVITY_SURFACES.has(normalized)) counts.antigravity += count;
    else counts.other += count;
  }
  const total =
    counts.antigravity +
    counts['ide-extensions'] +
    counts.copilot +
    counts['claude-code'] +
    counts.codex +
    counts.other;
  if (total <= 0) return { total: 0, segments: [] };

  const definitions: ReadonlyArray<{ id: UsageSegment['id']; label: string; color: string }> = [
    { id: 'antigravity', label: 'Antigravity', color: 'var(--blue-4)' },
    { id: 'ide-extensions', label: 'IDE extensions', color: 'var(--blue-5)' },
    { id: 'copilot', label: 'GitHub Copilot', color: 'var(--blue-3)' },
    { id: 'claude-code', label: 'Claude Code', color: 'var(--blue-2)' },
    { id: 'codex', label: 'Codex', color: 'var(--blue-1)' },
    { id: 'other', label: 'Other', color: 'var(--viz-0)' },
  ];

  const segments: UsageSegment[] = [];
  for (const def of definitions) {
    const count = counts[def.id];
    if (count <= 0) continue;
    segments.push({
      ...def,
      count,
      pct: Math.round((100 * count) / total),
    });
  }
  return { total, segments };
}

function isAnthropicModel(model: ModelCatalogEntry): boolean {
  return model.provider === 'anthropic' || model.modelId.toLowerCase().startsWith('claude');
}

function isOpenAiModel(model: ModelCatalogEntry): boolean {
  if (model.provider === 'openai' || model.provider === 'azure_openai') return true;
  const id = model.modelId.toLowerCase();
  return (
    id.startsWith('gpt-') ||
    id.startsWith('o1') ||
    id.startsWith('o3') ||
    id.startsWith('o4') ||
    id.startsWith('codex')
  );
}

function ModelSelectField({
  id,
  label,
  hint,
  blankLabel,
  value,
  canEdit,
  enabledModels,
  enabledModelIds,
  modelLabels,
  onChange,
}: {
  id: string;
  label: string;
  hint?: string;
  blankLabel: string;
  value: string;
  canEdit: boolean;
  enabledModels: readonly ModelCatalogEntry[];
  enabledModelIds: ReadonlySet<string>;
  modelLabels: ReadonlyMap<string, string>;
  onChange: (next: string) => void;
}) {
  return (
    <Field label={label} htmlFor={id} hint={hint}>
      {canEdit ? (
        <select
          id={id}
          data-testid={id}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="ledger-input"
        >
          <option value="">{blankLabel}</option>
          {value && !enabledModelIds.has(value) ? (
            <option value={value}>{modelLabels.get(value) ?? value}</option>
          ) : null}
          {enabledModels.map((model) => (
            <option key={model.modelId} value={model.modelId}>
              {model.displayName || model.modelId}
            </option>
          ))}
        </select>
      ) : (
        <p
          data-testid={`${id}-value`}
          className="rounded-lg border border-line bg-paper px-3 py-2 text-small font-medium text-ink"
        >
          {value ? (modelLabels.get(value) ?? value) : blankLabel}
        </p>
      )}
    </Field>
  );
}

/**
 * Full-width Approved AI tools card for Settings -> Workstations.
 * Controls which coding tools may call company models and their default routing models.
 */
export function ApprovedToolsCard({
  models,
  modelsLoaded = true,
  surfaceUsage,
}: {
  models: readonly ModelCatalogEntry[];
  /** Suppresses the missing-Claude-model notice until the model catalog has responded. */
  modelsLoaded?: boolean;
  /** Real 7-day surface usage rows, if available. Never synthesized when absent. */
  surfaceUsage?: readonly SurfaceUsageRow[];
}) {
  const { settings, canEdit } = useSettings();

  const savedCopilotDefault = settings.copilotDefaultModelId?.trim() ?? '';
  const savedCopilotSmall = settings.copilotSmallTaskModelId?.trim() ?? '';
  const savedClaudeDefault = settings.claudeCodeDefaultModelId?.trim() ?? '';
  const savedClaudeSmall = settings.claudeCodeSmallTaskModelId?.trim() ?? '';
  const savedClaudeOpus = settings.claudeCodeOpusModelId?.trim() ?? '';
  const savedClaudeSonnet = settings.claudeCodeSonnetModelId?.trim() ?? '';
  const savedCodexDefault = settings.codexDefaultModelId?.trim() ?? '';
  const savedCodexEffort = settings.codexReasoningEffort?.trim() ?? '';

  const card = useSettingsCard('approved-tools', {
    approvedToolsOnly: settings.enforceAntigravityClientOnly ?? false,
    copilot: settings.copilotEnabled ?? true,
    copilotDefaultModelId: savedCopilotDefault,
    copilotSmallTaskModelId: savedCopilotSmall,
    claudeCode: settings.claudeCodeEnabled ?? false,
    claudeCodeDefaultModelId: savedClaudeDefault,
    claudeCodeSmallTaskModelId: savedClaudeSmall,
    claudeCodeOpusModelId: savedClaudeOpus,
    claudeCodeSonnetModelId: savedClaudeSonnet,
    claudeCodeDisableNonessentialTraffic: settings.claudeCodeDisableNonessentialTraffic ?? false,
    codex: settings.codexEnabled ?? false,
    codexDefaultModelId: savedCodexDefault,
    codexReasoningEffort: savedCodexEffort,
  });

  const [advancedOpen, setAdvancedOpen] = useState(false);

  const enabledModels = useMemo(
    () =>
      models
        .filter((model) => isModelSelectableForRouting(model))
        .sort((a, b) => (a.displayName || a.modelId).localeCompare(b.displayName || b.modelId)),
    [models],
  );
  const enabledModelIds = useMemo(
    () => new Set(enabledModels.map((model) => model.modelId)),
    [enabledModels],
  );
  const modelLabels = useMemo(
    () => new Map(models.map((model) => [model.modelId, model.displayName || model.modelId])),
    [models],
  );
  const hasAnthropicModel = useMemo(
    () => enabledModels.some((model) => isAnthropicModel(model)),
    [enabledModels],
  );
  const hasOpenAiModel = useMemo(
    () => enabledModels.some((model) => isOpenAiModel(model)),
    [enabledModels],
  );

  const usage = useMemo(() => buildUsageSegments(surfaceUsage), [surfaceUsage]);
  const enabledCount =
    1 + (card.value.copilot ? 1 : 0) + (card.value.claudeCode ? 1 : 0) + (card.value.codex ? 1 : 0);

  function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!canEdit || !card.dirty || card.saving) return;
    void card.submit(() => {
      const nextCopilotDefault = card.value.copilotDefaultModelId.trim();
      const nextCopilotSmall = card.value.copilotSmallTaskModelId.trim();
      const nextClaudeDefault = card.value.claudeCodeDefaultModelId.trim();
      const nextClaudeSmall = card.value.claudeCodeSmallTaskModelId.trim();
      const nextClaudeOpus = card.value.claudeCodeOpusModelId.trim();
      const nextClaudeSonnet = card.value.claudeCodeSonnetModelId.trim();
      const nextCodexDefault = card.value.codexDefaultModelId.trim();
      const nextCodexEffort = card.value.codexReasoningEffort.trim();

      const patch: SettingsPatch = {
        enforceAntigravityClientOnly: card.value.approvedToolsOnly,
        copilotEnabled: card.value.copilot,
        claudeCodeEnabled: card.value.claudeCode,
        claudeCodeDisableNonessentialTraffic: card.value.claudeCodeDisableNonessentialTraffic,
        codexEnabled: card.value.codex,
        ...(nextCopilotDefault !== savedCopilotDefault
          ? { copilotDefaultModelId: nextCopilotDefault || null }
          : {}),
        ...(nextCopilotSmall !== savedCopilotSmall
          ? { copilotSmallTaskModelId: nextCopilotSmall || null }
          : {}),
        ...(nextClaudeDefault !== savedClaudeDefault
          ? { claudeCodeDefaultModelId: nextClaudeDefault || null }
          : {}),
        ...(nextClaudeSmall !== savedClaudeSmall
          ? { claudeCodeSmallTaskModelId: nextClaudeSmall || null }
          : {}),
        ...(nextClaudeOpus !== savedClaudeOpus
          ? { claudeCodeOpusModelId: nextClaudeOpus || null }
          : {}),
        ...(nextClaudeSonnet !== savedClaudeSonnet
          ? { claudeCodeSonnetModelId: nextClaudeSonnet || null }
          : {}),
        ...(nextCodexDefault !== savedCodexDefault
          ? { codexDefaultModelId: nextCodexDefault || null }
          : {}),
        ...(nextCodexEffort !== savedCodexEffort
          ? { codexReasoningEffort: parseCodexReasoningEffort(nextCodexEffort) }
          : {}),
      };
      return patch;
    }, 'Approved tools saved');
  }

  return (
    <Card
      span={12}
      wide
      icon={Blocks}
      tone="blue"
      testId="approved-tools"
      title="Approved AI tools"
      finding={`**${enabledCount} of 4** tools enabled`}
      info='Controls which coding tools may call company models through the gateway. "Approved tools only" does not check CI tokens and static keys.'
      action={
        <div className="flex flex-wrap items-center gap-2">
          {card.dirty ? (
            <>
              <Chip tone="warn">Unsaved changes</Chip>
              <button
                type="button"
                data-testid="btn-discard-approved-tools"
                disabled={card.saving}
                onClick={() => card.cancel()}
                className="ledger-btn-secondary ledger-btn-sm"
              >
                Discard
              </button>
              <button
                type="submit"
                form="approved-tools-form"
                data-testid="btn-save-approved-tools"
                disabled={card.saving}
                aria-busy={card.saving || undefined}
                className="ledger-btn-primary ledger-btn-sm"
              >
                {card.saving ? 'Saving…' : 'Save tools'}
              </button>
            </>
          ) : null}
          <div className="flex items-center gap-2.5 rounded-xl border border-line bg-paper px-3 py-1.5">
            <div className="min-w-0">
              <span className="block text-small font-medium text-ink">Approved tools only</span>
              <p
                id="toggle-enforce-antigravity-client-hint"
                className="text-caption text-muted"
              >
                Only Antigravity and the tools switched on here can use the gateway.
              </p>
            </div>
            {canEdit ? (
              <ToggleSwitch
                id="toggle-enforce-antigravity-client"
                testId="toggle-enforce-antigravity-client"
                label="Approved tools only"
                describedBy="toggle-enforce-antigravity-client-hint"
                checked={card.value.approvedToolsOnly}
                onChange={(approvedToolsOnly) => card.set({ approvedToolsOnly })}
              />
            ) : (
              <OnOff on={card.value.approvedToolsOnly} />
            )}
          </div>
        </div>
      }
    >
      <form id="approved-tools-form" noValidate onSubmit={handleSave} className="space-y-4">
        {card.error ? (
          <p role="alert" className="rounded-lg bg-bad-soft px-3 py-2 text-small text-bad">
            {card.error}
          </p>
        ) : null}

        {/* 7-day call distribution strip */}
        <div
          data-testid="approved-tools-usage-strip"
          className="space-y-2 rounded-xl border border-line bg-paper px-4 py-3"
        >
          {usage.total > 0 ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-mid">
                <span className="font-medium text-ink">Last 7 days call share</span>
                <span className="font-mono-tabular text-muted">
                  {pluralize(usage.total, 'call')}
                </span>
              </div>
              <div
                role="img"
                data-testid="approved-tools-usage-bar"
                aria-label={usage.segments.map((s) => `${s.label} ${s.pct}%`).join(', ')}
                className="flex h-2.5 w-full gap-px overflow-hidden rounded-full bg-well"
              >
                {usage.segments.map((segment) => (
                  <span
                    key={segment.id}
                    data-testid={`approved-tools-usage-seg-${segment.id}`}
                    title={`${segment.label}: ${segment.pct}% (${pluralize(segment.count, 'call')})`}
                    style={{
                      width: `${Math.max(2, (100 * segment.count) / usage.total)}%`,
                      background: segment.color,
                    }}
                    className="anim-grow-x h-full transition-[width] duration-300 first:rounded-l-full last:rounded-r-full"
                  />
                ))}
              </div>
              <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-mid">
                {usage.segments.map((segment) => (
                  <li key={segment.id} className="inline-flex items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      style={{ background: segment.color }}
                      className="size-2 shrink-0 rounded-full"
                    />
                    <span className="font-medium text-ink">{segment.label}</span>
                    <span className="font-mono-tabular text-muted">
                      {segment.pct}% ({segment.count.toLocaleString('en-US')})
                    </span>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <div data-testid="approved-tools-usage-empty" className="space-y-2">
              <div aria-hidden="true" className="h-2 w-full rounded-full bg-well" />
              <p className="text-caption text-muted">
                Usage by tool appears here after people run calls.
              </p>
            </div>
          )}
        </div>

        {/* 2x2 tool grid */}
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
          {/* Antigravity */}
          <div
            data-testid="tool-card-antigravity"
            className="flex min-h-[76px] items-center justify-between gap-3 rounded-xl border border-line bg-paper p-4"
          >
            <div className="flex min-w-0 items-center gap-3">
              <span
                aria-hidden="true"
                className="grid size-9 shrink-0 place-items-center rounded-xl border border-line bg-card"
              >
                <AntigravityLogo size={18} />
              </span>
              <div className="min-w-0">
                <h3 className="text-body font-semibold text-secondary-ink">Antigravity</h3>
                <p className="text-caption text-muted">
                  Editor and command line via extension or agent
                </p>
              </div>
            </div>
            <Chip tone="good" className="shrink-0">
              Always on
            </Chip>
          </div>

          {/* GitHub Copilot */}
          <div
            data-testid="tool-card-copilot"
            className={cn(
              'space-y-4 rounded-xl border p-4 transition-[border-color,background-color] duration-200',
              card.value.copilot ? 'border-accent-border bg-card' : 'border-line bg-paper',
            )}
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <span
                  aria-hidden="true"
                  className="grid size-9 shrink-0 place-items-center rounded-xl border border-line bg-paper text-ink"
                >
                  <GitHubCopilotLogo size={18} />
                </span>
                <div className="min-w-0">
                  <h3 className="text-body font-semibold text-secondary-ink">GitHub Copilot</h3>
                  <p id="toggle-copilot-enabled-hint" className="text-caption text-muted">
                    Editor chat and command line.
                  </p>
                </div>
              </div>
              {canEdit ? (
                <ToggleSwitch
                  id="toggle-copilot-enabled"
                  testId="toggle-copilot-enabled"
                  label="GitHub Copilot"
                  describedBy="toggle-copilot-enabled-hint"
                  checked={card.value.copilot}
                  onChange={(copilot) => card.set({ copilot })}
                />
              ) : (
                <OnOff on={card.value.copilot} />
              )}
            </div>

            {card.value.copilot ? (
              <div
                data-testid="copilot-model-settings"
                className="anim-fade grid grid-cols-1 gap-3.5 border-t border-line pt-3.5 sm:grid-cols-2 [--d:0ms]"
              >
                <ModelSelectField
                  id="ops-copilot-default-model"
                  label="Start model for Copilot"
                  hint="Used for new Copilot chats and Start Copilot CLI when the user has not picked one."
                  blankLabel="No default (use picker)"
                  value={card.value.copilotDefaultModelId}
                  canEdit={canEdit}
                  enabledModels={enabledModels}
                  enabledModelIds={enabledModelIds}
                  modelLabels={modelLabels}
                  onChange={(copilotDefaultModelId) => card.set({ copilotDefaultModelId })}
                />
                <ModelSelectField
                  id="ops-copilot-small-task-model"
                  label="Model for small Copilot tasks"
                  hint="Used for chat titles and commit messages. Risky command checks stay on the picked model."
                  blankLabel="Same as chat model"
                  value={card.value.copilotSmallTaskModelId}
                  canEdit={canEdit}
                  enabledModels={enabledModels}
                  enabledModelIds={enabledModelIds}
                  modelLabels={modelLabels}
                  onChange={(copilotSmallTaskModelId) => card.set({ copilotSmallTaskModelId })}
                />
              </div>
            ) : null}
          </div>

          {/* Claude Code */}
          <div
            data-testid="tool-card-claude-code"
            className={cn(
              'space-y-4 rounded-xl border p-4 transition-[border-color,background-color] duration-200',
              card.value.claudeCode ? 'border-accent-border bg-card' : 'border-line bg-paper',
            )}
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <span
                  aria-hidden="true"
                  className="grid size-9 shrink-0 place-items-center rounded-xl border border-line bg-paper text-ink"
                >
                  <ClaudeIcon size={18} />
                </span>
                <div className="min-w-0">
                  <h3 className="text-body font-semibold text-secondary-ink">Claude Code</h3>
                  <p id="toggle-claude-code-enabled-hint" className="text-caption text-muted">
                    Command line and editor extensions.
                  </p>
                </div>
              </div>
              {canEdit ? (
                <ToggleSwitch
                  id="toggle-claude-code-enabled"
                  testId="toggle-claude-code-enabled"
                  label="Claude Code"
                  describedBy="toggle-claude-code-enabled-hint"
                  checked={card.value.claudeCode}
                  onChange={(claudeCode) => card.set({ claudeCode })}
                />
              ) : (
                <OnOff on={card.value.claudeCode} />
              )}
            </div>

            {card.value.claudeCode ? (
              <div
                data-testid="claude-code-model-settings"
                className="anim-fade space-y-3.5 border-t border-line pt-3.5 [--d:0ms]"
              >
                {modelsLoaded && !hasAnthropicModel ? (
                  <div
                    role="status"
                    data-testid="claude-code-no-anthropic-notice"
                    className="flex items-start gap-2.5 rounded-xl border border-status-alert-border bg-warn-soft/45 px-3.5 py-2.5 text-small text-ink"
                  >
                    <AlertTriangle
                      className="mt-0.5 size-4 shrink-0 text-warn"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                    <p className="text-caption text-ink">
                      No Claude model is currently enabled in the catalog. Add one in Models or pick another enabled model below for testing.
                    </p>
                  </div>
                ) : null}

                <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                  <ModelSelectField
                    id="ops-claude-code-default-model"
                    label="Default model"
                    blankLabel="Let Claude Code choose"
                    value={card.value.claudeCodeDefaultModelId}
                    canEdit={canEdit}
                    enabledModels={enabledModels}
                    enabledModelIds={enabledModelIds}
                    modelLabels={modelLabels}
                    onChange={(claudeCodeDefaultModelId) => card.set({ claudeCodeDefaultModelId })}
                  />
                  <ModelSelectField
                    id="ops-claude-code-small-task-model"
                    label="Small and background tasks"
                    blankLabel="Let Claude Code choose"
                    value={card.value.claudeCodeSmallTaskModelId}
                    canEdit={canEdit}
                    enabledModels={enabledModels}
                    enabledModelIds={enabledModelIds}
                    modelLabels={modelLabels}
                    onChange={(claudeCodeSmallTaskModelId) =>
                      card.set({ claudeCodeSmallTaskModelId })
                    }
                  />
                </div>

                <div
                  data-testid="claude-code-advanced-mapping"
                  className="overflow-hidden rounded-xl border border-line bg-paper"
                >
                  <button
                    type="button"
                    data-testid="claude-code-advanced-toggle"
                    aria-expanded={advancedOpen}
                    onClick={() => setAdvancedOpen((prev) => !prev)}
                    className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-small font-medium text-ink transition-colors hover:bg-well/70"
                  >
                    <span>Advanced tier mapping</span>
                    <ChevronDown
                      aria-hidden="true"
                      strokeWidth={1.75}
                      className={cn(
                        'size-4 shrink-0 text-muted transition-transform duration-200',
                        advancedOpen && 'rotate-180',
                      )}
                    />
                  </button>
                  {advancedOpen ? (
                    <div
                      data-testid="claude-code-advanced-panel"
                      className="anim-fade space-y-3.5 border-t border-line px-3.5 py-3.5 [--d:0ms]"
                    >
                      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                        <ModelSelectField
                          id="ops-claude-code-opus-model"
                          label="Opus alias model"
                          blankLabel="Let Claude Code choose"
                          value={card.value.claudeCodeOpusModelId}
                          canEdit={canEdit}
                          enabledModels={enabledModels}
                          enabledModelIds={enabledModelIds}
                          modelLabels={modelLabels}
                          onChange={(claudeCodeOpusModelId) => card.set({ claudeCodeOpusModelId })}
                        />
                        <ModelSelectField
                          id="ops-claude-code-sonnet-model"
                          label="Sonnet alias model"
                          blankLabel="Let Claude Code choose"
                          value={card.value.claudeCodeSonnetModelId}
                          canEdit={canEdit}
                          enabledModels={enabledModels}
                          enabledModelIds={enabledModelIds}
                          modelLabels={modelLabels}
                          onChange={(claudeCodeSonnetModelId) =>
                            card.set({ claudeCodeSonnetModelId })
                          }
                        />
                      </div>

                      <div className="flex items-start justify-between gap-3 border-t border-line pt-3">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-small font-medium text-ink">
                              Block non-essential Anthropic traffic
                            </span>
                            <Chip tone="blue">Recommended</Chip>
                          </div>
                          <p
                            id="toggle-claude-code-disable-nonessential-hint"
                            className="text-caption text-muted"
                          >
                            Stops background update checks, telemetry, and error reports from leaving developer laptops.
                          </p>
                        </div>
                        {canEdit ? (
                          <ToggleSwitch
                            id="toggle-claude-code-disable-nonessential"
                            testId="toggle-claude-code-disable-nonessential"
                            label="Block non-essential Anthropic traffic"
                            describedBy="toggle-claude-code-disable-nonessential-hint"
                            checked={card.value.claudeCodeDisableNonessentialTraffic}
                            onChange={(claudeCodeDisableNonessentialTraffic) =>
                              card.set({ claudeCodeDisableNonessentialTraffic })
                            }
                          />
                        ) : (
                          <OnOff on={card.value.claudeCodeDisableNonessentialTraffic} />
                        )}
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

          {/* Codex */}
          <div
            data-testid="tool-card-codex"
            className={cn(
              'space-y-4 rounded-xl border p-4 transition-[border-color,background-color] duration-200',
              card.value.codex ? 'border-accent-border bg-card' : 'border-line bg-paper',
            )}
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <span
                  aria-hidden="true"
                  className="grid size-9 shrink-0 place-items-center rounded-xl border border-line bg-paper text-ink"
                >
                  <OpenAiIcon size={18} />
                </span>
                <div className="min-w-0">
                  <h3 className="text-body font-semibold text-secondary-ink">Codex</h3>
                  <p id="toggle-codex-enabled-hint" className="text-caption text-muted">
                    Command line, editor extension, and desktop app.
                  </p>
                </div>
              </div>
              {canEdit ? (
                <ToggleSwitch
                  id="toggle-codex-enabled"
                  testId="toggle-codex-enabled"
                  label="Codex"
                  describedBy="toggle-codex-enabled-hint"
                  checked={card.value.codex}
                  onChange={(codex) => card.set({ codex })}
                />
              ) : (
                <OnOff on={card.value.codex} />
              )}
            </div>

            {card.value.codex ? (
              <div
                data-testid="codex-model-settings"
                className="anim-fade space-y-3.5 border-t border-line pt-3.5 [--d:0ms]"
              >
                {modelsLoaded && !hasOpenAiModel ? (
                  <div
                    role="status"
                    data-testid="codex-no-openai-notice"
                    className="flex items-start gap-2.5 rounded-xl border border-status-alert-border bg-warn-soft/45 px-3.5 py-2.5 text-small text-ink"
                  >
                    <AlertTriangle
                      className="mt-0.5 size-4 shrink-0 text-warn"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                    <p className="text-caption text-ink">
                      No OpenAI model is currently enabled in the catalog. Add one in Models or pick another enabled model below for testing.
                    </p>
                  </div>
                ) : null}

                <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                  <ModelSelectField
                    id="ops-codex-default-model"
                    label="Default model"
                    blankLabel="Let Codex choose"
                    value={card.value.codexDefaultModelId}
                    canEdit={canEdit}
                    enabledModels={enabledModels}
                    enabledModelIds={enabledModelIds}
                    modelLabels={modelLabels}
                    onChange={(codexDefaultModelId) => card.set({ codexDefaultModelId })}
                  />
                  <Field label="Reasoning effort" htmlFor="ops-codex-reasoning-effort">
                    {canEdit ? (
                      <select
                        id="ops-codex-reasoning-effort"
                        data-testid="ops-codex-reasoning-effort"
                        value={card.value.codexReasoningEffort}
                        onChange={(e) => card.set({ codexReasoningEffort: e.target.value })}
                        className="ledger-input"
                      >
                        {CODEX_EFFORT_OPTIONS.map((option) => (
                          <option key={option.value || 'default'} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                        {card.value.codexReasoningEffort &&
                        !CODEX_EFFORT_LABELS.has(card.value.codexReasoningEffort) ? (
                          <option value={card.value.codexReasoningEffort}>
                            {card.value.codexReasoningEffort}
                          </option>
                        ) : null}
                      </select>
                    ) : (
                      <p
                        data-testid="ops-codex-reasoning-effort-value"
                        className="rounded-lg border border-line bg-paper px-3 py-2 text-small font-medium text-ink"
                      >
                        {CODEX_EFFORT_LABELS.get(card.value.codexReasoningEffort) ??
                          (card.value.codexReasoningEffort || 'Default')}
                      </p>
                    )}
                  </Field>
                </div>
              </div>
            ) : null}
          </div>
        </div>

        {canEdit ? (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
            <span className="text-caption text-muted">
              {card.dirty
                ? 'Save to apply approved tool changes across developer laptops.'
                : 'All approved tool settings are saved.'}
            </span>
          </div>
        ) : null}
      </form>
    </Card>
  );
}
