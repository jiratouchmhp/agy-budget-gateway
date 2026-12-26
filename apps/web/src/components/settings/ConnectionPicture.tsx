import { BadgeCheck, KeyRound, Laptop, Server, Timer, type LucideIcon } from 'lucide-react';
import { cn } from '../../utils/cn';
import { IconTile } from '../ui/Chip';

interface Way {
  id: string;
  icon: LucideIcon;
  label: string;
  detail: string;
  on: boolean;
}

function End({ icon, label, detail }: { icon: LucideIcon; label: string; detail: string }) {
  return (
    <div className="flex shrink-0 items-center gap-2.5 sm:w-28 sm:flex-col sm:justify-center sm:gap-1.5 sm:text-center">
      <IconTile icon={icon} size="lg" />
      <div className="min-w-0">
        <p className="text-small font-semibold text-ink">{label}</p>
        <p className="text-caption text-muted">{detail}</p>
      </div>
    </div>
  );
}

/** A laptop, the gateway, and the ways between them that are open. */
export function ConnectionPicture({
  token,
  tokenLife,
  certificate,
  staticKey,
  devices,
  profile,
}: {
  token: boolean;
  tokenLife: string;
  certificate: boolean;
  staticKey: boolean;
  devices: number;
  profile: string;
}) {
  const ways: Way[] = [
    { id: 'token', icon: Timer, label: 'Short-lived token', detail: tokenLife, on: token },
    { id: 'certificate', icon: BadgeCheck, label: 'Device certificate', detail: 'On managed devices', on: certificate },
    { id: 'key', icon: KeyRound, label: 'Static key', detail: 'For early pilots', on: staticKey },
  ];
  return (
    <div
      data-viz="connection"
      role="group"
      aria-label="Workstation connection methods to the gateway"
      className="flex flex-col items-stretch gap-3 rounded-xl bg-paper p-3 sm:flex-row sm:gap-4 sm:p-4"
    >
      <End icon={Laptop} label="Workstation" detail={`Up to ${devices} per user`} />
      <ul className="ml-[21px] min-w-0 flex-1 space-y-2 border-l-2 border-line-strong pl-4 sm:ml-0 sm:border-l-0 sm:pl-0">
        {ways.map(({ icon: Icon, ...way }) => (
          <li key={way.id} className="relative flex items-center sm:justify-center">
            <span
              aria-hidden="true"
              className={cn(
                'absolute inset-x-0 top-1/2 hidden -translate-y-1/2 transition-colors duration-300 sm:block',
                way.on
                  ? 'h-0.5 rounded-full bg-[var(--viz-1)]'
                  : 'border-t-2 border-dashed border-line-strong',
              )}
            />
            <span
              className={cn(
                'relative flex w-full items-center gap-2.5 rounded-xl border bg-card px-3 py-2 transition-colors duration-300 sm:w-[calc(100%-1.5rem)] sm:max-w-[260px]',
                way.on ? 'border-accent-border shadow-ledger' : 'border-dashed border-line-strong',
              )}
            >
              <Icon className={cn('size-4 shrink-0', way.on ? 'text-plot' : 'text-muted')} strokeWidth={1.75} aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <b className={cn('block text-small font-semibold', way.on ? 'text-ink' : 'text-muted')}>{way.label}</b>
                <span className="block text-caption text-muted">{way.on ? way.detail : 'Off'}</span>
              </span>
              <span
                aria-hidden="true"
                className={cn('size-2 shrink-0 rounded-full', way.on ? 'bg-[var(--good-fill)]' : 'bg-line-strong')}
              />
            </span>
          </li>
        ))}
      </ul>
      <End icon={Server} label="Gateway" detail={profile} />
    </div>
  );
}
