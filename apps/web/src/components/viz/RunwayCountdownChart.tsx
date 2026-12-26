import { useMemo } from 'react';
import type { VizTable } from './NumbersTable';
import { VizFrame, type VizBaseProps, type VizDrawing } from './VizFrame';
import { BASE_LABEL, Note, delay, stagger } from './parts';
import { clamp, safe } from './scale';
import { fit, money, percent, placeLabels, textWidth, type Format } from './text';

export type RunwayRiskLevel = 'exhausted' | 'critical' | 'warning' | 'healthy' | 'uncapped';

export interface RunwayCountdownItem {
  id: string;
  label: string;
  subtitle?: string;
  /** Projected days from today until 90% downgrade threshold (null if not projected). */
  daysToDowngrade: number | null;
  /** Projected days from today until 100% hard-stop cap (null if uncapped or safe). */
  daysToHardStop: number | null;
  /** Current utilization percentage (`0` to `100+`). */
  utilizationPct: number;
  /** Optional spend and budget context shown in the hover card. */
  spendUsd?: number;
  limitUsd?: number | null;
  dailyBurnRateUsd?: number;
  projectedOverrunUsd?: number;
  risk?: RunwayRiskLevel;
  /** Optional override text for the right-side days-left badge. */
  badge?: string;
}

export interface RunwayCountdownChartProps extends VizBaseProps {
  items: readonly RunwayCountdownItem[];
  /** Current elapsed day in the billing period (e.g., `14`). */
  daysElapsed: number;
  /** Total days in the billing period (e.g., `30` or `31`). */
  daysInMonth: number;
  /** Sort rows by urgency automatically (default `true`). */
  autoSort?: boolean;
  /** Format currency values inside the hover card (default `money`). */
  format?: Format;
  /** Makes every runway row clickable. */
  onSelect?: (id: string) => void;
  selectedId?: string | null;
}

const TOP = 26;
const ROW_H = 44;

function isNum(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function deriveRisk(item: RunwayCountdownItem, daysRemaining: number): RunwayRiskLevel {
  if (item.risk) return item.risk;
  if (item.limitUsd === null) return 'uncapped';
  if (item.utilizationPct >= 100 || (isNum(item.daysToHardStop) && item.daysToHardStop <= 0)) {
    return 'exhausted';
  }
  if (isNum(item.daysToHardStop) && item.daysToHardStop <= Math.min(5, daysRemaining)) {
    return 'critical';
  }
  if (
    (isNum(item.daysToHardStop) && item.daysToHardStop <= daysRemaining) ||
    (isNum(item.daysToDowngrade) && item.daysToDowngrade <= daysRemaining) ||
    item.utilizationPct >= 80
  ) {
    return 'warning';
  }
  return 'healthy';
}

function badgeFor(
  item: RunwayCountdownItem,
  risk: RunwayRiskLevel,
  daysRemaining: number,
): { text: string; bg: string; fg: string } {
  if (risk === 'uncapped') {
    return { text: item.badge ?? 'Uncapped', bg: 'var(--well)', fg: 'var(--muted)' };
  }
  if (risk === 'exhausted' || (isNum(item.daysToHardStop) && item.daysToHardStop <= 0)) {
    return { text: item.badge ?? 'Limit reached', bg: 'var(--bad-soft)', fg: 'var(--bad)' };
  }
  if (isNum(item.daysToHardStop) && item.daysToHardStop <= daysRemaining) {
    const d = Math.max(1, Math.ceil(item.daysToHardStop));
    return {
      text: item.badge ?? `${d}d left`,
      bg: risk === 'critical' ? 'var(--bad-soft)' : 'var(--hot-soft)',
      fg: risk === 'critical' ? 'var(--bad)' : 'var(--hot)',
    };
  }
  if (isNum(item.daysToDowngrade) && item.daysToDowngrade <= daysRemaining) {
    const d = Math.max(1, Math.ceil(item.daysToDowngrade));
    return {
      text: item.badge ?? `90% in ${d}d`,
      bg: 'var(--warn-soft)',
      fg: 'var(--warn)',
    };
  }
  return { text: item.badge ?? 'On track', bg: 'var(--good-soft)', fg: 'var(--good)' };
}

function urgencyScore(item: RunwayCountdownItem, daysRemaining: number): number {
  const risk = deriveRisk(item, daysRemaining);
  if (risk === 'uncapped') return 1_000_000;
  if (risk === 'exhausted') return -1_000 - safe(item.utilizationPct);
  if (isNum(item.daysToHardStop)) return item.daysToHardStop;
  if (isNum(item.daysToDowngrade)) return 1_000 + item.daysToDowngrade;
  return 10_000 - safe(item.utilizationPct);
}

/** Pure geometry builder for RunwayCountdownChart (exported for unit tests). */
export function buildRunwayCountdownDrawing(
  width: number,
  _height: number,
  {
    items,
    daysElapsed,
    daysInMonth,
    autoSort = true,
    format = money,
    onSelect,
    selectedId,
  }: Pick<
    RunwayCountdownChartProps,
    'items' | 'daysElapsed' | 'daysInMonth' | 'autoSort' | 'format' | 'onSelect' | 'selectedId'
  >,
): VizDrawing {
  const totalDays = Math.max(1, Math.round(safe(daysInMonth) || 30));
  const elapsed = clamp(safe(daysElapsed), 0, totalDays);
  const daysRemaining = Math.max(0, totalDays - elapsed);

  const ordered = autoSort
    ? [...items].sort((a, b) => urgencyScore(a, daysRemaining) - urgencyScore(b, daysRemaining))
    : [...items];

  const rows = ordered.map((item) => {
    const risk = deriveRisk(item, daysRemaining);
    return {
      item,
      risk,
      badge: badgeFor(item, risk, daysRemaining),
    };
  });

  const n = rows.length;
  const maxLabelW = Math.max(
    72,
    ...rows.map(({ item }) =>
      Math.max(
        textWidth(item.label, 500, 13),
        item.subtitle ? textWidth(item.subtitle, 400, 12) : 0,
      ),
    ),
  );
  const maxBadgeW = Math.max(
    64,
    ...rows.map(({ badge }) => textWidth(badge.text, 600, 12) + 18),
  );

  const left = clamp(Math.ceil(maxLabelW) + 14, 96, Math.max(108, Math.floor(width * 0.32)));
  const badgeColW = clamp(Math.ceil(maxBadgeW) + 10, 72, 128);
  const plotRight = Math.max(left + 72, width - badgeColW);
  const computedHeight = TOP + n * ROW_H + BASE_LABEL;
  const bottom = computedHeight - BASE_LABEL;

  const xOfDay = (day: number) => left + ((plotRight - left) * clamp(day, 0, totalDays)) / totalDays;
  const elapsedX = xOfDay(elapsed);

  const wantedDays = [1, Math.round(totalDays / 3), Math.round((totalDays * 2) / 3), totalDays].filter(
    (d, i, arr) => d >= 1 && d <= totalDays && arr.indexOf(d) === i,
  );
  const dayLabels = placeLabels(
    wantedDays.map((d) => ({ key: d, x: xOfDay(d), text: `Day ${d}` })),
    left,
    plotRight,
  );

  const hasSelected = selectedId !== undefined && selectedId !== null;

  return {
    count: n,
    start: 0,
    height: computedHeight,
    hit: (_px, py) => {
      const idx = Math.floor((py - TOP) / ROW_H);
      return idx < 0 || idx >= n ? null : idx;
    },
    point: (i) => {
      const { item, badge } = rows[i];
      const stopDay = isNum(item.daysToHardStop) ? elapsed + item.daysToHardStop : null;
      const anchorX = stopDay !== null ? xOfDay(Math.min(stopDay, totalDays)) : elapsedX;
      return {
        x: anchorX,
        y: TOP + i * ROW_H + ROW_H / 2,
        title: item.label,
        rows: [
          { label: 'Runway', value: badge.text, color: badge.fg },
          { label: 'Limit used', value: item.limitUsd === null ? 'Uncapped' : percent(safe(item.utilizationPct)) },
          ...(typeof item.spendUsd === 'number'
            ? [
                {
                  label: 'Spent',
                  value:
                    item.limitUsd && item.limitUsd > 0
                      ? `${format(item.spendUsd)} of ${format(item.limitUsd)}`
                      : format(item.spendUsd),
                },
              ]
            : []),
          ...(typeof item.dailyBurnRateUsd === 'number'
            ? [{ label: 'Daily pace', value: `${format(item.dailyBurnRateUsd)}/day` }]
            : []),
          ...(isNum(item.daysToDowngrade)
            ? [
                {
                  label: 'Downgrade threshold',
                  value: item.daysToDowngrade <= 0 ? 'Reached' : `In ${Math.ceil(item.daysToDowngrade)}d`,
                  color: 'var(--warn-fill)',
                },
              ]
            : []),
          ...(isNum(item.daysToHardStop)
            ? [
                {
                  label: 'Hard stop',
                  value: item.daysToHardStop <= 0 ? 'Reached' : `In ${Math.ceil(item.daysToHardStop)}d`,
                  color: 'var(--bad-fill)',
                },
              ]
            : []),
          ...(typeof item.projectedOverrunUsd === 'number' && item.projectedOverrunUsd > 0
            ? [{ label: 'Projected overrun', value: format(item.projectedOverrunUsd), color: 'var(--bad-fill)' }]
            : []),
        ],
        ...(item.subtitle ? { note: item.subtitle } : onSelect ? { note: 'Select to open policy' } : {}),
      };
    },
    mark: (i) => (
      <rect
        x={0}
        y={TOP + i * ROW_H + 2}
        width={width}
        height={ROW_H - 4}
        rx={8}
        fill="var(--plot)"
        opacity={0.07}
      />
    ),
    control: onSelect
      ? (i) => ({
          rect: { x: 0, y: TOP + i * ROW_H + 2, w: width, h: ROW_H - 4 },
          onSelect: () => onSelect(rows[i].item.id),
          pressed: selectedId === rows[i].item.id,
          radius: 8,
        })
      : undefined,
    svg: (
      <>
        {/* Vertical day gridlines */}
        {wantedDays.map((d) => (
          <line
            key={d}
            x1={xOfDay(d)}
            x2={xOfDay(d)}
            y1={TOP}
            y2={bottom}
            className={d === 1 || d === totalDays ? 'stroke-line-strong' : 'stroke-line'}
          />
        ))}

        {/* Bottom day axis labels */}
        {dayLabels.map((l) => (
          <text
            key={l.key}
            x={l.x}
            y={computedHeight - 6}
            textAnchor="middle"
            className="fill-muted text-caption"
          >
            {l.text}
          </text>
        ))}

        {/* Rows */}
        {rows.map(({ item, risk, badge }, i) => {
          const midY = TOP + i * ROW_H + ROW_H / 2;
          const barY = midY - 6;
          const barH = 12;
          const isDimmed = hasSelected && selectedId !== item.id;

          const downgradeDay =
            risk !== 'uncapped' && isNum(item.daysToDowngrade)
              ? clamp(elapsed + item.daysToDowngrade, 0, totalDays)
              : null;
          const downgradeVisible =
            downgradeDay !== null &&
            isNum(item.daysToDowngrade) &&
            elapsed + item.daysToDowngrade <= totalDays;

          const stopDay =
            risk !== 'uncapped' && isNum(item.daysToHardStop)
              ? clamp(elapsed + item.daysToHardStop, 0, totalDays)
              : null;
          const stopVisible =
            stopDay !== null && isNum(item.daysToHardStop) && elapsed + item.daysToHardStop <= totalDays;

          const elapsedFill =
            risk === 'exhausted'
              ? 'var(--bad-fill)'
              : risk === 'uncapped'
                ? 'var(--viz-0)'
                : item.utilizationPct >= 90
                  ? 'var(--warn-fill)'
                  : 'var(--viz-1)';

          const badgeW = Math.min(badgeColW - 8, Math.max(58, textWidth(badge.text, 600, 12) + 16));
          const badgeX = width - badgeW;

          return (
            <g
              key={item.id}
              className="viz-cell-transition"
              style={{ opacity: isDimmed ? 0.38 : undefined }}
            >
              {/* Scope label */}
              <text
                x={left - 10}
                y={item.subtitle ? midY - 1 : midY + 4}
                textAnchor="end"
                className="fill-ink text-small font-medium"
              >
                {fit(item.label, left - 12, 500, 13)}
              </text>
              {item.subtitle && (
                <text
                  x={left - 10}
                  y={midY + 13}
                  textAnchor="end"
                  className="fill-muted text-caption"
                >
                  {fit(item.subtitle, left - 12, 400, 12)}
                </text>
              )}

              {/* Full billing-month track */}
              <rect
                x={left}
                y={barY}
                width={plotRight - left}
                height={barH}
                rx={6}
                className="fill-well"
              />

              <g
                className="viz-grow-x"
                style={{ ...delay(stagger(i, n, 45, 280)), transformOrigin: `${left}px 0` }}
              >
                {/* Elapsed spend segment */}
                {elapsedX > left && (
                  <rect
                    x={left}
                    y={barY}
                    width={Math.max(4, elapsedX - left)}
                    height={barH}
                    rx={6}
                    fill={elapsedFill}
                    fillOpacity={risk === 'uncapped' ? 0.45 : 0.84}
                  />
                )}

                {/* Projected healthy runway segment after today */}
                {risk !== 'exhausted' && risk !== 'uncapped' && elapsed < totalDays && (
                  <>
                    {/* Safe / normal projected span up to downgrade or hard stop or month end */}
                    {(() => {
                      const nextMilestone = downgradeVisible
                        ? downgradeDay
                        : stopVisible
                          ? stopDay
                          : totalDays;
                      const x1 = elapsedX;
                      const x2 = xOfDay(nextMilestone);
                      return x2 > x1 ? (
                        <rect
                          x={x1}
                          y={barY + 2}
                          width={x2 - x1}
                          height={barH - 4}
                          rx={3}
                          fill="var(--viz-1)"
                          fillOpacity={0.22}
                        />
                      ) : null;
                    })()}

                    {/* Amber downgrade zone (90% -> 100% or month end) */}
                    {downgradeVisible && downgradeDay !== null && (
                      <rect
                        x={xOfDay(Math.max(elapsed, downgradeDay))}
                        y={barY + 1}
                        width={Math.max(
                          2,
                          xOfDay(stopVisible && stopDay !== null ? Math.max(downgradeDay, stopDay) : totalDays) -
                            xOfDay(Math.max(elapsed, downgradeDay)),
                        )}
                        height={barH - 2}
                        rx={3}
                        fill="var(--warn-fill)"
                        fillOpacity={0.45}
                      />
                    )}

                    {/* Red overrun zone after projected hard-stop */}
                    {stopVisible && stopDay !== null && stopDay < totalDays && (
                      <rect
                        x={xOfDay(stopDay)}
                        y={barY}
                        width={Math.max(2, plotRight - xOfDay(stopDay))}
                        height={barH}
                        rx={4}
                        fill="var(--bad-soft)"
                      />
                    )}
                  </>
                )}

                {/* Amber 90%-downgrade crossing tick */}
                {downgradeVisible && downgradeDay !== null && (
                  <g>
                    <line
                      x1={xOfDay(downgradeDay)}
                      x2={xOfDay(downgradeDay)}
                      y1={barY - 4}
                      y2={barY + barH + 4}
                      stroke="var(--warn-fill)"
                      strokeWidth={2.25}
                      strokeLinecap="round"
                    />
                    <circle
                      cx={xOfDay(downgradeDay)}
                      cy={barY - 4}
                      r={2.5}
                      fill="var(--warn-fill)"
                    />
                  </g>
                )}

                {/* Red 100%-hard-stop marker */}
                {(stopVisible || risk === 'exhausted') && (
                  <g>
                    {(() => {
                      const sx = risk === 'exhausted' ? elapsedX : xOfDay(stopDay ?? elapsed);
                      return (
                        <>
                          <line
                            x1={sx}
                            x2={sx}
                            y1={barY - 5}
                            y2={barY + barH + 5}
                            stroke="var(--bad-fill)"
                            strokeWidth={2.5}
                            strokeLinecap="round"
                          />
                          <circle
                            cx={sx}
                            cy={midY}
                            r={3.5}
                            fill="var(--bad-fill)"
                            className="stroke-card"
                            strokeWidth={1.5}
                          />
                        </>
                      );
                    })()}
                  </g>
                )}
              </g>

              {/* Days-left status badge */}
              <rect
                x={badgeX}
                y={midY - 10}
                width={badgeW}
                height={20}
                rx={10}
                fill={badge.bg}
              />
              <text
                x={badgeX + badgeW / 2}
                y={midY + 4}
                textAnchor="middle"
                className="text-caption font-semibold"
                style={{ fill: badge.fg }}
              >
                {fit(badge.text, badgeW - 10, 600, 12)}
              </text>
            </g>
          );
        })}

        {/* Current elapsed day vertical marker (drawn on top of all rows) */}
        <g className="viz-fade" style={delay(180)}>
          <line
            x1={elapsedX}
            x2={elapsedX}
            y1={TOP - 4}
            y2={bottom}
            stroke="var(--plot)"
            strokeWidth={1.75}
            strokeDasharray="3 3"
          />
          <Note
            x={clamp(elapsedX, left + 42, plotRight - 42)}
            y={TOP - 9}
            anchor="middle"
            color="var(--plot)"
          >
            {`Day ${Math.round(elapsed)} of ${totalDays}`}
          </Note>
        </g>
      </>
    ),
  };
}

/** Sorted horizontal budget runway countdown bars with elapsed-day, downgrade, and hard-stop markers. */
export function RunwayCountdownChart({
  items,
  daysElapsed,
  daysInMonth,
  autoSort = true,
  format = money,
  onSelect,
  selectedId,
  header,
  table,
  ...frame
}: RunwayCountdownChartProps) {
  const empty = items.length === 0;
  const totalDays = Math.max(1, Math.round(safe(daysInMonth) || 30));
  const elapsed = clamp(safe(daysElapsed), 0, totalDays);
  const daysRemaining = Math.max(0, totalDays - elapsed);

  const fallbackTable = useMemo<VizTable | undefined>(() => {
    if (empty) return undefined;
    const ordered = autoSort
      ? [...items].sort((a, b) => urgencyScore(a, daysRemaining) - urgencyScore(b, daysRemaining))
      : [...items];
    return {
      columns: [
        { label: 'Scope', align: 'left' },
        { label: 'Used', align: 'right' },
        { label: 'Downgrade ETA', align: 'right' },
        { label: 'Limit ETA', align: 'right' },
        { label: 'Status', align: 'right' },
      ],
      rows: ordered.map((item) => {
        const risk = deriveRisk(item, daysRemaining);
        const badge = badgeFor(item, risk, daysRemaining);
        return [
          item.label,
          item.limitUsd === null ? 'Uncapped' : percent(safe(item.utilizationPct)),
          isNum(item.daysToDowngrade)
            ? item.daysToDowngrade <= 0
              ? 'Reached'
              : `${Math.ceil(item.daysToDowngrade)}d`
            : '—',
          isNum(item.daysToHardStop)
            ? item.daysToHardStop <= 0
              ? 'Reached'
              : `${Math.ceil(item.daysToHardStop)}d`
            : '—',
          badge.text,
        ];
      }),
    };
  }, [empty, items, autoSort, daysRemaining]);

  const legend = !empty ? (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-mid">
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="inline-block h-3 w-0 border-l-2 border-dashed"
          style={{ borderColor: 'var(--plot)' }}
        />
        Elapsed day
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="inline-block h-3 w-[2.5px] rounded-full"
          style={{ backgroundColor: 'var(--warn-fill)' }}
        />
        Downgrade threshold
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="inline-block size-2.5 rounded-full"
          style={{ backgroundColor: 'var(--bad-fill)' }}
        />
        Hard stop
      </span>
    </div>
  ) : null;

  const combinedHeader =
    header || legend ? (
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        {header}
        {legend}
      </div>
    ) : undefined;

  return (
    <VizFrame
      name="RunwayCountdownChart"
      height={Math.max(160, TOP + items.length * ROW_H + BASE_LABEL)}
      {...frame}
      header={combinedHeader}
      table={table ?? fallbackTable}
      empty={empty}
      draw={(width, height) =>
        buildRunwayCountdownDrawing(width, height, {
          items,
          daysElapsed,
          daysInMonth,
          autoSort,
          format,
          onSelect,
          selectedId,
        })
      }
    />
  );
}
