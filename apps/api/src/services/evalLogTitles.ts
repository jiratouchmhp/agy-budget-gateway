/** Titles for tasks made from what developers did. People pick from these in a list. */

const LANGUAGE_NAMES: Record<string, string> = {
  typescript: 'TypeScript',
  javascript: 'JavaScript',
  python: 'Python',
  sql: 'SQL',
  go: 'Go',
  java: 'Java',
};

const TITLE_LENGTH = 70;

/** "Python session, 4 turns" */
export function usageTitle(language: string, turns: number): string {
  return `${LANGUAGE_NAMES[language] ?? language} session, ${turns} turn${turns === 1 ? '' : 's'}`;
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join(' ');
  if (!value || typeof value !== 'object') return '';
  const part = value as Record<string, unknown>;
  return textOf(part.text ?? part.content ?? part.parts);
}

/** What the person asked last, from a string, a list of messages or a request body. */
function lastRequest(body: unknown): string {
  if (typeof body === 'string') return body;
  if (Array.isArray(body)) {
    const texts = body
      .filter((m) => typeof m === 'string' || !m?.role || m.role === 'user')
      .map(textOf)
      .filter((t) => t.trim());
    return texts[texts.length - 1] ?? '';
  }
  if (!body || typeof body !== 'object') return '';
  const request = body as Record<string, unknown>;
  for (const key of ['messages', 'contents', 'prompt', 'text', 'content', 'input']) {
    const text = lastRequest(request[key]);
    if (text.trim()) return text;
  }
  return '';
}

/** The first words of a redacted prompt. A prompt that can't be read gets its time instead. */
export function promptTitle(redactedPromptJson: string, eventTs: string): string {
  const raw = (redactedPromptJson ?? '').trim();
  let text: string;
  try {
    text = lastRequest(JSON.parse(raw));
  } catch {
    // Plain text, or a body that was cut off.
    text = /^(\{|\[\s*[{"[])/.test(raw) ? '' : raw;
  }
  text = text
    .replace(/<\/?[a-z][\w-]*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return `Past prompt, ${eventTs.slice(0, 16).replace('T', ' ')}`;
  if (text.length <= TITLE_LENGTH) return text;
  const cut = text.slice(0, TITLE_LENGTH);
  const space = cut.lastIndexOf(' ');
  return `${(space > TITLE_LENGTH / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, '')}…`;
}
