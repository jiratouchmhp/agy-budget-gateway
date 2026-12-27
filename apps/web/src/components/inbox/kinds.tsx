import { Gauge, KeyRound, ShieldAlert, ShieldCheck, TrendingUp, Wallet, type LucideIcon } from 'lucide-react';
import type { InboxCounts, InboxItem, InboxKind } from '@agy/shared';
import { INBOX_KINDS } from '@agy/shared';
import { IconTile } from '../ui/Chip';
import { colorFor } from '../ui/colors';
import { Face } from '../ui/Face';
import type { Tone } from '../ui/tones';

export const KIND_LABELS: Record<InboxKind, string> = {
  request: 'Budget requests',
  budget: 'Cap alerts',
  spend: 'Spend spikes',
  security: 'Security',
  access: 'Access',
};

/** One part for each kind that has something waiting, most first. */
export const kindParts = (counts: InboxCounts) =>
  INBOX_KINDS.filter((k) => counts[k.id] > 0)
    .map((k) => ({
      id: k.id,
      label: KIND_LABELS[k.id],
      value: counts[k.id],
      display: counts[k.id].toLocaleString('en-US'),
      color: colorFor('kind', k.id),
    }))
    .sort((a, b) => b.value - a.value);

export function iconOf(item: InboxItem): [icon: LucideIcon, tone: Tone] {
  switch (item.kind) {
    case 'request':
      return [Wallet, item.urgent ? 'hot' : 'blue'];
    case 'budget':
      return [Gauge, item.urgent ? 'bad' : 'warn'];
    case 'spend':
      return [TrendingUp, 'hot'];
    case 'security':
      return item.urgent ? [ShieldAlert, 'bad'] : [ShieldCheck, 'plain'];
    case 'access':
      return [KeyRound, 'plain'];
  }
}

/** Always shows the category icon tile for fast visual scanning inside the queue. */
export function CategoryTile({ item, size = 'sm' }: { item: InboxItem; size?: 'sm' | 'md' }) {
  const [icon, tone] = iconOf(item);
  return <IconTile icon={icon} tone={tone} size={size} className={size === 'sm' ? 'size-8 rounded-[9px]' : undefined} />;
}

/** The person who asks, or an icon for what happened. */
export function ItemMark({ item, size = 30 }: { item: InboxItem; size?: number }) {
  if (item.kind === 'request' && item.scopeType === 'user' && item.scopeName) return <Face name={item.scopeName} size={size} />;
  const [icon, tone] = iconOf(item);
  return <IconTile icon={icon} tone={tone} size={size > 32 ? 'md' : 'sm'} className={size > 32 ? undefined : 'size-[30px]'} />;
}
