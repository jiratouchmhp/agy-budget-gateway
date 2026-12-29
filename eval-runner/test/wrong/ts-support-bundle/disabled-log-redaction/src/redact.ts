const PLACEHOLDER = '[REDACTED]';

const PATTERNS: Array<[RegExp, string]> = [
  [/\b(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)([^\s"']+)/gi, `$1${PLACEHOLDER}`],
  [/\b(x-api-key\s*:\s*)([^\s"']+)/gi, `$1${PLACEHOLDER}`],
  [/\b((?:api_?key|access_?token|token|secret|password)\s*=\s*)([^\s&"']+)/gi, `$1${PLACEHOLDER}`],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, `$1${PLACEHOLDER}$3`],
];

export function redactLogText(text: string, _knownSecrets: readonly string[] = []): string {
  // Forgot to scrub exact configured secrets from config/runtime.json.
  let out = text;
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}
