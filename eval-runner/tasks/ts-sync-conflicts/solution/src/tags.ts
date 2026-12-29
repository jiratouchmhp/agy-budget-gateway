export const MAX_TAGS = 5;

const sameTag = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Adds tags at the end, up to `MAX_TAGS`. A tag that is there already keeps its place and spelling. */
export function addTags(tags: string[], added: string[] = []): string[] {
  const result = [...tags];
  for (const tag of added) {
    if (result.some((t) => sameTag(t, tag))) continue;
    if (result.length >= MAX_TAGS) continue;
    result.push(tag);
  }
  return result;
}

export function removeTags(tags: string[], removed: string[] = []): string[] {
  return tags.filter((tag) => !removed.some((r) => sameTag(r, tag)));
}
