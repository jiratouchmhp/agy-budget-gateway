import { useMemo } from 'react';
import type { VizTable } from './NumbersTable';
import { VizFrame, type VizBaseProps, type VizDrawing } from './VizFrame';
import { delay } from './parts';
import { clamp, heatLevel, maxOf, safe } from './scale';
import { count, fit, textWidth, type Format } from './text';

export interface MatrixAxisItem {
  key: string;
  label: string;
  subtitle?: string;
  /** Optional pre-formatted margin summary for this row or column. */
  summary?: string;
}

export interface MatrixCell {
  rowKey: string;
  colKey: string;
  value: number | null;
  /** Optional short inline text rendered directly inside the cell. */
  display?: string;
  /** Optional secondary details shown in the hover card. */
  meta?: ReadonlyArray<{ label: string; value: string }>;
}

export interface MatrixHeatmapProps extends VizBaseProps {
  rows: readonly MatrixAxisItem[];
  cols: readonly MatrixAxisItem[];
  cells: readonly MatrixCell[];
  /** `cobalt` uses `--heat-1..5`; `risk` uses a calm semantic green-to-red scale. */
  tone?: 'cobalt' | 'risk';
  /** Formats values in the hover card, table, and default inline cells. */
  format?: Format;
  /** Optional shorter formatter for inline cell labels. */
  cellFormat?: Format;
  /** Metric label shown in the hover card (default `'Value'`). */
  valueLabel?: string;
  /** Optional upper bound for color intensity scaling (e.g. `100` for percentages). */
  maxValue?: number;
  /** Render inline tabular numbers inside cells when there is room (default `true`). */
  showValues?: boolean;
  /** Show a summary column on the right margin. */
  showRowSummary?: boolean;
  /** Show a summary row along the bottom margin. */
  showColSummary?: boolean;
  rowSummaryLabel?: string;
  colSummaryLabel?: string;
  /** Makes every cell clickable. */
  onSelect?: (rowKey: string, colKey: string) => void;
  selected?: { rowKey: string; colKey: string } | null;
  /** Hide the Less-to-More legend key at the bottom right. */
  hideKey?: boolean;
}

const TOP_HEADER = 28;
const CELL_GAP = 3;

function cellPaint(
  value: number | null,
  max: number,
  tone: 'cobalt' | 'risk',
): { fill: string; text: string } {
  if (value === null || !Number.isFinite(value)) {
    return { fill: 'var(--well)', text: 'var(--muted)' };
  }
  const level = heatLevel(value, max);
  if (tone === 'risk') {
    if (value <= 0 || level === 0) return { fill: 'var(--good-soft)', text: 'var(--good)' };
    switch (level) {
      case 1:
        return { fill: 'color-mix(in srgb, var(--good-fill) 18%, var(--card))', text: 'var(--ink)' };
      case 2:
        return { fill: 'var(--warn-soft)', text: 'var(--warn)' };
      case 3:
        return { fill: 'var(--hot-soft)', text: 'var(--hot)' };
      case 4:
        return { fill: 'color-mix(in srgb, var(--hot-fill) 58%, var(--card))', text: 'var(--secondary-ink)' };
      default:
        return { fill: 'color-mix(in srgb, var(--bad-fill) 82%, var(--card))', text: 'var(--card)' };
    }
  }
  if (level === 0) return { fill: 'var(--well)', text: 'var(--muted)' };
  return {
    fill: `var(--heat-${level})`,
    text: level >= 4 ? 'var(--card)' : 'var(--ink)',
  };
}

function MatrixKey({ y, right, tone }: { y: number; right: number; tone: 'cobalt' | 'risk' }) {
  const lowLabel = tone === 'risk' ? 'Low' : 'Less';
  const highLabel = tone === 'risk' ? 'High' : 'More';
  const moreW = textWidth(highLabel);
  const swatches =
    tone === 'risk'
      ? [
          'var(--good-soft)',
          'var(--warn-soft)',
          'var(--hot-soft)',
          'color-mix(in srgb, var(--hot-fill) 58%, var(--card))',
          'color-mix(in srgb, var(--bad-fill) 82%, var(--card))',
        ]
      : ['var(--heat-1)', 'var(--heat-2)', 'var(--heat-3)', 'var(--heat-4)', 'var(--heat-5)'];
  const start = right - moreW - 6 - swatches.length * 15;
  return (
    <g>
      <text x={start - 6} y={y} textAnchor="end" className="fill-muted text-caption">
        {lowLabel}
      </text>
      {swatches.map((fill, i) => (
        <rect key={i} x={start + i * 15} y={y - 10} width={12} height={12} rx={3} fill={fill} />
      ))}
      <text x={right} y={y} textAnchor="end" className="fill-muted text-caption">
        {highLabel}
      </text>
    </g>
  );
}

/** Pure geometry builder for MatrixHeatmap (exported for unit tests). */
export function buildMatrixHeatmapDrawing(
  width: number,
  height: number,
  {
    rows,
    cols,
    cells,
    tone = 'cobalt',
    format = count,
    cellFormat,
    valueLabel = 'Value',
    maxValue,
    showValues = true,
    showRowSummary = false,
    showColSummary = false,
    rowSummaryLabel = 'Total',
    colSummaryLabel = 'Total',
    onSelect,
    selected,
    hideKey = false,
  }: Pick<
    MatrixHeatmapProps,
    | 'rows'
    | 'cols'
    | 'cells'
    | 'tone'
    | 'format'
    | 'cellFormat'
    | 'valueLabel'
    | 'maxValue'
    | 'showValues'
    | 'showRowSummary'
    | 'showColSummary'
    | 'rowSummaryLabel'
    | 'colSummaryLabel'
    | 'onSelect'
    | 'selected'
    | 'hideKey'
  >,
): VizDrawing {
  const rowCount = rows.length;
  const colCount = cols.length;
  const cellMap = new Map<string, MatrixCell>();
  for (const c of cells) {
    cellMap.set(`${c.rowKey}\u0000${c.colKey}`, c);
  }
  const cellAt = (r: number, c: number): MatrixCell | undefined =>
    cellMap.get(`${rows[r].key}\u0000${cols[c].key}`);

  const finiteValues = cells
    .map((c) => c.value)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const max = maxValue && maxValue > 0 ? maxValue : maxOf(finiteValues, 0);
  const inlineFmt = cellFormat ?? format;

  const hasSubtitles = rows.some((r) => Boolean(r.subtitle));
  const rowH = clamp(
    Math.floor((height - TOP_HEADER - (hideKey ? 8 : 26) - (showColSummary ? 32 : 0)) / Math.max(1, rowCount)),
    hasSubtitles ? 36 : 28,
    46,
  );
  const summaryRowH = showColSummary ? 30 : 0;
  const foot = hideKey ? 6 : 26;
  const computedHeight = TOP_HEADER + rowCount * rowH + (showColSummary ? summaryRowH + 8 : 0) + foot;

  const rowSummaries = showRowSummary
    ? rows.map((row, r) => {
        if (row.summary !== undefined) return row.summary;
        let sum = 0;
        let seen = false;
        for (let c = 0; c < colCount; c++) {
          const v = cellAt(r, c)?.value;
          if (typeof v === 'number' && Number.isFinite(v)) {
            sum += v;
            seen = true;
          }
        }
        return seen ? inlineFmt(sum) : '—';
      })
    : [];

  const colSummaries = showColSummary
    ? cols.map((col, c) => {
        if (col.summary !== undefined) return col.summary;
        let sum = 0;
        let seen = false;
        for (let r = 0; r < rowCount; r++) {
          const v = cellAt(r, c)?.value;
          if (typeof v === 'number' && Number.isFinite(v)) {
            sum += v;
            seen = true;
          }
        }
        return seen ? inlineFmt(sum) : '—';
      })
    : [];

  const maxRowText = Math.max(
    textWidth(colSummaryLabel, 600),
    ...rows.map((r) => Math.max(textWidth(r.label, 500, 13), r.subtitle ? textWidth(r.subtitle, 400, 12) : 0)),
  );
  const left = clamp(Math.ceil(maxRowText) + 14, 84, Math.max(96, Math.floor(width * 0.32)));
  const summaryColW = showRowSummary
    ? clamp(
        Math.ceil(Math.max(textWidth(rowSummaryLabel, 600), ...rowSummaries.map((s) => textWidth(s, 600)))) + 16,
        54,
        104,
      )
    : 0;
  const gridWidth = Math.max(40, width - left - summaryColW);
  const cellW = gridWidth / Math.max(1, colCount);

  const cellBox = (i: number) => {
    const r = Math.floor(i / colCount);
    const c = i % colCount;
    return {
      r,
      c,
      x: left + c * cellW + CELL_GAP / 2,
      y: TOP_HEADER + r * rowH + CELL_GAP / 2,
      w: Math.max(2, cellW - CELL_GAP),
      h: Math.max(2, rowH - CELL_GAP),
    };
  };

  const totalCells = rowCount * colCount;
  const showInline = showValues && cellW >= 34 && rowH >= 24;

  return {
    count: totalCells,
    start: 0,
    height: computedHeight,
    hit: (px, py) => {
      const c = Math.floor((px - left) / cellW);
      const r = Math.floor((py - TOP_HEADER) / rowH);
      if (c < 0 || c >= colCount || r < 0 || r >= rowCount) return null;
      return r * colCount + c;
    },
    move: (i, key) => {
      const r = Math.floor(i / colCount);
      const c = i % colCount;
      if (key === 'ArrowRight') return r * colCount + clamp(c + 1, 0, colCount - 1);
      if (key === 'ArrowLeft') return r * colCount + clamp(c - 1, 0, colCount - 1);
      if (key === 'ArrowDown') return clamp(r + 1, 0, rowCount - 1) * colCount + c;
      if (key === 'ArrowUp') return clamp(r - 1, 0, rowCount - 1) * colCount + c;
      return i;
    },
    point: (i) => {
      const { r, c, x, y, w } = cellBox(i);
      const row = rows[r];
      const col = cols[c];
      const cell = cellAt(r, c);
      const val = cell?.value;
      const paint = cellPaint(val ?? null, max, tone);
      return {
        x: x + w / 2,
        y,
        title: `${row.label} · ${col.label}`,
        rows: [
          {
            label: valueLabel,
            value:
              cell?.display ??
              (typeof val === 'number' && Number.isFinite(val) ? format(val) : 'No data'),
            color: paint.fill,
          },
          ...(cell?.meta ?? []),
        ],
        ...(onSelect ? { note: 'Click to filter or inspect' } : {}),
      };
    },
    mark: (i) => {
      const b = cellBox(i);
      return (
        <rect
          x={b.x - 1}
          y={b.y - 1}
          width={b.w + 2}
          height={b.h + 2}
          rx={Math.min(7, b.w / 3)}
          fill="none"
          className="stroke-secondary-ink"
          strokeWidth={1.75}
        />
      );
    },
    control: onSelect
      ? (i) => {
          const b = cellBox(i);
          const row = rows[b.r];
          const col = cols[b.c];
          return {
            rect: { x: b.x, y: b.y, w: b.w, h: b.h },
            onSelect: () => onSelect(row.key, col.key),
            pressed: selected?.rowKey === row.key && selected?.colKey === col.key,
            radius: 6,
          };
        }
      : undefined,
    svg: (
      <>
        {/* Column headers */}
        {cols.map((col, c) => (
          <text
            key={col.key}
            x={left + (c + 0.5) * cellW}
            y={TOP_HEADER - 10}
            textAnchor="middle"
            className="fill-muted text-caption font-medium"
          >
            {fit(col.label, Math.max(18, cellW - 4), 500)}
          </text>
        ))}

        {/* Row summary header */}
        {showRowSummary && (
          <text
            x={width - 2}
            y={TOP_HEADER - 10}
            textAnchor="end"
            className="fill-mid text-caption font-semibold"
          >
            {fit(rowSummaryLabel, summaryColW - 8, 600)}
          </text>
        )}

        {/* Row labels + optional row summaries */}
        {rows.map((row, r) => {
          const midY = TOP_HEADER + r * rowH + rowH / 2;
          return (
            <g key={row.key}>
              <text
                x={left - 10}
                y={row.subtitle ? midY - 2 : midY + 4}
                textAnchor="end"
                className="fill-ink text-small font-medium"
              >
                {fit(row.label, left - 12, 500, 13)}
              </text>
              {row.subtitle && (
                <text
                  x={left - 10}
                  y={midY + 13}
                  textAnchor="end"
                  className="fill-muted text-caption"
                >
                  {fit(row.subtitle, left - 12, 400, 12)}
                </text>
              )}
              {showRowSummary && (
                <text
                  x={width - 2}
                  y={midY + 4}
                  textAnchor="end"
                  className="fill-secondary-ink text-caption font-semibold"
                >
                  {fit(rowSummaries[r] ?? '—', summaryColW - 10, 600)}
                </text>
              )}
            </g>
          );
        })}

        {/* Summary divider */}
        {showRowSummary && (
          <line
            x1={left + gridWidth + 5}
            x2={left + gridWidth + 5}
            y1={TOP_HEADER}
            y2={TOP_HEADER + rowCount * rowH}
            className="stroke-line"
          />
        )}

        {/* Matrix cells */}
        {Array.from({ length: totalCells }, (_, i) => {
          const b = cellBox(i);
          const row = rows[b.r];
          const col = cols[b.c];
          const cell = cellAt(b.r, b.c);
          const val = cell?.value ?? null;
          const paint = cellPaint(val, max, tone);
          const isSelected = selected?.rowKey === row.key && selected?.colKey === col.key;
          const isDimmed = selected != null && !isSelected;
          const inlineText =
            cell?.display ??
            (typeof val === 'number' && Number.isFinite(val) ? inlineFmt(val) : '—');
          return (
            <g
              key={`${row.key}-${col.key}`}
              className="viz-fade viz-cell-transition"
              style={{
                ...delay(Math.min(420, b.r * 28 + b.c * 14)),
                opacity: isDimmed ? 0.42 : undefined,
              }}
            >
              <rect
                x={b.x}
                y={b.y}
                width={b.w}
                height={b.h}
                rx={Math.min(6, b.w / 4, b.h / 4)}
                fill={paint.fill}
                stroke={isSelected ? 'var(--plot)' : undefined}
                strokeWidth={isSelected ? 2 : undefined}
              />
              {showInline && (
                <text
                  x={b.x + b.w / 2}
                  y={b.y + b.h / 2 + 4}
                  textAnchor="middle"
                  className="text-caption font-medium"
                  style={{ fill: paint.text }}
                >
                  {fit(inlineText, b.w - 6, 500, 12)}
                </text>
              )}
            </g>
          );
        })}

        {/* Optional column summary footer */}
        {showColSummary && (
          <g>
            <line
              x1={left}
              x2={width}
              y1={TOP_HEADER + rowCount * rowH + 4}
              y2={TOP_HEADER + rowCount * rowH + 4}
              className="stroke-line"
            />
            <text
              x={left - 10}
              y={TOP_HEADER + rowCount * rowH + 22}
              textAnchor="end"
              className="fill-mid text-caption font-semibold"
            >
              {fit(colSummaryLabel, left - 12, 600)}
            </text>
            {cols.map((col, c) => (
              <text
                key={col.key}
                x={left + (c + 0.5) * cellW}
                y={TOP_HEADER + rowCount * rowH + 22}
                textAnchor="middle"
                className="fill-secondary-ink text-caption font-semibold"
              >
                {fit(colSummaries[c] ?? '—', Math.max(18, cellW - 4), 600)}
              </text>
            ))}
          </g>
        )}

        {/* Color key */}
        {!hideKey && width >= 240 && <MatrixKey y={computedHeight - 5} right={width} tone={tone} />}
      </>
    ),
  };
}

/** Generalized interactive rows × cols heatmap supporting cobalt and semantic risk ramps. */
export function MatrixHeatmap({
  rows,
  cols,
  cells,
  tone = 'cobalt',
  format = count,
  cellFormat,
  valueLabel = 'Value',
  maxValue,
  showValues = true,
  showRowSummary = false,
  showColSummary = false,
  rowSummaryLabel = 'Total',
  colSummaryLabel = 'Total',
  onSelect,
  selected,
  hideKey = false,
  table,
  ...frame
}: MatrixHeatmapProps) {
  const empty = rows.length === 0 || cols.length === 0;

  const fallbackTable = useMemo<VizTable | undefined>(() => {
    if (empty) return undefined;
    const cellMap = new Map(cells.map((c) => [`${c.rowKey}\u0000${c.colKey}`, c]));
    return {
      columns: [
        { label: 'Row', align: 'left' },
        ...cols.map((c) => ({ label: c.label, align: 'right' as const })),
        ...(showRowSummary ? [{ label: rowSummaryLabel, align: 'right' as const }] : []),
      ],
      rows: rows.map((row) => {
        const vals = cols.map((col) => {
          const cell = cellMap.get(`${row.key}\u0000${col.key}`);
          if (cell?.display) return cell.display;
          return typeof cell?.value === 'number' && Number.isFinite(cell.value)
            ? format(cell.value)
            : '—';
        });
        let rowSum = 0;
        let seen = false;
        if (showRowSummary && row.summary === undefined) {
          for (const col of cols) {
            const v = cellMap.get(`${row.key}\u0000${col.key}`)?.value;
            if (typeof v === 'number' && Number.isFinite(v)) {
              rowSum += safe(v);
              seen = true;
            }
          }
        }
        return [
          row.label,
          ...vals,
          ...(showRowSummary ? [row.summary ?? (seen ? format(rowSum) : '—')] : []),
        ];
      }),
    };
  }, [empty, rows, cols, cells, format, showRowSummary, rowSummaryLabel]);

  return (
    <VizFrame
      name="MatrixHeatmap"
      height={Math.max(180, TOP_HEADER + rows.length * 36 + (showColSummary ? 38 : 0) + (hideKey ? 8 : 28))}
      {...frame}
      table={table ?? fallbackTable}
      empty={empty}
      draw={(width, height) =>
        buildMatrixHeatmapDrawing(width, height, {
          rows,
          cols,
          cells,
          tone,
          format,
          cellFormat,
          valueLabel,
          maxValue,
          showValues,
          showRowSummary,
          showColSummary,
          rowSummaryLabel,
          colSummaryLabel,
          onSelect,
          selected,
          hideKey,
        })
      }
    />
  );
}
