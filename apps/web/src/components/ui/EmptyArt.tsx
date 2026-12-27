import type { ReactNode } from 'react';
import { cn } from '../../utils/cn';

export type EmptyScene = 'chart' | 'list' | 'search' | 'done' | 'shield' | 'warn';

const card = { fill: 'var(--card)', stroke: 'var(--line-strong)', strokeWidth: 1.25 } as const;
const soft = { fill: 'var(--well)' } as const;

function Scene({ scene }: { scene: EmptyScene }) {
  if (scene === 'warn') {
    return (
      <>
        <rect x="38" y="20" width="104" height="64" rx="12" {...card} />
        <rect x="54" y="38" width="44" height="6" rx="3" {...soft} />
        <rect x="54" y="52" width="60" height="6" rx="3" {...soft} />
        <rect x="54" y="66" width="34" height="6" rx="3" {...soft} />
        <path
          d="M138 48 158 83a3 3 0 0 1-2.6 4.5h-34.8A3 3 0 0 1 118 83l20-35Z"
          fill="var(--card)"
          stroke="var(--card)"
          strokeWidth="4"
          strokeLinejoin="round"
        />
        <path
          d="M138 50 156 82a2.2 2.2 0 0 1-1.9 3.3h-32.2a2.2 2.2 0 0 1-1.9-3.3l18-32Z"
          fill="var(--warn-soft)"
          stroke="var(--warn-fill)"
          strokeWidth="2.2"
          strokeLinejoin="round"
        />
        <path d="M138 63v9.5" fill="none" stroke="var(--warn-fill)" strokeWidth="2.8" strokeLinecap="round" />
        <circle cx="138" cy="78.5" r="1.8" fill="var(--warn-fill)" />
      </>
    );
  }
  if (scene === 'shield') {
    return (
      <>
        <rect x="34" y="24" width="112" height="58" rx="12" {...card} />
        <rect x="46" y="38" width="24" height="5" rx="2.5" {...soft} />
        <rect x="46" y="49" width="18" height="5" rx="2.5" {...soft} />
        <rect x="46" y="60" width="22" height="5" rx="2.5" {...soft} />
        <rect x="112" y="38" width="22" height="5" rx="2.5" {...soft} />
        <rect x="112" y="49" width="18" height="5" rx="2.5" {...soft} />
        <rect x="112" y="60" width="24" height="5" rx="2.5" {...soft} />
        <path
          d="M90 12 120 23v24c0 19-13 31-30 38-17-7-30-19-30-38V23l30-11Z"
          fill="var(--card)"
          stroke="var(--viz-1)"
          strokeWidth="2.25"
          strokeLinejoin="round"
        />
        <path
          d="M90 19 113 27.5v19c0 14.5-10 24-23 29.5-13-5.5-23-15-23-29.5v-19L90 19Z"
          fill="var(--accent-subtle)"
        />
        <path
          d="m80 48 6.5 6.5L101 40"
          fill="none"
          stroke="var(--viz-1)"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </>
    );
  }
  if (scene === 'done') {
    return (
      <>
        <rect x="38" y="20" width="104" height="64" rx="12" {...card} />
        <rect x="54" y="38" width="44" height="6" rx="3" {...soft} />
        <rect x="54" y="52" width="60" height="6" rx="3" {...soft} />
        <rect x="54" y="66" width="34" height="6" rx="3" {...soft} />
        <circle cx="138" cy="74" r="19" fill="var(--good-soft)" stroke="var(--card)" strokeWidth="3" />
        <path d="m130 74 6 6 11-12" fill="none" stroke="var(--good-fill)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
      </>
    );
  }
  if (scene === 'list' || scene === 'search') {
    return (
      <>
        {[14, 40, 66].map((y, i) => (
          <g key={y} opacity={1 - i * 0.24}>
            <rect x={34 + i * 4} y={y} width={112 - i * 8} height="22" rx="8" {...card} />
            <circle cx={48 + i * 4} cy={y + 11} r="5.5" fill={i === 0 ? 'var(--heat-2)' : 'var(--heat-1)'} />
            <rect x={60 + i * 4} y={y + 5} width={50 - i * 8} height="5" rx="2.5" {...soft} />
            <rect x={60 + i * 4} y={y + 13} width={30 - i * 4} height="4" rx="2" {...soft} />
          </g>
        ))}
        {scene === 'search' ? (
          <g fill="none" stroke="var(--viz-1)" strokeWidth="3.5" strokeLinecap="round">
            <circle cx="134" cy="62" r="14" fill="var(--card)" />
            <path d="m145 73 9 9" />
          </g>
        ) : null}
      </>
    );
  }
  return (
    <>
      <rect x="28" y="10" width="124" height="78" rx="12" {...card} />
      {[32, 48, 64].map((y) => (
        <path key={y} d={`M40 ${y}H140`} stroke="var(--line)" strokeWidth="1" />
      ))}
      {[
        [46, 18],
        [66, 27],
        [86, 22],
        [106, 37],
        [126, 46],
      ].map(([x, h], i) => (
        <rect key={x} x={x} y={76 - h} width="11" height={h} rx="3" fill={i === 4 ? 'var(--viz-1)' : i > 2 ? 'var(--heat-2)' : 'var(--heat-1)'} />
      ))}
      <path
        d="M51 50 72 41 91 45 112 30 132 21"
        fill="none"
        stroke="var(--viz-1)"
        strokeWidth="2"
        strokeDasharray="1 6"
        strokeLinecap="round"
      />
    </>
  );
}

/** An empty place, drawn. Says what will appear here and offers one next step. */
export function EmptyArt({
  title,
  detail,
  action,
  scene = 'list',
  size = 'md',
  className,
}: {
  title: ReactNode;
  detail?: ReactNode;
  /** One button or link. */
  action?: ReactNode;
  scene?: EmptyScene;
  size?: 'sm' | 'md';
  className?: string;
}) {
  const width = size === 'sm' ? 132 : 180;
  return (
    <div
      data-empty=""
      className={cn(
        'anim-fade flex flex-1 flex-col items-center justify-center text-center [--d:0ms]',
        size === 'sm' ? 'px-4 py-6' : 'px-6 py-10',
        className,
      )}
    >
      <svg aria-hidden="true" width={width} height={(width * 100) / 180} viewBox="0 0 180 100">
        <ellipse cx="90" cy="92" rx="66" ry="6" fill="var(--well)" />
        <Scene scene={scene} />
      </svg>
      <p className="mt-3 text-body font-semibold text-secondary-ink">{title}</p>
      {detail ? <div className="mt-1 max-w-[52ch] text-small text-pretty text-mid">{detail}</div> : null}
      {action ? <div className="mt-4 flex flex-wrap justify-center gap-2">{action}</div> : null}
    </div>
  );
}
