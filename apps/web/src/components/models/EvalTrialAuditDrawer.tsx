import { useMemo, useState } from 'react';
import type {
  EvalCase,
  EvalTrial,
  HallucinationCategory,
  HallucinationEvidence,
} from '@agy/shared';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Code2,
  Cpu,
  FileCode2,
  GitCompare,
  Layers,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Wrench,
  XCircle,
} from 'lucide-react';
import { cn } from '../../utils/cn';
import { formatCurrency, formatLatency, formatTokens } from '../../utils/format';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';
import { Callout } from '../ui/Callout';
import { Chip } from '../ui/Chip';
import { VendorMark } from '../ui/Face';
import { Segmented } from '../ui/KpiTabs';
import type { Tone } from '../ui/tones';
import { RequestPath, RingsChart, type PathStep } from '../viz';

export type AuditTabId = 'expert' | 'diff' | 'trajectory';

export interface EvalTrialAuditDrawerProps {
  open: boolean;
  onClose: () => void;
  trial: EvalTrial | null;
  evalCase: EvalCase | null;
  modelDisplayName: string;
  modelProvider: string;
  judgeModelId?: string | null;
  initialTab?: AuditTabId;
}

const HALLUCINATION_CATEGORY_LABELS: Record<HallucinationCategory, string> = {
  fabricated_package: 'Fabricated package',
  invented_api: 'Invented API',
  non_existent_path: 'Bad path',
  contract_fabrication: 'Contract error',
};

const SEVERITY_TONE: Record<HallucinationEvidence['severity'], Tone> = {
  critical: 'bad',
  major: 'hot',
  minor: 'warn',
};

function trialStatusChip(trial: EvalTrial): { label: string; tone: Tone } {
  if (trial.wasDowngraded) return { label: 'Downgraded', tone: 'warn' };
  switch (trial.status) {
    case 'passed':
      return { label: 'Passed', tone: 'good' };
    case 'failed':
      return { label: 'Failed', tone: 'bad' };
    case 'error':
      return { label: 'Error', tone: 'bad' };
    case 'running':
      return { label: 'Running', tone: 'blue' };
    case 'skipped':
      return { label: 'Skipped', tone: 'plain' };
    default:
      return { label: 'Pending', tone: 'plain' };
  }
}

function formatTrialCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  return formatCurrency(usd, usd < 0.01 ? 4 : 3);
}

/**
 * Detailed 3-tab inspection drawer for an individual (model × task) evaluation trial:
 * Expert review (rubric + hallucination evidence), Code diff & verifiers, and Agent trajectory with live Gateway trace drilldown.
 */
export function EvalTrialAuditDrawer({
  open,
  onClose,
  trial,
  evalCase,
  modelDisplayName,
  modelProvider,
  judgeModelId,
  initialTab = 'expert',
}: EvalTrialAuditDrawerProps) {
  const [tab, setTab] = useState<AuditTabId>(initialTab);
  const [activeTraceId, setActiveTraceId] = useState<string | null>(null);

  const statusMeta = trial ? trialStatusChip(trial) : null;
  const turns = useMemo(
    () => [...(trial?.turns ?? [])].sort((a, b) => a.turnIndex - b.turnIndex),
    [trial?.turns],
  );

  const rubricRings = useMemo(() => {
    const r = trial?.judgeRubric;
    if (!r) return [];
    return [
      { id: 'correctness', label: 'Correctness (35%)', value: r.correctness, color: 'var(--viz-1)', display: `${Math.round(r.correctness)}/100` },
      { id: 'groundedness', label: 'Groundedness (30%)', value: r.groundedness, color: 'var(--viz-2)', display: `${Math.round(r.groundedness)}/100` },
      { id: 'codeQuality', label: 'Code quality (20%)', value: r.codeQuality, color: 'var(--viz-3)', display: `${Math.round(r.codeQuality)}/100` },
      { id: 'security', label: 'Security (15%)', value: r.security, color: 'var(--viz-4)', display: `${Math.round(r.security)}/100` },
    ];
  }, [trial?.judgeRubric]);

  const trajectorySteps = useMemo<PathStep[]>(() => {
    if (turns.length === 0) return [];
    return turns.map((turn) => {
      const toolNames = turn.toolCalls.map((tc) => tc.name);
      const hasError =
        turn.toolResults.some((tr) => !tr.ok) ||
        turn.modelArmorVerdict?.toUpperCase() === 'BLOCKED';
      const label =
        toolNames.length > 0
          ? `Turn ${turn.turnIndex + 1} · ${toolNames[0]}${toolNames.length > 1 ? ` +${toolNames.length - 1}` : ''}`
          : `Turn ${turn.turnIndex + 1} · Final response`;
      const detail = `${formatLatency(turn.latencyMs)} · ${formatTokens(turn.inputTokens + turn.outputTokens)} tok`;
      return {
        id: turn.turnId,
        icon: toolNames.length > 0 ? Wrench : Bot,
        label,
        detail,
        state: hasError ? 'attention' : 'ok',
      };
    });
  }, [turns]);

  const diffLines = useMemo(() => {
    if (!trial?.finalDiff) return [];
    return trial.finalDiff.split('\n');
  }, [trial?.finalDiff]);

  const firstTraceId = useMemo(
    () => turns.find((t) => Boolean(t.traceId))?.traceId ?? null,
    [turns],
  );

  return (
    <>
      <SlideOverDrawer
        open={open && Boolean(trial)}
        onClose={onClose}
        title={evalCase?.title ?? trial?.caseId ?? 'Trial audit'}
        subtitle={`${modelDisplayName}${trial?.servedModel && trial.servedModel !== trial.modelId ? ` (served ${trial.servedModel})` : ''}`}
        widthClass="max-w-3xl"
        testId="eval-trial-audit-drawer"
      >
        {trial ? (
          <div className="space-y-5">
            {/* Compact header summary strip */}
            <div className="rounded-xl border border-line bg-paper p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <VendorMark provider={modelProvider} size={32} />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-body font-semibold text-ink">{modelDisplayName}</span>
                      {statusMeta ? <Chip tone={statusMeta.tone}>{statusMeta.label}</Chip> : null}
                      {trial.hallucinationCount > 0 ? (
                        <Chip tone="hot" icon={AlertTriangle}>
                          {trial.hallucinationCount}{' '}
                          {trial.hallucinationCount === 1 ? 'hallucination' : 'hallucinations'}
                        </Chip>
                      ) : (
                        <Chip tone="good" icon={ShieldCheck}>
                          0 hallucinations
                        </Chip>
                      )}
                    </div>
                    <p className="mt-0.5 text-caption text-muted">
                      {evalCase?.category ? `${evalCase.category.replace(/_/g, ' ')} · ` : ''}
                      {evalCase?.language ?? 'typescript'} ·{' '}
                      {evalCase?.executionMode === 'single_shot' ? 'Single-shot replay' : 'Virtual workspace'}
                    </p>
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-3 text-right">
                  <div>
                    <p className="text-caption text-muted">Composite</p>
                    <p className="font-mono-tabular text-lead font-semibold text-secondary-ink">
                      {trial.compositeScore !== null ? `${Math.round(trial.compositeScore)}/100` : '—'}
                    </p>
                  </div>
                  <div>
                    <p className="text-caption text-muted">Cost</p>
                    <p className="font-mono-tabular text-lead font-semibold text-secondary-ink">
                      {formatTrialCost(trial.costUsd)}
                    </p>
                  </div>
                  <div>
                    <p className="text-caption text-muted">Latency</p>
                    <p className="font-mono-tabular text-lead font-semibold text-secondary-ink">
                      {formatLatency(trial.latencyMs)}
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {trial.wasDowngraded ? (
              <Callout tone="warn" title="Budget downgrade occurred during this trial">
                Requested <strong className="font-semibold">{trial.modelId}</strong>, but the gateway served{' '}
                <strong className="font-semibold">{trial.servedModel ?? 'an economy model'}</strong>. This
                trial is excluded from primary leaderboard pass-rate averages.
              </Callout>
            ) : null}

            {trial.failureReason ? (
              <Callout tone="bad" title="Trial failure note">
                {trial.failureReason}
              </Callout>
            ) : null}

            {/* 3-Tab Switcher */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Segmented
                label="Trial audit sections"
                testId="eval-audit-tabs"
                value={tab}
                onChange={setTab}
                options={[
                  { id: 'expert', label: 'Expert review', testId: 'eval-audit-tab-expert' },
                  { id: 'diff', label: 'Code diff & verifiers', testId: 'eval-audit-tab-diff' },
                  {
                    id: 'trajectory',
                    label: 'Agent trajectory',
                    count: turns.length || trial.turnsCount,
                    testId: 'eval-audit-tab-trajectory',
                  },
                ]}
              />
              {firstTraceId ? (
                <button
                  type="button"
                  data-testid="btn-inspect-gateway-trace-header"
                  onClick={() => setActiveTraceId(firstTraceId)}
                  className="ledger-btn-secondary ledger-btn-sm"
                >
                  <Layers className="size-3.5 text-plot" aria-hidden="true" />
                  Inspect Gateway trace
                </button>
              ) : null}
            </div>

            {/* Tab 1: Expert review */}
            {tab === 'expert' ? (
              <div className="space-y-4" data-testid="eval-audit-panel-expert">
                {/* 4-Dimension Rubric RingsChart */}
                <div className="rounded-xl border border-line bg-card p-4">
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-body font-semibold text-secondary-ink">
                        Blind Expert Coding Agent rubric
                      </h3>
                      <p className="text-caption text-muted">
                        {trial.judgeRubric
                          ? `Evaluated blindly${judgeModelId ? ` by ${judgeModelId}` : ''} with model identity removed`
                          : 'Scored using deterministic compiler, import/path, and isolated test checks ($0 judge mode).'}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {trial.deterministicScore !== null ? (
                        <Chip tone="plain">Deterministic {Math.round(trial.deterministicScore)}/100</Chip>
                      ) : null}
                      {trial.judgeScore !== null ? (
                        <Chip tone="blue">Expert {Math.round(trial.judgeScore)}/100</Chip>
                      ) : null}
                    </div>
                  </div>

                  {trial.judgeRubric ? (
                    <div className="grid grid-cols-1 items-center gap-4 sm:grid-cols-[190px_1fr]">
                      <div className="mx-auto w-[180px]">
                        <RingsChart
                          label="Expert coding agent 4-dimension rubric scores"
                          rings={rubricRings}
                          height={176}
                        />
                      </div>
                      <div className="space-y-2.5">
                        {rubricRings.map((ring) => (
                          <div key={ring.id} className="space-y-1">
                            <div className="flex items-center justify-between text-small">
                              <span className="flex items-center gap-2 font-medium text-ink">
                                <span
                                  aria-hidden="true"
                                  style={{ background: ring.color }}
                                  className="size-2.5 rounded-[3px]"
                                />
                                {ring.label}
                              </span>
                              <span className="font-mono-tabular font-semibold text-secondary-ink">
                                {ring.display}
                              </span>
                            </div>
                            <div className="h-1.5 overflow-hidden rounded-full bg-well">
                              <div
                                style={{
                                  width: `${Math.max(2, Math.min(100, ring.value))}%`,
                                  background: ring.color,
                                }}
                                className="h-full rounded-full transition-[width] duration-300"
                              />
                            </div>
                          </div>
                        ))}
                        {trial.judgeRubric.summary ? (
                          <p className="pt-1 text-small text-mid">{trial.judgeRubric.summary}</p>
                        ) : null}
                      </div>
                    </div>
                  ) : (
                    <div className="rounded-lg bg-well/60 px-3.5 py-3 text-small text-mid">
                      No Expert Agent rubric recorded for this trial. Deterministic verifier score:{' '}
                      <strong className="font-mono-tabular font-semibold text-ink">
                        {trial.deterministicScore !== null ? `${Math.round(trial.deterministicScore)}/100` : '—'}
                      </strong>
                      .
                    </div>
                  )}
                </div>

                {/* Verified Hallucination Evidence */}
                <div className="rounded-xl border border-line bg-card p-4" data-testid="eval-hallucination-evidence">
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-body font-semibold text-secondary-ink">
                      Hallucination evidence
                    </h3>
                    <Chip tone={trial.hallucinations.length > 0 ? 'hot' : 'good'}>
                      {trial.hallucinations.length}{' '}
                      {trial.hallucinations.length === 1 ? 'finding' : 'findings'}
                    </Chip>
                  </div>

                  {trial.hallucinations.length === 0 ? (
                    <div className="flex items-center gap-2.5 rounded-xl border border-status-healthy-border bg-good-soft/60 px-3.5 py-3 text-small text-good">
                      <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
                      <span>
                        No fabricated packages, invented APIs, missing file paths, or contract errors detected.
                      </span>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {trial.hallucinations.map((item, idx) => (
                        <div
                          key={`${item.category}-${item.symbolOrPackage}-${idx}`}
                          data-testid={`hallucination-evidence-item-${idx}`}
                          className="rounded-xl border border-line bg-paper p-3"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Chip tone={item.source === 'deterministic' ? 'blue' : 'warn'}>
                              {item.source === 'deterministic' ? 'Deterministic' : 'Expert agent'}
                            </Chip>
                            <Chip tone={SEVERITY_TONE[item.severity]}>
                              {item.severity.charAt(0).toUpperCase() + item.severity.slice(1)}
                            </Chip>
                            <Chip tone="plain">{HALLUCINATION_CATEGORY_LABELS[item.category]}</Chip>
                            <code className="rounded bg-well px-1.5 py-0.5 font-mono-tabular text-caption font-semibold text-ink">
                              {item.symbolOrPackage}
                            </code>
                            {item.file ? (
                              <span className="ml-auto font-mono-tabular text-caption text-muted">
                                {item.file}
                              </span>
                            ) : null}
                          </div>
                          <p className="mt-2 text-small text-ink">{item.evidence}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Strengths & Risks */}
                {trial.judgeRubric &&
                (trial.judgeRubric.strengths.length > 0 || trial.judgeRubric.risks.length > 0) ? (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="rounded-xl border border-line bg-card p-3.5">
                      <h4 className="mb-2 flex items-center gap-1.5 text-small font-semibold text-good">
                        <CheckCircle2 className="size-4" aria-hidden="true" />
                        Strengths
                      </h4>
                      {trial.judgeRubric.strengths.length > 0 ? (
                        <ul className="space-y-1.5 text-small text-ink">
                          {trial.judgeRubric.strengths.map((s, i) => (
                            <li key={i} className="flex items-start gap-2">
                              <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--good-fill)]" />
                              <span>{s}</span>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="text-caption text-muted">No specific strengths noted.</p>
                      )}
                    </div>
                    <div className="rounded-xl border border-line bg-card p-3.5">
                      <h4 className="mb-2 flex items-center gap-1.5 text-small font-semibold text-warn">
                        <ShieldAlert className="size-4" aria-hidden="true" />
                        Risks & caveats
                      </h4>
                      {trial.judgeRubric.risks.length > 0 ? (
                        <ul className="space-y-1.5 text-small text-ink">
                          {trial.judgeRubric.risks.map((r, i) => (
                            <li key={i} className="flex items-start gap-2">
                              <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--warn-fill)]" />
                              <span>{r}</span>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="text-caption text-muted">No production risks flagged.</p>
                      )}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Tab 2: Code diff & verifiers */}
            {tab === 'diff' ? (
              <div className="space-y-4" data-testid="eval-audit-panel-diff">
                {/* Deterministic Verifier Status Strip */}
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  <div className="rounded-xl border border-line bg-paper p-3">
                    <p className="text-caption text-muted">Compiler</p>
                    <div className="mt-1 flex items-center gap-1.5">
                      {trial.compilePassed === true ? (
                        <Chip tone="good" icon={CheckCircle2}>
                          Compiled
                        </Chip>
                      ) : trial.compilePassed === false ? (
                        <Chip tone="bad" icon={XCircle}>
                          Compile failed
                        </Chip>
                      ) : (
                        <Chip tone="plain">Not checked</Chip>
                      )}
                    </div>
                  </div>
                  <div className="rounded-xl border border-line bg-paper p-3">
                    <p className="text-caption text-muted">Unit tests</p>
                    <p className="mt-1 font-mono-tabular text-body font-semibold text-secondary-ink">
                      {trial.testsTotal > 0
                        ? `${trial.testsPassed} / ${trial.testsTotal} passed`
                        : 'No test harness'}
                    </p>
                  </div>
                  <div className="rounded-xl border border-line bg-paper p-3">
                    <p className="text-caption text-muted">Safety check</p>
                    <div className="mt-1">
                      {trial.modelArmorVerdict ? (
                        <Chip
                          tone={
                            trial.modelArmorVerdict.toUpperCase() === 'BLOCKED'
                              ? 'bad'
                              : trial.modelArmorVerdict.toUpperCase() === 'ALLOWED'
                                ? 'good'
                                : 'warn'
                          }
                        >
                          {trial.modelArmorVerdict}
                        </Chip>
                      ) : (
                        <Chip tone="plain">Allowed</Chip>
                      )}
                    </div>
                  </div>
                  <div className="rounded-xl border border-line bg-paper p-3">
                    <p className="text-caption text-muted">Routing integrity</p>
                    <div className="mt-1">
                      {trial.wasDowngraded ? (
                        <Chip tone="warn">Downgraded</Chip>
                      ) : trial.errorCode ? (
                        <Chip tone="bad">{trial.errorCode}</Chip>
                      ) : (
                        <Chip tone="good">Requested model</Chip>
                      )}
                    </div>
                  </div>
                </div>

                {/* Syntax-tinted Unified Diff */}
                <div className="overflow-hidden rounded-xl border border-line bg-card">
                  <div className="flex items-center justify-between border-b border-line bg-head/70 px-3.5 py-2.5">
                    <span className="flex items-center gap-2 text-small font-semibold text-secondary-ink">
                      <GitCompare className="size-4 text-plot" aria-hidden="true" />
                      {diffLines.length > 0 ? 'Workspace patch diff' : 'Model response output'}
                    </span>
                    <span className="font-mono-tabular text-caption text-muted">
                      {diffLines.length > 0 ? `${diffLines.length} lines` : 'Single-shot output'}
                    </span>
                  </div>
                  {diffLines.length > 0 ? (
                    <pre
                      data-testid="eval-trial-diff-code"
                      className="max-h-[420px] overflow-auto p-3 font-mono-tabular text-caption leading-5"
                    >
                      {diffLines.map((line, i) => {
                        const isAdd = line.startsWith('+') && !line.startsWith('+++');
                        const isDel = line.startsWith('-') && !line.startsWith('---');
                        const isHunk = line.startsWith('@@') || line.startsWith('diff ') || line.startsWith('---') || line.startsWith('+++');
                        return (
                          <div
                            key={i}
                            className={cn(
                              'px-2 whitespace-pre',
                              isAdd && 'bg-good-soft/60 text-good',
                              isDel && 'bg-bad-soft/60 text-bad',
                              isHunk && 'bg-accent-subtle/60 font-semibold text-plot',
                              !isAdd && !isDel && !isHunk && 'text-ink',
                            )}
                          >
                            {line || ' '}
                          </div>
                        );
                      })}
                    </pre>
                  ) : trial.finalOutputText ? (
                    <pre
                      data-testid="eval-trial-output-text"
                      className="max-h-[420px] overflow-auto whitespace-pre-wrap p-3.5 font-mono-tabular text-caption leading-5 text-ink"
                    >
                      {trial.finalOutputText}
                    </pre>
                  ) : (
                    <div className="flex items-center gap-2 px-4 py-8 text-small text-muted">
                      <FileCode2 className="size-4" aria-hidden="true" />
                      No workspace edits or text output were recorded for this trial.
                    </div>
                  )}
                </div>
              </div>
            ) : null}

            {/* Tab 3: Agent trajectory */}
            {tab === 'trajectory' ? (
              <div className="space-y-4" data-testid="eval-audit-panel-trajectory">
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  <div className="rounded-xl border border-line bg-paper p-3">
                    <p className="text-caption text-muted">Turns</p>
                    <p className="mt-0.5 font-mono-tabular text-body font-semibold text-secondary-ink">
                      {trial.turnsCount}
                    </p>
                  </div>
                  <div className="rounded-xl border border-line bg-paper p-3">
                    <p className="text-caption text-muted">Tool calls</p>
                    <p className="mt-0.5 font-mono-tabular text-body font-semibold text-secondary-ink">
                      {trial.toolCallsCount} ({trial.toolErrorsCount} err)
                    </p>
                  </div>
                  <div className="rounded-xl border border-line bg-paper p-3">
                    <p className="text-caption text-muted">Tokens (in / out)</p>
                    <p className="mt-0.5 font-mono-tabular text-body font-semibold text-secondary-ink">
                      {formatTokens(trial.inputTokens)} / {formatTokens(trial.outputTokens)}
                    </p>
                  </div>
                  <div className="rounded-xl border border-line bg-paper p-3">
                    <p className="text-caption text-muted">Cached / thinking</p>
                    <p className="mt-0.5 font-mono-tabular text-body font-semibold text-secondary-ink">
                      {formatTokens(trial.cachedTokens)} / {formatTokens(trial.thinkingTokens)}
                    </p>
                  </div>
                </div>

                {trajectorySteps.length > 0 ? (
                  <div className="rounded-xl border border-line bg-card p-3.5">
                    <p className="mb-2 text-small font-semibold text-secondary-ink">
                      Turn-by-turn execution path
                    </p>
                    <RequestPath
                      label="Agent tool execution turns"
                      steps={trajectorySteps}
                      height={92}
                    />
                  </div>
                ) : null}

                {turns.length === 0 ? (
                  <div className="rounded-xl border border-line bg-paper px-4 py-6 text-center text-small text-muted">
                    No individual turn logs were recorded for this trial.
                  </div>
                ) : (
                  <ol className="space-y-3">
                    {turns.map((turn) => (
                      <li
                        key={turn.turnId}
                        data-testid={`eval-turn-${turn.turnIndex}`}
                        className="rounded-xl border border-line bg-card p-3.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="grid size-6 place-items-center rounded-md bg-accent-subtle font-mono-tabular text-caption font-semibold text-plot">
                              {turn.turnIndex + 1}
                            </span>
                            <span className="text-small font-semibold text-ink">
                              Turn {turn.turnIndex + 1}
                            </span>
                            <span className="font-mono-tabular text-caption text-muted">
                              {formatLatency(turn.latencyMs)} · {formatTrialCost(turn.costUsd)} ·{' '}
                              {formatTokens(turn.inputTokens)} in / {formatTokens(turn.outputTokens)} out
                            </span>
                            {turn.modelArmorVerdict ? (
                              <Chip
                                tone={
                                  turn.modelArmorVerdict.toUpperCase() === 'BLOCKED' ? 'bad' : 'plain'
                                }
                              >
                                {turn.modelArmorVerdict}
                              </Chip>
                            ) : null}
                          </div>
                          {turn.traceId ? (
                            <button
                              type="button"
                              data-testid={`btn-inspect-gateway-trace-${turn.turnIndex}`}
                              onClick={() => setActiveTraceId(turn.traceId)}
                              className="ledger-btn-secondary ledger-btn-sm"
                            >
                              <Cpu className="size-3.5 text-plot" aria-hidden="true" />
                              Inspect Gateway trace
                            </button>
                          ) : null}
                        </div>

                        {turn.toolCalls.length > 0 ? (
                          <div className="mt-2.5 space-y-1.5 border-t border-line pt-2.5">
                            {turn.toolCalls.map((call, idx) => {
                              const res = turn.toolResults[idx];
                              return (
                                <div
                                  key={`${turn.turnId}-call-${idx}`}
                                  className="rounded-lg border border-line bg-paper px-3 py-2"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <span className="flex items-center gap-1.5 font-mono-tabular text-caption font-semibold text-ink">
                                      <Terminal className="size-3.5 text-plot" aria-hidden="true" />
                                      {call.name}
                                    </span>
                                    {res ? (
                                      <Chip tone={res.ok ? 'good' : 'bad'}>
                                        {res.ok ? 'OK' : 'Error'}
                                      </Chip>
                                    ) : null}
                                  </div>
                                  {call.arguments && Object.keys(call.arguments).length > 0 ? (
                                    <p className="mt-1 truncate font-mono-tabular text-caption text-muted">
                                      {JSON.stringify(call.arguments)}
                                    </p>
                                  ) : null}
                                  {res?.error ? (
                                    <p className="mt-1 text-caption text-bad">{res.error}</p>
                                  ) : res?.output ? (
                                    <p className="mt-1 line-clamp-2 font-mono-tabular text-caption text-mid">
                                      {res.output}
                                    </p>
                                  ) : null}
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                          <p className="mt-2 flex items-center gap-1.5 text-caption text-muted">
                            <Code2 className="size-3.5" aria-hidden="true" />
                            Model produced final answer without tool calls.
                          </p>
                        )}
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            ) : null}
          </div>
        ) : null}
      </SlideOverDrawer>

      <TraceWaterfallDrawer traceId={activeTraceId} onClose={() => setActiveTraceId(null)} />
    </>
  );
}
