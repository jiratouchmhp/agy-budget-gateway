import { createSync } from './sync.ts';
import type { SavedState } from './types.ts';

/** All notes as text, for the weekly backup. Reads the saved file, because the service may be down. */
export function backupText(saved: SavedState): string {
  const { notes } = createSync({ clock: () => 0, saved }).pull(-Infinity);
  return notes
    .filter((note) => !note.deleted)
    .map((note) => [`# ${note.title}`, note.body, ...note.tags.map((tag) => `#${tag}`)].join('\n'))
    .join('\n\n');
}
