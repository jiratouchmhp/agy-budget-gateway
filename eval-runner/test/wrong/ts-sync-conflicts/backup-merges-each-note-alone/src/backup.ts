import { buildAll } from './merge.ts';
import { load } from './saved.ts';
import type { OldState, SavedState } from './types.ts';

/** All notes as text, for the weekly backup. Reads the saved file, because the service may be down. */
export function backupText(saved: SavedState | OldState): string {
  return load(saved).notes.flatMap((note) => buildAll([note]))
    .filter((note) => !note.deleted)
    .map((note) => [`# ${note.title}`, note.body, ...note.tags.map((tag) => `#${tag}`)].join('\n'))
    .join('\n\n');
}
