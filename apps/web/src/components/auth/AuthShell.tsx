import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { PortalLocaleToggle, type PortalLocale } from '../../i18n/portalCopy';
import { cn } from '../../utils/cn';
import { AntigravityLogo } from '../icons/BrandIcons';
import { ThemeSegmentedToggle } from '../ThemeProvider';
import { IconTile } from '../ui/Chip';
import type { Tone } from '../ui/tones';

/** Logo and product name. On phones the name gives way to the buttons next to it. */
export function BrandMark() {
  return (
    <span className="flex min-w-0 items-center gap-2.5 text-lead font-semibold tracking-[-0.02em] text-secondary-ink">
      <AntigravityLogo size={24} className="shrink-0" />
      <span className="hidden truncate sm:inline">
        Antigravity <span className="font-normal text-mid">FinOps</span>
      </span>
      <span className="sr-only sm:hidden">Antigravity FinOps</span>
    </span>
  );
}

/** The page around everything a person sees before they are in the console: brand bar, one card, small print. */
export function AuthShell({
  testId,
  locale,
  onLocaleChange,
  footer,
  children,
}: {
  testId: string;
  /** Leave both out on screens that exist in one language only. */
  locale?: PortalLocale;
  onLocaleChange?: (next: PortalLocale) => void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      data-testid={testId}
      className="flex min-h-screen flex-col bg-canvas bg-[radial-gradient(56rem_26rem_at_50%_-6rem,var(--accent-subtle),transparent)] text-ink"
    >
      <header className="mx-auto flex h-[58px] w-full max-w-[1120px] items-center justify-between gap-3 px-4 sm:px-7">
        <BrandMark />
        <div className="flex shrink-0 items-center gap-2">
          <ThemeSegmentedToggle size="sm" />
          {locale && onLocaleChange ? <PortalLocaleToggle locale={locale} onChange={onLocaleChange} /> : null}
        </div>
      </header>
      <main className="mx-auto flex w-full max-w-[460px] flex-1 flex-col justify-center gap-4 px-4 py-8">{children}</main>
      {footer ? (
        <footer className="mx-auto flex w-full max-w-[1120px] flex-wrap items-center justify-center gap-x-4 gap-y-1 px-4 py-4 text-caption text-muted sm:justify-between sm:px-7">
          {footer}
        </footer>
      ) : null}
    </div>
  );
}

/** The card in the middle: what this is, then one thing to do. */
export function AuthCard({
  icon,
  tone = 'blue',
  title,
  detail,
  chip,
  testId,
  className,
  children,
}: {
  icon: LucideIcon;
  tone?: Tone;
  title: string;
  detail?: ReactNode;
  chip?: ReactNode;
  testId?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      data-testid={testId}
      className={cn('anim-rise rounded-2xl border border-line bg-card p-5 shadow-[var(--elevation-card)] sm:p-7', className)}
    >
      <div className="flex items-center justify-between gap-3">
        <IconTile icon={icon} tone={tone} size="lg" />
        {chip}
      </div>
      <h1 className="mt-4 text-title font-semibold tracking-[-0.025em] text-balance text-secondary-ink">{title}</h1>
      {detail ? <p className="mt-1 text-body text-mid">{detail}</p> : null}
      <div className="mt-5 space-y-4">{children}</div>
    </section>
  );
}
