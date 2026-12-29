export const MAX_TAGS = 5;

export interface AddedTag {
  key: string;
  spelling: string;
}

export function tagKey(tag: string): string {
  return tag.toLowerCase();
}

/** Deduplicates a legacy note's tags case-insensitively (keeping first), then caps at 5. */
export function normalizeInitialTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const tag of tags) {
    const key = tagKey(tag);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
    if (result.length === MAX_TAGS) break;
  }
  return result;
}

/**
 * Removes tags first, then adds tags in order (case-insensitively), enforcing `MAX_TAGS`.
 * Returns the resulting lowercase tag keys and the tags that were actually added.
 */
export function applyTagChange(
  currentKeys: readonly string[],
  removed: readonly string[] | undefined,
  added: readonly string[] | undefined,
): { keys: string[]; actuallyAdded: AddedTag[] } {
  const removedKeys = removed && removed.length > 0 ? new Set(removed.map(tagKey)) : null;
  const keys = removedKeys ? currentKeys.filter((key) => !removedKeys.has(key)) : [...currentKeys];
  const present = new Set(keys);
  const actuallyAdded: AddedTag[] = [];

  if (added) {
    for (const spelling of added) {
      const key = tagKey(spelling);
      if (present.has(key) || keys.length >= MAX_TAGS) continue;
      present.add(key);
      keys.push(key);
      actuallyAdded.push({ key, spelling });
    }
  }

  return { keys, actuallyAdded };
}
