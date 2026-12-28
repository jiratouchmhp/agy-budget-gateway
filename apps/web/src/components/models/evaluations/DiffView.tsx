import { useMemo } from 'react';
import { cn } from '../../../utils/cn';

const MAX_LINES = 1500;

/** A code change with added and removed lines in colour. Very long changes are cut. */
export function DiffView({ diff, label, className }: { diff: string; label: string; className?: string }) {
  const lines = useMemo(() => diff.replace(/\n$/, '').split('\n'), [diff]);
  return (
    <pre
      aria-label={label}
      tabIndex={0}
      className={cn('max-h-[460px] overflow-auto rounded-xl border border-line bg-paper py-2 text-caption leading-5', className)}
    >
      <code className="block w-max min-w-full">
        {lines.slice(0, MAX_LINES).map((line, i) => (
          <span key={i} className={cn('block px-3 whitespace-pre', lineTone(line))}>
            {line || ' '}
          </span>
        ))}
        {lines.length > MAX_LINES ? (
          <span className="block px-3 pt-2 text-muted">{(lines.length - MAX_LINES).toLocaleString('en-US')} more lines</span>
        ) : null}
      </code>
    </pre>
  );
}

function lineTone(line: string): string {
  if (/^(diff |index |@@|--- |\+\+\+ )/.test(line)) return 'font-semibold text-muted';
  if (line.startsWith('+')) return 'bg-good-soft text-good';
  if (line.startsWith('-')) return 'bg-bad-soft text-bad';
  return 'text-ink';
}
