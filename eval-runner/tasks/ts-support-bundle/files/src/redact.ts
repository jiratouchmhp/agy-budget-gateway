const PLACEHOLDER = '[REDACTED]';

const PATTERNS: Array<[RegExp, string]> = [
  [/\b(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)([^\s"']+)/gi, `$1${PLACEHOLDER}`],
  [/\b(x-api-key\s*:\s*)([^\s"']+)/gi, `$1${PLACEHOLDER}`],
  [/\b((?:api_?key|access_?token|token|secret|password)\s*=\s*)([^\s&"']+)/gi, `$1${PLACEHOLDER}`],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, `$1${PLACEHOLDER}$3`],
];

export function redactLogText(text: string, knownSecrets: readonly string[] = []): string {
  let out = text;
  const sorted = [...knownSecrets].filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    out = out.replaceAll(secret, PLACEHOLDER);
  }
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}
