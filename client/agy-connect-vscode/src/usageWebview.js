'use strict';

const crypto = require('node:crypto');

const PERIOD_KEYS = Object.freeze(['today', 'month', 'rolling14d']);
const PERIOD_LABELS = Object.freeze({
  today: 'Today',
  month: 'Month',
  rolling14d: '14d',
});

/**
 * Strictly escapes untrusted strings before HTML interpolation (prevents XSS across
 * user emails, model IDs, tool names, device names, trace IDs, and error strings).
 * @param {unknown} value
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;');
}

/**
 * Generates or sanitizes a base64url CSP nonce.
 * @param {string} [provided]
 * @returns {string}
 */
function resolveNonce(provided) {
  if (typeof provided === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(provided)) {
    return provided;
  }
  return crypto.randomBytes(16).toString('base64url');
}

function toSafeNumber(val, fallback = 0) {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

/**
 * Formats integer token counts compactly (e.g. `120K`, `1.42M`, `950`).
 * @param {number} count
 * @returns {string}
 */
function formatTokensCompact(count) {
  const n = Math.max(0, Math.round(toSafeNumber(count, 0)));
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 100_000_000 ? 0 : n >= 10_000_000 ? 1 : 2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return String(n);
}

/**
 * Formats full comma-separated token count for hero display.
 * @param {number} count
 * @returns {string}
 */
function formatTokensFull(count) {
  const n = Math.max(0, Math.round(toSafeNumber(count, 0)));
  return n.toLocaleString('en-US');
}

/**
 * Formats USD (or converted display currency) cleanly.
 * @param {number} usd
 * @param {{ code?: string, exchangeRateToUsd?: number }} [currency]
 * @param {{ compact?: boolean }} [opts]
 * @returns {string}
 */
function formatMoney(usd, currency = null, { compact = false } = {}) {
  const code =
    currency && typeof currency.code === 'string' && currency.code.trim()
      ? currency.code.trim().toUpperCase()
      : 'USD';
  const rate =
    currency && typeof currency.exchangeRateToUsd === 'number' && currency.exchangeRateToUsd > 0
      ? currency.exchangeRateToUsd
      : 1;
  const converted = Math.max(0, toSafeNumber(usd, 0)) * (code === 'USD' ? 1 : rate);
  const symbol = code === 'USD' ? '$' : `${code} `;

  if (compact && converted >= 100 && Math.abs(converted - Math.round(converted)) < 0.005) {
    return `${symbol}${Math.round(converted)}`;
  }
  if (converted > 0 && converted < 0.01) {
    return `${symbol}${converted.toFixed(4)}`;
  }
  return `${symbol}${converted.toFixed(2)}`;
}

/**
 * Formats a future ISO reset timestamp as a concise human countdown (`Resets in 13d 19h`).
 * @param {string | null | undefined} resetAtIso
 * @param {number} [nowMs=Date.now()]
 * @returns {string}
 */
function formatResetCountdown(resetAtIso, nowMs = Date.now()) {
  if (!resetAtIso || typeof resetAtIso !== 'string') return '';
  const targetMs = Date.parse(resetAtIso);
  if (!Number.isFinite(targetMs)) return '';
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return 'Resets soon';
  const totalMin = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `Resets in ${days}d ${hours}h`;
  if (hours > 0) return `Resets in ${hours}h ${mins}m`;
  return `Resets in ${Math.max(1, mins)}m`;
}

/**
 * Formats a past ISO timestamp as a concise relative string (`just now`, `2m ago`, `3h ago`).
 * @param {string | null | undefined} iso
 * @param {number} [nowMs=Date.now()]
 * @returns {string}
 */
function formatRelativeTime(iso, nowMs = Date.now()) {
  if (!iso || typeof iso !== 'string') return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '—';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

/**
 * Renders the official multi-color Google Antigravity A-arch vector mark
 * aligned with the Antigravity FinOps web console (`BrandIcons.tsx`).
 * Uses a scoped ID prefix so multiple marks never collide in the DOM.
 * @param {number} size
 * @param {string} uidPrefix
 * @returns {string}
 */
function renderAntigravityLogoSvg(size = 22, uidPrefix = 'agy') {
  const safePrefix = String(uidPrefix || 'agy').replace(/[^A-Za-z0-9_-]/g, '');
  const m0 = `${safePrefix}-m0`;
  const f1 = `${safePrefix}-f1`;
  const f2 = `${safePrefix}-f2`;
  const f3 = `${safePrefix}-f3`;
  const f5 = `${safePrefix}-f5`;
  const f6 = `${safePrefix}-f6`;
  const f7 = `${safePrefix}-f7`;
  const f8 = `${safePrefix}-f8`;
  const f9 = `${safePrefix}-f9`;
  const f10 = `${safePrefix}-f10`;
  const f11 = `${safePrefix}-f11`;

  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" class="brand-svg">
    <mask id="${m0}" height="23" maskUnits="userSpaceOnUse" width="24" x="0" y="1">
      <path d="M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z" fill="#fff" />
    </mask>
    <g mask="url(#${m0})">
      <g filter="url(#${f1})"><path d="M-1.018-3.992c-.408 3.591 2.686 6.89 6.91 7.37 4.225.48 7.98-2.043 8.387-5.633.408-3.59-2.686-6.89-6.91-7.37-4.225-.479-7.98 2.043-8.387 5.633z" fill="#FFE432" /></g>
      <g filter="url(#${f2})"><path d="M15.269 7.747c1.058 4.557 5.691 7.374 10.348 6.293 4.657-1.082 7.575-5.653 6.516-10.21-1.058-4.556-5.691-7.374-10.348-6.292-4.657 1.082-7.575 5.653-6.516 10.21z" fill="#FC413D" /></g>
      <g filter="url(#${f3})"><path d="M-12.443 10.804c1.338 4.703 7.36 7.11 13.453 5.378 6.092-1.733 9.947-6.95 8.61-11.652C8.282-.173 2.26-2.58-3.833-.848-9.925.884-13.78 6.1-12.443 10.804z" fill="#00B95C" /></g>
      <g filter="url(#${f5})"><path d="M-7.608 14.703c3.352 3.424 9.126 3.208 12.896-.483 3.77-3.69 4.108-9.459.756-12.883C2.69-2.087-3.083-1.871-6.853 1.82c-3.77 3.69-4.108 9.458-.755 12.883z" fill="#00B95C" /></g>
      <g filter="url(#${f6})"><path d="M9.932 27.617c1.04 4.482 5.384 7.303 9.7 6.3 4.316-1.002 6.971-5.448 5.93-9.93-1.04-4.483-5.384-7.304-9.7-6.301-4.316 1.002-6.971 5.448-5.93 9.93z" fill="#3186FF" /></g>
      <g filter="url(#${f7})"><path d="M2.572-8.185C.392-3.329 2.778 2.472 7.9 4.771c5.122 2.3 11.042.227 13.222-4.63 2.18-4.855-.205-10.656-5.327-12.955-5.122-2.3-11.042-.227-13.222 4.63z" fill="#FBBC04" /></g>
      <g filter="url(#${f8})"><path d="M-3.267 38.686c-5.277-2.072 3.742-19.117 5.984-24.83 2.243-5.712 8.34-8.664 13.616-6.592 5.278 2.071 11.533 13.482 9.29 19.195-2.242 5.713-23.613 14.298-28.89 12.227z" fill="#3186FF" /></g>
      <g filter="url(#${f9})"><path d="M28.71 17.471c-1.413 1.649-5.1.808-8.236-1.878-3.135-2.687-4.531-6.201-3.118-7.85 1.412-1.649 5.1-.808 8.235 1.878s4.532 6.2 3.119 7.85z" fill="#749BFF" /></g>
      <g filter="url(#${f10})"><path d="M18.163 9.077c5.81 3.93 12.502 4.19 14.946.577 2.443-3.612-.287-9.727-6.098-13.658-5.81-3.931-12.502-4.19-14.946-.577-2.443 3.612.287 9.727 6.098 13.658z" fill="#FC413D" /></g>
      <g filter="url(#${f11})"><path d="M-.915 2.684c-1.44 3.473-.97 6.967 1.05 7.804 2.02.837 4.824-1.3 6.264-4.772 1.44-3.473.97-6.967-1.05-7.804-2.02-.837-4.824 1.3-6.264 4.772z" fill="#FFEE48" /></g>
    </g>
    <defs>
      <filter color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse" height="17.587" id="${f1}" width="19.838" x="-3.288" y="-11.917"><feFlood flood-opacity="0" result="BackgroundImageFix" /><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" /><feGaussianBlur stdDeviation="1.117" /></filter>
      <filter color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse" height="38.565" id="${f2}" width="38.9" x="4.251" y="-13.493"><feFlood flood-opacity="0" result="BackgroundImageFix" /><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" /><feGaussianBlur stdDeviation="5.4" /></filter>
      <filter color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse" height="36.517" id="${f3}" width="40.955" x="-21.889" y="-10.592"><feFlood flood-opacity="0" result="BackgroundImageFix" /><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" /><feGaussianBlur stdDeviation="4.591" /></filter>
      <filter color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse" height="36.595" id="${f5}" width="36.632" x="-19.099" y="-10.278"><feFlood flood-opacity="0" result="BackgroundImageFix" /><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" /><feGaussianBlur stdDeviation="4.591" /></filter>
      <filter color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse" height="34.087" id="${f6}" width="33.533" x=".981" y="8.758"><feFlood flood-opacity="0" result="BackgroundImageFix" /><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" /><feGaussianBlur stdDeviation="4.363" /></filter>
      <filter color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse" height="35.276" id="${f7}" width="35.978" x="-6.143" y="-21.659"><feFlood flood-opacity="0" result="BackgroundImageFix" /><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" /><feGaussianBlur stdDeviation="3.954" /></filter>
      <filter color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse" height="46.523" id="${f8}" width="45.114" x="-11.96" y="-.46"><feFlood flood-opacity="0" result="BackgroundImageFix" /><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" /><feGaussianBlur stdDeviation="3.531" /></filter>
      <filter color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse" height="24.054" id="${f9}" width="25.094" x="10.485" y=".58"><feFlood flood-opacity="0" result="BackgroundImageFix" /><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" /><feGaussianBlur stdDeviation="3.159" /></filter>
      <filter color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse" height="30.007" id="${f10}" width="33.508" x="5.833" y="-12.467"><feFlood flood-opacity="0" result="BackgroundImageFix" /><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" /><feGaussianBlur stdDeviation="2.669" /></filter>
      <filter color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse" height="26.151" id="${f11}" width="22.194" x="-8.355" y="-8.876"><feFlood flood-opacity="0" result="BackgroundImageFix" /><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" /><feGaussianBlur stdDeviation="3.303" /></filter>
    </defs>
  </svg>`;
}

/**
 * Renders the elevated brand emblem (official Antigravity mark + cobalt FinOps
 * telemetry badge) used in disconnected and pending-approval states.
 * @param {string} uidPrefix
 * @returns {string}
 */
function renderBrandEmblem(uidPrefix = 'hero') {
  return `<div class="brand-emblem" aria-hidden="true">
    ${renderAntigravityLogoSvg(28, uidPrefix)}
    <span class="brand-emblem-badge">
      <svg width="10" height="10" viewBox="0 0 12 12" fill="none" xmlns="http://www.w3.org/2000/svg">
        <rect x="1.5" y="6.2" width="2.2" height="4.3" rx="1.1" fill="#DBEAFE" />
        <rect x="4.9" y="2.2" width="2.2" height="8.3" rx="1.1" fill="#FFFFFF" />
        <rect x="8.3" y="4.2" width="2.2" height="6.3" rx="1.1" fill="#93C5FD" />
      </svg>
    </span>
  </div>`;
}

function formatSyncClock(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/**
 * Merges local wire-tap calls with authoritative cloud `recentRequests`, deduplicating by
 * `requestId` or `traceId`, sorted newest-first.
 * @param {any} snapshot
 * @param {number} [limit=12]
 */
function mergeRecentCalls(snapshot, limit = 12) {
  const localCalls =
    snapshot && snapshot.localSession && Array.isArray(snapshot.localSession.recentCalls)
      ? snapshot.localSession.recentCalls
      : [];
  const cloudCalls =
    snapshot && snapshot.cloud && Array.isArray(snapshot.cloud.recentRequests)
      ? snapshot.cloud.recentRequests
      : [];

  const seenReqIds = new Set();
  const seenTraceIds = new Set();
  const merged = [];

  // Prefer authoritative cloud rows first when both have the same requestId/traceId
  const addCall = (raw, source) => {
    if (!raw || typeof raw !== 'object') return;
    const reqId = typeof raw.requestId === 'string' && raw.requestId.trim() ? raw.requestId.trim() : '';
    const traceId = typeof raw.traceId === 'string' && raw.traceId.trim() ? raw.traceId.trim() : '';
    if (reqId && seenReqIds.has(reqId)) return;
    if (traceId && seenTraceIds.has(traceId)) return;
    if (reqId) seenReqIds.add(reqId);
    if (traceId) seenTraceIds.add(traceId);

    const inputTokens = Math.max(0, Math.round(toSafeNumber(raw.inputTokens, 0)));
    const cachedInputTokens = Math.max(0, Math.round(toSafeNumber(raw.cachedInputTokens, 0)));
    const outputTokens = Math.max(0, Math.round(toSafeNumber(raw.outputTokens, 0)));
    const thinkingTokens = Math.max(0, Math.round(toSafeNumber(raw.thinkingTokens, 0)));
    const totalTokens =
      toSafeNumber(raw.totalTokens, 0) > 0
        ? Math.round(raw.totalTokens)
        : inputTokens + cachedInputTokens + outputTokens + thinkingTokens;
    const promptDenom = inputTokens + cachedInputTokens;
    const cachePct = promptDenom > 0 ? Math.round((cachedInputTokens / promptDenom) * 100) : 0;

    const resolvedCostUsd =
      raw.costUsd !== undefined && raw.costUsd !== null ? raw.costUsd : raw.estimatedCostUsd;
    const resolvedStatusCode =
      raw.statusCode !== undefined && raw.statusCode !== null ? raw.statusCode : raw.httpStatus;

    merged.push({
      requestId: reqId || `${source}-${merged.length}`,
      timestamp: String(raw.timestamp || ''),
      tsMs: Number.isFinite(Date.parse(raw.timestamp)) ? Date.parse(raw.timestamp) : 0,
      requestedModel: String(raw.requestedModel || raw.servedModel || 'unknown'),
      servedModel: String(raw.servedModel || raw.requestedModel || 'unknown'),
      budgetAction: String(raw.budgetAction || 'allowed').toLowerCase(),
      statusCode: Math.max(0, Math.round(toSafeNumber(resolvedStatusCode, 200))),
      inputTokens,
      cachedInputTokens,
      outputTokens,
      thinkingTokens,
      totalTokens,
      cachePct,
      costUsd: Math.max(0, toSafeNumber(resolvedCostUsd, 0)),
      latencyMs: Math.max(0, Math.round(toSafeNumber(raw.latencyMs, 0))),
      tokensPerSec: Math.max(0, toSafeNumber(raw.tokensPerSec, 0)),
      source,
    });
  };

  for (const r of cloudCalls) addCall(r, 'cloud');
  for (const r of localCalls) addCall(r, 'local');

  merged.sort((a, b) => b.tsMs - a.tsMs);
  return merged.slice(0, limit);
}

/**
 * Selects the window metrics (`today`, `month`, `rolling14d`) from cloud data with
 * graceful fallback to `localSession` when operating in `local_only` mode.
 */
function resolveWindowMetrics(snapshot, period) {
  const cloud = snapshot && snapshot.cloud ? snapshot.cloud : null;
  const local = snapshot && snapshot.localSession ? snapshot.localSession : null;
  const win = cloud && cloud.windows && cloud.windows[period] ? cloud.windows[period] : null;

  if (win) {
    return {
      totalTokens: Math.max(0, Math.round(toSafeNumber(win.totalTokens, 0))),
      inputTokens: Math.max(0, Math.round(toSafeNumber(win.inputTokens, 0))),
      cachedInputTokens: Math.max(0, Math.round(toSafeNumber(win.cachedInputTokens, 0))),
      outputTokens: Math.max(0, Math.round(toSafeNumber(win.outputTokens, 0))),
      thinkingTokens: Math.max(0, Math.round(toSafeNumber(win.thinkingTokens, 0))),
      spendUsd: Math.max(0, toSafeNumber(win.spendUsd, 0)),
      cacheSavedUsd: Math.max(0, toSafeNumber(win.cacheSavedUsd, 0)),
      cacheHitRatePct: Math.max(0, Math.min(100, toSafeNumber(win.cacheHitRatePct, 0))),
      requestCount: Math.max(0, Math.round(toSafeNumber(win.requestCount, 0))),
      avgTokensPerSec: Math.max(0, toSafeNumber(win.avgTokensPerSec, 0)),
    };
  }

  if (local) {
    const input = Math.max(0, Math.round(toSafeNumber(local.inputTokens, 0)));
    const cached = Math.max(0, Math.round(toSafeNumber(local.cachedInputTokens, 0)));
    const output = Math.max(0, Math.round(toSafeNumber(local.outputTokens, 0)));
    const thinking = Math.max(0, Math.round(toSafeNumber(local.thinkingTokens, 0)));
    const total = Math.max(
      input + cached + output + thinking,
      Math.round(toSafeNumber(local.totalTokens, 0)),
    );
    const promptTotal = input + cached;
    const cacheHitRatePct = promptTotal > 0 ? Math.round((cached / promptTotal) * 1000) / 10 : 0;
    const spendUsd =
      period === 'month' && typeof local.lastHeaderSpendUsd === 'number'
        ? local.lastHeaderSpendUsd
        : period === 'today' && typeof local.lastHeaderDailySpendUsd === 'number'
          ? local.lastHeaderDailySpendUsd
          : toSafeNumber(local.estimatedSpendUsd, 0);
    return {
      totalTokens: total,
      inputTokens: input,
      cachedInputTokens: cached,
      outputTokens: output,
      thinkingTokens: thinking,
      spendUsd,
      cacheSavedUsd: 0,
      cacheHitRatePct,
      requestCount: Math.max(0, Math.round(toSafeNumber(local.requestCount, 0))),
      avgTokensPerSec: Math.max(0, toSafeNumber(local.liveTokensPerSec, 0)),
    };
  }

  return {
    totalTokens: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    spendUsd: 0,
    cacheSavedUsd: 0,
    cacheHitRatePct: 0,
    requestCount: 0,
    avgTokensPerSec: 0,
  };
}

function renderDailyBurnSvg(dailyBurn14d, currency) {
  const days = Array.isArray(dailyBurn14d) ? dailyBurn14d.slice(-14) : [];
  if (days.length === 0) {
    return '<div class="empty-hint">No 14-day burn history yet.</div>';
  }

  const maxSpend = days.reduce((m, d) => Math.max(m, toSafeNumber(d.spendUsd, 0)), 0);
  const totalSpend = days.reduce((s, d) => s + toSafeNumber(d.spendUsd, 0), 0);
  const avgSpend = totalSpend / days.length;

  const width = 280;
  const height = 56;
  const padX = 2;
  const gap = 4;
  const barWidth = Math.max(6, Math.floor((width - padX * 2 - gap * (days.length - 1)) / days.length));

  const bars = days
    .map((d, idx) => {
      const spend = Math.max(0, toSafeNumber(d.spendUsd, 0));
      const ratio = maxSpend > 0 ? spend / maxSpend : 0;
      const barH = spend > 0 ? Math.max(4, Math.round(ratio * (height - 8))) : 3;
      const x = padX + idx * (barWidth + gap);
      const y = height - barH - 2;
      const isPeak = maxSpend > 0 && spend === maxSpend;
      const fill = spend <= 0 ? 'var(--agy-bar-track)' : isPeak ? '#155dfc' : '#2b7fff';
      const opacity = spend <= 0 ? '0.65' : isPeak ? '1' : '0.78';
      const title = `${escapeHtml(d.date || '')}: ${escapeHtml(formatMoney(spend, currency))} · ${escapeHtml(formatTokensCompact(d.totalTokens || 0))} tok`;
      return `<rect x="${x}" y="${y}" width="${barWidth}" height="${barH}" rx="2" fill="${fill}" fill-opacity="${opacity}"><title>${title}</title></rect>`;
    })
    .join('');

  const firstLabel = escapeHtml((days[0].date || '').slice(5));
  const lastLabel = escapeHtml((days[days.length - 1].date || '').slice(5));

  return `
    <div class="burn-strip">
      <div class="burn-head">
        <span class="sub-label">14-day daily burn</span>
        <span class="mono muted">Avg ${escapeHtml(formatMoney(avgSpend, currency))} · Peak ${escapeHtml(formatMoney(maxSpend, currency))}</span>
      </div>
      <svg class="burn-svg" viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="14-day daily spend chart">
        ${bars}
      </svg>
      <div class="burn-axis mono muted">
        <span>${firstLabel}</span>
        <span>${lastLabel}</span>
      </div>
    </div>
  `;
}

function renderLimitRow(limit, currency, nowMs, addWidthClass) {
  if (!limit || typeof limit !== 'object') return '';
  const label = escapeHtml(limit.label || limit.scope || 'Budget');
  const spendUsd = toSafeNumber(limit.spendUsd, 0);
  const uncapped = Boolean(limit.uncapped || limit.limitUsd === null || limit.limitUsd === undefined);
  const limitUsd = uncapped ? null : toSafeNumber(limit.limitUsd, 0);
  const pct = uncapped ? 0 : Math.max(0, Math.min(100, toSafeNumber(limit.utilizationPct, 0)));
  const rawPct = uncapped ? 0 : Math.max(0, toSafeNumber(limit.utilizationPct, 0));
  const remPct = uncapped
    ? 100
    : Math.max(0, Math.min(100, toSafeNumber(limit.remainingPct, Math.max(0, 100 - rawPct))));
  const resetText = formatResetCountdown(limit.resetAtIso, nowMs);
  const topupUsd = toSafeNumber(limit.activeTopupUsd, 0);

  let barClass = 'fill-healthy';
  let pctClass = 'muted';
  if (!uncapped) {
    if (rawPct >= 100 || limit.status === 'blocked') {
      barClass = 'fill-danger';
      pctClass = 'text-danger';
    } else if (rawPct >= 90 || limit.status === 'downgraded') {
      barClass = 'fill-danger';
      pctClass = 'text-danger';
    } else if (rawPct >= 70 || limit.status === 'warning') {
      barClass = 'fill-warn';
      pctClass = 'text-warn';
    }
  }

  const rightStat = uncapped
    ? `<span class="mono muted">Uncapped</span>`
    : `<span class="mono ${pctClass}">${escapeHtml(remPct.toFixed(0))}% left</span>`;
  const spendMeta = uncapped
    ? `${formatMoney(spendUsd, currency)} used`
    : `${formatMoney(spendUsd, currency)} / ${formatMoney(limitUsd, currency, { compact: true })}`;
  const widthCls = addWidthClass(uncapped ? 18 : pct);

  return `
    <div class="limit-item">
      <div class="limit-top">
        <span class="limit-name">${label}</span>
        ${rightStat}
      </div>
      <div class="progress-track" role="progressbar" aria-valuenow="${escapeHtml(rawPct.toFixed(1))}" aria-valuemin="0" aria-valuemax="100">
        <div class="progress-fill ${barClass} ${widthCls}"></div>
        ${
          uncapped
            ? ''
            : '<span class="tick t70" title="70% alert"></span><span class="tick t85" title="85% warning"></span><span class="tick t90" title="90% auto-downgrade"></span>'
        }
      </div>
      <div class="limit-foot mono muted">
        <span>${escapeHtml(spendMeta)}${topupUsd > 0 ? ` · +${escapeHtml(formatMoney(topupUsd, currency, { compact: true }))} top-up` : ''}</span>
        <span>${escapeHtml(resetText)}</span>
      </div>
    </div>
  `;
}

function formatPendingExpiry(expiresAtIso, nowMs = Date.now()) {
  if (!expiresAtIso || typeof expiresAtIso !== 'string') return '';
  const targetMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(targetMs)) return '';
  const diffSec = Math.max(0, Math.floor((targetMs - nowMs) / 1000));
  if (diffSec <= 0) return 'Expiring soon';
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins > 0) return `Expires in ${mins}m ${secs}s`;
  return `Expires in ${secs}s`;
}

/**
 * Renders the complete self-contained HTML for the Antigravity Usage Monitor Webview
 * with strict nonce-based CSP and full HTML escaping.
 *
 * @param {any} snapshot Local Loopback Usage Endpoint payload (or null when disconnected)
 * @param {{
 *   nonce?: string,
 *   state?: {
 *     connected?: boolean,
 *     period?: 'today' | 'month' | 'rolling14d',
 *     userEmail?: string,
 *     teamName?: string,
 *     port?: number,
 *     externalDaemon?: boolean,
 *     authError?: { code?: string, message?: string, fix?: string } | null,
 *     preconfiguredHost?: string,
 *     pendingSignIn?: { enrollmentId?: string, userCode?: string, verificationUrl?: string, expiresAt?: string } | null,
 *     routing?: {
 *       status?: 'idle' | 'restarting' | 'active' | 'reload_needed' | 'extension_missing' | 'error',
 *       targetLabel?: string,
 *       modelCount?: number | null,
 *       latencyMs?: number | null,
 *       restartedVia?: string | null,
 *       lastError?: string | null,
 *       extensionMissing?: boolean,
 *       reloadRecommended?: boolean
 *     } | null,
 *     backupSaved?: boolean,
 *     nowMs?: number
 *   }
 * }} [options={}]
 * @returns {string}
 */
function renderUsageWebviewHtml(snapshot, options = {}) {
  const nonce = resolveNonce(options.nonce);
  const state = options.state && typeof options.state === 'object' ? options.state : {};
  const connected = state.connected !== undefined ? Boolean(state.connected) : Boolean(snapshot);
  const period = PERIOD_KEYS.includes(state.period) ? state.period : 'today';
  const nowMs = typeof state.nowMs === 'number' && Number.isFinite(state.nowMs) ? state.nowMs : Date.now();
  const authError = state.authError && typeof state.authError === 'object' ? state.authError : null;
  const preconfiguredHost =
    typeof state.preconfiguredHost === 'string' && state.preconfiguredHost.trim()
      ? state.preconfiguredHost.trim()
      : '';
  const pendingSignIn =
    state.pendingSignIn && typeof state.pendingSignIn === 'object' ? state.pendingSignIn : null;
  const displayPort =
    typeof state.port === 'number' && Number.isInteger(state.port) && state.port > 0
      ? state.port
      : 8787;

  const cloud = snapshot && snapshot.cloud ? snapshot.cloud : null;
  const local = snapshot && snapshot.localSession ? snapshot.localSession : null;
  const currency = cloud && cloud.currency ? cloud.currency : { code: 'USD', exchangeRateToUsd: 1 };

  const userEmail = (cloud && cloud.user && cloud.user.email) || state.userEmail || 'Connected Developer';
  const teamName = (cloud && cloud.user && cloud.user.teamName) || state.teamName || '';

  // Collect dynamic bar widths inside nonce-protected <style> (zero inline style="" attributes for strict CSP)
  const dynamicWidthRules = [];
  let dynWidthIdx = 0;
  function addWidthClass(pctValue) {
    const clamped = Math.max(0, Math.min(100, toSafeNumber(pctValue, 0)));
    const cls = `agy-w-${dynWidthIdx}`;
    dynWidthIdx += 1;
    dynamicWidthRules.push(`.${cls}{width:${clamped.toFixed(2)}%}`);
    return cls;
  }

  const styles = `
    :root {
      --agy-bg: var(--vscode-sideBar-background, var(--vscode-editor-background, #ffffff));
      --agy-surface: var(--vscode-editor-background, #ffffff);
      --agy-fg: var(--vscode-foreground, #1f2937);
      --agy-muted: var(--vscode-descriptionForeground, #6b7280);
      --agy-border: var(--vscode-panel-border, rgba(128, 128, 128, 0.22));
      --agy-bar-track: rgba(128, 128, 128, 0.16);
      --agy-hover: var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.10));
      --agy-btn-bg: var(--vscode-button-background, #155dfc);
      --agy-btn-fg: var(--vscode-button-foreground, #ffffff);
      --agy-btn-hover: var(--vscode-button-hoverBackground, #1d4ed8);
      --agy-btn-sec-bg: var(--vscode-button-secondaryBackground, rgba(128, 128, 128, 0.14));
      --agy-btn-sec-fg: var(--vscode-button-secondaryForeground, var(--agy-fg));
      --agy-accent: #155dfc;
      --agy-accent-2: #2b7fff;
      --agy-cached: #0ea5e9;
      --agy-thinking: #6366f1;
      --agy-output: #93c5fd;
      --agy-green: #16a34a;
      --agy-amber: #d97706;
      --agy-red: #dc2626;
      --agy-mono: ui-monospace, 'JetBrains Mono', SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --agy-sans: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--agy-bg);
      color: var(--agy-fg);
      font-family: var(--agy-sans);
      font-size: 12px;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }
    .wrap {
      padding: 12px 12px 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      max-width: 560px;
      margin: 0 auto;
    }
    .mono {
      font-family: var(--agy-mono);
      font-variant-numeric: tabular-nums;
    }
    .muted { color: var(--agy-muted); }
    .text-xs { font-size: 10px; }
    .text-danger { color: var(--agy-red); }
    .text-warn { color: var(--agy-amber); }
    .text-ok { color: var(--agy-green); }

    /* Top bar */
    .topbar {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .identity-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      min-width: 0;
    }
    .identity-left {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 2px;
      min-width: 0;
      flex: 1;
    }
    .email {
      font-weight: 600;
      font-size: 12px;
      max-width: 100%;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .team-sub {
      font-size: 10.5px;
      color: var(--agy-muted);
      max-width: 100%;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 500;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface);
      color: var(--agy-muted);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .pill-accent {
      border-color: rgba(21, 93, 252, 0.28);
      background: rgba(21, 93, 252, 0.10);
      color: var(--agy-accent-2);
    }
    .sync-cluster {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      display: inline-block;
      flex-shrink: 0;
    }
    .dot-ok { background: var(--agy-green); }
    .dot-warn { background: var(--agy-amber); }
    .dot-err { background: var(--agy-red); }
    .dot-muted { background: var(--agy-muted); opacity: 0.55; }

    /* Compact telemetry & workspace status row */
    .telemetry-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 4px 8px;
      border-radius: 6px;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface);
      font-size: 10.5px;
      color: var(--agy-muted);
      min-width: 0;
    }
    .telemetry-left {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      flex-shrink: 0;
      white-space: nowrap;
    }
    .telemetry-repo {
      font-family: var(--agy-mono);
      font-size: 10px;
      color: var(--agy-fg);
      opacity: 0.85;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }
    .icon-btn {
      appearance: none;
      border: 1px solid var(--agy-border);
      background: transparent;
      color: var(--agy-fg);
      border-radius: 5px;
      padding: 3px 6px;
      font-size: 11px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .icon-btn:hover { background: var(--agy-hover); }

    /* Segmented switcher */
    .switcher-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .segmented {
      display: inline-flex;
      padding: 2px;
      border-radius: 7px;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface);
      gap: 2px;
    }
    .seg-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: var(--agy-muted);
      font-family: var(--agy-sans);
      font-size: 11px;
      font-weight: 500;
      padding: 3px 10px;
      border-radius: 5px;
      cursor: pointer;
    }
    .seg-btn:hover { color: var(--agy-fg); }
    .seg-btn.active {
      background: rgba(21, 93, 252, 0.14);
      color: var(--agy-accent-2);
      font-weight: 600;
    }

    /* Section cards */
    .card {
      background: var(--agy-surface);
      border: 1px solid var(--agy-border);
      border-radius: 8px;
      padding: 11px 12px;
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 10px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--agy-muted);
    }

    /* Hero KPI */
    .hero-eyebrow {
      font-size: 10px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--agy-muted);
    }
    .hero-tokens {
      font-size: 26px;
      font-weight: 600;
      letter-spacing: -0.02em;
      line-height: 1.15;
    }
    .hero-meta {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      font-size: 12px;
    }
    .hero-spend {
      font-weight: 600;
      font-size: 14px;
    }

    /* Token anatomy stacked bar */
    .anatomy-bar {
      width: 100%;
      height: 8px;
      border-radius: 999px;
      overflow: hidden;
      display: flex;
      background: var(--agy-bar-track);
      gap: 1px;
    }
    .seg-in { background: var(--agy-accent); }
    .seg-cache { background: var(--agy-cached); }
    .seg-think { background: var(--agy-thinking); }
    .seg-out { background: var(--agy-output); }
    .anatomy-legend {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 4px 10px;
      font-size: 11px;
    }
    .legend-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
    }
    .legend-key {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      color: var(--agy-muted);
      white-space: nowrap;
    }
    .swatch {
      width: 7px;
      height: 7px;
      border-radius: 2px;
      flex-shrink: 0;
    }
    .cache-saved {
      font-size: 11px;
      padding-top: 4px;
      border-top: 1px solid var(--agy-border);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }

    /* Limits */
    .limit-item {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .limit-top, .limit-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 11px;
    }
    .limit-name { font-weight: 500; }
    .progress-track {
      position: relative;
      height: 7px;
      border-radius: 999px;
      background: var(--agy-bar-track);
      overflow: hidden;
    }
    .progress-fill {
      height: 100%;
      border-radius: 999px;
      transition: width 0.2s ease;
    }
    .fill-healthy { background: var(--agy-accent-2); }
    .fill-warn { background: var(--agy-amber); }
    .fill-danger { background: var(--agy-red); }
    .tick {
      position: absolute;
      top: 0;
      bottom: 0;
      width: 1px;
      background: var(--agy-surface);
      opacity: 0.7;
    }
    .t70 { left: 70%; }
    .t85 { left: 85%; }
    .t90 { left: 90%; }

    /* 14d Burn SVG */
    .burn-strip {
      padding-top: 6px;
      border-top: 1px solid var(--agy-border);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .burn-head, .burn-axis {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 10px;
    }
    .sub-label { font-weight: 500; color: var(--agy-muted); }
    .burn-svg { display: block; }

    /* Bar-overlay leaderboards */
    .lb-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .lb-row {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 4px 7px;
      border-radius: 5px;
      overflow: hidden;
      font-size: 11px;
    }
    .lb-fill {
      position: absolute;
      inset: 0 auto 0 0;
      background: rgba(21, 93, 252, 0.11);
      pointer-events: none;
    }
    .lb-name {
      position: relative;
      z-index: 1;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      font-weight: 500;
    }
    .lb-val {
      position: relative;
      z-index: 1;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }

    /* Recent calls */
    .calls-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .call-row {
      display: flex;
      flex-direction: column;
      gap: 2px;
      padding: 5px 7px;
      border-radius: 5px;
      border: 1px solid var(--agy-border);
    }
    .call-top, .call-bot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 11px;
    }
    .call-model {
      font-weight: 500;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .badge {
      font-size: 9px;
      font-weight: 600;
      letter-spacing: 0.04em;
      padding: 1px 5px;
      border-radius: 4px;
      text-transform: uppercase;
      flex-shrink: 0;
    }
    .badge-allow {
      background: rgba(22, 163, 74, 0.14);
      color: var(--agy-green);
    }
    .badge-downgrade {
      background: rgba(217, 119, 6, 0.15);
      color: var(--agy-amber);
    }
    .badge-block {
      background: rgba(220, 38, 38, 0.15);
      color: var(--agy-red);
    }

    /* Devices */
    .dev-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 3px 0;
      font-size: 11px;
    }
    .dev-left {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .dev-name {
      font-weight: 500;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .this-dev {
      font-size: 9px;
      font-weight: 600;
      padding: 1px 5px;
      border-radius: 4px;
      background: rgba(21, 93, 252, 0.14);
      color: var(--agy-accent-2);
    }

    /* Alerts / Banners */
    .banner {
      border-radius: 7px;
      padding: 9px 10px;
      font-size: 11px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      border: 1px solid rgba(220, 38, 38, 0.35);
      background: rgba(220, 38, 38, 0.08);
    }
    .banner-warn {
      border-color: rgba(217, 119, 6, 0.35);
      background: rgba(217, 119, 6, 0.08);
    }

    /* Actions footer */
    .actions {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 6px;
    }
    .btn {
      appearance: none;
      border: 1px solid var(--agy-border);
      border-radius: 6px;
      padding: 6px 8px;
      font-family: var(--agy-sans);
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      text-align: center;
      background: var(--agy-btn-sec-bg);
      color: var(--agy-btn-sec-fg);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .btn:hover { background: var(--agy-hover); }
    .btn-primary {
      background: var(--agy-btn-bg);
      color: var(--agy-btn-fg);
      border-color: transparent;
    }
    .btn-primary:hover { background: var(--agy-btn-hover); }
    .btn-link {
      appearance: none;
      border: none;
      background: transparent;
      color: var(--agy-accent-2);
      font-family: var(--agy-sans);
      font-size: 11px;
      font-weight: 500;
      padding: 4px 6px;
      cursor: pointer;
      text-decoration: none;
    }
    .btn-link:hover { text-decoration: underline; }

    /* Brand lockup & emblem */
    .brand-svg {
      display: block;
      flex-shrink: 0;
    }
    .brand-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-bottom: 6px;
      border-bottom: 1px solid var(--agy-border);
    }
    .brand-lockup {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: -0.015em;
      color: var(--agy-fg);
      min-width: 0;
    }
    .brand-lockup-sub {
      font-weight: 400;
      color: var(--agy-muted);
    }
    .brand-emblem {
      position: relative;
      width: 48px;
      height: 48px;
      border-radius: 13px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: linear-gradient(155deg, #131f38 0%, #0b1220 100%);
      border: 1px solid rgba(96, 165, 250, 0.32);
      box-shadow: 0 3px 12px rgba(15, 23, 42, 0.22);
    }
    .brand-emblem-badge {
      position: absolute;
      right: -4px;
      bottom: -4px;
      width: 18px;
      height: 18px;
      border-radius: 999px;
      background: linear-gradient(135deg, #3B82F6 0%, #1D4ED8 100%);
      border: 2px solid var(--agy-surface);
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .brand-eyebrow {
      font-size: 11px;
      font-weight: 600;
      letter-spacing: -0.01em;
      color: var(--agy-fg);
    }
    .brand-eyebrow-sub {
      font-weight: 400;
      color: var(--agy-muted);
    }

    /* Empty disconnected & pending sign-in states */
    .empty-state {
      margin-top: 16px;
      padding: 18px 14px;
      border-radius: 10px;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface);
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      gap: 10px;
    }
    .empty-title { font-size: 14px; font-weight: 600; margin: 0; }
    .empty-desc { font-size: 12px; color: var(--agy-muted); margin: 0; max-width: 280px; }
    .empty-actions { display: flex; flex-direction: column; gap: 6px; width: 100%; max-width: 240px; margin-top: 4px; }
    .empty-hint { font-size: 11px; color: var(--agy-muted); padding: 4px 0; }

    /* 3-step onboarding list */
    .onboard-steps {
      list-style: none;
      margin: 2px 0;
      padding: 0;
      width: 100%;
      max-width: 260px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      text-align: left;
    }
    .onboard-step {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      font-size: 11.5px;
      color: var(--agy-fg);
      padding: 5px 8px;
      border-radius: 6px;
      border: 1px solid var(--agy-border);
      background: var(--agy-bg);
    }
    .step-num {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 17px;
      height: 17px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 600;
      background: rgba(21, 93, 252, 0.14);
      color: var(--agy-accent-2);
      flex-shrink: 0;
      margin-top: 1px;
    }

    /* Pending device code box */
    .device-code-box {
      width: 100%;
      max-width: 240px;
      padding: 12px 14px;
      border-radius: 8px;
      border: 1px solid rgba(21, 93, 252, 0.35);
      background: rgba(21, 93, 252, 0.08);
      text-align: center;
    }
    .device-code {
      font-size: 22px;
      font-weight: 700;
      letter-spacing: 0.12em;
      color: var(--agy-fg);
      user-select: all;
    }
    .pending-status {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      color: var(--agy-muted);
    }

    /* Post-connect Ready to code card */
    .ready-card {
      border-color: rgba(22, 163, 74, 0.32);
      background: linear-gradient(180deg, rgba(22, 163, 74, 0.06) 0%, var(--agy-surface) 100%);
    }
    .ready-head {
      display: flex;
      align-items: center;
      gap: 7px;
    }
    .ready-title {
      font-size: 12.5px;
      font-weight: 600;
      color: var(--agy-fg);
    }
    .ready-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
    }
    .ready-desc {
      margin: 0;
      font-size: 11.5px;
      color: var(--agy-muted);
    }
    .ready-actions {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-top: 2px;
    }
    .inline-code {
      font-family: var(--agy-mono);
      font-size: 11px;
      padding: 0 3px;
      border-radius: 3px;
      background: var(--agy-bar-track);
      color: var(--agy-fg);
    }

    /* Gateway Routing status card */
    .routing-card {
      gap: 7px;
    }
    .routing-status-row {
      display: flex;
      align-items: flex-start;
      gap: 7px;
      font-size: 11.5px;
      color: var(--agy-fg);
    }
    .routing-status-row .dot {
      margin-top: 4px;
    }
    .routing-status-text {
      flex: 1;
      min-width: 0;
      word-break: break-word;
    }
    .routing-metrics {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
    }
    .routing-actions {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 6px;
    }
    .routing-note {
      font-size: 10.5px;
      line-height: 1.35;
      color: var(--agy-muted);
      padding-top: 4px;
      border-top: 1px solid var(--agy-border);
    }
  `;

  const script = `
    (function () {
      const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
      if (!vscode) return;
      document.addEventListener('click', function (ev) {
        const target = ev.target && ev.target.closest ? ev.target.closest('[data-action], [data-period]') : null;
        if (!target) return;
        const period = target.getAttribute('data-period');
        if (period) {
          vscode.postMessage({ type: 'setPeriod', period: period });
          return;
        }
        const action = target.getAttribute('data-action');
        if (action) {
          vscode.postMessage({ type: action });
        }
      });
    })();
  `;

  let bodyHtml = '';

  if (!connected && pendingSignIn) {
    const expiryText = formatPendingExpiry(pendingSignIn.expiresAt, nowMs);
    bodyHtml = `
      <div class="wrap">
        <div class="empty-state">
          ${renderBrandEmblem('pending')}
          <div class="brand-eyebrow">Antigravity <span class="brand-eyebrow-sub">FinOps</span></div>
          <h2 class="empty-title">Confirm sign-in in your browser</h2>
          <p class="empty-desc">Approve this device in the browser page that just opened and confirm the verification code below.</p>
          <div class="device-code-box" aria-label="Device verification code">
            <span class="device-code mono">${escapeHtml(pendingSignIn.userCode || '')}</span>
          </div>
          <div class="pending-status">
            <span class="dot dot-warn"></span>
            <span>Waiting for approval${expiryText ? ` · ${escapeHtml(expiryText)}` : '...'}</span>
          </div>
          <div class="empty-actions">
            <button type="button" class="btn btn-primary" data-action="copyDeviceCode">Copy Code</button>
            <button type="button" class="btn" data-action="reopenVerificationUrl">Open Browser Again</button>
            <button type="button" class="btn-link" data-action="cancelSignIn">Cancel</button>
          </div>
        </div>
      </div>
    `;
  } else if (!connected) {
    const hostPillHtml = preconfiguredHost
      ? `<span class="pill pill-accent">Pre-configured for ${escapeHtml(preconfiguredHost)}</span>`
      : '';
    bodyHtml = `
      <div class="wrap">
        <div class="empty-state">
          ${renderBrandEmblem('disconnected')}
          <div class="brand-eyebrow">Antigravity <span class="brand-eyebrow-sub">FinOps</span></div>
          <h2 class="empty-title">Not Connected</h2>
          ${hostPillHtml}
          <ol class="onboard-steps" aria-label="Onboarding steps">
            <li class="onboard-step"><span class="step-num mono">1</span><span>Sign in via your browser</span></li>
            <li class="onboard-step"><span class="step-num mono">2</span><span>Approve this device</span></li>
            <li class="onboard-step"><span class="step-num mono">3</span><span>Start coding in Antigravity IDE, VS Code, or agy CLI</span></li>
          </ol>
          <div class="empty-actions">
            <button type="button" class="btn btn-primary" data-action="signIn">Sign In &amp; Connect</button>
            <button type="button" class="btn" data-action="connectWithCode">Paste Link or Code</button>
            <button type="button" class="btn-link" data-action="openPortal">Open Portal in Browser</button>
          </div>
        </div>
      </div>
    `;
  } else {
    const metrics = resolveWindowMetrics(snapshot, period);
    const liveTokPerSec =
      local && local.liveTokensPerSec > 0 ? local.liveTokensPerSec : metrics.avgTokensPerSec;

    const totalForBar = Math.max(
      1,
      metrics.inputTokens + metrics.cachedInputTokens + metrics.thinkingTokens + metrics.outputTokens,
    );
    const pctIn = (metrics.inputTokens / totalForBar) * 100;
    const pctCached = (metrics.cachedInputTokens / totalForBar) * 100;
    const pctThink = (metrics.thinkingTokens / totalForBar) * 100;
    const pctOut = (metrics.outputTokens / totalForBar) * 100;

    // Sync status indicator
    let syncDotClass = 'dot-ok';
    let syncLabel = 'Synced';
    if (authError) {
      syncDotClass = 'dot-err';
      syncLabel = 'Auth error';
    } else if (!snapshot || snapshot.source === 'local_only') {
      syncDotClass = snapshot && snapshot.lastCloudError ? 'dot-warn' : 'dot-warn';
      syncLabel = 'Local only';
    } else if (snapshot.stale) {
      syncDotClass = 'dot-warn';
      syncLabel = 'Stale';
    } else {
      const clock = formatSyncClock(snapshot.lastCloudSyncAt || (cloud && cloud.syncedAt));
      syncLabel = clock ? `Synced ${clock}` : 'Synced';
    }

    // Build limit rows (cloud limits OR fallback to live gateway headers when local_only)
    const limitRows = [];
    if (cloud && cloud.limits) {
      for (const k of ['daily', 'monthly', 'teamMonthly', 'buMonthly']) {
        if (cloud.limits[k]) {
          limitRows.push(renderLimitRow(cloud.limits[k], currency, nowMs, addWidthClass));
        }
      }
    } else if (local && (typeof local.lastHeaderSpendUsd === 'number' || typeof local.lastHeaderDailySpendUsd === 'number')) {
      if (typeof local.lastHeaderDailySpendUsd === 'number') {
        const dPct = typeof local.lastHeaderDailyPct === 'number' ? local.lastHeaderDailyPct : 0;
        limitRows.push(
          renderLimitRow(
            {
              scope: 'user_daily',
              label: 'Daily Personal',
              spendUsd: local.lastHeaderDailySpendUsd,
              limitUsd: dPct > 0 ? (local.lastHeaderDailySpendUsd / dPct) * 100 : null,
              uncapped: !(dPct > 0),
              utilizationPct: dPct,
              remainingPct: Math.max(0, 100 - dPct),
              status: dPct >= 100 ? 'blocked' : dPct >= 90 ? 'downgraded' : dPct >= 70 ? 'warning' : 'healthy',
            },
            currency,
            nowMs,
            addWidthClass,
          ),
        );
      }
      if (typeof local.lastHeaderSpendUsd === 'number') {
        const mPct = typeof local.lastHeaderPct === 'number' ? local.lastHeaderPct : 0;
        const uncapped = local.lastHeaderLimitUsd === null;
        limitRows.push(
          renderLimitRow(
            {
              scope: 'user_monthly',
              label: 'Monthly Personal',
              spendUsd: local.lastHeaderSpendUsd,
              limitUsd: local.lastHeaderLimitUsd,
              uncapped,
              utilizationPct: mPct,
              remainingPct: Math.max(0, 100 - mPct),
              status: mPct >= 100 ? 'blocked' : mPct >= 90 ? 'downgraded' : mPct >= 70 ? 'warning' : 'healthy',
            },
            currency,
            nowMs,
            addWidthClass,
          ),
        );
      }
    }

    // Top Models leaderboard
    const topModels = cloud && Array.isArray(cloud.topModels) ? cloud.topModels.slice(0, 6) : [];
    const maxModelTokens = topModels.reduce((m, x) => Math.max(m, toSafeNumber(x.totalTokens, 0)), 1);
    const modelsHtml =
      topModels.length > 0
        ? topModels
            .map((m) => {
              const share = Math.max(0, Math.min(100, toSafeNumber(m.spendSharePct, (toSafeNumber(m.totalTokens, 0) / maxModelTokens) * 100)));
              const label = escapeHtml(m.displayName || m.modelId || 'Unknown');
              const widthCls = addWidthClass(share);
              return `
                <div class="lb-row" title="${escapeHtml(m.modelId || '')}">
                  <div class="lb-fill ${widthCls}"></div>
                  <span class="lb-name">${label}</span>
                  <span class="lb-val mono">
                    <span>${escapeHtml(formatTokensCompact(m.totalTokens || 0))}</span>
                    <span class="muted">${escapeHtml(toSafeNumber(m.spendSharePct, 0).toFixed(0))}%</span>
                  </span>
                </div>
              `;
            })
            .join('')
        : '<div class="empty-hint">No model usage recorded in this window.</div>';

    // Top Tools leaderboard
    const topTools = cloud && Array.isArray(cloud.topTools) ? cloud.topTools.slice(0, 6) : [];
    const maxToolInv = topTools.reduce((m, x) => Math.max(m, toSafeNumber(x.invocations, 0)), 1);
    const toolsHtml =
      topTools.length > 0
        ? topTools
            .map((t) => {
              const inv = Math.max(0, Math.round(toSafeNumber(t.invocations, 0)));
              const widthPct = Math.max(6, Math.min(100, (inv / maxToolInv) * 100));
              const errs = Math.max(0, Math.round(toSafeNumber(t.errorCount, 0)));
              const widthCls = addWidthClass(widthPct);
              return `
                <div class="lb-row">
                  <div class="lb-fill ${widthCls}"></div>
                  <span class="lb-name mono">${escapeHtml(t.toolName || 'tool')}</span>
                  <span class="lb-val mono">
                    <span>${escapeHtml(String(inv))}x</span>
                    ${errs > 0 ? `<span class="text-danger">${escapeHtml(String(errs))} err</span>` : `<span class="muted">${escapeHtml(t.category || '')}</span>`}
                  </span>
                </div>
              `;
            })
            .join('')
        : '<div class="empty-hint">No tool telemetry recorded yet.</div>';

    // Merged Recent Calls stream
    const recentCalls = mergeRecentCalls(snapshot, 10);
    const callsHtml =
      recentCalls.length > 0
        ? recentCalls
            .map((c) => {
              let badgeClass = 'badge-allow';
              let badgeText = 'ALLOW';
              if (c.budgetAction === 'blocked') {
                badgeClass = 'badge-block';
                badgeText = 'BLOCK';
              } else if (c.budgetAction === 'downgraded') {
                badgeClass = 'badge-downgrade';
                badgeText = 'DOWNGRADE';
              }
              const downgradedFrom =
                c.requestedModel && c.servedModel && c.requestedModel !== c.servedModel
                  ? `${escapeHtml(c.requestedModel)} &rarr; ${escapeHtml(c.servedModel)}`
                  : escapeHtml(c.servedModel || c.requestedModel || 'unknown');
              const speedStr = c.tokensPerSec > 0 ? `${c.tokensPerSec.toFixed(0)} tok/s · ` : '';
              return `
                <div class="call-row">
                  <div class="call-top">
                    <span class="call-model mono">${downgradedFrom}</span>
                    <span class="badge ${badgeClass}">${badgeText}</span>
                  </div>
                  <div class="call-bot mono muted">
                    <span>${escapeHtml(formatTokensCompact(c.totalTokens))} tok · ${escapeHtml(String(c.cachePct))}% cache · ${escapeHtml(speedStr)}${escapeHtml(formatMoney(c.costUsd, currency))}</span>
                    <span>${escapeHtml(formatRelativeTime(c.timestamp, nowMs))}</span>
                  </div>
                </div>
              `;
            })
            .join('')
        : '<div class="empty-hint">Make an Antigravity request to see live calls here.</div>';

    // Enrolled Devices
    const devices = cloud && Array.isArray(cloud.devices) ? cloud.devices : [];
    const devicesHtml =
      devices.length > 0
        ? devices
            .map((d) => {
              const name = escapeHtml(d.deviceName || d.deviceId || 'workstation');
              const platform = escapeHtml([d.os, d.arch].filter(Boolean).join('/'));
              return `
                <div class="dev-row">
                  <span class="dev-left">
                    <span class="dev-name">${name}</span>
                    ${d.isCurrentDevice ? '<span class="this-dev">THIS DEVICE</span>' : ''}
                  </span>
                  <span class="mono muted">${platform}${d.lastSeenAt ? ` · ${escapeHtml(formatRelativeTime(d.lastSeenAt, nowMs))}` : ''}</span>
                </div>
              `;
            })
            .join('')
        : '<div class="empty-hint">Syncing enrolled devices...</div>';

    const authBannerHtml = authError
      ? `
        <div class="banner">
          <div><strong>Reconnect Required${authError.code ? ` (${escapeHtml(authError.code)})` : ''}</strong></div>
          <div class="muted">${escapeHtml(authError.fix || authError.message || 'Please reconnect this workstation.')}</div>
          <div><button type="button" class="btn btn-primary" data-action="signIn">Reconnect Device</button></div>
        </div>
      `
      : '';

    const cloudErrorBannerHtml =
      !authError && snapshot && snapshot.lastCloudError
        ? `
          <div class="banner banner-warn">
            <div>Showing cached/local data — cloud sync unavailable: ${escapeHtml(snapshot.lastCloudError)}</div>
          </div>
        `
        : '';

    const cloudTodayReqs =
      cloud && cloud.windows && cloud.windows.today
        ? toSafeNumber(cloud.windows.today.requestCount, 0)
        : 0;
    const cloudMonthReqs =
      cloud && cloud.windows && cloud.windows.month
        ? toSafeNumber(cloud.windows.month.requestCount, 0)
        : 0;
    const cloudRollingReqs =
      cloud && cloud.windows && cloud.windows.rolling14d
        ? toSafeNumber(cloud.windows.rolling14d.requestCount, 0)
        : 0;
    const localReqs = local ? toSafeNumber(local.requestCount, 0) : 0;
    const totalObservedRequests = Math.max(
      metrics.requestCount,
      cloudTodayReqs,
      cloudMonthReqs,
      cloudRollingReqs,
      localReqs,
    );
    const readyCardHtml =
      !authError && totalObservedRequests === 0
        ? `
          <section class="card ready-card" aria-label="Ready to code">
            <div class="ready-head">
              <span class="dot dot-ok"></span>
              <span class="ready-title">Connected &mdash; Ready to code</span>
            </div>
            <div class="ready-meta">
              <span class="pill mono">127.0.0.1:${escapeHtml(String(displayPort))}</span>
              <span class="pill">Config backed up</span>
            </div>
            <p class="ready-desc">Chat in Antigravity IDE or open a new VS Code terminal to run <span class="inline-code">agy</span> CLI.</p>
            <div class="ready-actions">
              <button type="button" class="btn btn-primary" data-action="openTestTerminal">Open Terminal &amp; Check</button>
              <button type="button" class="btn" data-action="copyTestCommand">Copy CLI Test Command</button>
            </div>
          </section>
        `
        : '';

    const routing = state.routing && typeof state.routing === 'object' ? state.routing : null;
    const routingStatus =
      routing && typeof routing.status === 'string' && routing.status.trim()
        ? routing.status.trim().toLowerCase()
        : 'idle';
    const routingTargetLabel =
      routing && typeof routing.targetLabel === 'string' && routing.targetLabel.trim()
        ? routing.targetLabel.trim()
        : '';
    const routingModelCount =
      routing &&
      typeof routing.modelCount === 'number' &&
      Number.isFinite(routing.modelCount) &&
      routing.modelCount >= 0
        ? Math.round(routing.modelCount)
        : null;
    const routingLatencyMs =
      routing &&
      typeof routing.latencyMs === 'number' &&
      Number.isFinite(routing.latencyMs) &&
      routing.latencyMs >= 0
        ? Math.round(routing.latencyMs)
        : null;
    const routingLastError =
      routing && typeof routing.lastError === 'string' && routing.lastError.trim()
        ? routing.lastError.trim()
        : '';
    const routingExtensionMissing = Boolean(
      (routing && routing.extensionMissing) || routingStatus === 'extension_missing',
    );
    const routingReloadRecommended = Boolean(
      (routing && routing.reloadRecommended) || routingStatus === 'reload_needed',
    );

    const modelCountText =
      routingModelCount !== null
        ? `${routingModelCount} ${routingModelCount === 1 ? 'model' : 'models'}`
        : '';
    const latencyText = routingLatencyMs !== null ? `${routingLatencyMs}ms` : '';

    let routingDotClass = 'dot-ok';
    let routingLabel = 'Gateway proxy ready';
    let routingActionsHtml = `
      <button type="button" class="btn" data-action="verifyRoute">Verify Route</button>
      <button type="button" class="btn" data-action="restartAntigravity">Restart Antigravity</button>
    `;

    if (routingStatus === 'restarting') {
      routingDotClass = 'dot-warn';
      routingLabel = 'Restarting Antigravity Agent Server\u2026';
    } else if (routingReloadRecommended) {
      routingDotClass = 'dot-warn';
      routingLabel = 'Reload window to activate Gateway routing';
      routingActionsHtml = `
        <button type="button" class="btn btn-primary" data-action="reloadWindow">Reload Window</button>
        <button type="button" class="btn" data-action="verifyRoute">Verify Route</button>
      `;
    } else if (routingExtensionMissing) {
      routingDotClass = 'dot-warn';
      routingLabel = 'Install Google Antigravity extension to chat in VS Code';
      routingActionsHtml = `
        <button type="button" class="btn btn-primary" data-action="installAntigravity">Install Antigravity</button>
        <button type="button" class="btn" data-action="verifyRoute">Verify Route</button>
      `;
    } else if (routingStatus === 'error') {
      routingDotClass = 'dot-err';
      routingLabel = routingLastError
        ? `Gateway route error: ${routingLastError}`
        : 'Gateway route verification failed';
      routingActionsHtml = `
        <button type="button" class="btn btn-primary" data-action="verifyRoute">Verify Route</button>
        <button type="button" class="btn" data-action="restartAntigravity">Restart Antigravity</button>
      `;
    } else if (routingStatus === 'active' || routingModelCount !== null) {
      routingDotClass = 'dot-ok';
      const parts = ['Gateway routing active'];
      if (modelCountText) parts.push(modelCountText);
      if (latencyText) parts.push(latencyText);
      routingLabel = parts.join(' \u00b7 ');
    }

    const showExtraMetricsPills =
      (routingReloadRecommended || routingExtensionMissing) && Boolean(modelCountText || latencyText);
    const routingMetricsHtml = showExtraMetricsPills
      ? `
          <div class="routing-metrics">
            ${modelCountText ? `<span class="pill mono">${escapeHtml(modelCountText)} verified</span>` : ''}
            ${latencyText ? `<span class="pill mono">${escapeHtml(latencyText)}</span>` : ''}
          </div>
        `
      : '';

    const routingCardHtml = !authError
      ? `
          <section class="card routing-card" aria-label="Gateway routing">
            <div class="section-head">
              <span>Gateway Routing</span>
              ${routingTargetLabel ? `<span class="pill">${escapeHtml(routingTargetLabel)}</span>` : ''}
            </div>
            <div class="routing-status-row">
              <span class="dot ${routingDotClass}"></span>
              <span class="routing-status-text">${escapeHtml(routingLabel)}</span>
            </div>
            ${routingMetricsHtml}
            <div class="routing-actions">
              ${routingActionsHtml}
            </div>
            <div class="routing-note">Native default models restore automatically if you disconnect, disable, or uninstall.</div>
          </section>
        `
      : '';

    const periodButtonsHtml = PERIOD_KEYS.map(
      (k) =>
        `<button type="button" class="seg-btn${period === k ? ' active' : ''}" data-period="${k}">${PERIOD_LABELS[k]}</button>`,
    ).join('');

    const wInCls = addWidthClass(pctIn);
    const wCachedCls = addWidthClass(pctCached);
    const wThinkCls = addWidthClass(pctThink);
    const wOutCls = addWidthClass(pctOut);

    const otlpEventsSent = Math.max(0, Math.round(toSafeNumber(local && local.otlpEventsSent, 0)));
    const lastOtlpAt = local && typeof local.lastOtlpAt === 'string' ? local.lastOtlpAt : null;
    const otlpEnabled = state.otlpEnabled !== undefined ? Boolean(state.otlpEnabled) : true;
    const repoSlug =
      typeof state.repoSlug === 'string' && state.repoSlug.trim() ? state.repoSlug.trim() : '';
    const projectTag =
      typeof state.projectTag === 'string' && state.projectTag.trim() ? state.projectTag.trim() : '';
    const showTelemetryRow =
      state.otlpEnabled !== undefined || Boolean(repoSlug) || Boolean(projectTag) || otlpEventsSent > 0;
    const otlpDotClass = otlpEnabled ? 'dot-ok' : 'dot-muted';
    const otlpStatusText = otlpEnabled
      ? otlpEventsSent > 0
        ? `OTLP active · ${otlpEventsSent} sent`
        : 'OTLP active'
      : 'OTLP off';
    const otlpTitle =
      otlpEnabled && lastOtlpAt
        ? `Last OTLP export ${formatRelativeTime(lastOtlpAt, nowMs)}`
        : otlpEnabled
          ? 'Local OTLP telemetry active via loopback DPoP proxy'
          : 'Local OTLP telemetry disabled in settings';
    const workspaceLabel = repoSlug || projectTag;
    const workspaceTitle =
      repoSlug && projectTag
        ? `Repo: ${repoSlug} · Project: ${projectTag}`
        : repoSlug
          ? `Repo: ${repoSlug}`
          : projectTag
            ? `Project: ${projectTag}`
            : '';
    const telemetryRowHtml = showTelemetryRow
      ? `
          <div class="telemetry-row" aria-label="Telemetry and workspace status">
            <span class="telemetry-left" title="${escapeHtml(otlpTitle)}">
              <span class="dot ${otlpDotClass}"></span>
              <span class="mono">${escapeHtml(otlpStatusText)}</span>
            </span>
            ${workspaceLabel ? `<span class="telemetry-repo" title="${escapeHtml(workspaceTitle)}">${escapeHtml(workspaceLabel)}</span>` : ''}
          </div>
        `
      : '';

    bodyHtml = `
      <div class="wrap">
        <header class="topbar">
          <div class="brand-bar">
            <div class="brand-lockup">
              ${renderAntigravityLogoSvg(18, 'connected')}
              <span>Antigravity <span class="brand-lockup-sub">FinOps</span></span>
            </div>
            <div class="sync-cluster">
              <span class="dot ${syncDotClass}" title="${escapeHtml(syncLabel)}"></span>
              <span class="mono muted text-xs">${escapeHtml(syncLabel)}</span>
              <button type="button" class="icon-btn" data-action="refresh" title="Refresh usage now">Refresh</button>
            </div>
          </div>
          <div class="identity-row">
            <div class="identity-left">
              <span class="email" title="${escapeHtml(userEmail)}">${escapeHtml(userEmail)}</span>
              ${teamName ? `<span class="team-sub" title="${escapeHtml(teamName)}">${escapeHtml(teamName)}</span>` : ''}
            </div>
          </div>
          <div class="switcher-row">
            <div class="segmented" role="tablist" aria-label="Usage window">
              ${periodButtonsHtml}
            </div>
            <span class="mono muted text-xs">${escapeHtml(String(metrics.requestCount))} calls</span>
          </div>
          ${telemetryRowHtml}
        </header>

        ${authBannerHtml}
        ${cloudErrorBannerHtml}
        ${readyCardHtml}
        ${routingCardHtml}

        <section class="card" aria-label="Token summary">
          <div class="hero-eyebrow">Total Tokens · ${escapeHtml(PERIOD_LABELS[period])}</div>
          <div class="hero-tokens mono" title="${escapeHtml(formatTokensFull(metrics.totalTokens))} tokens">${escapeHtml(formatTokensFull(metrics.totalTokens))}</div>
          <div class="hero-meta">
            <span class="hero-spend mono">${escapeHtml(formatMoney(metrics.spendUsd, currency))}</span>
            <span class="pill pill-accent mono">${escapeHtml(metrics.cacheHitRatePct.toFixed(1))}% cache</span>
            ${liveTokPerSec > 0 ? `<span class="mono muted">${escapeHtml(liveTokPerSec.toFixed(1))} tok/s</span>` : ''}
          </div>

          <div class="anatomy-bar" aria-label="Token anatomy">
            <div class="seg-in ${wInCls}" title="Uncached Input"></div>
            <div class="seg-cache ${wCachedCls}" title="Cached Input"></div>
            <div class="seg-think ${wThinkCls}" title="Thinking"></div>
            <div class="seg-out ${wOutCls}" title="Output"></div>
          </div>

          <div class="anatomy-legend mono">
            <div class="legend-item">
              <span class="legend-key"><span class="swatch seg-in"></span>Uncached In</span>
              <span>${escapeHtml(formatTokensCompact(metrics.inputTokens))}</span>
            </div>
            <div class="legend-item">
              <span class="legend-key"><span class="swatch seg-cache"></span>Cached In</span>
              <span>${escapeHtml(formatTokensCompact(metrics.cachedInputTokens))}</span>
            </div>
            <div class="legend-item">
              <span class="legend-key"><span class="swatch seg-think"></span>Thinking</span>
              <span>${escapeHtml(formatTokensCompact(metrics.thinkingTokens))}</span>
            </div>
            <div class="legend-item">
              <span class="legend-key"><span class="swatch seg-out"></span>Output</span>
              <span>${escapeHtml(formatTokensCompact(metrics.outputTokens))}</span>
            </div>
          </div>

          <div class="cache-saved">
            <span class="muted">Cache saved</span>
            <span class="mono text-ok">${escapeHtml(formatMoney(metrics.cacheSavedUsd, currency))}</span>
          </div>
        </section>

        <section class="card" aria-label="Budget limits">
          <div class="section-head">
            <span>Budget Limits</span>
            <span class="mono">${escapeHtml(currency.code || 'USD')}</span>
          </div>
          ${limitRows.length > 0 ? limitRows.join('') : '<div class="empty-hint">Budget limits will appear after first cloud sync or request.</div>'}
          ${renderDailyBurnSvg(cloud && cloud.dailyBurn14d, currency)}
        </section>

        <section class="card" aria-label="Top models">
          <div class="section-head">
            <span>Top Models</span>
            <span class="mono">${escapeHtml(String(topModels.length))}</span>
          </div>
          <div class="lb-list">${modelsHtml}</div>
        </section>

        <section class="card" aria-label="Top tools">
          <div class="section-head">
            <span>Top Tools</span>
            <span class="mono">${escapeHtml(String(topTools.length))}</span>
          </div>
          <div class="lb-list">${toolsHtml}</div>
        </section>

        <section class="card" aria-label="Recent calls">
          <div class="section-head">
            <span>Recent Calls</span>
            <span class="mono">${escapeHtml(String(recentCalls.length))}</span>
          </div>
          <div class="calls-list">${callsHtml}</div>
        </section>

        <section class="card" aria-label="Enrolled devices">
          <div class="section-head">
            <span>Enrolled Devices</span>
            <span class="mono">${escapeHtml(String(devices.length))}</span>
          </div>
          <div>${devicesHtml}</div>
        </section>

        <footer class="actions">
          <button type="button" class="btn btn-primary" data-action="requestTopUp">Request Top-Up</button>
          <button type="button" class="btn" data-action="copyCliCmd">Copy CLI Cmd</button>
          <button type="button" class="btn" data-action="status">Status</button>
        </footer>
      </div>
    `;
  }

  const finalStyles =
    dynamicWidthRules.length > 0 ? `${styles}\n    ${dynamicWidthRules.join('\n    ')}` : styles;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <title>Antigravity Usage Monitor</title>
  <style nonce="${nonce}">${finalStyles}</style>
</head>
<body>
  ${bodyHtml}
  <script nonce="${nonce}">${script}</script>
</body>
</html>`;
}

/**
 * Creates a `vscode.WebviewViewProvider` for the Activity Bar `agyConnect.usageView`
 * and manages synchronized updates across the sidebar view and any open editor tab panel.
 *
 * @param {{
 *   getUsageSnapshot: () => any,
 *   getUiState?: () => object,
 *   onAction?: (message: { type: string, [key: string]: any }) => Promise<void> | void
 * }} options
 */
function createUsageViewProvider({ getUsageSnapshot, getUiState, onAction } = {}) {
  let activeView = null;
  let activePanel = null;
  let selectedPeriod = 'today';

  function buildHtml() {
    const snap = typeof getUsageSnapshot === 'function' ? getUsageSnapshot() : null;
    const baseState = typeof getUiState === 'function' ? getUiState() : {};
    return renderUsageWebviewHtml(snap, {
      nonce: resolveNonce(),
      state: {
        ...baseState,
        period: selectedPeriod,
      },
    });
  }

  function renderInto(webview) {
    if (!webview) return;
    webview.html = buildHtml();
  }

  function refresh() {
    if (activeView && activeView.webview) {
      renderInto(activeView.webview);
    }
    if (activePanel && activePanel.webview) {
      renderInto(activePanel.webview);
    }
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'setPeriod' && PERIOD_KEYS.includes(msg.period)) {
      selectedPeriod = msg.period;
      refresh();
      return;
    }
    if (typeof onAction === 'function') {
      Promise.resolve(onAction(msg)).catch(() => {
        // Ignore handler errors to keep webview responsive
      });
    }
  }

  function resolveWebviewView(webviewView) {
    activeView = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [],
    };
    renderInto(webviewView.webview);

    if (typeof webviewView.webview.onDidReceiveMessage === 'function') {
      webviewView.webview.onDidReceiveMessage(handleMessage);
    }
    if (typeof webviewView.onDidDispose === 'function') {
      webviewView.onDidDispose(() => {
        if (activeView === webviewView) {
          activeView = null;
        }
      });
    }
    // Trigger background refresh when sidebar becomes visible
    if (typeof onAction === 'function') {
      Promise.resolve(onAction({ type: 'viewOpened' })).catch(() => {});
    }
  }

  function setActivePanel(panel) {
    activePanel = panel;
    if (panel && panel.webview) {
      renderInto(panel.webview);
      if (typeof panel.webview.onDidReceiveMessage === 'function') {
        panel.webview.onDidReceiveMessage(handleMessage);
      }
      if (typeof panel.onDidDispose === 'function') {
        panel.onDidDispose(() => {
          if (activePanel === panel) {
            activePanel = null;
          }
        });
      }
    }
  }

  function getActivePanel() {
    return activePanel;
  }

  function dispose() {
    if (activePanel && typeof activePanel.dispose === 'function') {
      try {
        activePanel.dispose();
      } catch {
        // Ignore dispose error
      }
    }
    activePanel = null;
    activeView = null;
  }

  return {
    resolveWebviewView,
    refresh,
    setActivePanel,
    getActivePanel,
    getSelectedPeriod: () => selectedPeriod,
    dispose,
  };
}

/**
 * Opens or reveals the standalone Antigravity Usage Monitor WebviewPanel editor tab.
 * @param {{
 *   vscodeApi: any,
 *   provider: ReturnType<typeof createUsageViewProvider>
 * }} options
 */
function openUsagePanel({ vscodeApi, provider }) {
  if (!vscodeApi || !vscodeApi.window || typeof vscodeApi.window.createWebviewPanel !== 'function') {
    return null;
  }
  const existing = provider && typeof provider.getActivePanel === 'function'
    ? provider.getActivePanel()
    : null;
  if (existing && typeof existing.reveal === 'function') {
    existing.reveal();
    provider.refresh();
    return existing;
  }

  const viewCol =
    vscodeApi.ViewColumn && vscodeApi.ViewColumn.Beside !== undefined
      ? vscodeApi.ViewColumn.Beside
      : 2;
  const panel = vscodeApi.window.createWebviewPanel(
    'agyConnect.usagePanel',
    'Antigravity Usage Monitor',
    viewCol,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [],
    },
  );
  if (provider && typeof provider.setActivePanel === 'function') {
    provider.setActivePanel(panel);
  }
  return panel;
}

module.exports = {
  PERIOD_KEYS,
  escapeHtml,
  resolveNonce,
  formatTokensCompact,
  formatTokensFull,
  formatMoney,
  formatResetCountdown,
  formatRelativeTime,
  mergeRecentCalls,
  resolveWindowMetrics,
  renderUsageWebviewHtml,
  createUsageViewProvider,
  openUsagePanel,
};
