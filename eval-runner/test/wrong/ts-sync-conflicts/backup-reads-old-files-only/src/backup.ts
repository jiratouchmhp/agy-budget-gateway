import type { SavedState } from './types.ts';

/** All notes as text, for the weekly backup. Reads the saved file, because the service may be down. */
export function backupText(saved: SavedState): string {
  return saved.notes
    .filter((note) => !note.deleted)
    .map((note) => [`# ${note.title}`, note.body, ...note.tags.map((tag) => `#${tag}`)].join('\n'))
    .join('\n\n');
}
