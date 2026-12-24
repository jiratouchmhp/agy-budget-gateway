import type { ModelProvider } from '@agy/shared';
import { cn } from '../../utils/cn';
import { formatProviderLabel } from '../../utils/format';
import { ModelVendorIcon } from '../icons/BrandIcons';

const FACE_COLORS = [
  { background: 'var(--heat-1)', color: 'var(--viz-1-strong)' },
  { background: 'var(--good-soft)', color: 'var(--good)' },
  { background: 'var(--warn-soft)', color: 'var(--warn)' },
  { background: 'var(--accent-subtle)', color: 'var(--plot)' },
  { background: 'var(--hot-soft)', color: 'var(--hot)' },
];

/** First letters of the first and last word. An address gives its first letter. */
export function initialsOf(name: string): string {
  const words = name.replace(/@.*/, '').split(/[\s._-]+/).filter(Boolean);
  const first = words[0] ? Array.from(words[0])[0] : '?';
  const last = words.length > 1 ? Array.from(words[words.length - 1])[0] : '';
  return `${first}${last}`.toUpperCase();
}

function faceColor(name: string) {
  let sum = 0;
  for (const ch of name) sum += ch.codePointAt(0) ?? 0;
  return FACE_COLORS[sum % FACE_COLORS.length];
}

/** A person's initials. Their name must be written next to it, or passed as `title`. */
export function Face({ name, size = 30, title, className }: { name: string; size?: number; title?: string; className?: string }) {
  return (
    <span
      aria-hidden={title ? undefined : 'true'}
      role={title ? 'img' : undefined}
      aria-label={title}
      title={title}
      style={{ ...faceColor(name), width: size, height: size }}
      className={cn('grid shrink-0 place-items-center rounded-full text-caption font-semibold', className)}
    >
      {initialsOf(name)}
    </span>
  );
}

/** A few faces, overlapping, and how many more there are. */
export function FaceStack({
  people,
  max = 4,
  size = 28,
  total,
  className,
}: {
  people: ReadonlyArray<{ name: string }>;
  max?: number;
  size?: number;
  /** When `people` is only the first page of a longer list. */
  total?: number;
  className?: string;
}) {
  const shown = people.slice(0, max);
  const more = (total ?? people.length) - shown.length;
  if (shown.length === 0) return null;
  const label = `${shown.map((p) => p.name).join(', ')}${more > 0 ? ` and ${more.toLocaleString('en-US')} more` : ''}`;
  return (
    <span role="img" aria-label={label} title={label} className={cn('inline-flex items-center', className)}>
      {shown.map((p, i) => (
        <span key={`${p.name}-${i}`} className={cn('rounded-full bg-card ring-2 ring-card', i > 0 && '-ml-1')}>
          <Face name={p.name} size={size} />
        </span>
      ))}
      {more > 0 ? (
        <span
          style={{ minWidth: size, height: size }}
          className="-ml-1 grid place-items-center rounded-full bg-well px-1.5 text-caption font-semibold text-mid ring-2 ring-card"
        >
          +{more.toLocaleString('en-US')}
        </span>
      ) : null}
    </span>
  );
}

/** A model vendor's logo in a small frame. Pass `named` when the vendor's name is not written next to it. */
export function VendorMark({
  provider,
  size = 28,
  named = false,
  className,
}: {
  provider: ModelProvider | string;
  size?: number;
  named?: boolean;
  className?: string;
}) {
  const label = formatProviderLabel(provider);
  return (
    <span
      role={named ? 'img' : undefined}
      aria-label={named ? label : undefined}
      aria-hidden={named ? undefined : 'true'}
      title={label}
      style={{ width: size, height: size }}
      className={cn('grid shrink-0 place-items-center rounded-lg border border-line bg-card', className)}
    >
      <ModelVendorIcon provider={provider} size={Math.round(size * 0.54)} />
    </span>
  );
}
