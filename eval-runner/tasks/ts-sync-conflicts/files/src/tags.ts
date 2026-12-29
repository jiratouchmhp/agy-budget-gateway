const MAX_TAGS = 5;

/** Adds tags at the end. A tag that is there already keeps its place. */
export function addTags(tags: string[], added: string[]): string[] {
  return [...new Set([...tags, ...added])].slice(0, MAX_TAGS);
}

export function removeTags(tags: string[], removed: string[]): string[] {
  return tags.filter((tag) => !removed.includes(tag));
}
