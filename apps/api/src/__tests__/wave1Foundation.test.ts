import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import type https from 'node:https';
import type { FastifyRequest } from 'fastify';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScopeBudgetMetrics, User } from '@agy/shared';
import {
  assertSafeProductionAuthConfig,
  isPlaceholderControlPlaneHost,
  loadConfig,
} from '../config.js';
import {
  GOOGLE_IAP_JWT_ISSUER,
  deriveControlPlaneOrigin,
  inferAuditBuId,
  makeFallbackPolicy,
  redactSpendMetrics,
  setIapJwksForTests,
  verifyIapJwtAssertion,
  type AppServices,
} from '../routes/context.js';
import { clearSecretManagerCache, resolveSecretRef } from '../services/secretManager.js';
import {
  SsrfGuardError,
  assertSafePublicHttpsUrlWithDns,
  isBlockedOrPrivateIpAddress,
  safeFetchPublicHttps,
  setDnsLookupForTests,
} from '../services/ssrfGuard.js';
import type { FetchImpl } from '../services/litellmClient.js';

const MANAGED_ENV_KEYS = [
  'NODE_ENV',
  'AUTH_MODE',
  'ALLOW_INSECURE_DEV_OPEN_IN_PROD',
  'TRUST_IAP_HEADERS',
  'IAP_JWT_AUDIENCE',
  'IAP_REQUIRE_JWT_ASSERTION',
  'CONTROL_PLANE_HOST',
  'CITIZEN_ID_PEPPER',
  'PG_CA_CERT',
  'PGSSLROOTCERT',
  'PGSSLMODE',
  'DATABASE_URL',
  'PGHOST',
  'OIDC_ENFORCE',
  'SESSION_SECRET',
  'GCP_PROJECT_ID',
  'GOOGLE_CLOUD_PROJECT',
] as const;

const savedEnv = new Map<string, string | undefined>();

function setEnv(key: (typeof MANAGED_ENV_KEYS)[number], value: string | undefined): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key]);
  }
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function makeMockRequest(
  headers: Record<string, string | string[] | undefined>,
  protocol = 'https',
): FastifyRequest {
  return { headers, protocol } as unknown as FastifyRequest;
}

function makeFakeHttpsRequest(
  handler: (
    opts: https.RequestOptions,
    onResponse: (res: IncomingMessage) => void,
    req: ClientRequest & EventEmitter,
  ) => void,
): typeof https.request {
  return ((...args: unknown[]) => {
    const opts = args[0] as https.RequestOptions;
    const cb = (typeof args[1] === 'function' ? args[1] : args[2]) as (
      res: IncomingMessage,
    ) => void;
    const req = Object.assign(new EventEmitter(), {
      write: vi.fn(() => true),
      end: vi.fn(() => {
        queueMicrotask(() => handler(opts, cb, req as unknown as ClientRequest & EventEmitter));
        return req;
      }),
      destroy: vi.fn((err?: Error) => {
        if (err) {
          queueMicrotask(() => req.emit('error', err));
        }
        return req;
      }),
    });
    return req as unknown as ClientRequest;
  }) as unknown as typeof https.request;
}

function makeFakeIncomingMessage(params: {
  statusCode: number;
  statusMessage?: string;
  headers?: Record<string, string | string[]>;
  chunks?: Array<Buffer | string>;
}): IncomingMessage {
  const res = Object.assign(new EventEmitter(), {
    statusCode: params.statusCode,
    statusMessage: params.statusMessage ?? '',
    headers: params.headers ?? {},
    resume: vi.fn(),
    destroy: vi.fn(),
  });
  queueMicrotask(() => {
    for (const chunk of params.chunks ?? []) {
      if (res.destroy.mock.calls.length > 0) return;
      res.emit('data', chunk);
    }
    if (res.destroy.mock.calls.length === 0) {
      res.emit('end');
    }
  });
  return res as unknown as IncomingMessage;
}

afterEach(() => {
  for (const [key, val] of savedEnv.entries()) {
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
  savedEnv.clear();
  setDnsLookupForTests(null);
  setIapJwksForTests(null);
  clearSecretManagerCache();
  vi.restoreAllMocks();
});

describe('API-19: production AUTH_MODE=dev_open gate', () => {
  it('blocks AUTH_MODE=dev_open in production unless both allowInsecureDevOpenInProd and trustIapHeaders are true', () => {
    setEnv('ALLOW_INSECURE_DEV_OPEN_IN_PROD', undefined);
    setEnv('TRUST_IAP_HEADERS', undefined);
    setEnv('AUTH_MODE', undefined);

    expect(() =>
      loadConfig({ nodeEnv: 'production', authMode: 'dev_open' }),
    ).toThrow(/AUTH_MODE=dev_open/i);

    expect(() =>
      loadConfig({
        nodeEnv: 'production',
        authMode: 'dev_open',
        allowInsecureDevOpenInProd: true,
        trustIapHeaders: false,
      }),
    ).toThrow(/AUTH_MODE=dev_open/i);

    expect(() =>
      loadConfig({
        nodeEnv: 'production',
        authMode: 'dev_open',
        allowInsecureDevOpenInProd: false,
        trustIapHeaders: true,
      }),
    ).toThrow(/AUTH_MODE=dev_open/i);

    const allowed = loadConfig({
      nodeEnv: 'production',
      authMode: 'dev_open',
      allowInsecureDevOpenInProd: true,
      trustIapHeaders: true,
    });
    expect(allowed.authMode).toBe('dev_open');
    expect(allowed.allowInsecureDevOpenInProd).toBe(true);
    expect(allowed.trustIapHeaders).toBe(true);
    expect(allowed.enableGatewaySimulator).toBe(false);

    // Env-driven opt-in also requires both flags
    setEnv('NODE_ENV', 'production');
    setEnv('AUTH_MODE', 'dev_open');
    setEnv('ALLOW_INSECURE_DEV_OPEN_IN_PROD', 'true');
    setEnv('TRUST_IAP_HEADERS', 'true');
    expect(loadConfig().authMode).toBe('dev_open');

    setEnv('ALLOW_INSECURE_DEV_OPEN_IN_PROD', 'false');
    expect(() => loadConfig()).toThrow(/AUTH_MODE=dev_open/i);

    // Default production AUTH_MODE stays local_pilot without throwing
    setEnv('AUTH_MODE', undefined);
    setEnv('TRUST_IAP_HEADERS', undefined);
    expect(loadConfig().authMode).toBe('local_pilot');

    // Non-production dev_open remains allowed without opt-in
    expect(() =>
      assertSafeProductionAuthConfig({
        nodeEnv: 'test',
        authMode: 'dev_open',
        allowInsecureDevOpenInProd: false,
        trustIapHeaders: false,
      }),
    ).not.toThrow();
  });
});

describe('API-40: isPlaceholderControlPlaneHost & deriveControlPlaneOrigin', () => {
  it('identifies blank, malformed, and default placeholder hosts', () => {
    expect(isPlaceholderControlPlaneHost('')).toBe(true);
    expect(isPlaceholderControlPlaneHost(null)).toBe(true);
    expect(isPlaceholderControlPlaneHost(undefined)).toBe(true);
    expect(isPlaceholderControlPlaneHost('https://ai-portal.corp.internal')).toBe(true);
    expect(isPlaceholderControlPlaneHost('https://ai-portal.example.com/')).toBe(true);
    expect(isPlaceholderControlPlaneHost('https://portal.example.com')).toBe(true);
    expect(isPlaceholderControlPlaneHost('ai-portal.corp.internal')).toBe(true);
    expect(isPlaceholderControlPlaneHost('javascript:alert(1)')).toBe(true);
    expect(isPlaceholderControlPlaneHost('https://portal.acme.example')).toBe(false);
    expect(isPlaceholderControlPlaneHost('https://portal.acme.example:8443/app')).toBe(false);
  });

  it('never trusts X-Forwarded-Host or Host in production and fails closed on placeholder/unset hosts', () => {
    const poisonedReq = makeMockRequest({
      'x-forwarded-host': 'evil.attacker.example',
      host: 'evil.attacker.example',
      'x-forwarded-proto': 'https',
    });

    expect(
      deriveControlPlaneOrigin(poisonedReq, 'https://portal.acme.example/path', {
        nodeEnv: 'production',
      }),
    ).toBe('https://portal.acme.example');

    expect(() =>
      deriveControlPlaneOrigin(poisonedReq, 'https://ai-portal.corp.internal', {
        nodeEnv: 'production',
      }),
    ).toThrow(/CONTROL_PLANE_HOST/i);

    expect(() =>
      deriveControlPlaneOrigin(poisonedReq, '', { nodeEnv: 'production' }),
    ).toThrow(/CONTROL_PLANE_HOST/i);

    expect(
      deriveControlPlaneOrigin(poisonedReq, 'https://ai-portal.corp.internal', {
        nodeEnv: 'production',
        fallbackControlPlaneHost: 'https://cp.acme.example',
      }),
    ).toBe('https://cp.acme.example');

    // Non-production may fall back to request headers when placeholder is set, skipping localhost:80
    expect(
      deriveControlPlaneOrigin(
        makeMockRequest({ 'x-forwarded-host': 'dev.acme.example', 'x-forwarded-proto': 'https' }),
        'https://ai-portal.corp.internal',
        { nodeEnv: 'development' },
      ),
    ).toBe('https://dev.acme.example');

    expect(
      deriveControlPlaneOrigin(
        makeMockRequest({ host: 'localhost:80' }),
        'https://ai-portal.corp.internal',
        { nodeEnv: 'test' },
      ),
    ).toBe('https://ai-portal.corp.internal');

    // Rejects embedded credentials in header host
    expect(
      deriveControlPlaneOrigin(
        makeMockRequest({ host: 'user:pass@evil.example', 'x-forwarded-proto': 'https' }),
        'https://ai-portal.corp.internal',
        { nodeEnv: 'development' },
      ),
    ).toBe('https://ai-portal.corp.internal');
  });
});

describe('API-42: IAP JWT assertion verification and config defaults', () => {
  it('sets requireIapJwtAssertion default and parses comma-separated IAP_JWT_AUDIENCE', () => {
    setEnv('IAP_REQUIRE_JWT_ASSERTION', undefined);
    setEnv('IAP_JWT_AUDIENCE', ' /projects/123/global/backendServices/1 , /projects/123/apps/a ');
    const prodIap = loadConfig({ nodeEnv: 'production', trustIapHeaders: true });
    expect(prodIap.requireIapJwtAssertion).toBe(true);
    expect(prodIap.iapJwtAudience).toEqual([
      '/projects/123/global/backendServices/1',
      '/projects/123/apps/a',
    ]);

    expect(loadConfig({ nodeEnv: 'production', trustIapHeaders: false }).requireIapJwtAssertion).toBe(
      false,
    );
    expect(loadConfig({ nodeEnv: 'test', trustIapHeaders: true }).requireIapJwtAssertion).toBe(
      false,
    );

    setEnv('IAP_REQUIRE_JWT_ASSERTION', 'true');
    expect(loadConfig({ nodeEnv: 'test', trustIapHeaders: true }).requireIapJwtAssertion).toBe(true);
  });

  it('verifies valid ES256 IAP assertions and rejects expired, wrong iss, wrong aud, wrong alg, and mismatched email/sub', async () => {
    const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
    const pubJwk = await exportJWK(publicKey);
    pubJwk.kid = 'iap-test-k1';
    pubJwk.alg = 'ES256';
    pubJwk.use = 'sig';
    const localJwks = createLocalJWKSet({ keys: [pubJwk] });

    const audience = '/projects/999000111/global/backendServices/42';
    const signAssertion = (claims: Record<string, unknown>, expOffsetSec = 300) => {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({
        email: 'alice@acme.example',
        sub: 'accounts.google.com:100200300',
        aud: audience,
        ...claims,
      })
        .setProtectedHeader({ alg: 'ES256', kid: 'iap-test-k1' })
        .setIssuer(typeof claims.iss === 'string' ? claims.iss : GOOGLE_IAP_JWT_ISSUER)
        .setIssuedAt(now - 5)
        .setExpirationTime(now + expOffsetSec)
        .sign(privateKey);
    };

    const prodServices = {
      config: loadConfig({
        nodeEnv: 'production',
        trustIapHeaders: true,
        iapJwtAudience: [audience],
      }),
    };

    // Valid ES256 with accounts.google.com: prefix
    const validJwt = await signAssertion({});
    const okRes = await verifyIapJwtAssertion(
      makeMockRequest({
        'x-goog-iap-jwt-assertion': validJwt,
        'x-goog-authenticated-user-email': 'accounts.google.com:Alice@Acme.Example',
        'x-goog-authenticated-user-id': 'accounts.google.com:100200300',
      }),
      prodServices,
      { iapJwksOverride: localJwks },
    );
    expect(okRes).toEqual({
      ok: true,
      identity: { email: 'alice@acme.example', subject: '100200300' },
      verified: true,
      audienceChecked: true,
    });

    // Supports google: prefix stripping and module-level test hook
    setIapJwksForTests(localJwks);
    const googlePrefixJwt = await signAssertion({
      email: 'google:alice@acme.example',
      sub: 'google:100200300',
    });
    const googlePrefixRes = await verifyIapJwtAssertion(
      makeMockRequest({
        'x-goog-iap-jwt-assertion': googlePrefixJwt,
        'x-goog-authenticated-user-email': 'google:alice@acme.example',
        'x-goog-authenticated-user-id': '100200300',
      }),
      prodServices,
    );
    expect(googlePrefixRes.ok).toBe(true);

    // Expired JWT
    const expiredJwt = await signAssertion({}, -120);
    const expiredRes = await verifyIapJwtAssertion(
      makeMockRequest({
        'x-goog-iap-jwt-assertion': expiredJwt,
        'x-goog-authenticated-user-email': 'accounts.google.com:alice@acme.example',
      }),
      prodServices,
    );
    expect(expiredRes.ok).toBe(false);
    if (!expiredRes.ok) expect(expiredRes.reason).toBe('invalid_assertion');

    // Wrong issuer
    const wrongIssJwt = await signAssertion({ iss: 'https://evil.example' });
    const wrongIssRes = await verifyIapJwtAssertion(
      makeMockRequest({
        'x-goog-iap-jwt-assertion': wrongIssJwt,
        'x-goog-authenticated-user-email': 'accounts.google.com:alice@acme.example',
      }),
      prodServices,
    );
    expect(wrongIssRes.ok).toBe(false);
    if (!wrongIssRes.ok) expect(wrongIssRes.reason).toBe('invalid_assertion');

    // Wrong audience
    const wrongAudJwt = await signAssertion({ aud: '/projects/other/backendServices/1' });
    const wrongAudRes = await verifyIapJwtAssertion(
      makeMockRequest({
        'x-goog-iap-jwt-assertion': wrongAudJwt,
        'x-goog-authenticated-user-email': 'accounts.google.com:alice@acme.example',
      }),
      prodServices,
    );
    expect(wrongAudRes.ok).toBe(false);
    if (!wrongAudRes.ok) expect(wrongAudRes.reason).toBe('invalid_assertion');

    // Wrong algorithm (RS256)
    const rsa = await generateKeyPair('RS256', { extractable: true });
    const rsaJwk = await exportJWK(rsa.publicKey);
    rsaJwk.kid = 'rsa-k1';
    rsaJwk.alg = 'RS256';
    const rsaJwt = await new SignJWT({
      email: 'alice@acme.example',
      sub: '100200300',
      aud: audience,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'rsa-k1' })
      .setIssuer(GOOGLE_IAP_JWT_ISSUER)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(rsa.privateKey);
    const wrongAlgRes = await verifyIapJwtAssertion(
      makeMockRequest({ 'x-goog-iap-jwt-assertion': rsaJwt }),
      prodServices,
      { iapJwksOverride: createLocalJWKSet({ keys: [rsaJwk] }) },
    );
    expect(wrongAlgRes.ok).toBe(false);
    if (!wrongAlgRes.ok) expect(wrongAlgRes.reason).toBe('invalid_assertion');

    // Email mismatch
    const mismatchEmailRes = await verifyIapJwtAssertion(
      makeMockRequest({
        'x-goog-iap-jwt-assertion': validJwt,
        'x-goog-authenticated-user-email': 'accounts.google.com:admin@acme.example',
      }),
      prodServices,
    );
    expect(mismatchEmailRes.ok).toBe(false);
    if (!mismatchEmailRes.ok) expect(mismatchEmailRes.reason).toBe('email_mismatch');

    // Subject mismatch
    const mismatchSubRes = await verifyIapJwtAssertion(
      makeMockRequest({
        'x-goog-iap-jwt-assertion': validJwt,
        'x-goog-authenticated-user-email': 'accounts.google.com:alice@acme.example',
        'x-goog-authenticated-user-id': 'accounts.google.com:999999',
      }),
      prodServices,
    );
    expect(mismatchSubRes.ok).toBe(false);
    if (!mismatchSubRes.ok) expect(mismatchSubRes.reason).toBe('subject_mismatch');

    // Empty iapJwtAudience in production warns once per process and allows verified JWT
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const noAudServices = {
      config: loadConfig({
        nodeEnv: 'production',
        trustIapHeaders: true,
        iapJwtAudience: [],
      }),
    };
    const noAud1 = await verifyIapJwtAssertion(
      makeMockRequest({
        'x-goog-iap-jwt-assertion': validJwt,
        'x-goog-authenticated-user-email': 'accounts.google.com:alice@acme.example',
      }),
      noAudServices,
    );
    const noAud2 = await verifyIapJwtAssertion(
      makeMockRequest({
        'x-goog-iap-jwt-assertion': validJwt,
        'x-goog-authenticated-user-email': 'accounts.google.com:alice@acme.example',
      }),
      noAudServices,
    );
    expect(noAud1).toMatchObject({ ok: true, verified: true, audienceChecked: false });
    expect(noAud2).toMatchObject({ ok: true, verified: true, audienceChecked: false });
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // Missing assertion rejected when required, allowed (verified: false) when not required
    const missingRequired = await verifyIapJwtAssertion(
      makeMockRequest({
        'x-goog-authenticated-user-email': 'accounts.google.com:alice@acme.example',
      }),
      prodServices,
    );
    expect(missingRequired.ok).toBe(false);
    if (!missingRequired.ok) expect(missingRequired.reason).toBe('missing_assertion');

    const missingOptional = await verifyIapJwtAssertion(
      makeMockRequest({
        'x-goog-authenticated-user-email': 'accounts.google.com:alice@acme.example',
      }),
      {
        config: loadConfig({
          nodeEnv: 'test',
          trustIapHeaders: true,
          requireIapJwtAssertion: false,
        }),
      },
    );
    expect(missingOptional).toEqual({
      ok: true,
      identity: { email: 'alice@acme.example' },
      verified: false,
      audienceChecked: false,
    });
  });
});

describe('API-27 & API-70: SSRF guard IPv6 CIDRs, host-only errors, and safeFetchPublicHttps', () => {
  it('blocks all reserved/special-use IPv6 CIDRs while allowing public IPv6 and public IPv4-mapped IPv6', () => {
    const blocked = [
      '::',
      '::1',
      '::8.8.8.8',
      '::0a00:0001',
      '64:ff9b::93.184.216.34',
      '64:ff9b::169.254.169.254',
      '64:ff9b:1::1',
      '100::1',
      '2001::1',
      '2001:0:4136:e378:8000:63bf:3fff:fdd2',
      '2001:2::1',
      '2001:20::1',
      '2001:2f:ffff::1',
      '2001:db8::1',
      '2002:c0a8:101::1',
      '2002:5db8:d822::1',
      'fc00::1',
      'fd00:ec2::254',
      'fe80::1',
      'fec0::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.1',
      '::ffff:192.168.1.1',
      '::ffff:0:93.184.216.34',
    ];
    for (const ip of blocked) {
      expect(isBlockedOrPrivateIpAddress(ip), `expected ${ip} to be blocked`).toBe(true);
    }

    const allowed = [
      '2606:2800:220:1:248:1893:25c8:1946',
      '2001:4860:4860::8888',
      '2001:30::1',
      '::ffff:93.184.216.34',
      '93.184.216.34',
    ];
    for (const ip of allowed) {
      expect(isBlockedOrPrivateIpAddress(ip), `expected ${ip} to be allowed`).toBe(false);
    }
  });

  it('returns host-only error messages without echoing credentials, paths, or query strings', async () => {
    const cases = [
      'https://user:SuperSecretPass123@127.0.0.1/services/T1/B2/HOOKSECRET?token=QueryLeak1',
      'https://internal.corp.local/services/T1/B2/HOOKSECRET?token=QueryLeak2',
      'http://public.example.test/services/T1/B2/HOOKSECRET?token=QueryLeak3',
    ];
    for (const raw of cases) {
      const res = await assertSafePublicHttpsUrlWithDns(raw, { label: 'Webhook' });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).not.toContain('SuperSecretPass123');
        expect(res.error).not.toContain('HOOKSECRET');
        expect(res.error).not.toContain('QueryLeak');
        expect(res.error).not.toContain('/services/');
      }
    }

    const rebindRes = await assertSafePublicHttpsUrlWithDns(
      'https://rebind.example.test/secret/path?api_key=LeakMe',
      {
        label: 'Webhook',
        dnsLookup: async () => [{ address: '2001:db8::42', family: 6 }],
      },
    );
    expect(rebindRes.ok).toBe(false);
    if (!rebindRes.ok) {
      expect(rebindRes.error).toContain('rebind.example.test');
      expect(rebindRes.error).not.toContain('/secret/path');
      expect(rebindRes.error).not.toContain('LeakMe');
    }
  });

  it('pins the validated IP in node:https lookup with explicit SNI, rejects 3xx, and enforces maxBytes', async () => {
    let dnsCalls = 0;
    const dnsLookup = async () => {
      dnsCalls += 1;
      if (dnsCalls === 1) {
        return [{ address: '93.184.216.34', family: 4 }];
      }
      // Simulate DNS rebinding after validation
      return [{ address: '169.254.169.254', family: 4 }];
    };

    let capturedOpts: https.RequestOptions | undefined;
    const httpsRequestImpl = makeFakeHttpsRequest((opts, onResponse) => {
      capturedOpts = opts;
      onResponse(
        makeFakeIncomingMessage({
          statusCode: 200,
          statusMessage: 'OK',
          headers: { 'content-type': 'application/json' },
          chunks: [Buffer.from('{"ok":true}')],
        }),
      );
    });

    const res = await safeFetchPublicHttps(
      'https://idp.example.test/.well-known/openid-configuration',
      { method: 'GET' },
      { dnsLookup, httpsRequestImpl, maxBytes: 1024 },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(dnsCalls).toBe(1);
    expect(capturedOpts?.servername).toBe('idp.example.test');
    expect(capturedOpts?.rejectUnauthorized).toBe(true);
    expect(capturedOpts?.agent).toBe(false);
    expect(typeof capturedOpts?.lookup).toBe('function');

    // Verify custom lookup returns the pinned IP for both single and all:true without calling DNS again
    const single = await new Promise<{ address: string; family: number }>((resolve, reject) => {
      capturedOpts!.lookup!(
        'idp.example.test',
        { all: false },
        (err, address, family) => (err ? reject(err) : resolve({ address: String(address), family: Number(family) })),
      );
    });
    expect(single).toEqual({ address: '93.184.216.34', family: 4 });

    const all = await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
      capturedOpts!.lookup!(
        'idp.example.test',
        { all: true },
        (err, addresses) =>
          err ? reject(err) : resolve(addresses as Array<{ address: string; family: number }>),
      );
    });
    expect(all).toEqual([{ address: '93.184.216.34', family: 4 }]);
    expect(dnsCalls).toBe(1);

    // Rejects 3xx redirect by default
    const redirectReq = makeFakeHttpsRequest((_opts, onResponse) => {
      onResponse(
        makeFakeIncomingMessage({
          statusCode: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data' },
        }),
      );
    });
    await expect(
      safeFetchPublicHttps(
        'https://idp.example.test/start?secret=no-echo',
        {},
        {
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          httpsRequestImpl: redirectReq,
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SsrfGuardError &&
        err.code === 'SSRF_REDIRECT_BLOCKED' &&
        !err.message.includes('no-echo') &&
        !err.message.includes('169.254.169.254'),
    );

    // Enforces maxBytes on streaming body without Content-Length
    const bigReq = makeFakeHttpsRequest((_opts, onResponse) => {
      onResponse(
        makeFakeIncomingMessage({
          statusCode: 200,
          chunks: [Buffer.alloc(12, 'a'), Buffer.alloc(12, 'b')],
        }),
      );
    });
    await expect(
      safeFetchPublicHttps(
        'https://idp.example.test/huge',
        {},
        {
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          httpsRequestImpl: bigReq,
          maxBytes: 16,
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof SsrfGuardError && err.code === 'SSRF_RESPONSE_TOO_LARGE',
    );
  });

  it('validates DNS, passes redirect=error, rejects 3xx, and enforces maxBytes when fetchImpl is passed', async () => {
    const dnsLookup = async (host: string) => {
      if (host === 'evil.example.test') return [{ address: '10.0.0.5', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    };

    const fetchSpy = vi.fn<FetchImpl>(async () => new Response('ok', { status: 200 }));

    // Blocks private DNS even with fetchImpl
    await expect(
      safeFetchPublicHttps('https://evil.example.test/x', {}, { dnsLookup, fetchImpl: fetchSpy }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof SsrfGuardError && err.code === 'SSRF_BLOCKED',
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    // Passes redirect: 'error'
    await safeFetchPublicHttps(
      'https://ok.example.test/x',
      {},
      { dnsLookup, fetchImpl: fetchSpy, maxBytes: 10 },
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[1]?.redirect).toBe('error');

    // Rejects 3xx response returned by mock fetchImpl
    const redirectFetch: FetchImpl = async () =>
      new Response(null, { status: 307, headers: { location: 'https://ok.example.test/next' } });
    await expect(
      safeFetchPublicHttps('https://ok.example.test/x', {}, { dnsLookup, fetchImpl: redirectFetch }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof SsrfGuardError && err.code === 'SSRF_REDIRECT_BLOCKED',
    );

    // Enforces maxBytes on fetchImpl stream
    const bigFetch: FetchImpl = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(20));
            controller.close();
          },
        }),
        { status: 200 },
      );
    await expect(
      safeFetchPublicHttps(
        'https://ok.example.test/x',
        {},
        { dnsLookup, fetchImpl: bigFetch, maxBytes: 10 },
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof SsrfGuardError && err.code === 'SSRF_RESPONSE_TOO_LARGE',
    );

    // Handles 204 cleanly
    const noContentFetch: FetchImpl = async () => new Response(null, { status: 204 });
    const noContentRes = await safeFetchPublicHttps(
      'https://ok.example.test/empty',
      {},
      { dnsLookup, fetchImpl: noContentFetch },
    );
    expect(noContentRes.status).toBe(204);
  });

  it('passes redirect=error on GCE metadata token and project-id fetches in secretManager', async () => {
    setEnv('GCP_PROJECT_ID', undefined);
    setEnv('GOOGLE_CLOUD_PROJECT', undefined);
    const seenRedirects: Array<RequestInit['redirect']> = [];
    const fetchImpl: FetchImpl = async (input, init) => {
      seenRedirects.push(init?.redirect);
      const url = String(input);
      if (url.includes('/project/project-id')) {
        return new Response('demo-proj-12345', { status: 200 });
      }
      if (url.includes('/service-accounts/default/token')) {
        return new Response(JSON.stringify({ access_token: 'tok-123' }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ payload: { data: Buffer.from('real-secret-value').toString('base64') } }),
        { status: 200 },
      );
    };

    const resolved = await resolveSecretRef('agy-idp-okta-token', '', { fetchImpl });
    expect(resolved.secret).toBe('real-secret-value');
    expect(seenRedirects).toEqual(['error', 'error', 'error']);
  });
});

describe('API-67 & API-33: CITIZEN_ID_PEPPER sanitization and PostgreSQL CA/SSL config', () => {
  it('sanitizes placeholder CITIZEN_ID_PEPPER values via env and overrides', () => {
    setEnv('CITIZEN_ID_PEPPER', 'placeholder-citizen-pepper-replace-me');
    expect(loadConfig({ nodeEnv: 'production' }).citizenIdPepper).toBe('');

    const devCfg = loadConfig({ nodeEnv: 'test', sessionSecret: 'unit-test-session-secret-1234' });
    expect(devCfg.citizenIdPepper).not.toBe('placeholder-citizen-pepper-replace-me');
    expect(devCfg.citizenIdPepper).toHaveLength(64);

    setEnv('CITIZEN_ID_PEPPER', undefined);
    expect(
      loadConfig({ nodeEnv: 'production', citizenIdPepper: 'placeholder_override' })
        .citizenIdPepper,
    ).toBe('');
    expect(
      loadConfig({ nodeEnv: 'production', citizenIdPepper: 'real-256-bit-pepper-value' })
        .citizenIdPepper,
    ).toBe('real-256-bit-pepper-value');
  });

  it('reads PG_CA_CERT with escaped newlines and preserves pgSslMode', () => {
    setEnv('PG_CA_CERT', '-----BEGIN CERTIFICATE-----\\nMIIB\\n-----END CERTIFICATE-----');
    setEnv('PGSSLMODE', undefined);
    setEnv('DATABASE_URL', 'postgresql://agy:pw@10.0.0.2:5432/agy?sslmode=verify-full');
    const cfg = loadConfig({ nodeEnv: 'test' });
    expect(cfg.pgCaCert).toBe('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----');
    expect(cfg.pgSslMode).toBe('verify-full');
  });
});

describe('API-47: redactSpendMetrics and inferAuditBuId', () => {
  it('zeros and nulls parent spend and cap fields while keeping status and non-cap policy rules', () => {
    const basePolicy = makeFallbackPolicy('org', 'org-1');
    const metrics: ScopeBudgetMetrics = {
      policy: {
        ...basePolicy,
        monthlyUsdLimit: 50_000,
        monthlyUncapped: false,
        dailyUsdLimit: 2_500,
        tempTopupUsd: 5_000,
        tempTopupExpiresAt: '2027-02-01T00:00:00Z',
        activeTopupGrants: [{ amountUsd: 5_000, expiresAt: '2027-02-01T00:00:00Z' }],
        allowedModelIds: ['gemini-4-hydrogen'],
        downgradePct: 88,
        defaultMemberDailyUsdLimit: 25,
      },
      monthlySpendUsd: 12_345.67,
      monthlySpendMicroUsd: 12_345_670_000,
      inflightUsd: 12.5,
      baseLimitUsd: 50_000,
      activeTopupUsd: 5_000,
      effectiveLimitUsd: 55_000,
      monthlyUncapped: false,
      topupExpiresAt: '2027-02-01T00:00:00Z',
      dailySpendUsd: 400,
      dailyLimitUsd: 2_500,
      utilizationPct: 22.4,
      dailyUtilizationPct: 16,
      status: 'downgraded',
      requestCount: 900,
      downgradedCount: 40,
      blockedCount: 3,
    };

    const redacted = redactSpendMetrics(metrics);
    expect(redacted.monthlySpendUsd).toBe(0);
    expect(redacted.monthlySpendMicroUsd).toBe(0);
    expect(redacted.inflightUsd).toBe(0);
    expect(redacted.baseLimitUsd).toBe(0);
    expect(redacted.activeTopupUsd).toBe(0);
    expect(redacted.effectiveLimitUsd).toBe(0);
    expect(redacted.topupExpiresAt).toBeNull();
    expect(redacted.dailySpendUsd).toBe(0);
    expect(redacted.dailyLimitUsd).toBeNull();
    expect(redacted.utilizationPct).toBe(0);
    expect(redacted.dailyUtilizationPct).toBeNull();
    expect(redacted.requestCount).toBe(0);
    expect(redacted.downgradedCount).toBe(0);
    expect(redacted.blockedCount).toBe(0);
    expect(redacted.policy.monthlyUsdLimit).toBe(0);
    expect(redacted.policy.dailyUsdLimit).toBeNull();
    expect(redacted.policy.tempTopupUsd).toBe(0);
    expect(redacted.policy.tempTopupExpiresAt).toBeNull();
    expect(redacted.policy.activeTopupGrants).toEqual([]);

    // Non-dollar policy & status remain intact
    expect(redacted.status).toBe('downgraded');
    expect(redacted.policy.allowedModelIds).toEqual(['gemini-4-hydrogen']);
    expect(redacted.policy.downgradePct).toBe(88);
    expect(redacted.policy.defaultMemberDailyUsdLimit).toBe(25);
  });

  it('returns null instead of stamping org_admin buId on global/org-wide audit events', async () => {
    const fakeRepo = {
      getTeam: async (id: string) => (id === 'team-a' ? { buId: 'bu-a' } : null),
      getUser: async (id: string) => (id === 'user-b' ? { buId: 'bu-b' } : null),
      getServiceAccount: async () => null,
    } as unknown as AppServices['repo'];

    const orgAdmin = {
      userId: 'u-admin',
      role: 'org_admin',
      buId: 'bu-home',
    } as User;
    const buAdmin = {
      userId: 'u-bu',
      role: 'bu_admin',
      buId: 'bu-a',
    } as User;

    expect(
      await inferAuditBuId(
        { repo: fakeRepo },
        { targetType: 'ops_settings', targetId: 'global' },
        orgAdmin,
      ),
    ).toBeNull();
    expect(
      await inferAuditBuId(
        { repo: fakeRepo },
        { targetType: 'idp_config', targetId: 'default' },
        orgAdmin,
      ),
    ).toBeNull();
    expect(
      await inferAuditBuId(
        { repo: fakeRepo },
        { targetType: 'model', targetId: 'gemini-4-hydrogen' },
        orgAdmin,
      ),
    ).toBeNull();
    expect(
      await inferAuditBuId(
        { repo: fakeRepo },
        { targetType: 'mdm_bundle', targetId: 'macos' },
        orgAdmin,
      ),
    ).toBeNull();

    // Still resolves target BU for BU-scoped entities even when actor is org_admin
    expect(
      await inferAuditBuId(
        { repo: fakeRepo },
        { targetType: 'team', targetId: 'team-a' },
        orgAdmin,
      ),
    ).toBe('bu-a');
    expect(
      await inferAuditBuId(
        { repo: fakeRepo },
        { targetType: 'user', targetId: 'user-b' },
        orgAdmin,
      ),
    ).toBe('bu-b');

    // Preserves explicit buId and bu_admin scope on non-global targets
    expect(
      await inferAuditBuId(
        { repo: fakeRepo },
        { targetType: 'ops_settings', targetId: 'global', buId: 'bu-explicit' },
        orgAdmin,
      ),
    ).toBe('bu-explicit');
    expect(
      await inferAuditBuId(
        { repo: fakeRepo },
        { targetType: 'mdm_bundle', targetId: 'macos' },
        buAdmin,
      ),
    ).toBe('bu-a');
  });
});
