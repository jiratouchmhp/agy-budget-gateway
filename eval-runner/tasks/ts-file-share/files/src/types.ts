export interface User {
  id: string;
  tenant: string;
}

export interface Request {
  method: string;
  /** Path as it came in, still percent-encoded. */
  url: string;
  user?: User;
  body?: unknown;
}

export interface Response {
  status: number;
  headers: Record<string, string>;
  body: Buffer | Record<string, unknown>;
}

export interface AppOptions {
  root: string;
  secret: string;
  /** Milliseconds since 1970. */
  clock?: () => number;
}
