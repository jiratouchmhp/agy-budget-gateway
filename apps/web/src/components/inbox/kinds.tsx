import { Gauge, KeyRound, ShieldAlert, ShieldCheck, TrendingUp, Wallet, type LucideIcon } from 'lucide-react';
import type { InboxCounts, InboxItem, InboxKind } from '@agy/shared';
import { INBOX_KINDS } from '@agy/shared';
import { IconTile } from '../ui/Chip';
import { colorFor } from '../ui/colors';
import { Face } from '../ui/Face';
import type { Tone } from '../ui/tones';

export const KIND_LABELS = Object.fromEntries(INBOX_KINDS.map((k) => [k.id, k.label])) as Record<InboxKind, string>;

/** One part for each kind that has something waiting, most first. */
export const kindParts = (counts: InboxCounts) =>
  INBOX_KINDS.filter((k) => counts[k.id] > 0)
    .map((k) => ({
      id: k.id,
      label: k.label,
      value: counts[k.id],
      display: counts[k.id].toLocaleString('en-US'),
      color: colorFor('kind', k.id),
    }))
    .sort((a, b) => b.value - a.value);

function iconOf(item: InboxItem): [icon: LucideIcon, tone: Tone] {
  switch (item.kind) {
    case 'request':
      return [Wallet, 'blue'];
    case 'budget':
      return [Gauge, item.urgent ? 'hot' : 'warn'];
    case 'spend':
      return [TrendingUp, 'hot'];
    case 'security':
      return item.urgent ? [ShieldAlert, 'bad'] : [ShieldCheck, 'plain'];
    case 'access':
      return [KeyRound, 'plain'];
  }
}

/** The person who asks, or an icon for what happened. */
export function ItemMark({ item, size = 30 }: { item: InboxItem; size?: number }) {
  if (item.kind === 'request' && item.scopeType === 'user' && item.scopeName) return <Face name={item.scopeName} size={size} />;
  const [icon, tone] = iconOf(item);
  return <IconTile icon={icon} tone={tone} size={size > 32 ? 'md' : 'sm'} className={size > 32 ? undefined : 'size-[30px]'} />;
}
