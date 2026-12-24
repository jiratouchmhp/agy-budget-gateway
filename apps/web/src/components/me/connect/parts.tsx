import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, Copy, type LucideIcon } from 'lucide-react';
import type { PortalCopy } from '../../../i18n/portalCopy';
import { cn } from '../../../utils/cn';
import { IconTile } from '../../ui/Chip';

/** Copies a text and says so for a moment. */
export function CopyButton({
  value,
  copy,
  label,
  copiedLabel,
  quiet = false,
  id,
  testId,
}: {
  value: string;
  copy: PortalCopy;
  /** "Copy" when left out. */
  label?: string;
  copiedLabel?: string;
  /** A text button instead of one with a frame. */
  quiet?: boolean;
  id?: string;
  testId?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const Icon = copied ? Check : Copy;
  return (
    <button
      type="button"
      id={id}
      data-testid={testId}
      onClick={() => {
        void navigator.clipboard?.writeText(value);
        setCopied(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1800);
      }}
      className={
        quiet
          ? 'inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded text-small font-medium text-plot hover:underline sm:min-h-0'
          : 'ledger-btn-secondary ledger-btn-sm shrink-0'
      }
    >
      <Icon className={cn('size-3.5', copied && 'text-good')} strokeWidth={1.75} aria-hidden="true" />
      <span aria-live="polite">{copied ? (copiedLabel ?? copy.common.copied) : (label ?? copy.common.copy)}</span>
    </button>
  );
}

/** A command to run, with its name and a copy button. */
export function Command({
  title,
  value,
  copy,
  copyLabel,
  copyId,
  copyTestId,
  testId,
  boxTestId,
}: {
  title: ReactNode;
  value: string;
  copy: PortalCopy;
  copyLabel?: string;
  copyId?: string;
  copyTestId?: string;
  testId?: string;
  boxTestId?: string;
}) {
  return (
    <div data-testid={boxTestId} className="min-w-0 rounded-xl border border-line bg-paper px-3.5 py-2.5">
      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0 text-small font-medium text-ink">{title}</span>
        <CopyButton quiet value={value} copy={copy} label={copyLabel} id={copyId} testId={copyTestId} />
      </div>
      <pre data-testid={testId} tabIndex={0} className="mt-1.5 overflow-x-auto pb-1 text-caption leading-relaxed text-ink">
        {value}
      </pre>
    </div>
  );
}

/** One of the two steps of connecting. */
export function Step({ number, title, note, children }: { number: number; title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-w-0 gap-3">
      <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-full bg-accent-subtle text-small font-semibold text-plot">
        {number}
      </span>
      <div className="min-w-0 flex-1 space-y-3">
        <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <h3 className="text-body font-semibold text-ink">{title}</h3>
          {note ? <span className="text-caption text-muted">{note}</span> : null}
        </div>
        {children}
      </div>
    </div>
  );
}

/** A row that opens to show more. */
export function Disclosure({
  icon,
  title,
  hint,
  id,
  testId,
  panelTestId,
  boxTestId,
  children,
}: {
  icon: LucideIcon;
  title: string;
  hint?: string;
  id?: string;
  testId?: string;
  panelTestId?: string;
  boxTestId?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div data-testid={boxTestId}>
      <button
        type="button"
        id={id}
        data-testid={testId}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-3 px-[18px] py-3 text-left transition-colors hover:bg-row-hover focus-visible:-outline-offset-2"
      >
        <IconTile icon={icon} tone="plain" size="sm" />
        <span className="min-w-0 flex-1">
          <span className="block text-body font-medium text-ink">{title}</span>
          {hint ? <span className="block text-small text-muted">{hint}</span> : null}
        </span>
        <ChevronDown aria-hidden="true" strokeWidth={1.75} className={cn('size-4 shrink-0 text-muted transition-transform', open && 'rotate-180')} />
      </button>
      {open ? (
        <div data-testid={panelTestId} className="anim-fade px-[18px] pt-1 pb-5 [--d:0ms]">
          {children}
        </div>
      ) : null}
    </div>
  );
}
