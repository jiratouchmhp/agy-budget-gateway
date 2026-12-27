import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { UserRole } from '@agy/shared';
import { Check, ChevronDown, Copy, RefreshCw, Search, X, type LucideIcon } from 'lucide-react';
import { getPaginatedUsers } from '../../api/client';
import { cn } from '../../utils/cn';
import { IconTile } from '../ui/Chip';
import { Face } from '../ui/Face';
import { Finding } from '../ui/Card';
import type { Tone } from '../ui/tones';

/** Keeps what is typed at once and passes it on when typing pauses. */
export function useSearchBox(value: string, commit: (next: string) => void, delayMs = 200) {
  const [text, setText] = useState(value);
  const timer = useRef<number | null>(null);
  const commitRef = useRef(commit);
  commitRef.current = commit;

  useEffect(() => setText(value), [value]);
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const change = useCallback(
    (next: string) => {
      setText(next);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => commitRef.current(next.trim()), delayMs);
    },
    [delayMs],
  );
  return [text, change] as const;
}

export function SearchField({
  id,
  testId,
  label,
  placeholder,
  value,
  onChange,
  clearLabel,
  className = 'w-full sm:w-64',
}: {
  id?: string;
  testId?: string;
  label: string;
  placeholder: string;
  value: string;
  onChange: (next: string) => void;
  clearLabel: string;
  className?: string;
}) {
  return (
    <div className={cn('relative', className)}>
      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted" strokeWidth={1.75} aria-hidden="true" />
      <input
        id={id}
        data-testid={testId}
        aria-label={label}
        type="text"
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="preline-search-soft h-10 w-full pr-8 pl-8 text-small sm:h-9"
      />
      {value ? (
        <button
          type="button"
          aria-label={clearLabel}
          onClick={() => onChange('')}
          className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded text-muted transition-colors hover:text-ink"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

export function FilterSelect({
  id,
  testId,
  label,
  value,
  onChange,
  options,
}: {
  id?: string;
  testId?: string;
  label: string;
  value: string;
  onChange: (next: string) => void;
  options: ReadonlyArray<{ value: string; label: string }>;
}) {
  return (
    <span className="relative inline-flex">
      <select
        id={id}
        data-testid={testId}
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-10 max-w-60 appearance-none truncate rounded-[9px] border border-line bg-card pr-8 pl-3 text-small font-medium text-ink shadow-[0_1px_2px_rgb(16_24_40/0.05)] transition-colors hover:border-line-strong focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 sm:h-9"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-muted" strokeWidth={1.75} aria-hidden="true" />
    </span>
  );
}

export function RefreshButton({
  id,
  testId,
  label = 'Refresh',
  busy,
  onClick,
}: {
  id?: string;
  testId?: string;
  label?: string;
  busy: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      id={id}
      data-testid={testId}
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={busy}
      className="grid size-10 shrink-0 place-items-center rounded-[9px] border border-line bg-card text-mid transition-[color,background-color,transform] hover:bg-well hover:text-ink active:scale-95 disabled:opacity-60 sm:size-9"
    >
      <RefreshCw className={cn('size-3.5', busy && 'animate-spin')} strokeWidth={1.75} aria-hidden="true" />
    </button>
  );
}

/** The row of filters above a table inside `Card flush`. */
export function Toolbar({ children, end }: { children: ReactNode; end?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-[18px] pt-3.5 pb-3.5">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">{children}</div>
      {end ? <div className="flex items-center gap-2">{end}</div> : null}
    </div>
  );
}

const NOTICE_TONE: Record<'info' | 'good' | 'warn' | 'bad', string> = {
  info: 'border-line bg-paper',
  good: 'border-status-healthy-border bg-good-soft/50',
  warn: 'border-status-alert-border bg-warn-soft/45',
  bad: 'border-status-blocked-border bg-bad-soft/50',
};

/** A message inside a page, form or drawer. */
export function Notice({
  tone = 'info',
  icon: Icon,
  children,
  action,
  testId,
  role,
}: {
  tone?: keyof typeof NOTICE_TONE;
  icon?: LucideIcon;
  children: ReactNode;
  action?: ReactNode;
  testId?: string;
  role?: 'alert' | 'status';
}) {
  return (
    <div role={role} data-testid={testId} className={cn('flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border px-3.5 py-2.5 text-small text-ink', NOTICE_TONE[tone])}>
      {Icon ? (
        <Icon
          aria-hidden="true"
          strokeWidth={1.75}
          className={cn('size-4 shrink-0', { info: 'text-plot', good: 'text-good', warn: 'text-warn', bad: 'text-bad' }[tone])}
        />
      ) : null}
      <div className="min-w-0 flex-1 basis-56">{children}</div>
      {action}
    </div>
  );
}

/** A value to copy, for example an address. */
export function CopyChip({
  name,
  value,
  copied,
  onCopy,
  testId,
}: {
  /** What it is. Leave it out when the value says enough. */
  name?: string;
  value: string;
  copied: boolean;
  onCopy: () => void;
  testId?: string;
}) {
  const Icon = copied ? Check : Copy;
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onCopy}
      title={value}
      className="inline-flex h-10 max-w-[280px] items-center gap-1.5 rounded-lg border border-line bg-paper px-2.5 text-caption text-mid transition-colors hover:border-plot hover:text-plot sm:h-7"
    >
      <Icon className={cn('size-3 shrink-0', copied ? 'text-good' : 'text-muted')} aria-hidden="true" />
      <span className="truncate">{copied ? 'Copied' : (name ?? value)}</span>
    </button>
  );
}

/** Copies text and remembers for a moment which button was pressed. */
export function useCopy() {
  const [copied, setCopied] = useState<string | null>(null);
  const timer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );
  const copy = useCallback((key: string, value: string) => {
    void navigator.clipboard?.writeText(value).catch(() => {});
    setCopied(key);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(null), 1800);
  }, []);
  return { copied, copy };
}

/** A person in a table: face, name and address. */
export function PersonCell({ name, email, extra }: { name: string; email: string; extra?: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <Face name={name || email} />
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-1.5 font-medium text-ink">
          {name || email}
          {extra}
        </p>
        {name && email ? (
          <p className="truncate text-caption text-muted" title={email}>
            {email}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/**
 * A card that opens and closes, for settings people rarely need. What is inside is only drawn while it is open.
 */
export function FoldCard({
  icon,
  tone = 'blue',
  title,
  finding,
  badge,
  open,
  onToggle,
  children,
  testId,
}: {
  icon: LucideIcon;
  tone?: Tone;
  title: string;
  finding?: string;
  badge?: ReactNode;
  open: boolean;
  onToggle: (open: boolean) => void;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <details
      open={open}
      onToggle={(e) => onToggle(e.currentTarget.open)}
      data-testid={testId}
      data-span={12}
      data-wide=""
      style={{ '--span': 12 } as React.CSSProperties}
      className="anim-rise group rounded-2xl border border-line bg-card shadow-[var(--elevation-card)] transition-shadow hover:shadow-[var(--elevation-card-hover)] open:shadow-[var(--elevation-card)]"
    >
      <summary className="flex cursor-pointer list-none items-center gap-3 rounded-2xl px-[18px] py-3.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-plot [&::-webkit-details-marker]:hidden">
        <IconTile icon={icon} tone={tone} />
        <div className="min-w-0 flex-1">
          <h2 className="flex flex-wrap items-center gap-2 text-body font-semibold text-secondary-ink">
            {title}
            {badge}
          </h2>
          {finding ? <Finding text={finding} className="mt-px" /> : null}
        </div>
        <ChevronDown className="size-4 shrink-0 text-muted transition-transform duration-200 group-open:rotate-180" aria-hidden="true" />
      </summary>
      {open ? <div className="anim-fade border-t border-line p-[18px]">{children}</div> : null}
    </details>
  );
}

/** Whole days until a date. Null when there is none. */
export function daysUntil(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - Date.now()) / 86_400_000)) : null;
}

/** Amber when there is a week or less left. */
export function daysTone(days: number | null, warnAt = 7): Tone {
  if (days === null) return 'plain';
  return days <= warnAt ? 'warn' : 'good';
}

const REVOKE_REASONS: Record<string, string> = {
  admin_revoked_from_console: 'Revoked by administrator',
  admin_console_single_key_revocation: 'Revoked by administrator',
  admin_single_key_revocation: 'Revoked by administrator',
  user_revoked_from_portal: 'Revoked by owner',
  user_revoked: 'Revoked by owner',
  client_revoked: 'Revoked from device',
};

/** Why a laptop or key lost access. */
export function describeRevokeReason(reason: string): string {
  return REVOKE_REASONS[reason] ?? reason.replace(/_/g, ' ');
}

/**
 * Enforces anti-escalation hierarchy for device/key revocation buttons:
 * - org_admin (or dev_open null): can revoke any user's device/key
 * - bu_admin: cannot revoke org_admin
 * - team_manager: cannot revoke org_admin or bu_admin
 * - read-only/developer roles: cannot revoke via admin tables
 */
export function canRevokeForTargetRole(
  actorRole: UserRole | null | undefined,
  targetRole: UserRole | null | undefined,
): boolean {
  if (!actorRole || actorRole === 'org_admin') return true;
  if (actorRole === 'bu_admin') return targetRole !== 'org_admin';
  if (actorRole === 'team_manager') {
    return targetRole !== 'org_admin' && targetRole !== 'bu_admin';
  }
  return false;
}

/**
 * Looks up higher-privileged user roles in scope so bu_admin and team_manager
 * never see dead Revoke buttons on org_admin / bu_admin rows.
 */
export function useElevatedRoleLookup(role: UserRole | null): ReadonlyMap<string, UserRole> {
  const [map, setMap] = useState<Map<string, UserRole>>(() => new Map());

  useEffect(() => {
    if (role !== 'bu_admin' && role !== 'team_manager') {
      setMap(new Map());
      return;
    }
    let active = true;
    const rolesToFetch: UserRole[] =
      role === 'bu_admin' ? ['org_admin'] : ['org_admin', 'bu_admin'];
    Promise.all(
      rolesToFetch.map((r) =>
        getPaginatedUsers({ role: r, page: 1, pageSize: 200 })
          .then((res) => res.items)
          .catch(() => []),
      ),
    ).then((groups) => {
      if (!active) return;
      const next = new Map<string, UserRole>();
      for (const list of groups) {
        for (const u of list) next.set(u.userId, u.role);
      }
      setMap(next);
    });
    return () => {
      active = false;
    };
  }, [role]);

  return map;
}
