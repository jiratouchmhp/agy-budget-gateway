import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { InfoButton } from '../../ui/Card';
import { IconTile } from '../../ui/Chip';

/** A titled group of fields in a drawer. */
export function DrawerSection({ icon, title, info, children, testId }: { icon: LucideIcon; title: string; info?: ReactNode; children: ReactNode; testId?: string }) {
  return (
    <section data-testid={testId} className="rounded-2xl border border-line p-4">
      <h3 className="mb-3.5 flex items-center gap-2.5 text-body font-semibold text-ink">
        <IconTile icon={icon} size="sm" />
        <span>{title}</span>
        {info ? <InfoButton label={`About ${title}`} text={info} /> : null}
      </h3>
      {children}
    </section>
  );
}
