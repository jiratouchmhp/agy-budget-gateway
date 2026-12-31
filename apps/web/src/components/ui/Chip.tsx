import type { ComponentType, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '../../utils/cn';
import { TONE_SOFT, type Tone } from './tones';

export type IconGlyph = ComponentType<{ className?: string; strokeWidth?: number }>;

/** A short label with a soft background, for a status or a comparison. */
export function Chip({
  tone = 'plain',
  icon: Icon,
  children,
  title,
  className,
}: {
  tone?: Tone;
  icon?: LucideIcon;
  children: ReactNode;
  title?: string;
  className?: string;
}) {
  return (
    <span
      title={title}
      className={cn(
        'inline-flex h-[22px] max-w-full items-center gap-1 rounded-full px-2 text-caption font-semibold whitespace-nowrap',
        TONE_SOFT[tone],
        className,
      )}
    >
      {Icon ? <Icon className="size-3 shrink-0" strokeWidth={2} aria-hidden="true" /> : null}
      <span className="truncate">{children}</span>
    </span>
  );
}

const TILE_SIZE = {
  sm: { box: 'size-7 rounded-lg', icon: 'size-3.5' },
  md: { box: 'size-[34px] rounded-[10px]', icon: 'size-[17px]' },
  lg: { box: 'size-11 rounded-[13px]', icon: 'size-[22px]' },
} as const;

/** An icon on a soft square. The words next to it carry the meaning, so it is hidden from screen readers. */
export function IconTile({
  icon: Icon,
  tone = 'blue',
  size = 'md',
  className,
}: {
  icon: IconGlyph;
  tone?: Tone;
  size?: keyof typeof TILE_SIZE;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn('grid shrink-0 place-items-center', TILE_SIZE[size].box, TONE_SOFT[tone], className)}
    >
      <Icon className={TILE_SIZE[size].icon} strokeWidth={1.75} />
    </span>
  );
}
