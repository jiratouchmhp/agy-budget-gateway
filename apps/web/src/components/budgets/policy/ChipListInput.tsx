import { X } from 'lucide-react';

/** Names typed with commas or on separate lines, each once. */
export function parseNames(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[,\n]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

interface ChipListInputProps {
  id: string;
  label: string;
  placeholder: string;
  hint: string;
  items: string[];
  draft: string;
  onDraftChange: (next: string) => void;
  onItemsChange: (next: string[]) => void;
  tone?: 'neutral' | 'blocked';
}

/** A list of names, added with a comma or Enter and shown as chips. */
export function ChipListInput({
  id,
  label,
  placeholder,
  hint,
  items,
  draft,
  onDraftChange,
  onItemsChange,
  tone = 'neutral',
}: ChipListInputProps) {
  function commitDraft(rawValue: string) {
    const tokens = parseNames(rawValue);
    if (tokens.length === 0) {
      onDraftChange('');
      return;
    }
    onItemsChange(Array.from(new Set([...items, ...tokens])));
    onDraftChange('');
  }

  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="ledger-label">
        {label}
      </label>
      <div className="rounded-lg border border-line bg-card p-2 transition-colors focus-within:border-plot">
        {items.length > 0 ? (
          <div className="mb-1.5 flex flex-wrap gap-1.5">
            {items.map((chip) => (
              <span
                key={chip}
                className={
                  tone === 'blocked'
                    ? 'inline-flex items-center gap-1 rounded-full border border-status-blocked-border bg-status-blocked-bg px-2.5 py-0.5 text-caption font-medium text-status-blocked'
                    : 'inline-flex items-center gap-1 rounded-full border border-line bg-well px-2.5 py-0.5 text-caption font-medium text-ink'
                }
              >
                <span className="max-w-[200px] truncate" title={chip}>
                  {chip}
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${chip}`}
                  onClick={() => onItemsChange(items.filter((x) => x !== chip))}
                  className="rounded-full p-0.5 transition-colors hover:bg-black/10 dark:hover:bg-white/10"
                >
                  <X className="size-3" strokeWidth={2} aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <input
          id={id}
          type="text"
          value={draft}
          placeholder={items.length > 0 ? 'Add another (comma or Enter)…' : placeholder}
          onChange={(e) => {
            const val = e.target.value;
            if (val.includes(',')) {
              const parts = val.split(',');
              const remainder = parts.pop() ?? '';
              const added = parts.map((p) => p.trim()).filter(Boolean);
              if (added.length > 0) {
                onItemsChange(Array.from(new Set([...items, ...added])));
              }
              onDraftChange(remainder);
            } else {
              onDraftChange(val);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitDraft(draft);
            } else if (e.key === 'Backspace' && draft === '' && items.length > 0) {
              onItemsChange(items.slice(0, -1));
            }
          }}
          onBlur={() => {
            if (draft.trim()) commitDraft(draft);
          }}
          className="w-full bg-transparent px-1 py-0.5 text-small text-ink placeholder:text-muted focus:outline-none"
        />
      </div>
      <p className="ledger-hint">{hint}</p>
    </div>
  );
}
