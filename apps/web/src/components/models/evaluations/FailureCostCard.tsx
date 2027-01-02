import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Pencil } from 'lucide-react';
import {
  DEFAULT_DEVELOPER_USD_PER_HOUR,
  RANKING_MIN_SOLVE_RATE,
  failureCost,
  settingKey,
  sharedTaskCount,
  type EvalSetting,
  type FailureCost,
  type FailureCostLine,
} from '@agy/shared';
import { useDisplayCurrency } from '../../../session';
import {
  formatDisplayCurrency,
  getActiveDisplayCurrency,
  isLocalDisplayCurrencyActive,
} from '../../../utils/format';
import { Card, Finding } from '../../ui/Card';
import { CrossoverChart, type CrossoverLine, type CrossoverSpan } from '../../viz';
import { isSolePick, usd, usdShort, type EvalView } from './evalModel';

const LOWEST_RATE = 10;
const HIGHEST_RATE = 500;
const STORAGE_KEY = 'agy.evals.developer-usd-per-hour';
/** A setting that is cheapest on a smaller part of the axis than this gets no line of its own. */
const WORTH_A_LINE = 0.08;
const MOST_LINES = 4;
const CHART_HEIGHT = 288;
/** Below this rate (or with only one solved attempt), comparing developer fix-time crossovers is misleading. */
const MIN_SOLVED = 2;

const allowed = (rate: number) => Number.isFinite(rate) && rate >= LOWEST_RATE && rate <= HIGHEST_RATE;

/** What a developer costs an hour, as this browser remembers it. */
export function readDeveloperRate(): number {
  try {
    const saved = Number(window.localStorage?.getItem(STORAGE_KEY));
    return allowed(saved) ? saved : DEFAULT_DEVELOPER_USD_PER_HOUR;
  } catch {
    return DEFAULT_DEVELOPER_USD_PER_HOUR;
  }
}

function saveDeveloperRate(rate: number) {
  try {
    window.localStorage?.setItem(STORAGE_KEY, String(rate));
  } catch {
    // The number then lasts until the page is closed.
  }
}

/** False when there are no shared tasks, no failures, or almost nothing was solved (e.g. a 1-of-20 run). */
export function hasFailureCost(view: EvalView): boolean {
  const usable = view.results.filter((r) => r.attempts > 0 && r.ruledOutBy.length === 0);
  return (
    usable.length > 1 &&
    sharedTaskCount(usable) > 0 &&
    usable.some((r) => r.solveRate >= RANKING_MIN_SOLVE_RATE && r.solved >= MIN_SOLVED) &&
    usable.some((r) => r.solved < r.attempts)
  );
}

/** Lower envelope of only the lines drawn on the chart, so the strip and crossing marks always match a visible line. */
export function drawnEnvelope(lines: readonly FailureCostLine[], end: number): CrossoverSpan[] {
  if (lines.length === 0 || end <= 0) return [];
  const EPS = 1e-9;
  let now = [...lines].sort(
    (a, b) => a.startUsd - b.startUsd || a.usdPerMinute - b.usdPerMinute || settingKey(a.setting).localeCompare(settingKey(b.setting)),
  )[0];
  const spans: CrossoverSpan[] = [{ id: settingKey(now.setting), from: 0, to: end }];
  for (;;) {
    const cur = spans[spans.length - 1];
    const next = lines
      .filter((l) => l.usdPerMinute < now.usdPerMinute - EPS)
      .map((l) => ({ line: l, at: (l.startUsd - now.startUsd) / (now.usdPerMinute - l.usdPerMinute) }))
      .filter((c) => c.at > cur.from + EPS && c.at < end - EPS)
      .sort((a, b) => a.at - b.at || a.line.usdPerMinute - b.line.usdPerMinute || settingKey(a.line.setting).localeCompare(settingKey(b.line.setting)))[0];
    if (!next) break;
    cur.to = next.at;
    spans.push({ id: settingKey(next.line.setting), from: next.at, to: end });
    now = next.line;
  }
  return spans;
}

function hiddenCheapestNote(cost: FailureCost, drawn: ReadonlySet<string>, view: EvalView): string {
  const hidden = cost.cheapest.filter((c) => !drawn.has(settingKey(c.setting)) && c.to - c.from > 1e-6);
  if (hidden.length === 0) return '';
  const modelIds = [...new Set(hidden.map((c) => c.setting.modelId))];
  const singleModel = hidden.length === 1 || modelIds.length === 1;
  const who =
    hidden.length === 1
      ? view.names.say(hidden[0].setting)
      : modelIds.length === 1
        ? view.names.model(modelIds[0])
        : `${hidden.length} other settings`;
  const verb = singleModel ? 'costs' : 'cost';
  const leading = hidden[0].from < 0.01 && hidden.every((c, i) => i === 0 || Math.abs(c.from - hidden[i - 1].to) < 1e-6);
  if (!leading) return `For a brief range, ${who} ${verb} less.`;
  const until = Math.max(1, Math.ceil(Math.max(...hidden.map((c) => c.to))));
  return until === 1 ? `Under a minute, ${who} ${verb} less.` : `Under ${until} min, ${who} ${verb} less.`;
}

function ruledOutNote(view: EvalView): string {
  const out = view.results.filter((r) => r.attempts > 0 && r.ruledOutBy.length > 0);
  if (out.length === 0) return '';
  const who = out.length === 1 ? view.names.say(out[0].setting) : `${out.length} settings`;
  return `${who} ${out.length === 1 ? 'is' : 'are'} left out for failing a safety check.`;
}

/** The lines worth drawing: the recommended one, both sides of the switch, the top score, and who is cheapest for a while. */
export function linesToDraw(view: EvalView, cost: FailureCost): EvalSetting[] {
  const chosen = new Map<string, EvalSetting>();
  const add = (setting?: EvalSetting | null) => setting && chosen.set(settingKey(setting), setting);
  add(view.best?.setting);
  const after = cost.switchAt === null ? -1 : cost.cheapest.findIndex((c) => c.from === cost.switchAt);
  if (after > 0) {
    add(cost.cheapest[after - 1].setting);
    add(cost.cheapest[after].setting);
  }
  add(view.answer.top?.setting);
  for (const c of [...cost.cheapest].sort((a, b) => b.to - b.from - (a.to - a.from))) {
    if (chosen.size < MOST_LINES && (c.to - c.from) / cost.minutes >= WORTH_A_LINE) add(c.setting);
  }
  if (chosen.size < 2) {
    // One setting is always cheapest. The next cheapest shows by how much.
    const at = (l: FailureCost['lines'][number]) => l.startUsd + (l.usdPerMinute * cost.minutes) / 2;
    add([...cost.lines].sort((a, b) => at(a) - at(b)).find((l) => !chosen.has(settingKey(l.setting)))?.setting);
  }
  return [...chosen.values()];
}

const dollars = (v: number) => {
  const local = isLocalDisplayCurrencyActive() ? v * getActiveDisplayCurrency().rate : v;
  return local >= 10 ? formatDisplayCurrency(v, { decimals: 0 }) : usd(v);
};
const dollarTick = (v: number) => {
  if (v === 0) return formatDisplayCurrency(0, { decimals: 0 });
  const local = isLocalDisplayCurrencyActive() ? v * getActiveDisplayCurrency().rate : v;
  return local >= 10_000 ? formatDisplayCurrency(v, { compact: true }) : usdShort(v);
};

/** What 100 tasks cost once a developer has to fix the failed ones. */
export function FailureCostCard({ view, span = 6 }: { view: EvalView; span?: 6 | 12 }) {
  useDisplayCurrency();
  const [rate, setRate] = useState(readDeveloperRate);
  const cost = useMemo(() => failureCost(view.results, rate, view.names), [view, rate]);
  if (!cost || !hasFailureCost(view)) return null;

  const drawn = new Set(linesToDraw(view, cost).map(settingKey));
  const best = view.best && isSolePick(view, view.best) ? settingKey(view.best.setting) : null;
  const drawnLines = cost.lines.filter((l) => drawn.has(settingKey(l.setting)));
  const stripSpans = drawnEnvelope(drawnLines, cost.minutes);
  const marks = stripSpans.slice(1).map((span) => ({
    at: span.from,
    text: `${Math.max(1, Math.round(span.from))} min`,
    primary: cost.switchAt !== null ? Math.abs(span.from - cost.switchAt) < 1e-6 : false,
  }));
  const uncertain = cost.mayBeLuck || view.answer.state === 'too_few';
  const pluralGaps = cost.title.startsWith('If those gaps');
  const luckNote = uncertain ? (pluralGaps ? ' **The gaps may be luck.**' : ' **The gap may be luck.**') : '';
  const notes = [hiddenCheapestNote(cost, drawn, view), ruledOutNote(view)].filter(Boolean).join(' ');
  const lines = cost.lines.map(
    (l): CrossoverLine => ({
      id: settingKey(l.setting),
      label: view.models.labelOf(l.setting),
      color: view.models.shadeOf(l.setting),
      start: l.startUsd,
      slope: l.usdPerMinute,
      strong: best !== null && settingKey(l.setting) === best,
      drawn: drawn.has(settingKey(l.setting)),
    }),
  );
  return (
    <Card
      span={span}
      wide
      title={cost.title}
      testId="eval-failure-cost"
      action={
        <DeveloperRate
          rate={rate}
          onChange={(next) => {
            setRate(next);
            saveDeveloperRate(next);
          }}
        />
      }
    >
      <Finding text={`Cost of 100 tasks, developer time included.${luckNote}`} className="-mt-1.5 mb-2" />
      <FreeHeight least={CHART_HEIGHT}>
        {(height) => (
          <CrossoverChart
            label="Cost of 100 tasks for each setting, by the minutes a developer loses on a failed task"
            height={height}
            lines={lines}
            lowest={stripSpans}
            allLowest={cost.cheapest.map((c) => ({ id: settingKey(c.setting), from: c.from, to: c.to }))}
            end={cost.minutes}
            marks={marks}
            xLabel="Minutes a developer loses on a failed task"
            lowestLabel="cheapest"
            yFormat={dollars}
            yTickFormat={dollarTick}
            readTitle={(minutes) => (minutes === 1 ? '1 minute lost on a failed task' : `${minutes} minutes lost on a failed task`)}
            testId="eval-failure-cost-chart"
          />
        )}
      </FreeHeight>
      {notes ? <p className="mt-2.5 text-small text-muted">{notes}</p> : null}
    </Card>
  );
}

/** Gives a chart the height that is left, so that two cards in a row end at the same line. */
function FreeHeight({ least, children }: { least: number; children: (height: number) => ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(least);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setHeight(Math.max(least, Math.floor(el.clientHeight)));
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(el);
    return () => watcher.disconnect();
  }, [least]);
  return (
    <div ref={ref} className="relative flex-1" style={{ minHeight: least }}>
      <div className="absolute inset-0">{children(height)}</div>
    </div>
  );
}

/** "Developer: $60 an hour", where the number can be typed over (canonical USD input). */
function DeveloperRate({ rate, onChange }: { rate: number; onChange: (rate: number) => void }) {
  const { currency } = useDisplayCurrency();
  const isLocal = currency !== 'USD';
  const [text, setText] = useState(String(rate));
  useEffect(() => setText(String(rate)), [rate]);
  return (
    <label
      title={isLocal ? `Entered in USD (about ${formatDisplayCurrency(rate, { decimals: 0 })} an hour)` : undefined}
      className="group inline-flex min-h-10 cursor-text items-center rounded-[9px] border border-line bg-card px-3 text-small font-medium whitespace-nowrap text-ink shadow-[var(--elevation-button)] transition-[border-color,box-shadow] duration-150 focus-within:border-plot focus-within:shadow-[0_0_0_3px_color-mix(in_srgb,var(--plot)_16%,transparent)] hover:border-line-strong sm:min-h-8"
    >
      Developer: {isLocal ? 'USD ' : ''}$
      <input
        type="number"
        inputMode="numeric"
        min={LOWEST_RATE}
        max={HIGHEST_RATE}
        step={5}
        aria-label="What a developer costs an hour, in US dollars"
        data-testid="eval-developer-rate"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          if (allowed(e.target.valueAsNumber)) onChange(Math.round(e.target.valueAsNumber));
        }}
        onBlur={() => {
          const typed = Number(text);
          const next =
            text.trim() && Number.isFinite(typed)
              ? Math.round(Math.min(HIGHEST_RATE, Math.max(LOWEST_RATE, typed)))
              : rate;
          setText(String(next));
          if (next !== rate) onChange(next);
        }}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        style={{ width: `${Math.max(2, text.length)}ch` }}
        className="[appearance:textfield] bg-transparent p-0 font-mono-tabular font-semibold text-secondary-ink outline-none [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
      />
      <span>&nbsp;an hour</span>
      <Pencil className="ml-2 size-3 text-muted transition-colors group-hover:text-ink" strokeWidth={1.75} aria-hidden="true" />
    </label>
  );
}
