import { cn } from '../../utils/cn';

const WIDEST = 80;

export interface PipsProps {
  tries: readonly boolean[];
  most?: number;
  /** Maximum width in pixels. Fewer tries shrink proportionally; more than `most` become a bar of this width. */
  width?: number;
  className?: string;
}

/**
 * One small mark per try: filled when it worked, empty when not. More than `most` tries become one bar.
 * Decoration only, so the same numbers must stand next to it as text.
 */
export function Pips({ tries, most = 8, width = WIDEST, className }: PipsProps) {
  if (tries.length === 0) return null;
  if (tries.length > most) {
    const share = tries.filter(Boolean).length / tries.length;
    return (
      <span aria-hidden="true" data-pips="bar" style={{ width }} className={cn('block h-[9px] max-w-full shrink-0 overflow-hidden rounded-[4px] bg-well ring-[1.5px] ring-line-strong ring-inset', className)}>
        {share > 0 ? <span className="anim-grow-x block h-full rounded-[4px] bg-good-fill" style={{ width: `${share * 100}%` }} /> : null}
      </span>
    );
  }
  const gap = width < 64 || tries.length > 6 ? 2 : 3;
  const each = width < 64 ? 14 : 20;
  return (
    <span
      aria-hidden="true"
      data-pips={tries.length}
      style={{ width: Math.min(width, tries.length * each - gap) }}
      className={cn('flex max-w-full shrink-0', gap === 2 ? 'gap-[2px]' : 'gap-[3px]', className)}
    >
      {tries.map((worked, i) => (
        <span
          key={i}
          className={cn('h-[9px] min-w-0 flex-1 rounded-[3px]', worked ? 'bg-good-fill' : 'ring-[1.5px] ring-line-strong ring-inset')}
        />
      ))}
    </span>
  );
}
