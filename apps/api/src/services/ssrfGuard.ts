import dns from 'node:dns/promises';
import net from 'node:net';
import { isSafeHttpsIssuerUrl } from '@agy/shared';

export type DnsLookupAllFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

export interface SafePublicHttpsUrlOptions {
  dnsLookup?: DnsLookupAllFn;
  skipDnsLookup?: boolean;
  label?: string;
}

export type SafePublicHttpsUrlResult =
  | { ok: true; normalized: string; url: URL }
  | { ok: false; error: string };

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

function unwrapIpv4FromIpv6(hextets: number[]): Ipv4Octets | null {
  const isIpv4Mapped =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff;
  const isIpv4Translated =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0xffff &&
    hextets[5] === 0;
  const isNat64 =
    hextets[0] === 0x0064 &&
    hextets[1] === 0xff9b &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0;
  const isDeprecatedIpv4Compatible =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0 &&
    (hextets[6] !== 0 || hextets[7] > 1);

  if (isIpv4Mapped || isIpv4Translated || isNat64 || isDeprecatedIpv4Compatible) {
    return [
      (hextets[6] >> 8) & 0xff,
      hextets[6] & 0xff,
      (hextets[7] >> 8) & 0xff,
      hextets[7] & 0xff,
    ];
  }
  return null;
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
 * CGNAT (100.64.0.0/10), unique-local (fc00::/7), multicast, unspecified, or
 * an IPv4-mapped / IPv4-translated / NAT64 IPv6 address wrapping any non-public IPv4.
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

  if (v6.every((h) => h === 0)) return true; // :: unspecified
  if (
    v6[0] === 0 &&
    v6[1] === 0 &&
    v6[2] === 0 &&
    v6[3] === 0 &&
    v6[4] === 0 &&
    v6[5] === 0 &&
    v6[6] === 0 &&
    v6[7] === 1
  ) {
    return true; // ::1 loopback
  }
  if ((v6[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((v6[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (includes AWS IMDS fd00:ec2::254)
  if ((v6[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast

  const unwrapped = unwrapIpv4FromIpv6(v6);
  if (unwrapped) {
    // Reject IPv4-mapped / NAT64 addresses pointing at non-public IPv4 (or always reject mapped private)
    return isNonPublicIpv4(unwrapped);
  }

  return false;
}

/**
 * Validates that `rawUrl` is a public `https://` URL (no embedded credentials, no localhost,
 * no cloud metadata, no private/internal hostnames) AND resolves its hostname via DNS to ensure
 * no returned A/AAAA record points to loopback, RFC1918, link-local/metadata, CGNAT, ULA, or
 * IPv4-mapped IPv6 non-public ranges (blocking DNS-rebinding SSRF).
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

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: `${label} must use the https:// protocol.` };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, error: `${label} must not contain embedded user credentials.` };
  }

  if (!isSafeHttpsIssuerUrl(trimmed)) {
    return {
      ok: false,
      error: `${label} '${trimmed}' failed public HTTPS/SSRF validation (localhost, private, loopback, or metadata hosts are blocked).`,
    };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) {
    return { ok: false, error: `${label} must include a valid hostname.` };
  }

  if (net.isIP(host) !== 0) {
    if (isBlockedOrPrivateIpAddress(host)) {
      return {
        ok: false,
        error: `${label} IP address '${host}' is blocked by SSRF policy.`,
      };
    }
    return { ok: true, normalized: parsed.toString(), url: parsed };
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

  for (const entry of addresses) {
    const addr = String(entry?.address ?? '').trim();
    if (!addr || isBlockedOrPrivateIpAddress(addr)) {
      return {
        ok: false,
        error: `${label} host '${host}' resolved to non-public or blocked IP address '${addr || 'unknown'}' (blocked by SSRF DNS guard).`,
      };
    }
  }

  return { ok: true, normalized: parsed.toString(), url: parsed };
}
