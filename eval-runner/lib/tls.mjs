// Custom CA, client mTLS, and HTTP/HTTPS egress proxy helpers using Node built-ins only.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const MAX_CONNECT_HEADER_BYTES = 16 * 1024;
const HEADER_INJECTION_RE = /[\r\n\0]/;

function readPemFile(filePath, label, { requireCert = false } = {}) {
  const trimmed = String(filePath ?? '').trim();
  if (!trimmed || trimmed.includes('\0')) throw new Error(`Invalid ${label} path.`);
  let content;
  try {
    content = fs.readFileSync(trimmed, 'utf8');
  } catch (err) {
    throw new Error(`Could not read ${label} (${trimmed}): ${err.message}`);
  }
  if (!content.trim()) throw new Error(`${label} (${trimmed}) is empty.`);
  if (requireCert && !content.includes('-----BEGIN CERTIFICATE-----')) {
    throw new Error(`${label} (${trimmed}) does not contain a PEM certificate.`);
  }
  if (!requireCert && !content.includes('-----BEGIN ')) {
    throw new Error(`${label} (${trimmed}) does not contain PEM data.`);
  }
  return content;
}

function parseProxyUrl(raw, label) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label} URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http:// or https://.`);
  }
  if (!parsed.hostname) throw new Error(`${label} is missing a hostname.`);
  return parsed;
}

function parseNoProxy(raw) {
  return String(raw ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .map((entry) => {
      if (entry === '*') return { wildcard: true };
      let host = entry;
      let port = '';
      if (entry.startsWith('[')) {
        const end = entry.indexOf(']');
        if (end !== -1) {
          host = entry.slice(1, end);
          if (entry[end + 1] === ':') port = entry.slice(end + 2);
        }
      } else {
        const colon = entry.lastIndexOf(':');
        if (colon !== -1 && entry.indexOf(':') === colon) {
          host = entry.slice(0, colon);
          port = entry.slice(colon + 1);
        }
      }
      return { wildcard: false, host: host.replace(/^\.+/, ''), leadingDot: host.startsWith('.'), port };
    });
}

/** True when `targetUrl` matches an entry in a `NO_PROXY` list. */
export function shouldBypassProxy(targetUrl, noProxyEntries = []) {
  if (!noProxyEntries.length) return false;
  const host = targetUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const port = targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80');
  for (const rule of noProxyEntries) {
    if (rule.wildcard) return true;
    if (rule.port && rule.port !== port) continue;
    if (!rule.host) continue;
    if (host === rule.host || host.endsWith(`.${rule.host}`)) return true;
  }
  return false;
}

function proxyAuthHeader(proxyUrl) {
  if (!proxyUrl.username && !proxyUrl.password) return null;
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

function openConnectTunnel(proxyUrl, targetHost, targetPort, { ca, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS }, callback) {
  if (HEADER_INJECTION_RE.test(targetHost) || !/^\d+$/.test(String(targetPort))) {
    callback(new Error('Unsafe proxy CONNECT target.'));
    return;
  }
  const authority = targetHost.includes(':') ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
  const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80);
  const rawSocket =
    proxyUrl.protocol === 'https:'
      ? tls.connect({
          host: proxyUrl.hostname,
          port: proxyPort,
          servername: net.isIP(proxyUrl.hostname) ? undefined : proxyUrl.hostname,
          ca,
          minVersion: 'TLSv1.2',
          rejectUnauthorized: true,
        })
      : net.connect({ host: proxyUrl.hostname, port: proxyPort });

  let settled = false;
  let buffered = Buffer.alloc(0);
  const finish = (err, socket) => {
    if (settled) return;
    settled = true;
    rawSocket.setTimeout(0);
    rawSocket.removeListener('data', onData);
    rawSocket.removeListener('error', onError);
    rawSocket.removeListener('close', onClose);
    rawSocket.removeListener('timeout', onTimeout);
    if (err) {
      rawSocket.destroy();
      callback(err);
    } else {
      callback(null, socket);
    }
  };
  const onError = (err) => finish(err);
  const onClose = () => finish(new Error('Egress proxy closed the tunnel before responding.'));
  const onTimeout = () => finish(Object.assign(new Error('Egress proxy CONNECT timed out.'), { code: 'ETIMEDOUT' }));
  const onData = (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    const headerEnd = buffered.indexOf('\r\n\r\n');
    if (headerEnd === -1) {
      if (buffered.length > MAX_CONNECT_HEADER_BYTES) {
        finish(new Error('Egress proxy CONNECT response headers exceeded limit.'));
      }
      return;
    }
    const statusLine = buffered.subarray(0, headerEnd).toString('latin1').split('\r\n')[0] ?? '';
    const match = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(statusLine);
    const status = match ? Number(match[1]) : 0;
    if (status !== 200) {
      finish(new Error(`Egress proxy rejected CONNECT with HTTP ${status || 'unknown'}.`));
      return;
    }
    const trailing = buffered.subarray(headerEnd + 4);
    rawSocket.pause();
    if (trailing.length) rawSocket.unshift(trailing);
    finish(null, rawSocket);
  };

  rawSocket.setTimeout(timeoutMs, onTimeout);
  rawSocket.on('error', onError);
  rawSocket.on('close', onClose);
  rawSocket.on('data', onData);

  const auth = proxyAuthHeader(proxyUrl);
  const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
  if (auth) lines.push(`Proxy-Authorization: ${auth}`);
  lines.push('Proxy-Connection: close', '', '');
  rawSocket.write(lines.join('\r\n'));
}

class HttpsConnectProxyAgent extends https.Agent {
  constructor(proxyUrl, tlsOptions) {
    super({ keepAlive: false });
    this.proxyUrl = proxyUrl;
    this.tlsOptions = tlsOptions;
  }

  createConnection(options, callback) {
    const targetHost = options.hostname || options.host;
    const targetPort = Number(options.port) || 443;
    const timeoutMs = options.timeout > 0 ? Math.min(options.timeout, DEFAULT_CONNECT_TIMEOUT_MS) : DEFAULT_CONNECT_TIMEOUT_MS;
    openConnectTunnel(this.proxyUrl, targetHost, targetPort, { ca: this.tlsOptions.ca, timeoutMs }, (err, socket) => {
      if (err) {
        callback(err);
        return;
      }
      const servername = this.tlsOptions.servername || (net.isIP(targetHost) ? undefined : targetHost);
      const tlsSocket = tls.connect({
        socket,
        servername,
        ca: this.tlsOptions.ca,
        cert: this.tlsOptions.cert,
        key: this.tlsOptions.key,
        passphrase: this.tlsOptions.passphrase,
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
      });
      callback(null, tlsSocket);
    });
  }
}

/**
 * Reads custom CA, client mTLS, and egress proxy settings from the environment.
 * Always keeps TLS verification enabled (`rejectUnauthorized: true`, TLS 1.2+).
 */
export function readTlsConfig(env = process.env) {
  const caPath = env.EVAL_CA_CERT_PATH?.trim() || '';
  const certPath = env.EVAL_CLIENT_CERT_PATH?.trim() || '';
  const keyPath = env.EVAL_CLIENT_KEY_PATH?.trim() || '';
  const passphraseFile = env.EVAL_CLIENT_KEY_PASSPHRASE_FILE?.trim() || '';
  const rawPassphrase = env.EVAL_CLIENT_KEY_PASSPHRASE;
  delete env.EVAL_CLIENT_KEY_PASSPHRASE;

  const servername = env.EVAL_TLS_SERVERNAME?.trim() || '';
  if (servername && HEADER_INJECTION_RE.test(servername)) {
    throw new Error('Invalid EVAL_TLS_SERVERNAME.');
  }
  if (Boolean(certPath) !== Boolean(keyPath)) {
    throw new Error('Both EVAL_CLIENT_CERT_PATH and EVAL_CLIENT_KEY_PATH must be set for mTLS.');
  }

  let ca = undefined;
  if (caPath) {
    const extraCa = readPemFile(caPath, 'EVAL_CA_CERT_PATH', { requireCert: true });
    ca = [...tls.rootCertificates, extraCa];
  }

  let cert = undefined;
  let key = undefined;
  let passphrase = undefined;
  if (certPath && keyPath) {
    cert = readPemFile(certPath, 'EVAL_CLIENT_CERT_PATH', { requireCert: true });
    key = readPemFile(keyPath, 'EVAL_CLIENT_KEY_PATH');
    if (passphraseFile) {
      passphrase = fs.readFileSync(passphraseFile, 'utf8').replace(/\r?\n$/, '');
    } else if (rawPassphrase) {
      passphrase = rawPassphrase;
    }
  }

  const httpsProxy = parseProxyUrl(
    env.EVAL_HTTPS_PROXY ?? env.HTTPS_PROXY ?? env.https_proxy ?? '',
    'HTTPS proxy',
  );
  const httpProxy = parseProxyUrl(
    env.EVAL_HTTP_PROXY ?? env.HTTP_PROXY ?? env.http_proxy ?? '',
    'HTTP proxy',
  );
  const noProxy = parseNoProxy(env.EVAL_NO_PROXY ?? env.NO_PROXY ?? env.no_proxy ?? '');

  const hasCustomTls = Boolean(ca || cert || key || servername);
  const hasProxy = Boolean(httpsProxy || httpProxy);
  const tlsOptions = { ca, cert, key, passphrase, servername: servername || undefined };
  const directHttpsAgent = hasCustomTls
    ? new https.Agent({
        keepAlive: false,
        ca,
        cert,
        key,
        passphrase,
        servername: servername || undefined,
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
      })
    : null;
  const connectProxyAgent = httpsProxy ? new HttpsConnectProxyAgent(httpsProxy, tlsOptions) : null;
  const httpProxyHttpsAgent =
    httpProxy?.protocol === 'https:' && ca
      ? new https.Agent({ keepAlive: false, ca, minVersion: 'TLSv1.2', rejectUnauthorized: true })
      : null;

  return {
    hasCustomTls,
    hasProxy,
    enabled: hasCustomTls || hasProxy,
    ca,
    cert,
    key,
    passphrase,
    servername: servername || undefined,
    httpsProxy,
    httpProxy,
    noProxy,
    directHttpsAgent,
    connectProxyAgent,
    httpProxyHttpsAgent,
    destroy() {
      directHttpsAgent?.destroy();
      connectProxyAgent?.destroy();
      httpProxyHttpsAgent?.destroy();
    },
  };
}

/**
 * Selects transport module and request options for `targetUrl` honoring custom CA,
 * client mTLS, and egress proxy / `NO_PROXY` rules.
 */
export function buildRequestParams(targetUrl, { method = 'GET', pathAndQuery, headers = {}, timeout, tlsConfig = null } = {}) {
  const url = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  const relPath = pathAndQuery ?? `${url.pathname}${url.search}`;
  const outHeaders = { ...headers };
  const bypass = !tlsConfig || shouldBypassProxy(url, tlsConfig.noProxy);

  if (url.protocol === 'https:') {
    const useProxy = !bypass && Boolean(tlsConfig?.httpsProxy);
    return {
      transport: https,
      options: {
        hostname: url.hostname,
        port: url.port || undefined,
        method,
        path: relPath,
        headers: outHeaders,
        ...(timeout ? { timeout } : {}),
        ...(useProxy
          ? { agent: tlsConfig.connectProxyAgent }
          : tlsConfig?.directHttpsAgent
            ? { agent: tlsConfig.directHttpsAgent }
            : {}),
      },
    };
  }

  if (!bypass && tlsConfig?.httpProxy) {
    const proxy = tlsConfig.httpProxy;
    const auth = proxyAuthHeader(proxy);
    if (auth) outHeaders['proxy-authorization'] = auth;
    if (!outHeaders.host && !outHeaders.Host) outHeaders.host = url.host;
    return {
      transport: proxy.protocol === 'https:' ? https : http,
      options: {
        hostname: proxy.hostname,
        port: proxy.port || undefined,
        method,
        path: `${url.origin}${relPath}`,
        headers: outHeaders,
        ...(timeout ? { timeout } : {}),
        ...(proxy.protocol === 'https:' && tlsConfig.httpProxyHttpsAgent ? { agent: tlsConfig.httpProxyHttpsAgent } : {}),
      },
    };
  }

  return {
    transport: http,
    options: {
      hostname: url.hostname,
      port: url.port || undefined,
      method,
      path: relPath,
      headers: outHeaders,
      ...(timeout ? { timeout } : {}),
    },
  };
}

/**
 * Minimal `fetch`-compatible client backed by `node:http`/`node:https` so `protocol.mjs`
 * honors `EVAL_CA_CERT_PATH`, mTLS client certs, and egress proxies without extra deps.
 * Never follows redirects (matches `redirect: 'error'`).
 */
export function createTlsFetch(tlsConfig, { maxResponseBytes = 16 * 1024 * 1024 } = {}) {
  return (input, init = {}) =>
    new Promise((resolve, reject) => {
      const url = new URL(String(input));
      const method = init.method ?? 'GET';
      const headers = { ...(init.headers ?? {}) };
      const body = init.body === undefined || init.body === null ? null : Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body), 'utf8');
      if (body && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
        headers['content-length'] = body.length;
      }
      const { transport, options } = buildRequestParams(url, { method, headers, tlsConfig });
      if (init.signal?.aborted) {
        reject(init.signal.reason ?? new Error('The operation was aborted.'));
        return;
      }
      const req = transport.request(options, (res) => {
        const status = res.statusCode ?? 0;
        if (init.redirect === 'error' && status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          cleanup();
          reject(new Error(`Unexpected redirect (${status})`));
          return;
        }
        const chunks = [];
        let size = 0;
        let overflow = false;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxResponseBytes) {
            overflow = true;
            res.destroy(new Error('Response exceeded maximum allowed size.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (err) => {
          cleanup();
          reject(err);
        });
        res.on('end', () => {
          cleanup();
          if (overflow) return;
          const payload = Buffer.concat(chunks).toString('utf8');
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: res.headers,
            text: async () => payload,
            json: async () => JSON.parse(payload),
            body: { cancel: async () => {} },
          });
        });
      });
      const onAbort = () => req.destroy(init.signal.reason ?? new Error('The operation was aborted.'));
      const cleanup = () => init.signal?.removeEventListener('abort', onAbort);
      init.signal?.addEventListener('abort', onAbort, { once: true });
      req.on('error', (err) => {
        cleanup();
        reject(err);
      });
      if (body) req.end(body);
      else req.end();
    });
}
