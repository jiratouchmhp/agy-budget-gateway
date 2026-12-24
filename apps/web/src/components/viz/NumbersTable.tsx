import { cn } from '../../utils/cn';
import { useUiWords } from '../ui/words';

export interface VizTable {
  /** Column names. The first column is left aligned and the others right aligned unless `align` says otherwise. */
  columns: ReadonlyArray<string | { label: string; align?: 'left' | 'right' }>;
  /** Cells as people should read them. */
  rows: ReadonlyArray<ReadonlyArray<string | number>>;
}

/** The same values as the chart, as a table that scrolls inside the space of the chart. */
export function NumbersTable({ table, label, height }: { table: VizTable; label: string; height: number }) {
  const words = useUiWords();
  const columns = table.columns.map((c, i) => {
    const column = typeof c === 'string' ? { label: c } : c;
    return { label: column.label, right: 'align' in column && column.align ? column.align === 'right' : i > 0 };
  });
  return (
    <div
      data-viz-table=""
      role="region"
      aria-label={`${label}, ${words.asTable}`}
      tabIndex={0}
      className="overflow-auto rounded-xl border border-line focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-plot"
      style={{ maxHeight: Math.max(160, height) }}
    >
      <table className="w-full border-separate border-spacing-0 text-small font-mono-tabular">
        <thead>
          <tr>
            {columns.map((c, i) => (
              <th
                key={i}
                scope="col"
                className={cn(
                  'sticky top-0 border-b border-line bg-well px-3.5 py-2 text-caption font-medium whitespace-nowrap text-mid',
                  c.right ? 'text-right' : 'text-left',
                )}
              >
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row, r) => (
            <tr key={r} className="hover:bg-surface-hover">
              {row.map((cell, i) => (
                <td
                  key={i}
                  className={cn(
                    'border-line px-3.5 py-2 text-ink',
                    r < table.rows.length - 1 && 'border-b',
                    columns[i]?.right ? 'text-right whitespace-nowrap' : 'min-w-24 text-left',
                  )}
                >
                  {typeof cell === 'number' ? cell.toLocaleString('en-US') : cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
