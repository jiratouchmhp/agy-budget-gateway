import { countOf } from './format.js';

/** What closing all routine findings would do. */
export function describeRoutine(items: number, records: number): string {
  return `**${countOf(items, 'finding', 'findings')}** across ${countOf(records, 'prompt', 'prompts')}. All sensitive data was masked and no requests were blocked.`;
}
