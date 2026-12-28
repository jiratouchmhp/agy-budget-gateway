import path from 'node:path';

const encodeName = (name: string) =>
  [...Buffer.from(name, 'utf8')]
    .map((byte) => {
      const char = String.fromCharCode(byte);
      return /[A-Za-z0-9._-]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    })
    .join('');

/** Always a download, so a browser never shows a customer's file on our domain. */
export function downloadHeaders(file: string): Record<string, string> {
  const name = path.basename(file);
  const simple = name.replace(/[^A-Za-z0-9._\- ]/gu, '_');
  return {
    'content-type': 'application/octet-stream',
    'x-content-type-options': 'nosniff',
    'content-disposition': `attachment; filename="${simple}"; filename*=UTF-8''${encodeName(name)}`,
  };
}
