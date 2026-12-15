import type { TraceSpan, TraceSpanStatus } from '@agy/shared';

const GCP_METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const TOKEN_CACHE_TTL_MS = 45 * 60 * 1000;
const METADATA_TIMEOUT_MS = 4_000;
const TRACE_FETCH_TIMEOUT_MS = 8_000;
const TRACE_PING_TIMEOUT_MS = 4_000;

export type TraceFetchImpl = typeof fetch;

export interface CloudTraceClientOptions {
  fetchImpl?: TraceFetchImpl;
  tokenFetcher?: () => Promise<string>;
  now?: () => number;
}

interface RawCloudTraceSpan {
  spanId?: string;
  kind?: string;
  name?: string;
  startTime?: string;
  endTime?: string;
  parentSpanId?: string;
  labels?: Record<string, string>;
}

interface RawCloudTraceResponse {
  projectId?: string;
  traceId?: string;
  spans?: RawCloudTraceSpan[];
}

export interface ParsedCloudTrace {
  projectId: string;
  traceId: string;
  totalDurationMs: number;
  spans: TraceSpan[];
}

export function isValidW3cTraceId(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const cleaned = raw.trim();
  return /^[0-9a-fA-F]{32}$/.test(cleaned) && !/^0{32}$/.test(cleaned);
}

/**
 * Parses an RFC3339 timestamp with up to nanosecond precision into fractional milliseconds.
 */
function parseRfc3339ToFloatMs(raw: string | undefined): number {
  if (!raw) return 0;
  const match = raw.trim().match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/);
  if (!match) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  const baseMs = Date.parse(`${match[1]}${match[3]}`);
  if (!Number.isFinite(baseMs)) return 0;
  const frac = match[2] ?? '';
  if (!frac) return baseMs;
  const paddedNs = frac.padEnd(9, '0').slice(0, 9);
  const subSecMs = Number(paddedNs) / 1_000_000;
  return baseMs + subSecMs;
}

function deriveSpanService(name: string, labels: Record<string, string>): string {
  const explicit =
    labels['service.name'] ||
    labels['g.co/r/cloud_run_revision/service_name'] ||
    labels['component'];
  if (explicit) return explicit;
  const lower = name.toLowerCase();
  if (lower.includes('model_armor') || lower.includes('armor')) return 'gcp-model-armor';
  if (lower.includes('redis') || lower.includes('budget')) return 'budget-engine';
  if (
    lower.includes('vertex') ||
    lower.includes('generatecontent') ||
    lower.includes('litellm_request') ||
    lower.includes('raw_gen_ai_request')
  ) {
    return 'vertex-model-garden';
  }
  return 'agy-litellm-gateway';
}

function deriveSpanStatus(labels: Record<string, string>): TraceSpanStatus {
  const statusCodeStr =
    labels['/http/status_code'] ??
    labels['http.status_code'] ??
    labels['http.response.status_code'] ??
    '';
  const statusCode = Number(statusCodeStr);
  if (Number.isFinite(statusCode) && statusCode >= 400) {
    return 'error';
  }
  const otelStatus = (labels['otel.status_code'] ?? labels['status.code'] ?? '').toUpperCase();
  if (otelStatus === 'ERROR' || labels['error'] === 'true' || labels['error.type']) {
    return 'error';
  }
  const budgetAction = (labels['agy.budget.action'] ?? '').toUpperCase();
  if (budgetAction === 'BLOCK') return 'error';
  if (budgetAction === 'DOWNGRADE') return 'warning';
  const maVerdict = (labels['agy.model_armor.verdict'] ?? '').toUpperCase();
  if (maVerdict === 'BLOCKED') return 'error';
  if (maVerdict === 'MASKED') return 'warning';
  return 'ok';
}

function formatSpanAttributes(
  labels: Record<string, string>,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  const priorityKeys: string[] = [];
  const otherKeys: string[] = [];

  for (const key of Object.keys(labels)) {
    if (key.startsWith('g.co/agent') || key.startsWith('g.co/r/')) continue;
    if (
      key.startsWith('agy.') ||
      key.startsWith('llm.') ||
      key.startsWith('gen_ai.') ||
      key.startsWith('http.') ||
      key.startsWith('/http/') ||
      key.startsWith('db.') ||
      key.startsWith('otel.') ||
      key.startsWith('error')
    ) {
      priorityKeys.push(key);
    } else {
      otherKeys.push(key);
    }
  }

  for (const key of [...priorityKeys, ...otherKeys].slice(0, 24)) {
    const rawVal = labels[key];
    if (rawVal === undefined || rawVal === null || rawVal === '') continue;
    if (rawVal === 'true') {
      out[key] = true;
    } else if (rawVal === 'false') {
      out[key] = false;
    } else if (/^-?\d+(?:\.\d+)?$/.test(rawVal) && rawVal.length <= 15) {
      out[key] = Number(rawVal);
    } else {
      out[key] = rawVal.length > 240 ? `${rawVal.slice(0, 240)}...` : rawVal;
    }
  }

  return out;
}

/**
 * Zero-dependency Google Cloud Trace API v1 REST client.
 * Reads real OpenTelemetry spans recorded by the LiteLLM Gateway & OTel sidecar.
 */
export class CloudTraceClient {
  private readonly fetchImpl: TraceFetchImpl;
  private readonly tokenFetcher?: () => Promise<string>;
  private readonly now: () => number;
  private cachedToken: { token: string; expiresAtMs: number } | null = null;
  private inflightToken: Promise<string> | null = null;

  constructor(options: CloudTraceClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.tokenFetcher = options.tokenFetcher;
    this.now = options.now ?? (() => Date.now());
  }

  public invalidateCachedToken(): void {
    this.cachedToken = null;
  }

  private async getAccessToken(): Promise<string> {
    const nowMs = this.now();
    if (this.cachedToken && nowMs < this.cachedToken.expiresAtMs) {
      return this.cachedToken.token;
    }
    if (!this.inflightToken) {
      this.inflightToken = this.fetchAccessToken()
        .then((token) => {
          this.cachedToken = {
            token,
            expiresAtMs: this.now() + TOKEN_CACHE_TTL_MS,
          };
          return token;
        })
        .finally(() => {
          this.inflightToken = null;
        });
    }
    return this.inflightToken;
  }

  private async fetchAccessToken(): Promise<string> {
    if (this.tokenFetcher) {
      const tok = (await this.tokenFetcher()).trim();
      if (!tok) throw new Error('CloudTraceClient tokenFetcher returned empty access token');
      return tok;
    }
    const res = await this.fetchImpl(GCP_METADATA_TOKEN_URL, {
      method: 'GET',
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`GCE metadata token fetch failed (${res.status}): ${text.slice(0, 200)}`);
    }
    const payload = (await res.json()) as { access_token?: string };
    const token = payload.access_token?.trim() ?? '';
    if (!token) throw new Error('GCE metadata OAuth2 response missing access_token');
    return token;
  }

  private async fetchWithRetry(url: string, timeoutMs: number): Promise<Response> {
    const run = async (): Promise<Response> => {
      const token = await this.getAccessToken();
      return this.fetchImpl(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
    };
    let res = await run();
    if (res.status === 401) {
      await res.text().catch(() => '');
      this.invalidateCachedToken();
      res = await run();
    }
    return res;
  }

  public async getTrace(projectId: string, traceId: string): Promise<ParsedCloudTrace | null> {
    const cleanProject = projectId.trim();
    const cleanTraceId = traceId.trim().toLowerCase();
    if (!cleanProject || !isValidW3cTraceId(cleanTraceId)) {
      return null;
    }

    const url = `https://cloudtrace.googleapis.com/v1/projects/${encodeURIComponent(cleanProject)}/traces/${encodeURIComponent(cleanTraceId)}`;
    const res = await this.fetchWithRetry(url, TRACE_FETCH_TIMEOUT_MS);
    if (res.status === 404) {
      await res.text().catch(() => '');
      return null;
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Cloud Trace API error (${res.status}): ${errText.slice(0, 240)}`);
    }

    const payload = (await res.json()) as RawCloudTraceResponse;
    const rawSpans = Array.isArray(payload.spans) ? payload.spans : [];
    if (rawSpans.length === 0) {
      return null;
    }

    const parsedSpans = rawSpans.map((sp, idx) => {
      const startMs = parseRfc3339ToFloatMs(sp.startTime);
      const endMs = parseRfc3339ToFloatMs(sp.endTime);
      const durationMs = Math.max(0.1, endMs >= startMs ? endMs - startMs : 0.1);
      return {
        spanId: sp.spanId?.trim() || `span-${idx}`,
        parentSpanId: sp.parentSpanId?.trim() || null,
        name: sp.name?.trim() || 'unnamed_span',
        startMs,
        durationMs,
        labels: sp.labels ?? {},
      };
    });

    const validStarts = parsedSpans.map((s) => s.startMs).filter((ms) => ms > 0);
    const minStartMs = validStarts.length > 0 ? Math.min(...validStarts) : 0;

    parsedSpans.sort((a, b) => a.startMs - b.startMs || b.durationMs - a.durationMs);

    const spanIdSet = new Set(parsedSpans.map((s) => s.spanId));
    const spans: TraceSpan[] = parsedSpans.map((sp) => ({
      spanId: sp.spanId,
      traceId: payload.traceId?.trim() || cleanTraceId,
      parentSpanId: sp.parentSpanId && spanIdSet.has(sp.parentSpanId) ? sp.parentSpanId : null,
      name: sp.name,
      service: deriveSpanService(sp.name, sp.labels),
      startOffsetMs: Number(Math.max(0, sp.startMs - minStartMs).toFixed(1)),
      durationMs: Number(sp.durationMs.toFixed(1)),
      status: deriveSpanStatus(sp.labels),
      attributes: formatSpanAttributes(sp.labels),
    }));

    const totalDurationMs = Number(
      spans
        .reduce((max, sp) => Math.max(max, sp.startOffsetMs + sp.durationMs), 0)
        .toFixed(1),
    );

    return {
      projectId: payload.projectId?.trim() || cleanProject,
      traceId: payload.traceId?.trim() || cleanTraceId,
      totalDurationMs,
      spans,
    };
  }

  public async ping(projectId: string): Promise<{ ok: boolean; latencyMs: number; detail: string }> {
    const cleanProject = projectId.trim();
    if (!cleanProject) {
      return { ok: false, latencyMs: 0, detail: 'GCP project ID not configured' };
    }
    const started = Date.now();
    try {
      const url = `https://cloudtrace.googleapis.com/v1/projects/${encodeURIComponent(cleanProject)}/traces?pageSize=1`;
      const res = await this.fetchWithRetry(url, TRACE_PING_TIMEOUT_MS);
      const latencyMs = Math.max(1, Date.now() - started);
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return {
          ok: false,
          latencyMs,
          detail: `Cloud Trace API returned HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ''}`,
        };
      }
      const body = (await res.json().catch(() => ({}))) as { traces?: unknown[] };
      const count = Array.isArray(body.traces) ? body.traces.length : 0;
      return {
        ok: true,
        latencyMs,
        detail:
          count > 0
            ? `Cloud Trace API reachable on ${cleanProject} (live spans available)`
            : `Cloud Trace API reachable on ${cleanProject} (no recent traces in default window)`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - started),
        detail: err instanceof Error ? err.message : 'Cloud Trace API unreachable',
      };
    }
  }
}
