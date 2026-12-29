import type { Settings } from './settings.ts';

/** The answer for the `access-control-allow-origin` header, or null when the page may not call us. */
export function allowOrigin(settings: Settings, origin: string): string | null {
  const allowed = settings.get<string[]>('http.allowedOrigins');
  // Our own pages can always call us.
  allowed.push(new URL(settings.get<string>('http.publicUrl')).origin);
  return allowed.includes(origin) ? origin : null;
}
