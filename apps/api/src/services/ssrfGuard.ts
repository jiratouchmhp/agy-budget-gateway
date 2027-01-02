import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
import { isSafeHttpsIssuerUrl } from '@agy/shared';
import type { FetchImpl } from './litellmClient.js';

export type DnsLookupAllFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

export interface ResolvedIpAddress {
  address: string;
  family: 4 | 6;
}

export interface SafePublicHttpsUrlOptions {
  dnsLookup?: DnsLookupAllFn;
  skipDnsLookup?: boolean;
  label?: string;
}

export type SafePublicHttpsUrlResult =
  | { ok: true; normalized: string; url: URL; resolvedAddresses?: ResolvedIpAddress[] }
  | { ok: false; error: string };

export const DEFAULT_SAFE_FETCH_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
export const DEFAULT_SAFE_FETCH_TIMEOUT_MS = 10_000; // 10 seconds
export const DEFAULT_SAFE_FETCH_MAX_REDIRECTS = 5;

export type SsrfGuardErrorCode =
  | 'SSRF_BLOCKED'
  | 'SSRF_REDIRECT_BLOCKED'
  | 'SSRF_RESPONSE_TOO_LARGE'
  | 'SSRF_TIMEOUT';

export class SsrfGuardError extends Error {
  readonly code: SsrfGuardErrorCode;
  readonly host: string;

  constructor(code: SsrfGuardErrorCode, host: string, message: string) {
    super(message);
    this.name = 'SsrfGuardError';
    this.code = code;
    this.host = host;
  }
}

export interface SafeFetchPublicHttpsOptions extends SafePublicHttpsUrlOptions {
  /** Maximum response body size in bytes (default 5 MiB). */
  maxBytes?: number;
  /** Total request timeout in milliseconds (default 10s). */
  timeoutMs?: number;
  /**
   * Redirect behavior. Any `3xx` response is rejected unless explicitly set to `'follow'`,
   * in which case each hop is manually re-validated (DNS + HTTPS + IP-pinning), sensitive
   * headers are stripped across origins, and non-GET/HEAD methods downgrade to GET on 301/302/303.
   */
  redirect?: 'error' | 'manual' | 'follow';
  /** Maximum redirect hops allowed when `redirect === 'follow'` (default 5). */
  maxRedirects?: number;
  /**
   * Optional `fetch` implementation for unit tests. Still runs DNS validation, passes
   * `redirect: 'error'`, rejects `3xx` responses when `redirect !== 'follow'`, and enforces `maxBytes`.
   */
  fetchImpl?: FetchImpl;
  /** Optional `node:https` `request` override for unit tests inspecting IP-pinned `lookup` & SNI. */
  httpsRequestImpl?: typeof https.request;
}

const NULL_BODY_STATUS_CODES = new Set([204, 205, 304]);
const FOLLOWABLE_REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

let dnsLookupOverride: DnsLookupAllFn | null = null;

/**
 * Allows unit tests to inject a deterministic DNS resolver for SSRF / DNS-rebinding checks
 * without weakening production DNS resolution.
 */
export function setDnsLookupForTests(fn: DnsLookupAllFn | null): void {
  dnsLookupOverride = fn;
}

/** Alias for `setDnsLookupForTests` to avoid symbol collisions across modules. */
export const setSsrfDnsLookupForTests = setDnsLookupForTests;

type Ipv4Octets = [number, number, number, number];

function parseIpv4ToOctets(raw: string): Ipv4Octets | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function parseIpv6ToHextets(raw: string): number[] | null {
  let addr = raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) {
    addr = addr.slice(0, zoneIdx);
  }
  if (!addr || !addr.includes(':')) return null;

  const doubleColonParts = addr.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (part: string, allowTrailingIpv4: boolean): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok) return null;
      if (allowTrailingIpv4 && i === tokens.length - 1 && tok.includes('.')) {
        const v4 = parseIpv4ToOctets(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const hextets = parseSegmentList(doubleColonParts[0], true);
    return hextets && hextets.length === 8 ? hextets : null;
  }

  const left = parseSegmentList(doubleColonParts[0], false);
  const right = parseSegmentList(doubleColonParts[1], true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isNonPublicIpv4([a, b, c]: Ipv4Octets): boolean {
  return (
    a === 0 || // 0.0.0.0/8 unspecified
    a === 10 || // 10.0.0.0/8 RFC1918
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT / shared address space
    a === 127 || // 127.0.0.0/8 loopback
    (a === 169 && b === 254) || // 169.254.0.0/16 link-local & cloud metadata
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 RFC1918
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 IETF protocol assignments
    (a === 192 && b === 168) || // 192.168.0.0/16 RFC1918
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmarking
    a >= 224 // multicast & reserved
  );
}

/**
 * Returns true if the given IPv4 or IPv6 literal is loopback, private (RFC1918),
 * link-local / cloud metadata (169.254.0.0/16, fe80::/10, fd00:ec2::254),
 * site-local (fec0::/10), CGNAT (100.64.0.0/10), unique-local (fc00::/7), multicast (ff00::/8),
 * unspecified (::/128), IPv4-compatible (::/96), IPv4-translated (::ffff:0:0:0/96),
 * NAT64 (64:ff9b::/96, 64:ff9b:1::/48), discard (100::/64), Teredo (2001::/32),
 * benchmarking (2001:2::/48), ORCHIDv2 (2001:20::/28), documentation (2001:db8::/32),
 * 6to4 (2002::/16), or an IPv4-mapped IPv6 address (::ffff:0:0/96) wrapping a non-public IPv4.
 */
export function isBlockedOrPrivateIpAddress(rawIp: string): boolean {
  const cleaned = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!cleaned) return true;

  const v4 = parseIpv4ToOctets(cleaned);
  if (v4) {
    return isNonPublicIpv4(v4);
  }

  const v6 = parseIpv6ToHextets(cleaned);
  if (!v6) return true;

  // ::/96 IPv4-compatible (also covers ::/128 unspecified and ::1/128 loopback)
  if (
    v6[0] === 0 &&
    v6[1] === 0 &&
    v6[2] === 0 &&
    v6[3] === 0 &&
    v6[4] === 0 &&
    v6[5] === 0
  ) {
    return true;
  }

  // ::ffff:0:0/96 IPv4-mapped — inspect embedded IPv4 address
  if (
    v6[0] === 0 &&
    v6[1] === 0 &&
    v6[2] === 0 &&
    v6[3] === 0 &&
    v6[4] === 0 &&
    v6[5] === 0xffff
  ) {
    return isNonPublicIpv4([
      (v6[6] >> 8) & 0xff,
      v6[6] & 0xff,
      (v6[7] >> 8) & 0xff,
      v6[7] & 0xff,
    ]);
  }

  // ::ffff:0:0:0/96 IPv4-translated
  if (
    v6[0] === 0 &&
    v6[1] === 0 &&
    v6[2] === 0 &&
    v6[3] === 0 &&
    v6[4] === 0xffff &&
    v6[5] === 0
  ) {
    return true;
  }

  // 64:ff9b::/96 well-known NAT64 prefix
  if (
    v6[0] === 0x0064 &&
    v6[1] === 0xff9b &&
    v6[2] === 0 &&
    v6[3] === 0 &&
    v6[4] === 0 &&
    v6[5] === 0
  ) {
    return true;
  }

  // 64:ff9b:1::/48 local-use NAT64 prefix
  if (v6[0] === 0x0064 && v6[1] === 0xff9b && v6[2] === 0x0001) {
    return true;
  }

  // 100::/64 discard-only address block
  if (v6[0] === 0x0100 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0) {
    return true;
  }

  // 2001::/32 Teredo tunneling
  if (v6[0] === 0x2001 && v6[1] === 0x0000) {
    return true;
  }

  // 2001:2::/48 benchmarking
  if (v6[0] === 0x2001 && v6[1] === 0x0002 && v6[2] === 0x0000) {
    return true;
  }

  // 2001:20::/28 ORCHIDv2
  if (v6[0] === 0x2001 && (v6[1] & 0xfff0) === 0x0020) {
    return true;
  }

  // 2001:db8::/32 documentation
  if (v6[0] === 0x2001 && v6[1] === 0x0db8) {
    return true;
  }

  // 2002::/16 6to4 tunneling
  if (v6[0] === 0x2002) {
    return true;
  }

  if ((v6[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (includes AWS IMDS fd00:ec2::254)
  if ((v6[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((v6[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((v6[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast

  return false;
}

function normalizeHostForError(parsed: URL): string {
  return parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '') || 'unknown';
}

function extractSafeHostFromRaw(rawUrl: string): string {
  try {
    return normalizeHostForError(new URL(rawUrl));
  } catch {
    return 'unknown';
  }
}

/**
 * Validates that `rawUrl` is a public `https://` URL (no embedded credentials, no localhost,
 * no cloud metadata, no private/internal hostnames) AND resolves its hostname via DNS to ensure
 * no returned A/AAAA record points to loopback, RFC1918, link-local/metadata, CGNAT, ULA,
 * special-use IPv6, or IPv4-mapped IPv6 non-public ranges (blocking DNS-rebinding SSRF).
 *
 * All error messages include the hostname only — never raw credentials, paths, or query strings.
 */
export async function assertSafePublicHttpsUrlWithDns(
  rawUrl: string,
  opts: SafePublicHttpsUrlOptions = {},
): Promise<SafePublicHttpsUrlResult> {
  const label = opts.label ?? 'URL';
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    return { ok: false, error: `${label} must be a valid public https:// URL.` };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `${label} must be a valid public https:// URL.` };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');

  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: host
        ? `${label} host '${host}' must use the https:// protocol.`
        : `${label} must use the https:// protocol.`,
    };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return {
      ok: false,
      error: host
        ? `${label} host '${host}' must not contain embedded user credentials.`
        : `${label} must not contain embedded user credentials.`,
    };
  }
  if (!host) {
    return { ok: false, error: `${label} must include a valid hostname.` };
  }

  const ipVersion = net.isIP(host);
  if (ipVersion !== 0) {
    if (isBlockedOrPrivateIpAddress(host) || !isSafeHttpsIssuerUrl(trimmed)) {
      return {
        ok: false,
        error: `${label} host '${host}' is blocked by SSRF policy.`,
      };
    }
    return {
      ok: true,
      normalized: parsed.toString(),
      url: parsed,
      resolvedAddresses: [{ address: host, family: ipVersion === 6 ? 6 : 4 }],
    };
  }

  if (!isSafeHttpsIssuerUrl(trimmed)) {
    return {
      ok: false,
      error: `${label} host '${host}' failed public HTTPS/SSRF validation (localhost, private, loopback, or metadata hosts are blocked).`,
    };
  }

  const lookupFn = opts.dnsLookup ?? dnsLookupOverride;
  if (opts.skipDnsLookup && !lookupFn) {
    return { ok: true, normalized: parsed.toString(), url: parsed };
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = lookupFn
      ? await lookupFn(host)
      : await dns.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code)
        : '';
    return {
      ok: false,
      error: `DNS resolution failed for ${label} host '${host}'${code ? ` (${code})` : ''}.`,
    };
  }

  if (!Array.isArray(addresses) || addresses.length === 0) {
    return {
      ok: false,
      error: `DNS resolution returned no IP addresses for ${label} host '${host}'.`,
    };
  }

  const resolvedAddresses: ResolvedIpAddress[] = [];
  for (const entry of addresses) {
    const addr = String(entry?.address ?? '').trim();
    const detectedFamily = net.isIP(addr);
    if (!addr || detectedFamily === 0 || isBlockedOrPrivateIpAddress(addr)) {
      return {
        ok: false,
        error: `${label} host '${host}' resolved to a non-public or blocked IP address (blocked by SSRF DNS guard).`,
      };
    }
    resolvedAddresses.push({
      address: addr,
      family: detectedFamily === 6 ? 6 : 4,
    });
  }

  return { ok: true, normalized: parsed.toString(), url: parsed, resolvedAddresses };
}

function buildCombinedAbortSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal | null,
): { signal: AbortSignal; didTimeout: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new Error('Request aborted'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason ?? new Error('Request aborted'));
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

function toNodeHeaders(headers: Headers, parsed: URL): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  if (!headers.has('host')) {
    out.host = parsed.host;
  }
  return out;
}

async function readResponseWithMaxBytes(
  res: Response,
  maxBytes: number,
  host: string,
  label: string,
): Promise<Response> {
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new SsrfGuardError(
        'SSRF_RESPONSE_TOO_LARGE',
        host,
        `${label} host '${host}' response exceeded maximum allowed size of ${maxBytes} bytes.`,
      );
    }
  }

  if (NULL_BODY_STATUS_CODES.has(res.status)) {
    await res.body?.cancel().catch(() => {});
    return new Response(null, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  }

  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new SsrfGuardError(
        'SSRF_RESPONSE_TOO_LARGE',
        host,
        `${label} host '${host}' response exceeded maximum allowed size of ${maxBytes} bytes.`,
      );
    }
    return new Response(buf, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new SsrfGuardError(
            'SSRF_RESPONSE_TOO_LARGE',
            host,
            `${label} host '${host}' response exceeded maximum allowed size of ${maxBytes} bytes.`,
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const merged = Buffer.concat(chunks, totalBytes);
  return new Response(merged, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

function createPinnedLookup(
  resolvedAddresses: readonly ResolvedIpAddress[],
): NonNullable<https.RequestOptions['lookup']> {
  const primary = resolvedAddresses[0];
  return (_hostname, lookupOpts, cb) => {
    const callback = typeof lookupOpts === 'function' ? lookupOpts : cb;
    const wantAll =
      typeof lookupOpts === 'object' && lookupOpts !== null && lookupOpts.all === true;
    if (wantAll) {
      const list: LookupAddress[] = resolvedAddresses.map((entry) => ({
        address: entry.address,
        family: entry.family,
      }));
      (callback as (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void)(
        null,
        list,
      );
      return;
    }
    (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
      null,
      primary.address,
      primary.family,
    );
  };
}

function performPinnedHttpsRequest(params: {
  parsed: URL;
  host: string;
  label: string;
  method: string;
  headers: Headers;
  bodyBuffer: Buffer | null;
  resolvedAddresses: readonly ResolvedIpAddress[];
  maxBytes: number;
  timeoutMs: number;
  signal: AbortSignal;
  didTimeout: () => boolean;
  requestImpl: typeof https.request;
}): Promise<
  | { kind: 'redirect'; status: number; location: string | null }
  | { kind: 'response'; response: Response }
> {
  const {
    parsed,
    host,
    label,
    method,
    headers,
    bodyBuffer,
    resolvedAddresses,
    maxBytes,
    timeoutMs,
    signal,
    didTimeout,
    requestImpl,
  } = params;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (
      value:
        | { kind: 'redirect'; status: number; location: string | null }
        | { kind: 'response'; response: Response },
    ) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      if (err instanceof SsrfGuardError) {
        reject(err);
        return;
      }
      if (didTimeout()) {
        reject(
          new SsrfGuardError(
            'SSRF_TIMEOUT',
            host,
            `${label} host '${host}' timed out after ${timeoutMs}ms.`,
          ),
        );
        return;
      }
      const code =
        err && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
      reject(
        new Error(
          `${label} request to host '${host}' failed${code ? ` (${code})` : ''}.`,
        ),
      );
    };

    const nodeHeaders = toNodeHeaders(headers, parsed);
    if (bodyBuffer !== null && !headers.has('content-length')) {
      nodeHeaders['content-length'] = String(bodyBuffer.byteLength);
    }

    const reqOptions: https.RequestOptions = {
      protocol: 'https:',
      hostname: host,
      port: parsed.port ? Number(parsed.port) : 443,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers: nodeHeaders,
      lookup: createPinnedLookup(resolvedAddresses),
      servername: net.isIP(host) === 0 ? host : undefined,
      rejectUnauthorized: true,
      agent: false,
      timeout: timeoutMs,
      signal,
    };

    const req = requestImpl(reqOptions, (res) => {
      const status = res.statusCode ?? 0;
      const statusText = res.statusMessage ?? '';
      const responseHeaders = new Headers();
      for (const [key, rawVal] of Object.entries(res.headers)) {
        if (rawVal === undefined) continue;
        if (Array.isArray(rawVal)) {
          for (const item of rawVal) {
            responseHeaders.append(key, item);
          }
        } else {
          responseHeaders.set(key, rawVal);
        }
      }

      if (status >= 300 && status < 400) {
        const location = responseHeaders.get('location');
        res.resume();
        res.destroy();
        finishResolve({ kind: 'redirect', status, location });
        return;
      }

      const contentLengthHeader = responseHeaders.get('content-length');
      if (contentLengthHeader !== null) {
        const declared = Number(contentLengthHeader.trim());
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.destroy();
          finishReject(
            new SsrfGuardError(
              'SSRF_RESPONSE_TOO_LARGE',
              host,
              `${label} host '${host}' response exceeded maximum allowed size of ${maxBytes} bytes.`,
            ),
          );
          return;
        }
      }

      if (NULL_BODY_STATUS_CODES.has(status) || method.toUpperCase() === 'HEAD') {
        res.resume();
        finishResolve({
          kind: 'response',
          response: new Response(null, { status, statusText, headers: responseHeaders }),
        });
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          res.destroy();
          finishReject(
            new SsrfGuardError(
              'SSRF_RESPONSE_TOO_LARGE',
              host,
              `${label} host '${host}' response exceeded maximum allowed size of ${maxBytes} bytes.`,
            ),
          );
          return;
        }
        chunks.push(buf);
      });

      res.on('end', () => {
        const merged = Buffer.concat(chunks, totalBytes);
        finishResolve({
          kind: 'response',
          response: new Response(merged, { status, statusText, headers: responseHeaders }),
        });
      });

      res.on('error', (err) => {
        finishReject(err);
      });
    });

    req.on('timeout', () => {
      req.destroy(
        new SsrfGuardError(
          'SSRF_TIMEOUT',
          host,
          `${label} host '${host}' timed out after ${timeoutMs}ms.`,
        ),
      );
    });

    req.on('error', (err) => {
      finishReject(err);
    });

    if (bodyBuffer !== null && bodyBuffer.byteLength > 0) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

function resolveNextRedirect(params: {
  status: number;
  location: string | null;
  currentParsed: URL;
  host: string;
  label: string;
  redirectMode: 'error' | 'manual' | 'follow';
  redirectCount: number;
  maxRedirects: number;
  method: string;
  headers: Headers;
  bodyBuffer: Buffer | null;
  rawBody: RequestInit['body'];
}): {
  nextUrl: string;
  method: string;
  headers: Headers;
  bodyBuffer: Buffer | null;
  rawBody: RequestInit['body'];
} {
  const {
    status,
    location,
    currentParsed,
    host,
    label,
    redirectMode,
    redirectCount,
    maxRedirects,
  } = params;

  if (redirectMode !== 'follow') {
    throw new SsrfGuardError(
      'SSRF_REDIRECT_BLOCKED',
      host,
      `${label} host '${host}' returned HTTP ${status} redirect (redirects are blocked).`,
    );
  }
  if (!FOLLOWABLE_REDIRECT_STATUS_CODES.has(status) || !location) {
    throw new SsrfGuardError(
      'SSRF_REDIRECT_BLOCKED',
      host,
      `${label} host '${host}' returned an unsupported HTTP ${status} redirect.`,
    );
  }
  if (redirectCount >= maxRedirects) {
    throw new SsrfGuardError(
      'SSRF_REDIRECT_BLOCKED',
      host,
      `${label} host '${host}' exceeded maximum redirect hops (${maxRedirects}).`,
    );
  }

  let nextParsed: URL;
  try {
    nextParsed = new URL(location, currentParsed);
  } catch {
    throw new SsrfGuardError(
      'SSRF_REDIRECT_BLOCKED',
      host,
      `${label} host '${host}' returned an invalid redirect target.`,
    );
  }

  const nextHeaders = new Headers(params.headers);
  if (nextParsed.origin !== currentParsed.origin) {
    nextHeaders.delete('authorization');
    nextHeaders.delete('proxy-authorization');
    nextHeaders.delete('cookie');
    nextHeaders.delete('x-api-key');
    nextHeaders.delete('x-goog-api-key');
    nextHeaders.delete('api-key');
  }
  nextHeaders.delete('host');

  let nextMethod = params.method;
  let nextBodyBuffer = params.bodyBuffer;
  let nextRawBody = params.rawBody;
  const upperMethod = nextMethod.toUpperCase();
  if (
    status === 303 ||
    ((status === 301 || status === 302) && upperMethod === 'POST')
  ) {
    if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
      nextMethod = 'GET';
      nextBodyBuffer = null;
      nextRawBody = undefined;
      nextHeaders.delete('content-length');
      nextHeaders.delete('content-type');
    }
  }

  return {
    nextUrl: nextParsed.toString(),
    method: nextMethod,
    headers: nextHeaders,
    bodyBuffer: nextBodyBuffer,
    rawBody: nextRawBody,
  };
}

/**
 * Performs an SSRF-hardened, IP-pinned outbound HTTPS request using Node's built-in `node:https`
 * (zero extra dependencies), pinning the socket `lookup` callback to the pre-validated resolved IP
 * with explicit TLS SNI (`servername`) and `rejectUnauthorized: true`.
 *
 * - Rejects `3xx` redirects unless `options.redirect === 'follow'` (or `init.redirect === 'follow'`).
 * - Enforces `maxBytes` (default 5 MiB) and `timeoutMs` (default 10s).
 * - Never echoes credentials, paths, or query strings in SSRF error messages (host-only).
 * - When `options.fetchImpl` is provided (unit tests), still runs DNS validation, passes
 *   `redirect: 'error'`, enforces 3xx rejection, and enforces `maxBytes`.
 */
export async function safeFetchPublicHttps(
  url: string | URL,
  init: RequestInit = {},
  options: SafeFetchPublicHttpsOptions = {},
): Promise<Response> {
  const label = options.label ?? 'URL';
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_SAFE_FETCH_MAX_BYTES));
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? DEFAULT_SAFE_FETCH_TIMEOUT_MS));
  const maxRedirects = Math.max(
    0,
    Math.floor(options.maxRedirects ?? DEFAULT_SAFE_FETCH_MAX_REDIRECTS),
  );
  const redirectMode: 'error' | 'manual' | 'follow' =
    options.redirect ??
    (init.redirect === 'follow' || init.redirect === 'manual' ? init.redirect : 'error');

  let currentUrl = typeof url === 'string' ? url : url.toString();
  let currentMethod = (init.method ?? 'GET').toUpperCase();
  let currentHeaders = new Headers(init.headers);
  let currentRawBody: RequestInit['body'] = init.body;
  let currentBodyBuffer: Buffer | null = null;

  if (!options.fetchImpl && currentRawBody !== undefined && currentRawBody !== null) {
    const bodyResp = new Response(currentRawBody);
    const inferredContentType = bodyResp.headers.get('content-type');
    if (inferredContentType && !currentHeaders.has('content-type')) {
      currentHeaders.set('content-type', inferredContentType);
    }
    currentBodyBuffer = Buffer.from(await bodyResp.arrayBuffer());
  }

  const abort = buildCombinedAbortSignal(timeoutMs, init.signal);
  try {
    let redirectCount = 0;
    while (true) {
      const check = await assertSafePublicHttpsUrlWithDns(currentUrl, {
        dnsLookup: options.dnsLookup,
        // Never bypass DNS resolution when opening a real socket; we must pin a validated IP.
        skipDnsLookup: options.fetchImpl ? options.skipDnsLookup : false,
        label,
      });
      if (!check.ok) {
        throw new SsrfGuardError('SSRF_BLOCKED', extractSafeHostFromRaw(currentUrl), check.error);
      }

      const host = normalizeHostForError(check.url);

      if (options.fetchImpl) {
        let res: Response;
        try {
          res = await options.fetchImpl(check.normalized, {
            ...init,
            method: currentMethod,
            headers: currentHeaders,
            body: currentRawBody,
            redirect: 'error',
            signal: abort.signal,
          });
        } catch (err) {
          if (err instanceof SsrfGuardError) throw err;
          if (abort.didTimeout()) {
            throw new SsrfGuardError(
              'SSRF_TIMEOUT',
              host,
              `${label} host '${host}' timed out after ${timeoutMs}ms.`,
            );
          }
          throw err;
        }

        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          await res.body?.cancel().catch(() => {});
          const next = resolveNextRedirect({
            status: res.status,
            location,
            currentParsed: check.url,
            host,
            label,
            redirectMode,
            redirectCount,
            maxRedirects,
            method: currentMethod,
            headers: currentHeaders,
            bodyBuffer: currentBodyBuffer,
            rawBody: currentRawBody,
          });
          currentUrl = next.nextUrl;
          currentMethod = next.method;
          currentHeaders = next.headers;
          currentBodyBuffer = next.bodyBuffer;
          currentRawBody = next.rawBody;
          redirectCount += 1;
          continue;
        }

        return await readResponseWithMaxBytes(res, maxBytes, host, label);
      }

      const resolvedAddresses = check.resolvedAddresses;
      if (!resolvedAddresses || resolvedAddresses.length === 0) {
        throw new SsrfGuardError(
          'SSRF_BLOCKED',
          host,
          `DNS resolution returned no validated IP addresses for ${label} host '${host}'.`,
        );
      }

      const outcome = await performPinnedHttpsRequest({
        parsed: check.url,
        host,
        label,
        method: currentMethod,
        headers: currentHeaders,
        bodyBuffer: currentBodyBuffer,
        resolvedAddresses,
        maxBytes,
        timeoutMs,
        signal: abort.signal,
        didTimeout: abort.didTimeout,
        requestImpl: options.httpsRequestImpl ?? https.request,
      });

      if (outcome.kind === 'redirect') {
        const next = resolveNextRedirect({
          status: outcome.status,
          location: outcome.location,
          currentParsed: check.url,
          host,
          label,
          redirectMode,
          redirectCount,
          maxRedirects,
          method: currentMethod,
          headers: currentHeaders,
          bodyBuffer: currentBodyBuffer,
          rawBody: currentRawBody,
        });
        currentUrl = next.nextUrl;
        currentMethod = next.method;
        currentHeaders = next.headers;
        currentBodyBuffer = next.bodyBuffer;
        currentRawBody = next.rawBody;
        redirectCount += 1;
        continue;
      }

      return outcome.response;
    }
  } finally {
    abort.cleanup();
  }
}
