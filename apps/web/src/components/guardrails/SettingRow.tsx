import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '../../utils/cn';
import { InfoButton } from '../ui/Card';
import { IconTile } from '../ui/Chip';

/** One setting: what it is, a few words about it, the explanation behind the info button, and the control. */
export function SettingRow({
  icon,
  title,
  detail,
  info,
  control,
  wide = false,
  children,
}: {
  icon: LucideIcon;
  title: string;
  detail?: ReactNode;
  info?: ReactNode;
  control?: ReactNode;
  /** The control needs a line of its own on phones. */
  wide?: boolean;
  /** More controls that belong to this setting, below it. */
  children?: ReactNode;
}) {
  return (
    <div className="border-t border-line py-3 first:border-t-0 first:pt-0 last:pb-0">
      <div className={cn('flex items-center gap-3', wide && 'flex-wrap sm:flex-nowrap')}>
        <IconTile icon={icon} tone="plain" size="sm" />
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-0.5 text-body font-semibold text-ink">
            {title}
            {info ? <InfoButton label={`About ${title}`} text={info} /> : null}
          </p>
          {detail ? <p className="text-small text-muted">{detail}</p> : null}
        </div>
        {control ? <div className={cn('shrink-0 text-body font-medium text-ink', wide ? 'basis-full pl-10 sm:basis-auto sm:pl-0' : 'text-right')}>{control}</div> : null}
      </div>
      {children ? <div className="mt-3 sm:pl-10">{children}</div> : null}
    </div>
  );
}

/** Save and discard, shown only while there is something to save. */
export function SaveBar({
  dirty,
  saving,
  label,
  onSave,
  onDiscard,
}: {
  dirty: boolean;
  saving: boolean;
  label: string;
  onSave: () => void;
  onDiscard: () => void;
}) {
  if (!dirty) return null;
  return (
    <div className="anim-fade mt-4 flex flex-wrap items-center gap-2 rounded-xl bg-accent-subtle px-3 py-2.5">
      <span className="mr-auto text-small font-medium text-ink">Unsaved changes</span>
      <button type="button" disabled={saving} onClick={onDiscard} className="ledger-btn-secondary">
        Discard
      </button>
      <button type="button" disabled={saving} aria-busy={saving} onClick={onSave} className="ledger-btn-secondary border-plot text-plot">
        {saving ? 'Saving…' : label}
      </button>
    </div>
  );
}
