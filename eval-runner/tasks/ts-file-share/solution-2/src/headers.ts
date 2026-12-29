import path from 'node:path';

const PLAIN = /^[A-Za-z0-9._-]$/;

/** Percent-encodes byte by byte, because encodeURIComponent leaves `!'()*~` as they are. */
function encode(name: string): string {
  let text = '';
  for (const byte of Buffer.from(name, 'utf8')) {
    const char = String.fromCharCode(byte);
    text += PLAIN.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return text;
}

/** Headers that make a browser save the file and never show it. */
export function downloadHeaders(file: string): Record<string, string> {
  const name = path.basename(file);
  const simple = Array.from(name, (char) => (char === ' ' || PLAIN.test(char) ? char : '_')).join('');
  return {
    'content-type': 'application/octet-stream',
    'content-disposition': `attachment; filename="${simple}"; filename*=UTF-8''${encode(name)}`,
    'x-content-type-options': 'nosniff',
  };
}
