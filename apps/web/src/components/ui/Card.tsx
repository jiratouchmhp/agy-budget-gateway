import { Fragment, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Info, type LucideIcon } from 'lucide-react';
import { cn } from '../../utils/cn';
import { IconTile } from './Chip';
import { Popover } from './Popover';
import type { Tone } from './tones';
import { useUiWords } from './words';

/** Twelve columns that follow the width of the page. Put `Card`s in it. */
export function Grid({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('card-grid-box', className)}>
      <div className="card-grid">{children}</div>
    </div>
  );
}

/** Text in which `**double stars**` mark the part that matters. */
export function Marked({ text }: { text: string }) {
  return text.split('**').map((part, i) =>
    i % 2 === 1 ? (
      <strong key={i} className="font-semibold text-ink">
        {part}
      </strong>
    ) : (
      <Fragment key={i}>{part}</Fragment>
    ),
  );
}

/** One sentence. `**double stars**` mark the part that matters. */
export function Finding({ text, className }: { text: string; className?: string }) {
  return (
    <p className={cn('text-small text-mid', className)}>
      <Marked text={text} />
    </p>
  );
}

/** Holds the longer explanation of something. Opens on hover, focus and click. */
export function InfoButton({ label, text }: { label: string; text: ReactNode }) {
  const [open, setOpen] = useState(false);
  const pinned = useRef(false);
  const ref = useRef<HTMLButtonElement>(null);
  const id = useId();
  const close = () => {
    pinned.current = false;
    setOpen(false);
  };
  return (
    <>
      <button
        ref={ref}
        type="button"
        aria-label={label}
        aria-describedby={open ? id : undefined}
        aria-expanded={open}
        onPointerEnter={(e) => e.pointerType === 'mouse' && setOpen(true)}
        onPointerLeave={(e) => e.pointerType === 'mouse' && !pinned.current && setOpen(false)}
        onBlur={close}
        onClick={() => {
          pinned.current = !pinned.current;
          setOpen(pinned.current);
        }}
        className="relative grid size-[26px] shrink-0 place-items-center rounded-lg text-muted transition-colors before:absolute before:-inset-[7px] hover:bg-well hover:text-ink sm:before:hidden"
      >
        <Info className="size-[15px]" strokeWidth={1.75} aria-hidden="true" />
      </button>
      {open ? (
        <Popover
          anchor={ref}
          align="center"
          id={id}
          role="tooltip"
          onClose={close}
          className="pointer-events-none max-w-[280px] px-3 py-2.5 text-small text-mid"
        >
          {text}
        </Popover>
      ) : null}
    </>
  );
}

export interface CardProps {
  /** Columns out of twelve on a wide page. */
  span?: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 12;
  /** Take the full row at medium width instead of half. */
  wide?: boolean;
  icon?: LucideIcon;
  tone?: Tone;
  title?: ReactNode;
  /** One short sentence with what the chart shows. Leave it out when there is nothing worth saying. */
  finding?: string | null;
  /** The longer explanation, behind the info button. */
  info?: ReactNode;
  /** A link, a small button or a `Segmented`, top right. */
  action?: ReactNode;
  /** No padding around the content, for tables and `KpiTabs`. */
  flush?: boolean;
  /** Lifts under the pointer. Only for a card that is itself a link or a button. */
  lift?: boolean;
  /** Name for screen readers when there is no title. */
  label?: string;
  testId?: string;
  id?: string;
  className?: string;
  children?: ReactNode;
}

/** The box everything on a page sits in: a title, one finding, then the picture. */
export function Card({
  span = 12,
  wide,
  icon,
  tone = 'blue',
  title,
  finding,
  info,
  action,
  flush,
  lift,
  label,
  testId,
  id,
  className,
  children,
}: CardProps) {
  const titleId = useId();
  const words = useUiWords();
  return (
    <section
      id={id}
      data-testid={testId}
      data-span={span}
      data-wide={wide || span === 12 ? '' : undefined}
      aria-labelledby={title ? titleId : undefined}
      aria-label={title ? undefined : label}
      style={{ '--span': span } as CSSProperties}
      className={cn(
        'anim-rise flex flex-col rounded-2xl border border-line bg-card shadow-[var(--elevation-card)]',
        lift &&
          'transition-[box-shadow,transform,border-color] duration-200 hover:-translate-y-0.5 hover:border-line-strong hover:shadow-[var(--elevation-card-hover)]',
        className,
      )}
    >
      {title ? (
        <div className={cn('flex flex-wrap items-start gap-x-3 gap-y-2 px-[18px] pt-4', flush && 'pb-3.5')}>
          <div className="flex min-w-0 flex-[1_1_180px] items-start gap-3">
            {icon ? <IconTile icon={icon} tone={tone} /> : null}
            <div className={cn('min-w-0', icon && !finding && 'pt-[7px]')}>
              <h2 id={titleId} className="text-body font-semibold text-balance text-secondary-ink">
                {title}
              </h2>
              {finding ? <Finding text={finding} className="mt-px" /> : null}
            </div>
          </div>
          {action || info ? (
            <div className="flex max-w-full items-center gap-1.5 text-small">
              {action}
              {info ? <InfoButton label={typeof title === 'string' ? words.about(title) : words.aboutCard} text={info} /> : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {children === undefined || children === null ? (
        <div className="pb-4" />
      ) : (
        <div className={cn('flex min-w-0 flex-1 flex-col', !flush && 'px-[18px] pt-3.5 pb-[18px]')}>{children}</div>
      )}
    </section>
  );
}

/** The answer to "how are we doing?", in one line at the top of a page. */
export function Outlook({
  icon,
  tone = 'blue',
  title,
  detail,
  action,
  testId,
}: {
  icon: LucideIcon;
  tone?: Tone;
  title: ReactNode;
  detail?: ReactNode;
  action?: ReactNode;
  testId?: string;
}) {
  return (
    <div data-testid={testId} className="anim-rise flex flex-wrap items-center gap-x-6 gap-y-3">
      <div className="flex min-w-0 flex-[1_1_280px] items-center gap-3.5">
        <IconTile icon={icon} tone={tone} size="lg" />
        <div className="min-w-0">
          <h2 className="text-title font-semibold tracking-[-0.025em] text-balance text-secondary-ink">{title}</h2>
          {detail ? <p className="mt-0.5 text-body text-mid [&_b]:font-semibold [&_b]:text-ink">{detail}</p> : null}
        </div>
      </div>
      {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
    </div>
  );
}
