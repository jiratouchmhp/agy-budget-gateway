import path from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.pdf': 'application/pdf',
};

export function downloadHeaders(file: string): Record<string, string> {
  const name = path.basename(file);
  return {
    'content-type': TYPES[path.extname(name)] ?? 'application/octet-stream',
    'content-disposition': `inline; filename="${name}"`,
  };
}
