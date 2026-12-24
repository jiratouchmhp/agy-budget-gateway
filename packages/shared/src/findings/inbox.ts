import { countOf } from './format.js';

/** What closing all routine findings would do. */
export function describeRoutine(items: number, records: number): string {
  return `**${countOf(items, 'finding', 'findings')}** from ${countOf(records, 'prompt', 'prompts')}. The secret was masked every time and nothing was blocked.`;
}
