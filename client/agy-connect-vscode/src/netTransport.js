'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');

const MAX_CONNECT_HEADER_BYTES = 16 * 1024;

let cachedCaEntry = {
  path: null,
  mtimeMs: -1,
  size: -1,
  caList: null,
};

/**
 * Returns OS-standard MDM `admin_settings.json` candidate locations.
 * @param {string} [platform=process.platform]
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {string[]}
 */
function getDefaultAdminSettingsPaths(platform = process.platform, env = process.env) {
  if (platform === 'darwin') {
    return [
      '/Library/Application Support/Antigravity/admin_settings.json',
      '/etc/antigravity/admin_settings.json',
    ];
  }
  if (platform === 'win32') {
    const programData =
      typeof env.ProgramData === 'string' && env.ProgramData.trim()
        ? env.ProgramData.trim()
        : 'C:\\ProgramData';
    return [path.join(programData, 'Antigravity', 'admin_settings.json')];
  }
  return ['/etc/antigravity/admin_settings.json'];
}

/**
 * Resolves corporate CA bundle path from `AGY_CORP_CA_BUNDLE` or MDM `admin_settings.json` (`caCertPath`).
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   adminSettingsPaths?: string[]
 * }} [options={}]
 * @returns {string | null}
 */
function resolveCorporateCaPath(options = {}) {
  const env = options.env || process.env;
  const envBundle =
    env && typeof env.AGY_CORP_CA_BUNDLE === 'string' ? env.AGY_CORP_CA_BUNDLE.trim() : '';
  if (envBundle) {
    return envBundle;
  }

  const candidates = Array.isArray(options.adminSettingsPaths)
    ? options.adminSettingsPaths
    : getDefaultAdminSettingsPaths(options.platform || process.platform, env);

  for (const cfgPath of candidates) {
    if (!cfgPath || typeof cfgPath !== 'string') continue;
    let raw;
    try {
      raw = fs.readFileSync(cfgPath, 'utf8');
    } catch {
      continue;
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.caCertPath === 'string' && parsed.caCertPath.trim()) {
          return parsed.caCertPath.trim();
        }
        if (
          parsed.gateway &&
          typeof parsed.gateway === 'object' &&
          typeof parsed.gateway.caCertPath === 'string' &&
          parsed.gateway.caCertPath.trim()
        ) {
          return parsed.gateway.caCertPath.trim();
        }
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Loads custom corporate CA PEM bundle (if configured via `AGY_CORP_CA_BUNDLE` or
 * `admin_settings.json` `caCertPath`) and appends it to `tls.rootCertificates` so
 * standard public CAs remain trusted alongside internal enterprise roots.
 *
 * Returns `undefined` when no custom CA bundle is configured or readable.
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   adminSettingsPaths?: string[],
 *   caCertPath?: string | null
 * }} [options={}]
 * @returns {string[] | undefined}
 */
function loadCorporateCaBundle(options = {}) {
  const explicitPath =
    typeof options.caCertPath === 'string' && options.caCertPath.trim()
      ? options.caCertPath.trim()
      : null;
  const caPath = explicitPath || resolveCorporateCaPath(options);
  if (!caPath) {
    return undefined;
  }

  let stat;
  try {
    stat = fs.statSync(caPath);
  } catch {
    return undefined;
  }

  if (
    cachedCaEntry.path === caPath &&
    cachedCaEntry.mtimeMs === stat.mtimeMs &&
    cachedCaEntry.size === stat.size &&
    Array.isArray(cachedCaEntry.caList)
  ) {
    return cachedCaEntry.caList;
  }

  let pem;
  try {
    pem = fs.readFileSync(caPath, 'utf8');
  } catch {
    return undefined;
  }
  if (!pem || !pem.includes('BEGIN CERTIFICATE')) {
    return undefined;
  }

  const baseRoots = Array.isArray(tls.rootCertificates) ? tls.rootCertificates : [];
  const caList = [...baseRoots, pem];
  cachedCaEntry = {
    path: caPath,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    caList,
  };
  return caList;
}

/**
 * Evaluates standard `NO_PROXY` / `no_proxy` bypass rules against target hostname & port.
 * @param {string} hostname
 * @param {number} port
 * @param {string | undefined} noProxyRaw
 * @returns {boolean}
 */
function isHostBypassedByNoProxy(hostname, port, noProxyRaw) {
  if (!noProxyRaw || typeof noProxyRaw !== 'string') {
    return false;
  }
  const host = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (!host) return false;

  for (const rawEntry of noProxyRaw.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') {
      return true;
    }

    let ruleHost = entry;
    let rulePort = null;
    if (!entry.startsWith('[')) {
      const colonIdx = entry.lastIndexOf(':');
      if (colonIdx > 0 && entry.indexOf(':') === colonIdx) {
        const portCandidate = Number.parseInt(entry.slice(colonIdx + 1), 10);
        if (Number.isInteger(portCandidate) && portCandidate > 0 && portCandidate <= 65535) {
          ruleHost = entry.slice(0, colonIdx);
          rulePort = portCandidate;
        }
      }
    } else {
      const bracketEnd = entry.indexOf(']');
      if (bracketEnd > 0) {
        ruleHost = entry.slice(1, bracketEnd);
        if (entry[bracketEnd + 1] === ':') {
          const portCandidate = Number.parseInt(entry.slice(bracketEnd + 2), 10);
          if (Number.isInteger(portCandidate) && portCandidate > 0 && portCandidate <= 65535) {
            rulePort = portCandidate;
          }
        }
      }
    }

    if (rulePort !== null && rulePort !== Number(port)) {
      continue;
    }

    const cleanedRule = ruleHost.replace(/^\*\./, '.').replace(/\.$/, '');
    if (!cleanedRule) continue;

    if (cleanedRule.startsWith('.')) {
      const suffix = cleanedRule.slice(1);
      if (host === suffix || host.endsWith(`.${suffix}`)) {
        return true;
      }
    } else if (host === cleanedRule || host.endsWith(`.${cleanedRule}`)) {
      return true;
    }
  }

  return false;
}

/**
 * Resolves the outbound corporate HTTP/HTTPS proxy URL for a target URL using standard
 * `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, and `NO_PROXY` environment variables.
 *
 * @param {string | URL} targetUrl
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {{ url: URL, authHeader: string | null } | null}
 */
function resolveProxyForUrl(targetUrl, env = process.env) {
  let parsedTarget;
  try {
    parsedTarget = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  } catch {
    return null;
  }

  const targetPort =
    Number.parseInt(parsedTarget.port, 10) || (parsedTarget.protocol === 'https:' ? 443 : 80);
  const noProxyRaw = (env && (env.NO_PROXY || env.no_proxy)) || '';
  if (isHostBypassedByNoProxy(parsedTarget.hostname, targetPort, noProxyRaw)) {
    return null;
  }

  let rawProxy = '';
  if (parsedTarget.protocol === 'https:') {
    rawProxy =
      (env &&
        (env.HTTPS_PROXY ||
          env.https_proxy ||
          env.ALL_PROXY ||
          env.all_proxy ||
          env.HTTP_PROXY ||
          env.http_proxy)) ||
      '';
  } else if (parsedTarget.protocol === 'http:') {
    rawProxy =
      (env && (env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy)) || '';
  }

  const trimmed = String(rawProxy || '').trim();
  if (!trimmed) {
    return null;
  }

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsedProxy;
  try {
    parsedProxy = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsedProxy.protocol !== 'http:' && parsedProxy.protocol !== 'https:') {
    return null;
  }

  let authHeader = null;
  if (parsedProxy.username !== '' || parsedProxy.password !== '') {
    let user = parsedProxy.username;
    let pass = parsedProxy.password;
    try {
      user = decodeURIComponent(user);
    } catch {
      // Keep raw username
    }
    try {
      pass = decodeURIComponent(pass);
    } catch {
      // Keep raw password
    }
    authHeader = `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
  }

  return {
    url: parsedProxy,
    authHeader,
  };
}

/**
 * Lightweight zero-dependency HTTPS-over-HTTP(S)-CONNECT tunnel agent using Node built-ins.
 */
class HttpsProxyTunnelAgent extends https.Agent {
  /**
   * @param {{
   *   proxyUrl: URL,
   *   proxyAuthHeader?: string | null,
   *   ca?: string[] | Buffer | string,
   *   proxyCa?: string[] | Buffer | string,
   *   rejectUnauthorized?: boolean,
   *   connectTimeoutMs?: number
   * }} options
   */
  constructor(options) {
    super({
      keepAlive: false,
      ...(options.ca ? { ca: options.ca } : {}),
    });
    this._proxyUrl = options.proxyUrl;
    this._proxyAuthHeader = options.proxyAuthHeader || null;
    this._ca = options.ca;
    this._proxyCa = options.proxyCa || options.ca;
    this._rejectUnauthorized =
      options.rejectUnauthorized !== undefined ? options.rejectUnauthorized : true;
    this._connectTimeoutMs = options.connectTimeoutMs || 15000;
  }

  createConnection(options, callback) {
    const targetHost = String(options.host || options.hostname || '').replace(/^\[|\]$/g, '');
    const targetPort = Number(options.port) || 443;
    const proxyHost = this._proxyUrl.hostname;
    const proxyPort =
      Number.parseInt(this._proxyUrl.port, 10) ||
      (this._proxyUrl.protocol === 'https:' ? 443 : 80);

    const connectHost = targetHost.includes(':') ? `[${targetHost}]` : targetHost;
    const reqLines = [
      `CONNECT ${connectHost}:${targetPort} HTTP/1.1`,
      `Host: ${connectHost}:${targetPort}`,
    ];
    if (this._proxyAuthHeader) {
      reqLines.push(`Proxy-Authorization: ${this._proxyAuthHeader}`);
    }
    reqLines.push('Connection: keep-alive', '', '');
    const connectPayload = reqLines.join('\r\n');

    let settled = false;
    const finishError = (err, sock) => {
      if (settled) return;
      settled = true;
      if (sock && !sock.destroyed) {
        sock.destroy();
      }
      callback(err);
    };

    const rawSock =
      this._proxyUrl.protocol === 'https:'
        ? tls.connect({
            host: proxyHost,
            port: proxyPort,
            servername: net.isIP(proxyHost) ? undefined : proxyHost,
            ...(this._proxyCa ? { ca: this._proxyCa } : {}),
            rejectUnauthorized: this._rejectUnauthorized,
          })
        : net.connect({ host: proxyHost, port: proxyPort });

    rawSock.setTimeout(this._connectTimeoutMs, () => {
      finishError(
        new Error(`Proxy CONNECT tunnel timed out after ${this._connectTimeoutMs}ms`),
        rawSock,
      );
    });

    rawSock.on('error', (err) => {
      finishError(err, rawSock);
    });

    let headerBuf = Buffer.alloc(0);
    const onData = (chunk) => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const headerEndIdx = headerBuf.indexOf('\r\n\r\n');
      if (headerEndIdx === -1) {
        if (headerBuf.length > MAX_CONNECT_HEADER_BYTES) {
          rawSock.removeListener('data', onData);
          finishError(new Error('Proxy CONNECT response headers exceeded 16 KiB'), rawSock);
        }
        return;
      }

      rawSock.removeListener('data', onData);
      rawSock.setTimeout(0);

      const headerText = headerBuf.subarray(0, headerEndIdx).toString('latin1');
      const statusLine = headerText.split('\r\n')[0] || '';
      const match = statusLine.match(/^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/i);
      const statusCode = match ? Number.parseInt(match[1], 10) : 0;
      if (statusCode !== 200) {
        finishError(
          new Error(`Proxy CONNECT failed (${statusLine || 'invalid response'})`),
          rawSock,
        );
        return;
      }

      const extraBytes = headerBuf.subarray(headerEndIdx + 4);
      if (extraBytes.length > 0) {
        rawSock.unshift(extraBytes);
      }

      const tlsOptions = {
        socket: rawSock,
        servername: options.servername || (net.isIP(targetHost) ? undefined : targetHost),
        rejectUnauthorized:
          options.rejectUnauthorized !== undefined
            ? options.rejectUnauthorized
            : this._rejectUnauthorized,
      };
      const effectiveCa = options.ca || this._ca;
      if (effectiveCa) {
        tlsOptions.ca = effectiveCa;
      }

      const tlsSocket = tls.connect(tlsOptions);
      settled = true;
      callback(null, tlsSocket);
    };

    rawSock.on('data', onData);

    const startEvent = this._proxyUrl.protocol === 'https:' ? 'secureConnect' : 'connect';
    rawSock.once(startEvent, () => {
      if (!settled) {
        rawSock.write(connectPayload);
      }
    });

    rawSock.once('end', () => {
      if (!settled) {
        finishError(new Error('Proxy closed connection before completing CONNECT tunnel'), rawSock);
      }
    });
  }
}

/**
 * Creates an outbound HTTP(S) `ClientRequest` honoring `HTTP_PROXY`, `HTTPS_PROXY`,
 * `NO_PROXY`, and custom Corporate CA bundles (`AGY_CORP_CA_BUNDLE` or `admin_settings.json`).
 *
 * @param {string | URL} targetUrl
 * @param {{
 *   method?: string,
 *   headers?: Record<string, string | string[]>,
 *   timeout?: number,
 *   env?: Record<string, string | undefined>,
 *   ca?: string[] | Buffer | string,
 *   caCertPath?: string | null,
 *   adminSettingsPaths?: string[],
 *   disableProxy?: boolean,
 *   rejectUnauthorized?: boolean
 * }} [options={}]
 * @param {(res: http.IncomingMessage) => void} [onResponse]
 * @returns {http.ClientRequest}
 */
function createOutboundRequest(targetUrl, options = {}, onResponse) {
  const parsed = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  const env = options.env || process.env;
  const method = options.method || 'GET';
  const headers = { ...(options.headers || {}) };
  const ca =
    options.ca ||
    loadCorporateCaBundle({
      env,
      caCertPath: options.caCertPath,
      adminSettingsPaths: options.adminSettingsPaths,
    });

  const proxy = options.disableProxy ? null : resolveProxyForUrl(parsed, env);

  if (parsed.protocol === 'https:') {
    const reqOpts = {
      protocol: 'https:',
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers,
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
      ...(ca ? { ca } : {}),
      ...(options.rejectUnauthorized !== undefined
        ? { rejectUnauthorized: options.rejectUnauthorized }
        : {}),
    };

    if (proxy) {
      reqOpts.agent = new HttpsProxyTunnelAgent({
        proxyUrl: proxy.url,
        proxyAuthHeader: proxy.authHeader,
        ca,
        rejectUnauthorized: options.rejectUnauthorized,
        connectTimeoutMs: options.timeout || 15000,
      });
    }

    return https.request(reqOpts, onResponse);
  }

  // Plain http:// request
  if (proxy) {
    const proxyTransport = proxy.url.protocol === 'https:' ? https : http;
    if (!headers.Host && !headers.host) {
      headers.Host = parsed.host;
    }
    if (proxy.authHeader && !headers['Proxy-Authorization'] && !headers['proxy-authorization']) {
      headers['Proxy-Authorization'] = proxy.authHeader;
    }
    const reqOpts = {
      protocol: proxy.url.protocol,
      hostname: proxy.url.hostname,
      port: proxy.url.port || (proxy.url.protocol === 'https:' ? 443 : 80),
      path: parsed.toString(),
      method,
      headers,
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
      ...(proxy.url.protocol === 'https:' && ca ? { ca } : {}),
      ...(proxy.url.protocol === 'https:' && options.rejectUnauthorized !== undefined
        ? { rejectUnauthorized: options.rejectUnauthorized }
        : {}),
    };
    return proxyTransport.request(reqOpts, onResponse);
  }

  return http.request(
    {
      protocol: 'http:',
      hostname: parsed.hostname,
      port: parsed.port || 80,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers,
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    },
    onResponse,
  );
}

function resetCorporateCaCacheForTests() {
  cachedCaEntry = {
    path: null,
    mtimeMs: -1,
    size: -1,
    caList: null,
  };
}

module.exports = {
  getDefaultAdminSettingsPaths,
  resolveCorporateCaPath,
  loadCorporateCaBundle,
  isHostBypassedByNoProxy,
  resolveProxyForUrl,
  HttpsProxyTunnelAgent,
  createOutboundRequest,
  resetCorporateCaCacheForTests,
};
