import type { ReactNode } from 'react';
import { DonutChart, type DonutPart } from '../viz/RoundCharts';

/** A donut with its parts listed beside it, or below it when there is little room. Parts of zero are left out. */
export function DonutList({
  parts,
  centre,
  label,
  size = 142,
}: {
  parts: readonly DonutPart[];
  centre?: ReactNode;
  /** What the donut shows, for screen readers. */
  label: string;
  size?: number;
}) {
  const shown = parts.filter((p) => p.value > 0);
  return (
    <div className="my-auto flex flex-wrap items-center justify-center gap-x-[18px] gap-y-4">
      <div className="shrink-0" style={{ width: size }}>
        <DonutChart parts={shown} label={label} height={size} centre={centre} format={(v) => v.toLocaleString('en-US')} />
      </div>
      <ul className="min-w-0 flex-[1_1_130px] divide-y divide-line">
        {shown.map((p) => (
          <li key={p.id} className="flex items-center gap-2 py-[7px] text-small text-ink">
            <span aria-hidden="true" style={{ background: p.color }} className="size-[9px] shrink-0 rounded-[3px]" />
            <span className="min-w-0">{p.label}</span>
            <span className="ml-auto font-mono-tabular font-semibold">{p.display ?? p.value.toLocaleString('en-US')}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
