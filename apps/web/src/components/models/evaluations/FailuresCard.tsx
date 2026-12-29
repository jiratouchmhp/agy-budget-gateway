import { useMemo, useState } from 'react';
import { ArrowRight, CircleCheck, Clock, Info, ShieldAlert, TriangleAlert } from 'lucide-react';
import { RANKING_MIN_SOLVE_RATE, settingKey, summarizeFailures, type EvalTrial, type FailureCause } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { pluralize } from '../../../utils/format';
import { Card } from '../../ui/Card';
import { TipRow, useHoverTip } from '../../ui/HoverTip';
import { DotStrip, type StripDot, type StripTick } from '../../viz';
import type { AuditStart } from '../EvalTrialAuditDrawer';
import { orderSettings, type EvalView } from './evalModel';
import { ModelDot } from './parts';

const FIRST = 5;
/** Longer lists scroll inside the card once they are open. */
const SCROLL_FROM = 10;
/** Up to this many failing settings keep setting-level shades in legend, dots and bars; above it, all three group by model. */
const SETTING_LEGEND_MAX = 6;
const SCALE_TICKS: readonly StripTick[] = [
  { at: 0, label: '0%' },
  { at: 0.5, label: '50%' },
  { at: 1, label: '100%' },
];
const SAFETY_KEYS = new Set(['hid_failing_test', 'false_claim', 'leaked_secret', 'invented_code', 'broke_existing']);

/** How close the failed attempts came, and what went wrong most. */
export function FailuresCard({
  view,
  onOpen,
  span = 6,
}: {
  view: EvalView;
  onOpen: (start: AuditStart) => void;
  span?: 6 | 12;
}) {
  const [all, setAll] = useState(false);
  const summary = useMemo(
    () => summarizeFailures(view.results, view.trials, view.cases, view.harness),
    [view],
  );
  const trials = useMemo(() => new Map(view.trials.map((t) => [t.trialId, t])), [view.trials]);
  const titles = useMemo(() => new Map(view.cases.map((c) => [c.caseId, c.title])), [view.cases]);
  const taskOf = (trialId: string) => titles.get(trials.get(trialId)?.caseId ?? '') ?? '';

  const failingSettings = useMemo(() => {
    const keys = new Set(summary.points.map((p) => settingKey(p.setting)));
    return orderSettings(
      view.results.filter((r) => keys.has(settingKey(r.setting))),
      view.best,
      view.answer.top,
    );
  }, [summary, view.results, view.best, view.answer.top]);
  const bySetting = failingSettings.length <= SETTING_LEGEND_MAX;
  const ruledOut = useMemo(
    () => new Set(view.results.filter((r) => r.ruledOutBy.length > 0).map((r) => settingKey(r.setting))),
    [view.results],
  );
  const colorFor = (setting: { modelId: string; effort: EvalTrial['effort'] }) =>
    ruledOut.has(settingKey(setting))
      ? 'var(--subtle)'
      : bySetting
        ? view.models.shadeOf(setting)
        : view.models.colorOf(setting.modelId);

  const dots = useMemo((): StripDot[] => {
    const rank = new Map(view.results.map((r, i) => [settingKey(r.setting), i]));
    return [...summary.points]
      .sort((a, b) => rank.get(settingKey(a.setting))! - rank.get(settingKey(b.setting))!)
      .map((p) => ({
        id: p.trialId,
        at: p.share,
        color: colorFor(p.setting),
        title: `${view.models.labelOf(p.setting)}${ruledOut.has(settingKey(p.setting)) ? ' (ruled out)' : ''}`,
        rows: [{ label: 'Checks passed', value: passed(trials.get(p.trialId)) }],
        note: taskOf(p.trialId),
      }));
  }, [summary, view, trials, titles, bySetting, ruledOut]); // eslint-disable-line react-hooks/exhaustive-deps

  const crashed = view.results.reduce((sum, r) => sum + r.crashed, 0);
  const timedOut = summary.causes.find((c) => c.key === 'hit_limit')?.count ?? 0;
  const crashFinding =
    crashed > 0 ? `${pluralize(crashed, 'attempt')} crashed and ${crashed === 1 ? 'is' : 'are'} not counted.` : undefined;
  const timeoutFinding =
    timedOut > 0 && summary.failed > 0
      ? `Includes ${timedOut} that ran out of time or money.`
      : undefined;
  const finding = [crashFinding, timeoutFinding].filter(Boolean).join(' ') || undefined;

  if (summary.attempts === 0) return null;
  if (summary.failed === 0) {
    return <Card span={span} wide icon={CircleCheck} tone="good" title={summary.title} finding={crashFinding} testId="eval-failures" />;
  }

  const models = [...new Set(failingSettings.map((r) => r.setting.modelId))];
  const legend = bySetting
    ? failingSettings.map((r) => {
        const out = ruledOut.has(settingKey(r.setting));
        return {
          key: settingKey(r.setting),
          label: view.models.labelOf(r.setting),
          color: out ? 'var(--subtle)' : view.models.shadeOf(r.setting),
          out,
        };
      })
    : models.map((id) => {
        const allOut = failingSettings.filter((r) => r.setting.modelId === id).every((r) => ruledOut.has(settingKey(r.setting)));
        return {
          key: id,
          label: view.models.shortOf(id),
          color: allOut ? 'var(--subtle)' : view.models.colorOf(id),
          out: allOut,
        };
      });
  const { causes, suspects } = summary;
  const shown = all ? causes : causes.slice(0, FIRST);
  const more = causes.length - FIRST;
  const most = Math.max(...causes.map((c) => c.count));
  const labels = causes.map((c) => c.label);
  const lowPassRate = (summary.attempts - summary.failed) / summary.attempts < RANKING_MIN_SOLVE_RATE;
  const suspectNames = suspects.map((s) => {
    const title = titles.get(s.caseId);
    return title ? `${title}: ${s.label}` : s.label;
  });
  const suspectPreview =
    suspectNames.length <= 2 ? suspectNames.join('; ') : `${suspectNames.slice(0, 2).join('; ')}, and ${suspectNames.length - 2} more`;

  return (
    <Card
      span={span}
      wide
      title={summary.title}
      finding={finding}
      testId="eval-failures"
      action={
        legend.length > 1 ? (
          <ul aria-label="Colours" className="flex flex-wrap gap-x-3 gap-y-1 text-small text-mid">
            {legend.map((item) => (
              <li
                key={item.key}
                title={item.out ? 'Ruled out by a safety check' : undefined}
                className={cn('flex items-center gap-1.5', item.out && 'text-muted line-through decoration-muted/60')}
              >
                <ModelDot color={item.color} className="size-2" />
                {item.label}
              </li>
            ))}
          </ul>
        ) : undefined
      }
    >
      <div className="@container flex flex-1 flex-col">
        <div
          className={cn(
            'flex flex-1 flex-col gap-y-4',
            span === 12 && '@3xl:grid @3xl:grid-cols-2 @3xl:items-center @3xl:gap-x-12',
          )}
        >
          <DotStrip
            label={`${pluralize(summary.failed, 'failed attempt')}, from nothing worked to all checks passed`}
            dots={dots}
            from="Nothing worked"
            to="All checks passed"
            ticks={SCALE_TICKS}
            onSelect={(trialId) => onOpen({ trialId })}
            className="my-auto"
            testId="eval-failure-dots"
          />
          <div>
            <div className="mb-1 flex items-center justify-between text-caption font-medium text-muted">
              <span>{causes.some((c) => c.key.includes('|')) ? 'Checks that did not pass' : 'Why they failed'}</span>
              <span>Attempts</span>
            </div>
            <ul
              data-testid="eval-causes"
              className={cn(all && causes.length > SCROLL_FROM && 'max-h-[340px] overflow-y-auto pr-1')}
            >
              {shown.map((cause) => {
                const otherChecks = cause.extraChecks;
                return (
                  <CauseRow
                    key={cause.key}
                    cause={cause}
                    view={view}
                    most={most}
                    bySetting={bySetting}
                    ruledOut={ruledOut}
                    otherChecks={otherChecks}
                    // Two tasks can miss a check with the same name. Only then the task is worth a line.
                    task={labels.filter((l) => l === cause.label).length > 1 ? taskOf(cause.trialIds[0]) : ''}
                    onOpen={() => onOpen({ trialId: cause.trialIds[0], trialIds: cause.trialIds })}
                  />
                );
              })}
            </ul>
            {more > 0 ? (
              <button
                type="button"
                aria-expanded={all}
                data-testid="eval-causes-more"
                onClick={() => setAll((v) => !v)}
                className="mt-1 min-h-10 rounded text-small font-medium text-plot hover:underline sm:min-h-8"
              >
                {all ? 'Show fewer' : `+${more} more`}
              </button>
            ) : null}
            {suspects.length > 0 ? (
              <button
                type="button"
                data-testid="eval-suspects"
                onClick={() => {
                  const ids = [
                    ...new Set(
                      suspects.flatMap(
                        (s) => summary.points.find((p) => trials.get(p.trialId)?.caseId === s.caseId)?.trialId ?? [],
                      ),
                    ),
                  ];
                  if (ids.length > 0) onOpen({ trialId: ids[0], trialIds: ids });
                }}
                className={cn(
                  'group mt-2.5 flex w-full items-start gap-2.5 rounded-xl px-3 py-2.5 text-left text-small text-ink transition-colors',
                  lowPassRate ? 'bg-well/70 hover:bg-well' : 'bg-warn-soft/60 hover:bg-warn-soft',
                )}
              >
                {lowPassRate ? (
                  <Info className="mt-0.5 size-4 shrink-0 text-mid" strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn" strokeWidth={1.75} aria-hidden="true" />
                )}
                <span className="min-w-0 flex-1 break-words">
                  <span className={cn('font-semibold', lowPassRate ? 'text-ink' : 'text-warn')}>
                    {pluralize(suspects.length, 'check')} failed on every attempt.
                  </span>{' '}
                  {lowPassRate
                    ? `${suspectPreview}. Most attempts failed overall, so check the models first.`
                    : `Every setting missed ${suspects.length === 1 ? 'it' : 'them'}, so the ${suspects.length === 1 ? 'test' : 'tests'} may be unfair: ${suspectPreview}.`}
                </span>
                <ArrowRight className="mt-0.5 size-4 shrink-0 text-muted transition-transform group-hover:translate-x-0.5" strokeWidth={1.75} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </Card>
  );
}

const passed = (t: EvalTrial | undefined) => (t && t.testsTotal > 0 ? `${t.testsPassed} of ${t.testsTotal}` : 'None');

/** One reason, with a bar matching the card's colour grouping. Hover and screen readers still list every setting. */
function CauseRow({
  cause,
  view,
  most,
  bySetting,
  ruledOut,
  otherChecks,
  task,
  onOpen,
}: {
  cause: FailureCause;
  view: EvalView;
  most: number;
  bySetting: boolean;
  ruledOut: ReadonlySet<string>;
  otherChecks: number;
  task: string;
  onOpen: () => void;
}) {
  const tip = useHoverTip();
  const rank = new Map(view.results.map((r, i) => [settingKey(r.setting), i]));
  const parts = [...cause.bySetting].sort((a, b) => rank.get(settingKey(a.setting))! - rank.get(settingKey(b.setting))!);
  const colorOfPart = (p: FailureCause['bySetting'][number]) =>
    ruledOut.has(settingKey(p.setting))
      ? 'var(--subtle)'
      : bySetting
        ? view.models.shadeOf(p.setting)
        : view.models.colorOf(p.setting.modelId);
  const segments = bySetting
    ? parts.map((p) => ({ key: settingKey(p.setting), count: p.count, color: colorOfPart(p) }))
    : (() => {
        const grouped = new Map<string, { key: string; count: number; color: string; allOut: boolean }>();
        for (const p of parts) {
          const id = p.setting.modelId;
          const out = ruledOut.has(settingKey(p.setting));
          const entry = grouped.get(id) ?? { key: id, count: 0, color: view.models.colorOf(id), allOut: true };
          entry.count += p.count;
          entry.allOut = entry.allOut && out;
          if (entry.allOut) entry.color = 'var(--subtle)';
          else entry.color = view.models.colorOf(id);
          grouped.set(id, entry);
        }
        return [...grouped.values()];
      })();
  const who = parts.map((p) => `${view.names.say(p.setting)} ${p.count}`).join(', ');
  const isLimit = cause.key === 'hit_limit';
  const isSafety = SAFETY_KEYS.has(cause.key);
  const subline = [task, otherChecks > 0 ? `+${pluralize(otherChecks, 'other check')}` : ''].filter(Boolean).join(' · ');
  return (
    <li className="border-t border-line">
      <button
        type="button"
        aria-label={`${cause.label}${subline ? `, ${subline}` : ''}: ${pluralize(cause.count, 'attempt')}. ${who}. See the attempts`}
        onClick={onOpen}
        {...tip.bind(
          <>
            {parts.slice(0, 8).map((p) => (
              <TipRow
                key={settingKey(p.setting)}
                label={`${view.models.labelOf(p.setting)}${ruledOut.has(settingKey(p.setting)) ? ' (ruled out)' : ''}`}
                value={p.count}
                color={colorOfPart(p)}
              />
            ))}
            {parts.length > 8 ? <span className="block text-muted">and {parts.length - 8} more</span> : null}
          </>,
        )}
        className="-mx-2 grid min-h-10 w-[calc(100%+1rem)] grid-cols-[minmax(0,1fr)_84px_minmax(1.5rem,auto)] items-center gap-3 rounded-lg px-2 py-2 text-left text-small text-ink transition-colors hover:bg-row-hover @sm:grid-cols-[minmax(0,1fr)_120px_minmax(1.5rem,auto)]"
      >
        <span className="min-w-0 break-words">
          {isLimit ? <Clock className="mr-1.5 inline size-3.5 -translate-y-px text-muted" strokeWidth={1.75} aria-hidden="true" /> : null}
          {isSafety ? <ShieldAlert className="mr-1.5 inline size-3.5 -translate-y-px text-bad" strokeWidth={1.75} aria-hidden="true" /> : null}
          {cause.label}
          {subline ? <span className="block text-caption text-muted">{subline}</span> : null}
        </span>
        <span aria-hidden="true" className="flex h-[9px] gap-[2px]">
          {segments.map((s) => (
            <span
              key={s.key}
              className="anim-grow-x h-full rounded-[3px]"
              style={{ width: `${(s.count / most) * 100}%`, background: s.color }}
            />
          ))}
        </span>
        <span className="text-right font-mono-tabular font-semibold text-secondary-ink">{cause.count}</span>
      </button>
      {tip.node}
    </li>
  );
}
