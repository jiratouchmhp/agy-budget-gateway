'use strict';

const crypto = require('node:crypto');
const {
  BRAND_NAME,
  BRAND_PRIMARY,
  BRAND_SECONDARY,
  PANEL_TITLE,
  renderClaudeIconSvg,
  renderGitHubCopilotLogoSvg,
  renderOpenAiIconSvg,
  renderPlatformLogoSvg,
} = require('./brand');
const {
  formatBlockReason,
  isRateLimitBlock,
} = require('./usageTracker');
const {
  escapeHtml,
  formatModelDisplay,
  formatToolCategoryLabel,
  renderDeviceOsIconSvg,
  renderModelIconBadge,
  renderSceneGraphic,
  renderToolIconSvg,
  renderUiIconSvg,
} = require('./modelVisuals');

const PERIOD_KEYS = Object.freeze(['today', 'month', 'rolling14d']);
const PERIOD_LABELS = Object.freeze({
  today: 'Today',
  month: 'Month',
  rolling14d: '14 days',
});
const PERIOD_EYEBROWS = Object.freeze({
  today: "Today's usage",
  month: 'This month',
  rolling14d: 'Last 14 days',
});

const TAB_KEYS = Object.freeze(['overview', 'activity', 'connection']);

const SHORT_MONTHS = Object.freeze([
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]);

const DONUT_RADIUS = 34;
const DONUT_CIRCUMFERENCE = 2 * Math.PI * DONUT_RADIUS;
const GAUGE_RADIUS = 15;
const GAUGE_CIRCUMFERENCE = 2 * Math.PI * GAUGE_RADIUS;

let DEFAULT_EXTENSION_VERSION = '2.0.0';
try {
  const pkg = require('../package.json');
  if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
    DEFAULT_EXTENSION_VERSION = pkg.version.trim();
  }
} catch {
  // Keep fallback when loaded outside standard package directory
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
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(n >= 100_000_000 ? 0 : n >= 10_000_000 ? 1 : 2)}M`;
  }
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

  if (compact && converted >= 1000) {
    const k = converted / 1000;
    const kStr = k >= 100 ? Math.round(k).toString() : k.toFixed(1).replace(/\.0$/, '');
    return `${symbol}${kStr}K`;
  }
  if (compact && converted >= 10 && Math.abs(converted - Math.round(converted)) < 0.005) {
    return `${symbol}${Math.round(converted)}`;
  }
  if (converted > 0 && converted < 0.01) {
    return `${symbol}${converted.toFixed(4)}`;
  }
  return `${symbol}${converted.toFixed(2)}`;
}

/**
 * Formats a future ISO reset timestamp as a full human countdown (`Resets in 13d 19h`).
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
 * Formats a compact reset countdown for radial budget tiles (`16h left`, `5d left`).
 * @param {string | null | undefined} resetAtIso
 * @param {number} [nowMs=Date.now()]
 * @returns {string}
 */
function formatResetShort(resetAtIso, nowMs = Date.now()) {
  if (!resetAtIso || typeof resetAtIso !== 'string') return '';
  const targetMs = Date.parse(resetAtIso);
  if (!Number.isFinite(targetMs)) return '';
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return 'Resets soon';
  const totalMin = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}d left`;
  if (hours > 0) return `${hours}h left`;
  return `${Math.max(1, mins)}m left`;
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
 * Formats an ISO date string (`2026-12-26`) as `Dec 26` without local timezone drift.
 * @param {string | null | undefined} isoDate
 * @returns {string}
 */
function formatShortMonthDay(isoDate) {
  if (typeof isoDate !== 'string') return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate.trim());
  if (!m) return isoDate.trim().slice(0, 10);
  const monthIdx = Number.parseInt(m[2], 10) - 1;
  const day = Number.parseInt(m[3], 10);
  if (monthIdx >= 0 && monthIdx < 12 && Number.isFinite(day)) {
    return `${SHORT_MONTHS[monthIdx]} ${day}`;
  }
  return `${m[2]}-${m[3]}`;
}

function formatSyncClockHm(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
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
 * Maps raw personal scope/label strings to crisp, human allowance titles.
 * @param {any} limit
 * @returns {string}
 */
function formatBudgetTileTitle(limit) {
  const scope = typeof limit.scope === 'string' ? limit.scope.trim().toLowerCase() : '';
  const rawLabel = typeof limit.label === 'string' ? limit.label.trim() : '';
  const lowerLabel = rawLabel.toLowerCase();

  if (scope === 'user_daily' || lowerLabel === 'daily personal' || lowerLabel === 'daily') {
    return 'Today';
  }
  if (scope === 'user_monthly' || lowerLabel === 'monthly personal' || lowerLabel === 'monthly') {
    return 'This month';
  }
  return rawLabel || scope || 'Allowance';
}

/**
 * Resolves an active non-dollar shared pool guardrail notice from `cloud.sharedPoolNotice`
 * (preferred) or falls back to `teamMonthly`/`buMonthly` status when actively constrained.
 * Returns `null` when shared pools are healthy so developers never see idle org/team pool UI.
 * Never reads or surfaces any Team/BU dollar amounts or percentages.
 *
 * @param {any} cloud
 * @returns {{ scope: 'team' | 'bu' | 'org', scopeName: string | null, state: 'downgraded' | 'blocked', downgradeModelName: string | null } | null}
 */
function resolveSharedPoolNotice(cloud) {
  if (!cloud || typeof cloud !== 'object') return null;

  const rawNotice =
    cloud.sharedPoolNotice && typeof cloud.sharedPoolNotice === 'object'
      ? cloud.sharedPoolNotice
      : null;
  if (rawNotice) {
    const state =
      typeof rawNotice.state === 'string' ? rawNotice.state.trim().toLowerCase() : '';
    if (state === 'downgraded' || state === 'blocked') {
      const rawScope =
        typeof rawNotice.scope === 'string' ? rawNotice.scope.trim().toLowerCase() : 'team';
      const scope = rawScope === 'bu' || rawScope === 'org' ? rawScope : 'team';
      const scopeName =
        typeof rawNotice.scopeName === 'string' && rawNotice.scopeName.trim()
          ? rawNotice.scopeName.trim()
          : null;
      const downgradeModelName =
        typeof rawNotice.downgradeModelName === 'string' && rawNotice.downgradeModelName.trim()
          ? rawNotice.downgradeModelName.trim()
          : null;
      return { scope, scopeName, state, downgradeModelName };
    }
  }

  // Backward-compatible fallback: check shared pool status ONLY (zero dollar figures)
  const limits = cloud.limits && typeof cloud.limits === 'object' ? cloud.limits : null;
  if (!limits) return null;
  const teamStatus =
    limits.teamMonthly && typeof limits.teamMonthly.status === 'string'
      ? limits.teamMonthly.status.trim().toLowerCase()
      : '';
  const buStatus =
    limits.buMonthly && typeof limits.buMonthly.status === 'string'
      ? limits.buMonthly.status.trim().toLowerCase()
      : '';

  if (teamStatus === 'blocked') {
    return { scope: 'team', scopeName: null, state: 'blocked', downgradeModelName: null };
  }
  if (buStatus === 'blocked') {
    return { scope: 'bu', scopeName: null, state: 'blocked', downgradeModelName: null };
  }
  if (teamStatus === 'downgraded') {
    return { scope: 'team', scopeName: null, state: 'downgraded', downgradeModelName: null };
  }
  if (buStatus === 'downgraded') {
    return { scope: 'bu', scopeName: null, state: 'downgraded', downgradeModelName: null };
  }
  return null;
}

/**
 * Formats a quiet, non-dollar status message for an active shared-pool guardrail.
 * @param {{ scope: 'team' | 'bu' | 'org', scopeName?: string | null, state: 'downgraded' | 'blocked', downgradeModelName?: string | null } | null} notice
 * @returns {string}
 */
function formatSharedPoolNoticeText(notice) {
  if (!notice) return '';
  const scopeLabel =
    notice.scope === 'bu'
      ? 'Business unit'
      : notice.scope === 'org'
        ? 'Organization'
        : 'Team';
  if (notice.state === 'blocked') {
    if (notice.scope === 'org') {
      return 'The company budget for this month is used up. Your admins have been told.';
    }
    return `${scopeLabel} shared budget reached its limit — ask your manager for a top-up.`;
  }
  if (notice.downgradeModelName) {
    return `${scopeLabel} shared budget is in Economy mode — frontier calls route to ${notice.downgradeModelName} until reset.`;
  }
  return `${scopeLabel} shared budget is in Economy mode — frontier models are using a lower-cost model.`;
}

const KNOWN_BUDGET_STOP_SCOPES = new Set([
  'user_daily',
  'user_monthly',
  'team_monthly',
  'bu_monthly',
  'org_monthly',
]);

function formatCompactUsd(amount) {
  const n = Math.max(0, toSafeNumber(amount, 0));
  return Math.abs(n - Math.round(n)) < 0.005 ? String(Math.round(n)) : n.toFixed(2);
}

function formatBudgetResetPhrase(resetAtIso, scope) {
  if (scope === 'user_daily') {
    return 'at midnight';
  }
  if (resetAtIso && typeof resetAtIso === 'string') {
    const label = formatShortMonthDay(resetAtIso);
    if (label) return `on ${label}`;
  }
  return 'next month';
}

/**
 * Resolves the active blocking budget scope (if any) from a usage snapshot, ignoring transient
 * rate limits and non-budget policy rejections and respecting fresher cloud sync vs live headers.
 * Never returns dollar amounts for shared team, business unit, or company pools.
 *
 * @param {any} snapshot
 * @returns {{
 *   scope: 'user_daily' | 'user_monthly' | 'team_monthly' | 'bu_monthly' | 'org_monthly',
 *   teamId: string | null,
 *   teamName: string | null,
 *   scopeName: string | null,
 *   spendUsd: number | null,
 *   limitUsd: number | null,
 *   resetAtIso: string | null
 * } | null}
 */
function resolveBudgetStopState(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const cloud = snapshot.cloud && typeof snapshot.cloud === 'object' ? snapshot.cloud : null;
  const local =
    snapshot.localSession && typeof snapshot.localSession === 'object'
      ? snapshot.localSession
      : null;
  const cloudDaily = cloud && cloud.limits ? cloud.limits.daily : null;
  const cloudMonthly = cloud && cloud.limits ? cloud.limits.monthly : null;
  const sharedPoolNotice = resolveSharedPoolNotice(cloud);

  const cloudSyncedMs = (() => {
    const a = snapshot.lastCloudSyncAt ? Date.parse(snapshot.lastCloudSyncAt) : NaN;
    if (Number.isFinite(a)) return a;
    const b = cloud && cloud.syncedAt ? Date.parse(cloud.syncedAt) : NaN;
    return Number.isFinite(b) ? b : null;
  })();
  const localCallMs =
    local && local.lastCallAt && Number.isFinite(Date.parse(local.lastCallAt))
      ? Date.parse(local.lastCallAt)
      : null;
  const localHeaderMs = (() => {
    const rawTs = local ? local.lastHeaderAt || local.lastCallAt : null;
    const parsed = rawTs ? Date.parse(rawTs) : NaN;
    return Number.isFinite(parsed) ? parsed : null;
  })();
  const cloudIsFresherThanHeaders = Boolean(
    cloud &&
      cloudSyncedMs !== null &&
      ((localHeaderMs !== null && cloudSyncedMs > localHeaderMs) ||
        (localHeaderMs === null && Boolean(snapshot.lastCloudSyncAt))),
  );

  const hdrDailySpend =
    !cloudIsFresherThanHeaders && local && typeof local.lastHeaderDailySpendUsd === 'number'
      ? local.lastHeaderDailySpendUsd
      : null;
  const hdrDailyLimit =
    !cloudIsFresherThanHeaders && local && typeof local.lastHeaderDailyLimitUsd === 'number'
      ? local.lastHeaderDailyLimitUsd
      : null;
  const hdrDailyPct =
    !cloudIsFresherThanHeaders && local && typeof local.lastHeaderDailyPct === 'number'
      ? local.lastHeaderDailyPct
      : null;
  const hasNewerDailyHeader = Boolean(
    !cloudIsFresherThanHeaders &&
      (hdrDailyLimit !== null ||
        hdrDailyPct !== null ||
        hdrDailySpend !== null ||
        Boolean(local && local.lastHeaderDailyUncapped)),
  );
  const dailyUncapped =
    !cloudIsFresherThanHeaders && local && local.lastHeaderDailyUncapped
      ? true
      : hdrDailyLimit !== null
        ? false
        : cloudDaily
          ? Boolean(cloudDaily.uncapped)
          : true;
  const dailySpendUsd =
    hdrDailySpend !== null
      ? hdrDailySpend
      : cloudDaily && typeof cloudDaily.spendUsd === 'number'
        ? cloudDaily.spendUsd
        : null;
  const dailyLimitUsd = dailyUncapped
    ? null
    : hdrDailyLimit !== null
      ? hdrDailyLimit
      : cloudDaily && typeof cloudDaily.limitUsd === 'number'
        ? cloudDaily.limitUsd
        : null;
  let dailyPct = null;
  if (!dailyUncapped) {
    if (hdrDailyPct !== null) {
      dailyPct = hdrDailyPct;
    } else if (dailyLimitUsd !== null && dailyLimitUsd > 0 && dailySpendUsd !== null) {
      dailyPct = (dailySpendUsd / dailyLimitUsd) * 100;
    } else if (dailyLimitUsd === 0) {
      dailyPct = 100;
    } else if (cloudDaily && typeof cloudDaily.utilizationPct === 'number') {
      dailyPct = cloudDaily.utilizationPct;
    }
  }
  const dailyBlocked = Boolean(
    (!dailyUncapped && dailyPct !== null && dailyPct >= 100) ||
      (!dailyUncapped && dailyLimitUsd === 0) ||
      (!dailyUncapped &&
        dailyLimitUsd !== null &&
        dailyLimitUsd > 0 &&
        dailySpendUsd !== null &&
        dailySpendUsd >= dailyLimitUsd) ||
      (!hasNewerDailyHeader &&
        cloudDaily &&
        !cloudDaily.uncapped &&
        (cloudDaily.status === 'blocked' || cloudDaily.limitUsd === 0)),
  );

  const hdrMonthlySpend =
    !cloudIsFresherThanHeaders && local && typeof local.lastHeaderSpendUsd === 'number'
      ? local.lastHeaderSpendUsd
      : null;
  const hdrMonthlyLimit =
    !cloudIsFresherThanHeaders && local && typeof local.lastHeaderLimitUsd === 'number'
      ? local.lastHeaderLimitUsd
      : null;
  const hdrMonthlyPct =
    !cloudIsFresherThanHeaders && local && typeof local.lastHeaderPct === 'number'
      ? local.lastHeaderPct
      : null;
  const hasNewerMonthlyHeader = Boolean(
    !cloudIsFresherThanHeaders &&
      (hdrMonthlyLimit !== null || hdrMonthlyPct !== null || hdrMonthlySpend !== null),
  );
  const monthlyUncapped =
    hdrMonthlyLimit !== null ? false : cloudMonthly ? Boolean(cloudMonthly.uncapped) : true;
  const monthlySpendUsd =
    hdrMonthlySpend !== null
      ? hdrMonthlySpend
      : cloudMonthly && typeof cloudMonthly.spendUsd === 'number'
        ? cloudMonthly.spendUsd
        : null;
  const monthlyLimitUsd = monthlyUncapped
    ? null
    : hdrMonthlyLimit !== null
      ? hdrMonthlyLimit
      : cloudMonthly && typeof cloudMonthly.limitUsd === 'number'
        ? cloudMonthly.limitUsd
        : null;
  let monthlyPct = null;
  if (!monthlyUncapped) {
    if (hdrMonthlyPct !== null) {
      monthlyPct = hdrMonthlyPct;
    } else if (monthlyLimitUsd !== null && monthlyLimitUsd > 0 && monthlySpendUsd !== null) {
      monthlyPct = (monthlySpendUsd / monthlyLimitUsd) * 100;
    } else if (monthlyLimitUsd === 0) {
      monthlyPct = 100;
    } else if (cloudMonthly && typeof cloudMonthly.utilizationPct === 'number') {
      monthlyPct = cloudMonthly.utilizationPct;
    }
  }
  const monthlyBlocked = Boolean(
    (!monthlyUncapped && monthlyPct !== null && monthlyPct >= 100) ||
      (!monthlyUncapped &&
        monthlyLimitUsd !== null &&
        monthlyLimitUsd > 0 &&
        monthlySpendUsd !== null &&
        monthlySpendUsd >= monthlyLimitUsd) ||
      (!hasNewerMonthlyHeader &&
        cloudMonthly &&
        !cloudMonthly.uncapped &&
        cloudMonthly.status === 'blocked'),
  );

  const cloudLimitingScope =
    cloud && typeof cloud.limitingScope === 'string'
      ? cloud.limitingScope.trim().toLowerCase()
      : '';
  const orgBlocked = Boolean(
    (sharedPoolNotice && sharedPoolNotice.scope === 'org' && sharedPoolNotice.state === 'blocked') ||
      (cloudLimitingScope === 'org_monthly' &&
        (!sharedPoolNotice || sharedPoolNotice.state === 'blocked')),
  );
  const teamBlocked = Boolean(
    (sharedPoolNotice && sharedPoolNotice.scope === 'team' && sharedPoolNotice.state === 'blocked') ||
      (cloud &&
        cloud.limits &&
        cloud.limits.teamMonthly &&
        cloud.limits.teamMonthly.status === 'blocked'),
  );
  const buBlocked = Boolean(
    (sharedPoolNotice && sharedPoolNotice.scope === 'bu' && sharedPoolNotice.state === 'blocked') ||
      (cloud &&
        cloud.limits &&
        cloud.limits.buMonthly &&
        cloud.limits.buMonthly.status === 'blocked'),
  );

  const localAction =
    local && typeof local.lastBudgetAction === 'string'
      ? local.lastBudgetAction.trim().toLowerCase()
      : '';
  const localIsRateLimit = Boolean(
    local &&
      isRateLimitBlock({
        errorCode: local.lastErrorCode,
        blockCategory: local.lastBlockCategory,
        budgetAction: localAction,
      }),
  );
  const localIsNonBudgetPolicy = Boolean(
    local &&
      !localIsRateLimit &&
      (localAction === 'policy_blocked' ||
        (local.lastBlockCategory && local.lastBlockCategory !== 'budget') ||
        (local.lastErrorCode &&
          formatBlockReason({
            errorCode: local.lastErrorCode,
            blockCategory: local.lastBlockCategory,
            triggeredScope: local.lastTriggeredScope,
            budgetAction: localAction,
          }).category !== 'budget')),
  );
  const cloudConfirmsNotBlocked = Boolean(
    cloud &&
      !dailyBlocked &&
      !monthlyBlocked &&
      !orgBlocked &&
      !teamBlocked &&
      !buBlocked &&
      cloudSyncedMs !== null &&
      (localCallMs === null ? Boolean(snapshot.lastCloudSyncAt) : cloudSyncedMs > localCallMs),
  );
  const localBudgetBlocked = Boolean(
    localAction === 'blocked' &&
      !localIsRateLimit &&
      !localIsNonBudgetPolicy &&
      !cloudConfirmsNotBlocked,
  );

  if (!dailyBlocked && !monthlyBlocked && !orgBlocked && !teamBlocked && !buBlocked && !localBudgetBlocked) {
    return null;
  }

  const localScope =
    localBudgetBlocked && local && typeof local.lastTriggeredScope === 'string'
      ? local.lastTriggeredScope.trim().toLowerCase()
      : '';
  const isScopeBlocked = (s) =>
    (s === 'org_monthly' && orgBlocked) ||
    (s === 'user_daily' && dailyBlocked) ||
    (s === 'user_monthly' && monthlyBlocked) ||
    (s === 'team_monthly' && teamBlocked) ||
    (s === 'bu_monthly' && buBlocked);

  let scope = 'user_daily';
  if (orgBlocked || localScope === 'org_monthly') {
    scope = 'org_monthly';
  } else if (localScope && KNOWN_BUDGET_STOP_SCOPES.has(localScope)) {
    scope = localScope;
  } else if (cloudLimitingScope && isScopeBlocked(cloudLimitingScope)) {
    scope = cloudLimitingScope;
  } else if (dailyBlocked) {
    scope = 'user_daily';
  } else if (monthlyBlocked) {
    scope = 'user_monthly';
  } else if (teamBlocked) {
    scope = 'team_monthly';
  } else if (buBlocked) {
    scope = 'bu_monthly';
  }

  const teamId =
    scope === 'team_monthly'
      ? (localBudgetBlocked && local && local.lastTriggeredTeamId) ||
        (cloud && cloud.limitingTeamId) ||
        null
      : null;
  const teamName =
    scope === 'team_monthly'
      ? (localBudgetBlocked && local && local.lastTriggeredTeamName) ||
        (cloud && cloud.limitingTeamName) ||
        (sharedPoolNotice && sharedPoolNotice.scope === 'team' ? sharedPoolNotice.scopeName : null) ||
        null
      : null;
  const scopeName =
    scope === 'team_monthly'
      ? teamName
      : scope === 'bu_monthly'
        ? (sharedPoolNotice && sharedPoolNotice.scope === 'bu' ? sharedPoolNotice.scopeName : null) ||
          (cloud && cloud.user && cloud.user.buName ? cloud.user.buName : null)
        : null;

  let spendUsd = null;
  let limitUsd = null;
  let resetAtIso = null;
  if (scope === 'user_daily') {
    spendUsd = dailySpendUsd;
    limitUsd = dailyLimitUsd;
    resetAtIso = cloudDaily && cloudDaily.resetAtIso ? cloudDaily.resetAtIso : null;
  } else if (scope === 'user_monthly') {
    spendUsd = monthlySpendUsd;
    limitUsd = monthlyLimitUsd;
    resetAtIso = cloudMonthly && cloudMonthly.resetAtIso ? cloudMonthly.resetAtIso : null;
  } else if (scope === 'team_monthly') {
    resetAtIso =
      (cloud && cloud.limits && cloud.limits.teamMonthly && cloud.limits.teamMonthly.resetAtIso) ||
      (cloudMonthly && cloudMonthly.resetAtIso) ||
      null;
  } else if (scope === 'bu_monthly') {
    resetAtIso =
      (cloud && cloud.limits && cloud.limits.buMonthly && cloud.limits.buMonthly.resetAtIso) ||
      (cloudMonthly && cloudMonthly.resetAtIso) ||
      null;
  } else if (scope === 'org_monthly') {
    resetAtIso = (cloudMonthly && cloudMonthly.resetAtIso) || null;
  }

  return {
    scope,
    teamId,
    teamName,
    scopeName,
    spendUsd,
    limitUsd,
    resetAtIso,
  };
}

/**
 * Renders the sleek compact inline status pill when a shared guardrail is actively constraining.
 * Returns empty string when healthy.
 * @param {ReturnType<typeof resolveSharedPoolNotice>} notice
 * @returns {string}
 */
function renderSharedPoolNotice(notice) {
  if (!notice) return '';
  const copy = formatSharedPoolNoticeText(notice);
  if (!copy) return '';
  const isBlocked = notice.state === 'blocked';
  const toneCls = isBlocked ? 'pool-notice-blocked' : 'pool-notice-downgraded';
  const dotCls = isBlocked ? 'dot-err' : 'dot-warn';
  return `
    <div class="pool-notice ${toneCls}" role="status" data-shared-pool-notice="${escapeHtml(notice.state)}" data-shared-pool-scope="${escapeHtml(notice.scope)}">
      <span class="dot ${dotCls}" aria-hidden="true"></span>
      <span class="pool-notice-text">${escapeHtml(copy)}</span>
    </div>
  `;
}

/**
 * Formats a version string cleanly with a single leading `v`.
 * @param {string | null | undefined} ver
 * @returns {string}
 */
function formatVersionTag(ver) {
  const cleaned = typeof ver === 'string' ? ver.trim().replace(/^[vV]/, '') : '';
  return cleaned ? `v${cleaned}` : `v${DEFAULT_EXTENSION_VERSION}`;
}

/**
 * Formats a plain, one-sentence explanation for a sign-in renewal or device revocation failure.
 * @param {{ clockSkewSec?: number | null, authError?: any }} [input={}]
 * @returns {string}
 */
function formatRenewalFailureMessage({ clockSkewSec = null, authError = null } = {}) {
  const err = authError && typeof authError === 'object' ? authError : null;
  const code = err && typeof err.code === 'string' ? err.code.trim().toUpperCase() : '';
  const reason =
    err && typeof err.revokeReason === 'string' ? err.revokeReason.trim().toLowerCase() : '';

  if (code === 'DEVICE_REVOKED') {
    if (reason === 'max_devices_exceeded') {
      const max =
        typeof err.maxDevicesPerUser === 'number' &&
        Number.isFinite(err.maxDevicesPerUser) &&
        err.maxDevicesPerUser > 0
          ? Math.floor(err.maxDevicesPerUser)
          : 2;
      return `You signed in on another computer. Your company allows ${max}, so this one was signed out.`;
    }
    if (reason === 'inactivity_expired') {
      const days =
        typeof err.refreshTokenTtlDays === 'number' &&
        Number.isFinite(err.refreshTokenTtlDays) &&
        err.refreshTokenTtlDays > 0
          ? Math.floor(err.refreshTokenTtlDays)
          : 14;
      return `Signed out after ${days} days without use. Sign in again to reconnect.`;
    }
  }

  if (typeof clockSkewSec === 'number' && Number.isFinite(clockSkewSec) && Math.abs(clockSkewSec) > 120) {
    const mins = Math.max(1, Math.round(Math.abs(clockSkewSec) / 60));
    const aheadOrBehind = clockSkewSec > 0 ? 'ahead' : 'behind';
    return `Your computer's clock is ${mins} minutes ${aheadOrBehind}. Sync your clock and try again.`;
  }

  if (code === 'INVALID_REFRESH_TOKEN') {
    return 'Your saved sign-in is no longer valid. Sign in again to reconnect.';
  }

  return 'Cannot renew your sign-in right now. Check your network and try again.';
}

/**
 * Reusable single top status card for auth, renewal, service, update, routing, and future budget stops.
 * Strict nonce-only CSP: zero inline `style=` or `on*=` attributes.
 *
 * @param {{
 *   kind?: string,
 *   tone?: 'error' | 'warn' | 'info' | 'ok',
 *   title: string,
 *   message?: string,
 *   actionsHtml?: string,
 *   extraHtml?: string,
 *   testId?: string,
 *   role?: string,
 *   ariaLabel?: string,
 *   spinner?: boolean,
 *   dataAttrs?: Record<string, string | null | undefined>
 * } | null} card
 * @returns {string}
 */
function renderTopStatusCard(card) {
  if (!card || typeof card !== 'object' || !card.title) return '';
  const tone = card.tone || 'error';
  const bannerCls =
    tone === 'warn'
      ? 'status-card banner banner-warn anim-rise d-0'
      : tone === 'info'
        ? 'status-card banner banner-info anim-rise d-0'
        : tone === 'ok'
          ? 'status-card banner banner-ok anim-rise d-0'
          : 'status-card banner anim-rise d-0';
  const dotCls =
    tone === 'warn'
      ? 'dot-warn'
      : tone === 'info'
        ? 'dot-accent'
        : tone === 'ok'
          ? 'dot-ok'
          : 'dot-err';
  const indicator = card.spinner
    ? '<span class="spinner-dot" aria-hidden="true"></span>'
    : `<span class="dot ${dotCls}" aria-hidden="true"></span>`;
  const testId = card.testId || 'top-status-card';
  const kind = card.kind || tone;
  const role = card.role || (tone === 'error' ? 'alert' : 'status');
  const ariaAttr = card.ariaLabel ? ` aria-label="${escapeHtml(card.ariaLabel)}"` : '';
  const extraData = card.dataAttrs
    ? Object.entries(card.dataAttrs)
        .filter(([, v]) => v !== null && v !== undefined && v !== '')
        .map(([k, v]) => ` data-${k}="${escapeHtml(String(v))}"`)
        .join('')
    : '';
  const messageHtml = card.message
    ? `<div class="muted">${escapeHtml(card.message)}</div>`
    : '';
  const bodyExtra = card.extraHtml || '';
  const actions = card.actionsHtml ? `<div class="banner-actions">${card.actionsHtml}</div>` : '';
  return `
      <div class="${bannerCls}" data-testid="${escapeHtml(testId)}" data-status-card="${escapeHtml(kind)}"${extraData} role="${escapeHtml(role)}"${ariaAttr}>
        <div class="banner-head">
          ${indicator}
          <span>${escapeHtml(card.title)}</span>
        </div>
        ${messageHtml}
        ${bodyExtra}
        ${actions}
      </div>
    `;
}

/**
 * Renders the top compact VSIX auto-update banner (`data-testid="vsix-update-banner"`)
 * when an update is available, currently installing, ready for reload, or blocked by server version.
 * Strict nonce-only CSP: zero inline `style=` or `on*=` attributes.
 *
 * @param {any} updateState
 * @returns {string}
 */
function renderUpdateBanner(updateState) {
  if (!updateState || typeof updateState !== 'object') {
    return '';
  }
  const status = typeof updateState.status === 'string' ? updateState.status.trim() : 'idle';
  if (status === 'server_behind_min_version' || updateState.serverBehindMinVersion) {
    const minVer = String(updateState.minClientVersion || '').replace(/^[vV]/, '');
    const availVer = String(
      updateState.remoteVersion || updateState.currentVersion || DEFAULT_EXTENSION_VERSION,
    ).replace(/^[vV]/, '');
    const msg = minVer
      ? `Your company asks for v${minVer}, but its server only has v${availVer}. Tell your admin.`
      : `Your server only has v${availVer} right now. Tell your admin.`;
    return renderTopStatusCard({
      kind: 'update',
      tone: 'warn',
      title: 'Update blocked by server version',
      message: msg,
      testId: 'vsix-update-banner',
      role: 'alert',
      dataAttrs: { 'update-status': 'server_behind_min_version' },
    });
  }
  if (status === 'available') {
    const mandatory = Boolean(updateState.mandatory);
    const verTag = updateState.remoteVersion ? formatVersionTag(updateState.remoteVersion) : 'new release';
    const headline = mandatory
      ? `Mandatory update · ${verTag}`
      : `Update available · ${verTag}`;
    return renderTopStatusCard({
      kind: 'update',
      tone: mandatory ? 'warn' : 'info',
      title: headline,
      testId: 'vsix-update-banner',
      role: mandatory ? 'alert' : 'status',
      dataAttrs: {
        'update-status': 'available',
        ...(mandatory ? { 'update-mandatory': 'true' } : {}),
      },
      actionsHtml:
        '<button type="button" class="btn btn-primary" data-action="installUpdate">Install update</button>',
    });
  }

  if (status === 'installing') {
    return renderTopStatusCard({
      kind: 'update',
      tone: 'info',
      title: 'Verifying SHA-256 & installing update…',
      testId: 'vsix-update-banner',
      spinner: true,
      dataAttrs: { 'update-status': 'installing' },
    });
  }

  if (status === 'installed_reload_required') {
    const verTag = formatVersionTag(updateState.installedVersion || updateState.remoteVersion);
    return renderTopStatusCard({
      kind: 'update',
      tone: 'ok',
      title: `${BRAND_NAME} ${verTag} ready`,
      message: 'Update ready, reload to use it. Reloading stops any running agent.',
      testId: 'vsix-update-banner',
      dataAttrs: { 'update-status': 'installed_reload_required' },
      actionsHtml:
        '<button type="button" class="btn btn-primary" data-action="reloadWindow">Reload Window</button>',
    });
  }

  return '';
}

/**
 * Renders the Extension updates card (Connection tab) or compact footer (Disconnected view).
 * Strict nonce-only CSP: zero inline `style=` or `on*=` attributes.
 *
 * @param {any} updateState
 * @param {{ compact?: boolean }} [opts={}]
 * @returns {string}
 */
function renderExtensionUpdatesCard(updateState, { compact = false } = {}) {
  const st = updateState && typeof updateState === 'object' ? updateState : {};
  const status = typeof st.status === 'string' ? st.status.trim() : 'idle';
  const currentVerTag = formatVersionTag(st.currentVersion || DEFAULT_EXTENSION_VERSION);
  const isPinned = Boolean(st.hostPinned || st.requirePinnedHost);
  const rawMode = typeof st.autoUpdateMode === 'string' ? st.autoUpdateMode.trim().toLowerCase() : 'notify';
  const autoUpdateMode = ['auto', 'notify', 'off'].includes(rawMode) ? rawMode : 'notify';
  const pinLabel = isPinned ? 'Host-pinned ✓' : 'Unpinned';
  const summaryLine = `${currentVerTag} · ${pinLabel} · Auto-update (${autoUpdateMode})`;

  let statusPillText = 'Up to date';
  let statusPillCls = 'pill';
  if (status === 'checking') {
    statusPillText = 'Checking…';
    statusPillCls = 'pill pill-accent';
  } else if (status === 'installing') {
    statusPillText = 'Installing…';
    statusPillCls = 'pill pill-accent';
  } else if (status === 'installed_reload_required') {
    statusPillText = 'Reload required';
    statusPillCls = 'pill pill-saved';
  } else if (status === 'server_behind_min_version' || st.serverBehindMinVersion) {
    statusPillText = 'Update blocked';
    statusPillCls = 'pill pill-warn';
  } else if (status === 'available') {
    statusPillText = st.mandatory ? 'Mandatory update' : 'Update available';
    statusPillCls = st.mandatory ? 'pill pill-warn' : 'pill pill-accent';
  } else if (status === 'error') {
    statusPillText = 'Check failed';
    statusPillCls = 'pill pill-warn';
  }

  const serverBehindText =
    (status === 'server_behind_min_version' || st.serverBehindMinVersion) && st.minClientVersion
      ? `Your company asks for ${formatVersionTag(st.minClientVersion)}, but its server only has ${formatVersionTag(st.remoteVersion || st.currentVersion || DEFAULT_EXTENSION_VERSION)}. Tell your admin.`
      : '';
  const errorLine =
    status === 'error' && typeof st.error === 'string' && st.error.trim()
      ? `<div class="update-error muted">${escapeHtml(st.error.trim())}</div>`
      : serverBehindText
        ? `<div class="update-error muted">${escapeHtml(serverBehindText)}</div>`
        : '';

  const extraActionBtn =
    status === 'available'
      ? '<button type="button" class="btn btn-primary" data-action="installUpdate">Install update</button>'
      : status === 'installed_reload_required'
        ? '<button type="button" class="btn btn-primary" data-action="reloadWindow">Reload Window</button>'
        : '';

  const cardCls = compact ? 'card update-footer-card' : 'card';
  const testId = compact ? 'extension-updates-footer' : 'extension-updates-card';

  return `
    <section class="${cardCls}" aria-label="Extension updates" data-testid="${testId}">
      <div class="section-head">
        <span>Extension updates</span>
        <span class="${statusPillCls}">${escapeHtml(statusPillText)}</span>
      </div>
      <div class="update-meta-line mono">${escapeHtml(summaryLine)}</div>
      ${errorLine}
      <div class="update-actions">
        ${extraActionBtn}
        <button type="button" class="btn" data-action="checkForUpdates">Check for updates</button>
      </div>
    </section>
  `;
}

/**
 * Builds a lookup map of modelId -> { displayName, provider } from cached allowedModels,
 * cloud.topModels, and cloud.recentRequests so every model renders cleanly with
 * authoritative names and official provider marks even during local-only sessions.
 *
 * @param {any} snapshot
 * @param {Array<any> | null | undefined} [allowedModels]
 * @returns {Map<string, { displayName?: string, provider?: string }>}
 */
function buildModelCatalogMap(snapshot, allowedModels) {
  const map = new Map();

  const register = (modelId, displayName, provider) => {
    if (typeof modelId !== 'string' || !modelId.trim()) return;
    const key = modelId.trim();
    const existing = map.get(key) || {};
    const nextDisplay =
      typeof displayName === 'string' && displayName.trim()
        ? displayName.trim()
        : existing.displayName;
    const nextProvider =
      typeof provider === 'string' && provider.trim() ? provider.trim() : existing.provider;
    if (nextDisplay || nextProvider) {
      map.set(key, {
        ...(nextDisplay ? { displayName: nextDisplay } : {}),
        ...(nextProvider ? { provider: nextProvider } : {}),
      });
    }
  };

  if (Array.isArray(allowedModels)) {
    for (const m of allowedModels) {
      if (m && typeof m === 'object') {
        register(m.modelId || m.id, m.displayName || m.name, m.provider);
      }
    }
  }

  const cloud = snapshot && snapshot.cloud ? snapshot.cloud : null;
  if (cloud && Array.isArray(cloud.topModels)) {
    for (const m of cloud.topModels) {
      if (m && typeof m === 'object') {
        register(m.modelId, m.displayName, m.provider);
      }
    }
  }
  if (cloud && Array.isArray(cloud.recentRequests)) {
    for (const r of cloud.recentRequests) {
      if (r && typeof r === 'object') {
        register(r.servedModel, r.servedDisplayName, r.provider);
        register(r.requestedModel, r.requestedDisplayName, null);
      }
    }
  }

  return map;
}

/** Shows on the Connection tab whether Copilot Chat and the Copilot CLI have the Gateway's models. */
function renderCopilotCard(copilot) {
  if (!copilot) return '';
  const { state, hasChat, cli, minVersion, modelCount } = copilot;
  const chat = {
    ready: ['dot-live', 'Your models are ready in Copilot Chat'],
    empty: ['dot-muted', 'No models for Copilot yet'],
    off: ['dot-muted', 'Your admin has turned off Copilot'],
    unreachable: ['dot-warn', 'Could not load your models for Copilot'],
    old_vscode: ['dot-warn', `Update VS Code to ${minVersion} or newer to use Copilot Chat`],
    remote: ['dot-warn', 'Copilot cannot show your models in SSH, WSL or container windows yet'],
  };
  const terminal = {
    ready: ['dot-live', 'Your models are ready in the Copilot CLI'],
    unreadable: ['dot-warn', 'The Copilot CLI has no models yet, because its providers.json has a mistake in it'],
    name_taken: ['dot-warn', 'The Copilot CLI already has another provider called company-gateway'],
    unwritable: ['dot-warn', 'The Copilot CLI has no models yet, because providers.json could not be updated'],
  };
  const chatView = hasChat ? chat[state] : null;
  const cliView = ['off', 'signed_out', 'remote', 'connecting'].includes(state) ? null : terminal[cli];
  if (!chatView && !cliView) return '';

  const row = ([dot, text]) => `
            <div class="routing-status-row">
              <span class="dot ${dot}"></span>
              <span class="routing-status-text">${escapeHtml(text)}</span>
            </div>`;
  const button = (action, label) => `
            <button type="button" class="btn" data-action="${action}">${label}</button>`;
  const isChatReady = Boolean(chatView) && state === 'ready';
  const isCliReady = Boolean(cliView) && cli === 'ready';
  const pillCount = isChatReady
    ? modelCount
    : typeof copilot.cliModelCount === 'number'
      ? copilot.cliModelCount
      : modelCount;
  const count = `${pillCount} model${pillCount === 1 ? '' : 's'}`;
  const showCount = (isChatReady || isCliReady) && pillCount > 0;
  return `
          <section class="card" aria-label="GitHub Copilot">
            <div class="section-head">
              <span class="section-head-title">${renderGitHubCopilotLogoSvg(14)}<span>GitHub Copilot</span></span>
              ${showCount ? `<span class="pill mono">${escapeHtml(count)}</span>` : ''}
            </div>
            ${chatView ? row(chatView) : ''}
            ${isChatReady ? button('openCopilotChat', 'Open Copilot Chat') : ''}
            ${cliView ? row(cliView) : ''}
            ${cliView && cli === 'ready' ? button('startCopilotCli', 'Start Copilot CLI') : ''}
            ${isChatReady ? '<div class="routing-note">Models missing in the chat? A GitHub admin may need to allow your own models.</div>' : ''}
          </section>
`;
}

/** Shows on the Connection tab whether Claude Code is configured to use the gateway. */
function renderClaudeCodeCard(claudeCode) {
  if (!claudeCode || typeof claudeCode !== 'object') return '';
  const status = typeof claudeCode.status === 'string' ? claudeCode.status : 'disabled';
  const enabled = Boolean(claudeCode.enabled);
  const isSkipped =
    status === 'skipped_conflict' || status === 'skipped_invalid' || status === 'unwritable';
  const isReady = status === 'ready';
  if (!enabled && !isReady && !isSkipped) return '';

  const dotClass = isReady ? 'dot-live' : isSkipped ? 'dot-warn' : 'dot-muted';
  const statusLabel = isReady ? 'Ready' : isSkipped ? 'Config skipped' : 'Turned off';
  const summaryText = isReady
    ? 'Your company models are ready in Claude Code'
    : isSkipped
      ? 'Claude Code settings were left unchanged'
      : 'Your admin has turned off Claude Code';
  const defaultModel =
    typeof claudeCode.defaultModelId === 'string' && claudeCode.defaultModelId.trim()
      ? claudeCode.defaultModelId.trim()
      : '';
  const settingsPathLabel =
    typeof claudeCode.path === 'string' && claudeCode.path.trim()
      ? claudeCode.path.trim()
      : '~/.claude/settings.json';
  const hint =
    status === 'skipped_conflict'
      ? 'Check ~/.claude/settings.json for an existing ANTHROPIC_BASE_URL or apiKeyHelper.'
      : status === 'skipped_invalid'
        ? 'Check ~/.claude/settings.json because it does not contain valid JSON.'
        : status === 'unwritable'
          ? 'Could not update ~/.claude/settings.json. Check file permissions and try again.'
          : '';
  return `
          <section class="card" aria-label="Claude Code">
            <div class="section-head">
              <span class="section-head-title">${renderClaudeIconSvg(16)}<span>Claude Code</span></span>
              <span class="pill">${escapeHtml(statusLabel)}</span>
            </div>
            <div class="routing-status-row">
              <span class="dot ${dotClass}"></span>
              <span class="routing-status-text">${escapeHtml(summaryText)}</span>
            </div>
            ${defaultModel && isReady ? `<div class="routing-note">Default model: <span class="mono">${escapeHtml(defaultModel)}</span></div>` : ''}
            ${hint ? `<div class="routing-note" title="${escapeHtml(settingsPathLabel)}">${escapeHtml(hint)}</div>` : ''}
            ${isReady ? '<button type="button" class="btn" data-action="open-claude-code">Open Claude Code</button>' : ''}
          </section>
`;
}

/** Shows on the Connection tab whether Codex is configured to use the gateway. */
function renderCodexCard(codex) {
  if (!codex || typeof codex !== 'object') return '';
  const status = typeof codex.status === 'string' ? codex.status : 'disabled';
  const enabled = Boolean(codex.enabled);
  const isSkipped =
    status === 'skipped_conflict' || status === 'skipped_invalid' || status === 'unwritable';
  const isReady = status === 'ready';
  if (!enabled && !isReady && !isSkipped) return '';

  const dotClass = isReady ? 'dot-live' : isSkipped ? 'dot-warn' : 'dot-muted';
  const statusLabel = isReady ? 'Ready' : isSkipped ? 'Config skipped' : 'Turned off';
  const summaryText = isReady
    ? 'Your company models are ready in Codex'
    : isSkipped
      ? 'Codex settings were left unchanged'
      : 'Your admin has turned off Codex';
  const defaultModel =
    typeof codex.defaultModelId === 'string' && codex.defaultModelId.trim()
      ? codex.defaultModelId.trim()
      : '';
  const configPathLabel =
    typeof codex.path === 'string' && codex.path.trim()
      ? codex.path.trim()
      : '~/.codex/config.toml';
  const hint =
    status === 'skipped_conflict'
      ? 'Check ~/.codex/config.toml for an unmanaged [model_providers.company_gateway] entry or incomplete gateway markers.'
      : status === 'skipped_invalid'
        ? 'Check ~/.codex/config.toml because it could not be read as valid UTF-8 text.'
        : status === 'unwritable'
          ? 'Could not update ~/.codex/config.toml. Check file permissions and try again.'
          : '';
  return `
          <section class="card" aria-label="Codex">
            <div class="section-head">
              <span class="section-head-title">${renderOpenAiIconSvg(16)}<span>Codex</span></span>
              <span class="pill">${escapeHtml(statusLabel)}</span>
            </div>
            <div class="routing-status-row">
              <span class="dot ${dotClass}"></span>
              <span class="routing-status-text">${escapeHtml(summaryText)}</span>
            </div>
            ${defaultModel && isReady ? `<div class="routing-note">Default model: <span class="mono">${escapeHtml(defaultModel)}</span></div>` : ''}
            ${hint ? `<div class="routing-note" title="${escapeHtml(configPathLabel)}">${escapeHtml(hint)}</div>` : ''}
            ${isReady ? '<button type="button" class="btn" data-action="open-codex">Open Codex</button>' : ''}
          </section>
`;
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

  const seenByReqId = new Map();
  const seenByTraceId = new Map();
  const merged = [];

  const backfillCallFields = (existing, raw) => {
    if (!existing || !raw || typeof raw !== 'object') return;
    if (!existing.errorCode && typeof raw.errorCode === 'string' && raw.errorCode.trim()) {
      existing.errorCode = raw.errorCode.trim();
    }
    if (!existing.triggeredScope && typeof raw.triggeredScope === 'string' && raw.triggeredScope.trim()) {
      existing.triggeredScope = raw.triggeredScope.trim();
    }
    if (!existing.blockCategory && typeof raw.blockCategory === 'string' && raw.blockCategory.trim()) {
      existing.blockCategory = raw.blockCategory.trim().toLowerCase();
    }
    if (!existing.blockReasonLabel && typeof raw.blockReasonLabel === 'string' && raw.blockReasonLabel.trim()) {
      existing.blockReasonLabel = raw.blockReasonLabel.trim();
    }
    if (
      existing.retryAfterSec === null &&
      typeof raw.retryAfterSec === 'number' &&
      Number.isFinite(raw.retryAfterSec) &&
      raw.retryAfterSec > 0
    ) {
      existing.retryAfterSec = Math.ceil(raw.retryAfterSec);
    }
  };

  const addCall = (raw, source) => {
    if (!raw || typeof raw !== 'object') return;
    const reqId = typeof raw.requestId === 'string' && raw.requestId.trim() ? raw.requestId.trim() : '';
    const traceId = typeof raw.traceId === 'string' && raw.traceId.trim() ? raw.traceId.trim() : '';
    if (reqId && seenByReqId.has(reqId)) {
      backfillCallFields(seenByReqId.get(reqId), raw);
      return;
    }
    if (traceId && seenByTraceId.has(traceId)) {
      backfillCallFields(seenByTraceId.get(traceId), raw);
      return;
    }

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

    const entry = {
      requestId: reqId || `${source}-${merged.length}`,
      timestamp: String(raw.timestamp || ''),
      tsMs: Number.isFinite(Date.parse(raw.timestamp)) ? Date.parse(raw.timestamp) : 0,
      requestedModel: String(raw.requestedModel || raw.servedModel || 'unknown'),
      servedModel: String(raw.servedModel || raw.requestedModel || 'unknown'),
      servedDisplayName:
        typeof raw.servedDisplayName === 'string' && raw.servedDisplayName.trim()
          ? raw.servedDisplayName.trim()
          : null,
      requestedDisplayName:
        typeof raw.requestedDisplayName === 'string' && raw.requestedDisplayName.trim()
          ? raw.requestedDisplayName.trim()
          : null,
      provider:
        typeof raw.provider === 'string' && raw.provider.trim() ? raw.provider.trim() : null,
      budgetAction: String(raw.budgetAction || 'allowed').toLowerCase(),
      errorCode:
        typeof raw.errorCode === 'string' && raw.errorCode.trim() ? raw.errorCode.trim() : null,
      triggeredScope:
        typeof raw.triggeredScope === 'string' && raw.triggeredScope.trim()
          ? raw.triggeredScope.trim()
          : null,
      blockCategory:
        typeof raw.blockCategory === 'string' && raw.blockCategory.trim()
          ? raw.blockCategory.trim().toLowerCase()
          : null,
      blockReasonLabel:
        typeof raw.blockReasonLabel === 'string' && raw.blockReasonLabel.trim()
          ? raw.blockReasonLabel.trim()
          : null,
      retryAfterSec:
        typeof raw.retryAfterSec === 'number' &&
        Number.isFinite(raw.retryAfterSec) &&
        raw.retryAfterSec > 0
          ? Math.ceil(raw.retryAfterSec)
          : null,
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
      isCopilot: /^copilot/i.test(String(raw.clientSurface || '')),
      source,
    };

    if (reqId) seenByReqId.set(reqId, entry);
    if (traceId) seenByTraceId.set(traceId, entry);
    merged.push(entry);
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

/**
 * Renders the 86x86 animated SVG Token-Mix Donut Ring with zero inline styles.
 */
function renderTokenDonutSvg(metrics, addDonutSegmentClass) {
  const segments = [
    { key: 'cached', label: 'Cached', value: metrics.cachedInputTokens, colorClass: 'dn-cached' },
    { key: 'input', label: 'Input', value: metrics.inputTokens, colorClass: 'dn-input' },
    { key: 'output', label: 'Output', value: metrics.outputTokens, colorClass: 'dn-output' },
    { key: 'thinking', label: 'Thinking', value: metrics.thinkingTokens, colorClass: 'dn-thinking' },
  ].filter((s) => s.value > 0);

  const totalParts = segments.reduce((sum, s) => sum + s.value, 0);
  const gapPx = segments.length > 1 ? 1.8 : 0;

  let cursorLen = 0;
  const arcsHtml =
    totalParts > 0
      ? segments
          .map((seg, idx) => {
            const rawLen = (seg.value / totalParts) * DONUT_CIRCUMFERENCE;
            const visibleLen = Math.max(2, rawLen - gapPx);
            const startDeg = (cursorLen / DONUT_CIRCUMFERENCE) * 360 - 90;
            cursorLen += rawLen;
            const cls = addDonutSegmentClass(visibleLen, DONUT_CIRCUMFERENCE, idx * 65);
            const pct = Math.round((seg.value / totalParts) * 100);
            return `<circle class="donut-arc ${seg.colorClass} ${cls}" cx="43" cy="43" r="${DONUT_RADIUS}" fill="none" stroke-width="9" stroke-linecap="butt" transform="rotate(${startDeg.toFixed(2)} 43 43)"><title>${escapeHtml(seg.label)}: ${escapeHtml(formatTokensCompact(seg.value))} (${pct}%)</title></circle>`;
          })
          .join('')
      : '';

  const showCacheCenter = metrics.cacheHitRatePct > 0;
  const centerValue = showCacheCenter
    ? `${Math.round(metrics.cacheHitRatePct)}%`
    : formatTokensCompact(metrics.totalTokens);
  const centerSub = showCacheCenter ? 'cached' : 'tokens';

  return `
    <div class="hero-donut-wrap" aria-label="Token distribution">
      <svg class="donut-svg" width="86" height="86" viewBox="0 0 86 86" role="img" aria-label="${escapeHtml(showCacheCenter ? `${Math.round(metrics.cacheHitRatePct)}% cached tokens` : `${formatTokensCompact(metrics.totalTokens)} total tokens`)}">
        <circle class="donut-track" cx="43" cy="43" r="${DONUT_RADIUS}" fill="none" stroke-width="9" />
        ${arcsHtml}
      </svg>
      <div class="donut-center">
        <span class="donut-val mono">${escapeHtml(centerValue)}</span>
        <span class="donut-sub">${escapeHtml(centerSub)}</span>
      </div>
    </div>
  `;
}

/**
 * Renders one tile inside the 2x2 Visual Budget Radial Gauge Grid.
 */
function renderBudgetGaugeTile(limit, currency, nowMs, addGaugeRingClass, index) {
  if (!limit || typeof limit !== 'object') return '';
  const title = formatBudgetTileTitle(limit);
  const spendUsd = toSafeNumber(limit.spendUsd, 0);
  const uncapped = Boolean(
    limit.uncapped || limit.limitUsd === null || limit.limitUsd === undefined,
  );
  const limitUsd = uncapped ? null : toSafeNumber(limit.limitUsd, 0);
  const rawPct = uncapped ? 0 : Math.max(0, toSafeNumber(limit.utilizationPct, 0));
  const remPct = uncapped
    ? 100
    : Math.max(0, Math.min(100, toSafeNumber(limit.remainingPct, Math.max(0, 100 - rawPct))));
  const isExhausted = Boolean(
    !uncapped &&
      limitUsd !== null &&
      ((limitUsd > 0 && spendUsd >= limitUsd) || limitUsd === 0),
  );
  const resetFull = formatResetCountdown(limit.resetAtIso, nowMs);
  const resetShort = formatResetShort(limit.resetAtIso, nowMs);
  const topupUsd = toSafeNumber(limit.activeTopupUsd, 0);

  let tone = 'ok';
  if (!uncapped) {
    if (isExhausted || rawPct >= 90 || limit.status === 'blocked' || limit.status === 'downgraded') {
      tone = 'danger';
    } else if (rawPct >= 70 || limit.status === 'warning') {
      tone = 'warn';
    }
  }

  const centerText = uncapped ? '∞' : isExhausted ? '100%' : `${Math.round(remPct)}%`;
  const spendMeta = uncapped
    ? `${formatMoney(spendUsd, currency)} used`
    : `${formatMoney(spendUsd, currency)} / ${formatMoney(limitUsd, currency, { compact: true })}`;

  let arcSvg = '';
  if (uncapped) {
    arcSvg = `<circle class="gauge-arc gauge-arc-uncapped" cx="19" cy="19" r="${GAUGE_RADIUS}" fill="none" stroke-width="3.2" stroke-dasharray="3.2 3.2" transform="rotate(-90 19 19)" />`;
  } else {
    const displayPct = isExhausted ? 100 : remPct;
    const filledLen = displayPct > 0 ? Math.max(2.5, (displayPct / 100) * GAUGE_CIRCUMFERENCE) : 0;
    const dashOffset = Math.max(0, GAUGE_CIRCUMFERENCE - filledLen);
    const ringCls = addGaugeRingClass(GAUGE_CIRCUMFERENCE, dashOffset, index * 55);
    arcSvg = `<circle class="gauge-arc gauge-arc-${tone} ${ringCls}" cx="19" cy="19" r="${GAUGE_RADIUS}" fill="none" stroke-width="3.5" stroke-linecap="round" transform="rotate(-90 19 19)" />`;
  }

  const ariaPct = isExhausted ? Math.max(rawPct, 100) : rawPct;
  const tooltipParts = [title, spendMeta];
  if (!uncapped) tooltipParts.push(`${ariaPct.toFixed(0)}% used`);
  if (topupUsd > 0) tooltipParts.push(`+${formatMoney(topupUsd, currency, { compact: true })} top-up`);
  if (resetFull) tooltipParts.push(resetFull);

  const delayCls = `d-${Math.min(7, index)}`;

  return `
    <div class="gauge-tile gauge-tone-${tone} anim-rise ${delayCls}" role="progressbar" aria-label="${escapeHtml(title)} budget" aria-valuenow="${escapeHtml(ariaPct.toFixed(1))}" aria-valuemin="0" aria-valuemax="100" title="${escapeHtml(tooltipParts.join(' · '))}">
      <div class="gauge-ring-wrap">
        <svg class="gauge-svg" width="38" height="38" viewBox="0 0 38 38" aria-hidden="true">
          <circle class="gauge-track" cx="19" cy="19" r="${GAUGE_RADIUS}" fill="none" stroke-width="3.5" />
          ${arcSvg}
        </svg>
        <span class="gauge-pct mono${tone === 'danger' ? ' text-danger' : tone === 'warn' ? ' text-warn' : ''}">${escapeHtml(centerText)}</span>
      </div>
      <div class="gauge-info">
        <div class="gauge-head">
          <span class="gauge-title">${escapeHtml(title)}</span>
          ${topupUsd > 0 ? `<span class="topup-chip mono">+${escapeHtml(formatMoney(topupUsd, currency, { compact: true }))}</span>` : ''}
        </div>
        <div class="gauge-spend mono">${escapeHtml(spendMeta)}</div>
        ${resetShort ? `<div class="gauge-reset muted" title="${escapeHtml(resetFull)}">${escapeHtml(resetShort)}</div>` : ''}
      </div>
    </div>
  `;
}

/**
 * Renders the smooth interactive 14-day SVG area + bar spend chart with an optional
 * dashed daily allowance reference line, threshold-colored bars, and live hover/focus readout.
 *
 * @param {Array<any> | null | undefined} dailyBurn14d
 * @param {{ code?: string, exchangeRateToUsd?: number }} [currency]
 * @param {number | null} [dailyLimitUsd=null]
 * @param {number} [downgradePct=90]
 */
function renderDailyBurnChart(dailyBurn14d, currency, dailyLimitUsd = null, downgradePct = 90) {
  const capUsd =
    typeof dailyLimitUsd === 'number' && Number.isFinite(dailyLimitUsd) && dailyLimitUsd > 0
      ? dailyLimitUsd
      : null;
  const warnPct =
    typeof downgradePct === 'number' && Number.isFinite(downgradePct) && downgradePct > 0
      ? downgradePct
      : 90;
  const capCompact = capUsd !== null ? formatMoney(capUsd, currency, { compact: true }) : '';

  const days = Array.isArray(dailyBurn14d) ? dailyBurn14d.slice(-14) : [];
  if (days.length === 0) {
    return `
      <div class="burn-strip">
        <div class="burn-head">
          <div class="burn-head-left">
            <span class="sub-label">Daily spend (14d)</span>
            ${capCompact ? `<span class="burn-cap-pill mono">Daily cap ${escapeHtml(capCompact)}</span>` : ''}
          </div>
        </div>
        <div class="empty-visual">
          ${renderSceneGraphic('empty_chart', { uidPrefix: 'sc-echart' })}
          <div class="empty-hint">Daily spend appears after your first requests.</div>
        </div>
      </div>
    `;
  }

  const spends = days.map((d) => Math.max(0, toSafeNumber(d.spendUsd, 0)));
  const maxDaySpend = spends.reduce((m, v) => Math.max(m, v), 0);
  const totalSpend = spends.reduce((s, v) => s + v, 0);
  const avgSpend = totalSpend / days.length;
  const defaultReadout = `Avg ${formatMoney(avgSpend, currency)}/d · Peak ${formatMoney(maxDaySpend, currency)}`;

  // Show the dashed daily cap line inside the SVG when day spend is at least ~20% of the cap
  // (dailyLimitUsd <= maxDaySpend * 5). When spend is tiny relative to the cap, keep bars full
  // height for legibility and surface a crisp "Daily cap $25" pill in the chart header.
  const showCapLine = capUsd !== null && maxDaySpend > 0 && capUsd <= maxDaySpend * 5;
  const showCapHeaderPill = capUsd !== null && !showCapLine;
  const scaleMax = showCapLine ? Math.max(maxDaySpend, capUsd * 1.08) : maxDaySpend;

  const width = 288;
  const height = 78;
  const padX = 6;
  const padTop = showCapLine ? 14 : 12;
  const baseY = 72;
  const plotW = width - padX * 2;
  const plotH = baseY - padTop;
  const slotW = plotW / days.length;
  const barW = Math.max(4, Math.min(13, Math.floor(slotW * 0.48)));

  let peakIdx = -1;
  if (maxDaySpend > 0) {
    for (let i = 0; i < spends.length; i += 1) {
      if (spends[i] === maxDaySpend) peakIdx = i;
    }
  }
  const lastIdx = days.length - 1;

  const warnThresholdUsd = capUsd !== null ? capUsd * (warnPct / 100) : null;

  const points = days.map((d, idx) => {
    const spend = spends[idx];
    const cx = padX + slotW * (idx + 0.5);
    const ratio = scaleMax > 0 ? Math.min(1, spend / scaleMax) : 0;
    const py = spend > 0 && scaleMax > 0 ? baseY - Math.max(4, ratio * plotH) : baseY - 2;
    const barH = spend > 0 && scaleMax > 0 ? Math.max(4, Math.round(ratio * (plotH - 4))) : 2;
    const reqRaw = d.requests !== undefined && d.requests !== null ? d.requests : d.requestCount;
    const reqCount = Math.max(0, Math.round(toSafeNumber(reqRaw, 0)));
    const dateLabel = formatShortMonthDay(d.date || '');
    let readout;
    if (capUsd !== null) {
      const capPct = Math.round((spend / capUsd) * 100);
      readout = `${dateLabel || 'Day'} · ${formatMoney(spend, currency)} / ${capCompact} (${capPct}%)`;
    } else {
      readout = `${dateLabel || 'Day'} · ${formatMoney(spend, currency)} · ${formatTokensCompact(d.totalTokens || 0)} tok · ${reqCount} ${reqCount === 1 ? 'call' : 'calls'}`;
    }
    return { cx, py, barH, spend, idx, readout, dateLabel };
  });

  const avgY = scaleMax > 0 ? baseY - Math.max(2, (avgSpend / scaleMax) * plotH) : baseY - 2;
  const capY = showCapLine && scaleMax > 0 ? baseY - (capUsd / scaleMax) * plotH : null;
  const capLabelY = capY !== null ? Math.max(9, capY - 3) : null;

  // Build smooth horizontal-tangent cubic Bezier curve (strictly bounded, zero overshoot)
  let linePath = '';
  let areaPath = '';
  if (points.length >= 2) {
    linePath = `M ${points[0].cx.toFixed(1)} ${points[0].py.toFixed(1)}`;
    for (let i = 0; i < points.length - 1; i += 1) {
      const p0 = points[i];
      const p1 = points[i + 1];
      const dx = (p1.cx - p0.cx) * 0.44;
      linePath += ` C ${(p0.cx + dx).toFixed(1)} ${p0.py.toFixed(1)}, ${(p1.cx - dx).toFixed(1)} ${p1.py.toFixed(1)}, ${p1.cx.toFixed(1)} ${p1.py.toFixed(1)}`;
    }
    areaPath = `${linePath} L ${points[points.length - 1].cx.toFixed(1)} ${baseY} L ${points[0].cx.toFixed(1)} ${baseY} Z`;
  } else if (points.length === 1) {
    const p = points[0];
    linePath = `M ${(p.cx - 10).toFixed(1)} ${p.py.toFixed(1)} L ${(p.cx + 10).toFixed(1)} ${p.py.toFixed(1)}`;
    areaPath = `${linePath} L ${(p.cx + 10).toFixed(1)} ${baseY} L ${(p.cx - 10).toFixed(1)} ${baseY} Z`;
  }

  const barsSvg = points
    .map((p) => {
      const x = p.cx - barW / 2;
      const y = baseY - p.barH;
      let barClass = 'burn-bar';
      if (p.spend <= 0) {
        barClass = 'burn-bar burn-bar-zero';
      } else if (capUsd !== null && p.spend >= capUsd) {
        barClass = 'burn-bar burn-bar-over';
      } else if (warnThresholdUsd !== null && p.spend >= warnThresholdUsd) {
        barClass = 'burn-bar burn-bar-warn';
      } else if (p.idx === peakIdx) {
        barClass = 'burn-bar burn-bar-peak';
      }
      return `<rect class="${barClass}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW}" height="${p.barH}" rx="2" />`;
    })
    .join('');

  const markers = [];
  if (peakIdx >= 0) {
    const pk = points[peakIdx];
    markers.push(
      `<circle class="burn-dot-halo" cx="${pk.cx.toFixed(1)}" cy="${pk.py.toFixed(1)}" r="5" />`,
      `<circle class="burn-dot-peak" cx="${pk.cx.toFixed(1)}" cy="${pk.py.toFixed(1)}" r="2.8" />`,
    );
  }
  if (lastIdx >= 0 && lastIdx !== peakIdx) {
    const lt = points[lastIdx];
    markers.push(
      `<circle class="burn-dot-latest" cx="${lt.cx.toFixed(1)}" cy="${lt.py.toFixed(1)}" r="2.5" />`,
    );
  }

  const hitbarsSvg = points
    .map((p) => {
      const slotX = padX + p.idx * slotW;
      return `<rect class="burn-hit" tabindex="0" role="button" aria-label="${escapeHtml(p.readout)}" data-burn-day="${p.idx}" data-burn-text="${escapeHtml(p.readout)}" x="${slotX.toFixed(1)}" y="0" width="${slotW.toFixed(1)}" height="${height}"><title>${escapeHtml(p.readout)}</title></rect>`;
    })
    .join('');

  const capLineSvg =
    showCapLine && capY !== null && capLabelY !== null
      ? `<line class="burn-cap" x1="${padX}" y1="${capY.toFixed(1)}" x2="${width - padX}" y2="${capY.toFixed(1)}" stroke-dasharray="4 3" /><text class="burn-cap-label mono" x="${(width - padX).toFixed(1)}" y="${capLabelY.toFixed(1)}" text-anchor="end">${escapeHtml(capCompact)}/day</text>`
      : '';

  const firstLabel = escapeHtml(points[0].dateLabel);
  const midLabel =
    points.length >= 6 ? escapeHtml(points[Math.floor(points.length / 2)].dateLabel) : '';
  const lastLabel = escapeHtml(points[points.length - 1].dateLabel);

  return `
    <div class="burn-strip" data-burn-chart>
      <div class="burn-head">
        <div class="burn-head-left">
          <span class="sub-label">Daily spend (14d)</span>
          ${showCapHeaderPill ? `<span class="burn-cap-pill mono">Daily cap ${escapeHtml(capCompact)}</span>` : ''}
        </div>
        <span class="burn-readout mono muted" data-burn-readout data-burn-default="${escapeHtml(defaultReadout)}">${escapeHtml(defaultReadout)}</span>
      </div>
      <svg class="burn-svg" viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="14-day daily spend chart">
        <defs>
          <linearGradient id="agy-burn-grad" x1="0" y1="${padTop}" x2="0" y2="${baseY}" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#2b7fff" stop-opacity="0.28" />
            <stop offset="100%" stop-color="#2b7fff" stop-opacity="0.02" />
          </linearGradient>
        </defs>
        <line class="burn-grid" x1="${padX}" y1="${(padTop + plotH * 0.25).toFixed(1)}" x2="${width - padX}" y2="${(padTop + plotH * 0.25).toFixed(1)}" />
        <line class="burn-grid" x1="${padX}" y1="${(padTop + plotH * 0.5).toFixed(1)}" x2="${width - padX}" y2="${(padTop + plotH * 0.5).toFixed(1)}" />
        <line class="burn-grid" x1="${padX}" y1="${(padTop + plotH * 0.75).toFixed(1)}" x2="${width - padX}" y2="${(padTop + plotH * 0.75).toFixed(1)}" />
        <line class="burn-base" x1="${padX}" y1="${baseY}" x2="${width - padX}" y2="${baseY}" />
        ${maxDaySpend > 0 ? `<line class="burn-avg" x1="${padX}" y1="${avgY.toFixed(1)}" x2="${width - padX}" y2="${avgY.toFixed(1)}" stroke-dasharray="3 3" />` : ''}
        <path class="burn-area" d="${areaPath}" fill="url(#agy-burn-grad)" />
        ${barsSvg}
        <path class="burn-line" d="${linePath}" fill="none" />
        ${capLineSvg}
        ${markers.join('')}
        ${hitbarsSvg}
      </svg>
      <div class="burn-axis mono muted">
        <span>${firstLabel}</span>
        ${midLabel ? `<span>${midLabel}</span>` : ''}
        <span>${lastLabel}</span>
      </div>
    </div>
  `;
}

/**
 * Renders the complete self-contained HTML for the AI Enterprise Gateway Usage Monitor Webview
 * with strict nonce-based CSP, zero inline styles, official provider icons, animated
 * SVG visualizations, and instant 3-tab navigation.
 *
 * @param {any} snapshot Local Loopback Usage Endpoint payload (or null when disconnected)
 * @param {{
 *   nonce?: string,
 *   state?: {
 *     connected?: boolean,
 *     period?: 'today' | 'month' | 'rolling14d',
 *     tab?: 'overview' | 'activity' | 'connection',
 *     animate?: boolean,
 *     userEmail?: string,
 *     teamName?: string,
 *     port?: number,
 *     externalDaemon?: boolean,
 *     authError?: { code?: string, message?: string, fix?: string } | null,
 *     preconfiguredHost?: string,
 *     otlpEnabled?: boolean,
 *     repoSlug?: string | null,
 *     projectTag?: string | null,
 *     allowedModels?: Array<any> | null,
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
  const selectedTab = TAB_KEYS.includes(state.tab) ? state.tab : 'overview';
  const animate = state.animate !== undefined ? Boolean(state.animate) : true;
  const nowMs =
    typeof state.nowMs === 'number' && Number.isFinite(state.nowMs) ? state.nowMs : Date.now();
  const authError = state.authError && typeof state.authError === 'object' ? state.authError : null;
  const refreshError =
    state.refreshError && typeof state.refreshError === 'object'
      ? state.refreshError
      : state.renewalFailure && typeof state.renewalFailure === 'object'
        ? state.renewalFailure
        : null;
  const hasValidToken = state.hasValidToken !== undefined ? Boolean(state.hasValidToken) : true;
  const clockSkewSec =
    typeof state.clockSkewSec === 'number' && Number.isFinite(state.clockSkewSec)
      ? state.clockSkewSec
      : refreshError && typeof refreshError.clockSkewSec === 'number' && Number.isFinite(refreshError.clockSkewSec)
        ? refreshError.clockSkewSec
        : null;
  const externalDaemonStopped = Boolean(state.externalDaemonStopped);
  const preconfiguredHost =
    typeof state.preconfiguredHost === 'string' && state.preconfiguredHost.trim()
      ? state.preconfiguredHost.trim()
      : '';
  const pendingSignIn =
    state.pendingSignIn && typeof state.pendingSignIn === 'object' ? state.pendingSignIn : null;
  const updateState =
    state.updateState && typeof state.updateState === 'object' ? state.updateState : null;
  const updateBannerHtml = renderUpdateBanner(updateState);
  const displayPort =
    typeof state.port === 'number' && Number.isInteger(state.port) && state.port > 0
      ? state.port
      : 8787;

  const cloud = snapshot && snapshot.cloud ? snapshot.cloud : null;
  const local = snapshot && snapshot.localSession ? snapshot.localSession : null;
  const currency = cloud && cloud.currency ? cloud.currency : { code: 'USD', exchangeRateToUsd: 1 };

  const userEmail =
    (cloud && cloud.user && cloud.user.email) || state.userEmail || 'Connected developer';
  const teamName = (cloud && cloud.user && cloud.user.teamName) || state.teamName || '';
  const catalogNameMap = buildModelCatalogMap(snapshot, state.allowedModels);

  // Collect ALL dynamic widths, SVG donut arcs, and budget radial rings inside nonce-protected <style>
  const dynamicRules = [];
  let dynWidthIdx = 0;
  function addWidthClass(pctValue) {
    const clamped = Math.max(0, Math.min(100, toSafeNumber(pctValue, 0)));
    const cls = `agy-w-${dynWidthIdx}`;
    dynWidthIdx += 1;
    dynamicRules.push(`.${cls}{width:${clamped.toFixed(2)}%}`);
    return cls;
  }

  let dynDonutIdx = 0;
  function addDonutSegmentClass(visibleLen, circumference, delayMs) {
    const cls = `agy-dn-${dynDonutIdx}`;
    const kf = `agy-dn-kf-${dynDonutIdx}`;
    dynDonutIdx += 1;
    const lenStr = visibleLen.toFixed(2);
    const circStr = circumference.toFixed(2);
    if (animate) {
      dynamicRules.push(
        `.${cls}{stroke-dasharray:${lenStr} ${circStr};stroke-dashoffset:0}`,
        `@keyframes ${kf}{from{stroke-dashoffset:${lenStr}}to{stroke-dashoffset:0}}`,
        `.agy-animate .${cls}{animation:${kf} 620ms cubic-bezier(0.22,1,0.36,1) ${delayMs}ms both}`,
      );
    } else {
      dynamicRules.push(`.${cls}{stroke-dasharray:${lenStr} ${circStr};stroke-dashoffset:0}`);
    }
    return cls;
  }

  let dynGaugeIdx = 0;
  function addGaugeRingClass(circumference, dashOffset, delayMs) {
    const cls = `agy-rg-${dynGaugeIdx}`;
    const kf = `agy-rg-kf-${dynGaugeIdx}`;
    dynGaugeIdx += 1;
    const circStr = circumference.toFixed(2);
    const offStr = dashOffset.toFixed(2);
    if (animate) {
      dynamicRules.push(
        `.${cls}{stroke-dasharray:${circStr};stroke-dashoffset:${offStr}}`,
        `@keyframes ${kf}{from{stroke-dashoffset:${circStr}}to{stroke-dashoffset:${offStr}}}`,
        `.agy-animate .${cls}{animation:${kf} 560ms cubic-bezier(0.22,1,0.36,1) ${delayMs}ms both}`,
      );
    } else {
      dynamicRules.push(`.${cls}{stroke-dasharray:${circStr};stroke-dashoffset:${offStr}}`);
    }
    return cls;
  }

  const baseStyles = `
    :root {
      --agy-bg: var(--vscode-sideBar-background, #171717);
      --agy-surface: var(--vscode-editor-background, #1f2024);
      --agy-surface-2: rgba(255, 255, 255, 0.035);
      --agy-surface-elev: rgba(255, 255, 255, 0.05);
      --agy-hero-grad-a: rgba(43, 127, 255, 0.13);
      --agy-hero-grad-b: rgba(99, 102, 241, 0.04);
      --agy-fg: var(--vscode-foreground, #f3f4f6);
      --agy-muted: var(--vscode-descriptionForeground, #9ca3af);
      --agy-border: var(--vscode-panel-border, rgba(255, 255, 255, 0.10));
      --agy-border-strong: rgba(255, 255, 255, 0.17);
      --agy-bar-track: rgba(255, 255, 255, 0.09);
      --agy-hover: var(--vscode-list-hoverBackground, rgba(255, 255, 255, 0.06));
      --agy-shadow: 0 1px 2px rgba(0, 0, 0, 0.22);
      --agy-shadow-hover: 0 4px 12px rgba(0, 0, 0, 0.26);
      --agy-btn-bg: var(--vscode-button-background, #155dfc);
      --agy-btn-fg: var(--vscode-button-foreground, #ffffff);
      --agy-btn-hover: var(--vscode-button-hoverBackground, #1d4ed8);
      --agy-btn-sec-bg: var(--vscode-button-secondaryBackground, rgba(255, 255, 255, 0.07));
      --agy-btn-sec-fg: var(--vscode-button-secondaryForeground, var(--agy-fg));
      --agy-accent: #155dfc;
      --agy-accent-2: #60a5fa;
      --agy-sky: #38bdf8;
      --agy-cached: #0ea5e9;
      --agy-thinking: #6366f1;
      --agy-output: #93c5fd;
      --agy-green: #16a34a;
      --agy-green-fg: #22c55e;
      --agy-amber: #d97706;
      --agy-amber-fg: #f59e0b;
      --agy-red: #dc2626;
      --agy-red-fg: #f87171;
      --agy-mono: ui-monospace, 'JetBrains Mono', SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --agy-sans: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
    }
    body.vscode-light, body.vscode-high-contrast-light {
      --agy-bg: var(--vscode-sideBar-background, #f9fafb);
      --agy-surface: var(--vscode-editor-background, #ffffff);
      --agy-surface-2: #f3f4f6;
      --agy-surface-elev: #f8fafc;
      --agy-hero-grad-a: rgba(21, 93, 252, 0.07);
      --agy-hero-grad-b: rgba(56, 189, 248, 0.03);
      --agy-fg: var(--vscode-foreground, #111827);
      --agy-muted: var(--vscode-descriptionForeground, #6b7280);
      --agy-border: var(--vscode-panel-border, rgba(17, 24, 39, 0.10));
      --agy-border-strong: rgba(17, 24, 39, 0.18);
      --agy-bar-track: rgba(17, 24, 39, 0.08);
      --agy-hover: var(--vscode-list-hoverBackground, rgba(17, 24, 39, 0.045));
      --agy-shadow: 0 1px 2px rgba(15, 23, 42, 0.05);
      --agy-shadow-hover: 0 4px 12px rgba(15, 23, 42, 0.08);
      --agy-btn-sec-bg: var(--vscode-button-secondaryBackground, #f3f4f6);
      --agy-accent-2: var(--vscode-textLink-foreground, #1447e6);
      --agy-green-fg: #15803d;
      --agy-amber-fg: #b45309;
      --agy-red-fg: #b91c1c;
    }

    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--agy-bg);
      color: var(--agy-fg);
      font-family: var(--agy-sans);
      font-size: 12px;
      line-height: 1.42;
      -webkit-font-smoothing: antialiased;
    }
    .wrap {
      padding: 10px 10px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      max-width: 540px;
      margin: 0 auto;
    }
    .mono {
      font-family: var(--agy-mono);
      font-variant-numeric: tabular-nums;
    }
    .muted { color: var(--agy-muted); }
    .text-xs { font-size: 10px; }
    .text-danger { color: var(--agy-red-fg); }
    .text-warn { color: var(--agy-amber-fg); }
    .text-ok { color: var(--agy-green-fg); }
    .is-hidden { display: none !important; }

    /* Keyframes */
    @keyframes agy-rise {
      from { opacity: 0; transform: translateY(5px); }
      to { opacity: 1; transform: translateY(0); }
    }
    @keyframes agy-tab-in {
      from { opacity: 0; transform: translateY(4px); }
      to { opacity: 1; transform: translateY(0); }
    }
    @keyframes agy-bar-grow {
      from { transform: scaleX(0); }
      to { transform: scaleX(1); }
    }
    @keyframes agy-line-draw {
      from { stroke-dashoffset: 620; }
      to { stroke-dashoffset: 0; }
    }
    @keyframes agy-area-fade {
      from { opacity: 0; }
      to { opacity: 1; }
    }
    @keyframes agy-breathe {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.48; transform: scale(0.84); }
    }
    @keyframes agy-spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    @keyframes agy-dash-flow {
      from { stroke-dashoffset: 14; }
      to { stroke-dashoffset: 0; }
    }
    @keyframes agy-ring-breathe {
      0%, 100% { opacity: 0.85; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(1.06); }
    }
    @keyframes agy-code-glow {
      0%, 100% { box-shadow: 0 0 0 0 rgba(43, 127, 255, 0.18); }
      50% { box-shadow: 0 0 0 4px rgba(43, 127, 255, 0.08); }
    }

    .agy-animate .anim-rise { animation: agy-rise 320ms cubic-bezier(0.22, 1, 0.36, 1) both; }
    .agy-animate .d-0 { animation-delay: 0ms; }
    .agy-animate .d-1 { animation-delay: 35ms; }
    .agy-animate .d-2 { animation-delay: 70ms; }
    .agy-animate .d-3 { animation-delay: 105ms; }
    .agy-animate .d-4 { animation-delay: 140ms; }
    .agy-animate .d-5 { animation-delay: 175ms; }
    .agy-animate .d-6 { animation-delay: 210ms; }
    .agy-animate .d-7 { animation-delay: 245ms; }
    .tab-panel.tab-enter { animation: agy-tab-in 180ms cubic-bezier(0.22, 1, 0.36, 1) both; }

    /* Compact Header (~42px) */
    .compact-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      min-height: 36px;
      padding: 2px 1px;
    }
    .hdr-identity {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex: 1;
    }
    .hdr-stack {
      display: flex;
      flex-direction: column;
      min-width: 0;
      line-height: 1.25;
    }
    .hdr-primary {
      font-size: 12px;
      font-weight: 600;
      color: var(--agy-fg);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .hdr-secondary {
      font-size: 10px;
      color: var(--agy-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .hdr-right {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      flex-shrink: 0;
    }
    .health-pill {
      appearance: none;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 24px;
      padding: 0 8px;
      border-radius: 999px;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface);
      color: var(--agy-fg);
      font-family: var(--agy-sans);
      font-size: 10.5px;
      font-weight: 500;
      cursor: pointer;
      white-space: nowrap;
      box-shadow: var(--agy-shadow);
      transition: border-color 140ms ease, background-color 140ms ease, transform 140ms ease;
    }
    .health-pill:hover {
      border-color: var(--agy-border-strong);
      background: var(--agy-hover);
      transform: translateY(-0.5px);
    }
    .health-pill.pill-ok {
      border-color: rgba(22, 163, 74, 0.28);
      background: rgba(22, 163, 74, 0.08);
    }
    .health-pill.pill-warn {
      border-color: rgba(217, 119, 6, 0.34);
      background: rgba(217, 119, 6, 0.10);
      color: var(--agy-amber-fg);
    }
    .health-pill.pill-err {
      border-color: rgba(220, 38, 38, 0.36);
      background: rgba(220, 38, 38, 0.10);
      color: var(--agy-red-fg);
    }
    .icon-only-btn {
      appearance: none;
      width: 24px;
      height: 24px;
      border-radius: 6px;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface);
      color: var(--agy-muted);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0;
      box-shadow: var(--agy-shadow);
      transition: color 140ms ease, border-color 140ms ease, background-color 140ms ease;
    }
    .icon-only-btn:hover {
      color: var(--agy-fg);
      border-color: var(--agy-border-strong);
      background: var(--agy-hover);
    }
    .icon-only-btn.is-spinning .mv-svg {
      animation: agy-spin 700ms linear infinite;
    }

    /* Dots */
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
    .dot-accent { background: var(--agy-accent-2); }
    .dot-muted { background: var(--agy-muted); opacity: 0.55; }
    .dot-live {
      background: var(--agy-green);
      box-shadow: 0 0 0 2px rgba(22, 163, 74, 0.22);
      animation: agy-breathe 2.4s ease-in-out infinite;
    }
    .dot-live-warn {
      background: var(--agy-amber);
      box-shadow: 0 0 0 2px rgba(217, 119, 6, 0.22);
      animation: agy-breathe 1.6s ease-in-out infinite;
    }
    .spinner-dot {
      width: 11px;
      height: 11px;
      border-radius: 50%;
      border: 1.8px solid rgba(217, 119, 6, 0.28);
      border-top-color: var(--agy-amber);
      display: inline-block;
      flex-shrink: 0;
      animation: agy-spin 750ms linear infinite;
    }

    /* Pills */
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 500;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface-2);
      color: var(--agy-muted);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .pill-accent {
      border-color: rgba(43, 127, 255, 0.28);
      background: rgba(43, 127, 255, 0.11);
      color: var(--agy-accent-2);
    }
    .host-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      max-width: 100%;
      min-width: 0;
      overflow: hidden;
      flex-shrink: 1;
      padding: 3px 9px;
    }
    .host-pill-icon {
      display: inline-flex;
      align-items: center;
      flex-shrink: 0;
    }
    .host-pill-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }
    .pill-saved {
      border-color: rgba(22, 163, 74, 0.28);
      background: rgba(22, 163, 74, 0.11);
      color: var(--agy-green-fg);
      font-weight: 600;
    }
    .pill-warn {
      border-color: rgba(217, 119, 6, 0.34);
      background: rgba(217, 119, 6, 0.11);
      color: var(--agy-amber-fg);
      font-weight: 600;
    }
    .pill-effort {
      padding: 0 5px;
      height: 15px;
      border-radius: 4px;
      font-size: 9.5px;
      font-weight: 600;
      background: rgba(99, 102, 241, 0.14);
      color: #818cf8;
      border: 1px solid rgba(99, 102, 241, 0.24);
      display: inline-flex;
      align-items: center;
      flex-shrink: 0;
    }
    body.vscode-light .pill-effort,
    body.vscode-high-contrast-light .pill-effort {
      color: #4338ca;
      background: rgba(99, 102, 241, 0.10);
    }

    /* Cards */
    .card {
      background: var(--agy-surface);
      border: 1px solid var(--agy-border);
      border-radius: 10px;
      padding: 11px 12px;
      display: flex;
      flex-direction: column;
      gap: 9px;
      box-shadow: var(--agy-shadow);
      transition: border-color 150ms ease, box-shadow 150ms ease;
    }
    .card:hover {
      border-color: var(--agy-border-strong);
    }
    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 11px;
      font-weight: 600;
      color: var(--agy-fg);
    }
    .section-head-title {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .copilot-svg,
    .claude-svg,
    .openai-svg {
      flex: none;
      display: block;
    }
    .section-count {
      font-size: 10.5px;
      color: var(--agy-muted);
      font-weight: 500;
    }

    /* Conditional Attention Banners */
    .banner {
      border-radius: 9px;
      padding: 9px 11px;
      font-size: 11px;
      display: flex;
      flex-direction: column;
      gap: 7px;
      border: 1px solid rgba(220, 38, 38, 0.34);
      background: rgba(220, 38, 38, 0.08);
    }
    .banner-warn {
      border-color: rgba(217, 119, 6, 0.34);
      background: rgba(217, 119, 6, 0.08);
    }
    .banner-info {
      border-color: rgba(21, 93, 252, 0.34);
      background: rgba(21, 93, 252, 0.09);
    }
    .banner-ok {
      border-color: rgba(22, 163, 74, 0.34);
      background: rgba(22, 163, 74, 0.09);
    }
    .update-meta-line {
      font-size: 10.5px;
      color: var(--agy-muted);
      line-height: 1.4;
      word-break: break-word;
    }
    .update-error {
      font-size: 10.5px;
      line-height: 1.38;
      word-break: break-word;
    }
    .update-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .update-footer-card {
      margin-top: 2px;
      padding: 9px 11px;
      gap: 7px;
    }
    .banner-head {
      display: flex;
      align-items: center;
      gap: 7px;
      font-weight: 600;
      color: var(--agy-fg);
    }
    .banner-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .status-card.banner[data-status-card="budget_stopped"],
    .status-card.banner[data-status-card="budget_pending"] {
      border-radius: 10px;
      padding: 12px;
      gap: 8px;
      font-size: 12px;
    }
    .status-card.banner[data-status-card="budget_stopped"] .banner-head,
    .status-card.banner[data-status-card="budget_pending"] .banner-head {
      font-size: 13.5px;
    }
    .status-card.banner[data-status-card="budget_stopped"] .muted,
    .status-card.banner[data-status-card="budget_pending"] .muted {
      font-size: 12px;
      line-height: 1.45;
    }
    .budget-stop-bar {
      height: 6px;
      border-radius: 99px;
      background: var(--agy-bar-track);
      overflow: hidden;
    }
    .budget-stop-bar-fill {
      display: block;
      height: 100%;
      width: 100%;
      background: var(--agy-red);
      border-radius: 99px;
    }
    .budget-card-btn {
      flex: 1 1 0;
      justify-content: center;
      text-align: center;
    }
    .budget-steps {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      color: var(--agy-muted);
    }
    .budget-step {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      white-space: nowrap;
    }
    .budget-step.is-done {
      color: var(--agy-fg);
      font-weight: 500;
    }
    .budget-step-dot {
      width: 8px;
      height: 8px;
      border-radius: 99px;
      border: 1.5px solid var(--agy-muted);
      background: transparent;
      display: inline-block;
      flex-shrink: 0;
    }
    .budget-step-dot.is-filled {
      border-color: var(--agy-accent-2);
      background: var(--agy-accent-2);
    }
    .budget-step-line {
      flex: 1;
      height: 1px;
      background: var(--agy-border-strong);
    }

    /* Period Switcher + Pace Strip */
    .switcher-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      flex-wrap: wrap;
    }
    .segmented {
      display: inline-flex;
      padding: 2px;
      border-radius: 8px;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface);
      gap: 2px;
      box-shadow: var(--agy-shadow);
    }
    .seg-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: var(--agy-muted);
      font-family: var(--agy-sans);
      font-size: 11px;
      font-weight: 500;
      padding: 3px 9px;
      border-radius: 6px;
      cursor: pointer;
      transition: background-color 140ms ease, color 140ms ease;
    }
    .seg-btn:hover { color: var(--agy-fg); }
    .seg-btn.active {
      background: rgba(21, 93, 252, 0.15);
      color: var(--agy-accent-2);
      font-weight: 600;
    }
    .pace-pill {
      font-size: 10.5px;
      color: var(--agy-muted);
      white-space: nowrap;
    }

    /* Hero Spend & Token Donut Card */
    .hero-card {
      background: linear-gradient(135deg, var(--agy-hero-grad-a) 0%, var(--agy-hero-grad-b) 48%, var(--agy-surface) 100%);
      gap: 10px;
    }
    .hero-main {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .hero-left {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 3px;
      min-width: 0;
      flex: 1;
    }
    .hero-eyebrow {
      font-size: 11px;
      font-weight: 500;
      color: var(--agy-muted);
    }
    .hero-spend {
      font-size: 27px;
      font-weight: 700;
      letter-spacing: -0.03em;
      line-height: 1.1;
      color: var(--agy-fg);
    }
    .hero-tokens-sub {
      font-size: 11.5px;
      color: var(--agy-muted);
      margin-bottom: 3px;
    }
    .hero-donut-wrap {
      position: relative;
      width: 86px;
      height: 86px;
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .donut-svg { display: block; }
    .donut-track { stroke: var(--agy-bar-track); }
    .dn-cached { stroke: var(--agy-cached); }
    .dn-input { stroke: var(--agy-accent-2); }
    .dn-output { stroke: var(--agy-output); }
    .dn-thinking { stroke: var(--agy-thinking); }
    .donut-center {
      position: absolute;
      inset: 0;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      pointer-events: none;
      line-height: 1.1;
    }
    .donut-val {
      font-size: 14px;
      font-weight: 700;
      color: var(--agy-fg);
    }
    .donut-sub {
      font-size: 9.5px;
      color: var(--agy-muted);
    }
    .token-strip {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 4px;
      padding-top: 8px;
      border-top: 1px solid var(--agy-border);
    }
    .tok-chip {
      display: flex;
      flex-direction: column;
      gap: 1px;
      min-width: 0;
    }
    .tok-chip-label {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 9.5px;
      color: var(--agy-muted);
      white-space: nowrap;
    }
    .tok-chip-val {
      font-size: 11px;
      font-weight: 600;
      color: var(--agy-fg);
    }
    .swatch {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      flex-shrink: 0;
      display: inline-block;
    }
    .seg-cached { background: var(--agy-cached); }
    .seg-input { background: var(--agy-accent-2); }
    .seg-output { background: var(--agy-output); }
    .seg-thinking { background: var(--agy-thinking); }

    /* 2x2 Budget Radial Gauge Grid */
    .budget-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 7px;
    }
    .budget-grid.single-col {
      grid-template-columns: 1fr;
    }
    .gauge-tile {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 7px 8px;
      border-radius: 8px;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface-2);
      min-width: 0;
      transition: border-color 140ms ease, background-color 140ms ease;
    }
    .gauge-tile:hover {
      border-color: var(--agy-border-strong);
      background: var(--agy-hover);
    }
    .gauge-ring-wrap {
      position: relative;
      width: 38px;
      height: 38px;
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .gauge-svg { display: block; }
    .gauge-track { stroke: var(--agy-bar-track); }
    .gauge-arc-ok { stroke: var(--agy-accent-2); }
    .gauge-arc-warn { stroke: var(--agy-amber); }
    .gauge-arc-danger { stroke: var(--agy-red); }
    .gauge-arc-uncapped { stroke: var(--agy-muted); opacity: 0.5; }
    .gauge-pct {
      position: absolute;
      font-size: 9.5px;
      font-weight: 700;
      color: var(--agy-fg);
      pointer-events: none;
    }
    .gauge-info {
      display: flex;
      flex-direction: column;
      min-width: 0;
      flex: 1;
      line-height: 1.25;
    }
    .gauge-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
    }
    .gauge-title {
      font-size: 11px;
      font-weight: 600;
      color: var(--agy-fg);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .topup-chip {
      font-size: 9px;
      font-weight: 600;
      color: var(--agy-green-fg);
      flex-shrink: 0;
    }
    .gauge-spend {
      font-size: 10px;
      color: var(--agy-fg);
      opacity: 0.88;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .gauge-reset {
      font-size: 9.5px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Compact Informational Month-to-Date Spend Strip (when no personal monthly cap) */
    .mtd-info-pill {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 9px;
      border-radius: 7px;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface-2);
      font-size: 10.5px;
      min-width: 0;
    }
    .mtd-info-left {
      display: flex;
      align-items: baseline;
      gap: 6px;
      min-width: 0;
      flex-wrap: wrap;
    }
    .mtd-info-label {
      font-weight: 600;
      color: var(--agy-fg);
      white-space: nowrap;
    }
    .mtd-info-sub {
      font-size: 9.5px;
      white-space: nowrap;
    }
    .mtd-info-val {
      font-weight: 600;
      color: var(--agy-fg);
      font-size: 11px;
      flex-shrink: 0;
    }

    /* Quiet Non-Dollar Shared Guardrail Notice */
    .pool-notice {
      display: flex;
      align-items: flex-start;
      gap: 6px;
      padding: 6px 8px;
      border-radius: 7px;
      font-size: 10.5px;
      line-height: 1.38;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface-2);
    }
    .pool-notice .dot {
      margin-top: 3px;
    }
    .pool-notice-downgraded {
      border-color: rgba(217, 119, 6, 0.34);
      background: rgba(217, 119, 6, 0.09);
      color: var(--agy-amber-fg);
    }
    .pool-notice-blocked {
      border-color: rgba(220, 38, 38, 0.36);
      background: rgba(220, 38, 38, 0.09);
      color: var(--agy-red-fg);
    }
    .pool-notice-text {
      flex: 1;
      min-width: 0;
    }

    /* 14d Smooth Area + Bar Chart */
    .burn-strip {
      padding-top: 9px;
      border-top: 1px solid var(--agy-border);
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .burn-head, .burn-axis {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 10px;
    }
    .burn-head-left {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      min-width: 0;
      flex-shrink: 0;
    }
    .sub-label {
      font-weight: 600;
      color: var(--agy-fg);
      font-size: 10.5px;
      white-space: nowrap;
    }
    .burn-cap-pill {
      font-size: 9.5px;
      font-weight: 500;
      padding: 1px 6px;
      border-radius: 999px;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface-2);
      color: var(--agy-muted);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .burn-readout {
      text-align: right;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      transition: color 120ms ease;
    }
    .burn-readout.is-hovering {
      color: var(--agy-accent-2);
      font-weight: 600;
    }
    .burn-svg { display: block; overflow: visible; }
    .burn-grid { stroke: var(--agy-border); stroke-width: 0.75; opacity: 0.7; }
    .burn-base { stroke: var(--agy-border); stroke-width: 1; }
    .burn-avg { stroke: var(--agy-muted); stroke-width: 1; opacity: 0.5; }
    .burn-cap { stroke: var(--agy-amber-fg); stroke-width: 1.15; opacity: 0.82; }
    .burn-cap-label { fill: var(--agy-amber-fg); font-size: 8.5px; font-weight: 600; }
    .burn-bar { fill: var(--agy-accent-2); fill-opacity: 0.24; }
    .burn-bar-peak { fill: var(--agy-accent); fill-opacity: 0.42; }
    .burn-bar-warn { fill: #f59e0b; fill-opacity: 0.78; }
    .burn-bar-over { fill: #ef4444; fill-opacity: 0.84; }
    .burn-bar-zero { fill: var(--agy-bar-track); fill-opacity: 0.6; }
    .burn-line { stroke: var(--agy-accent-2); stroke-width: 1.85; stroke-linecap: round; stroke-linejoin: round; }
    .agy-animate .burn-line {
      stroke-dasharray: 620;
      stroke-dashoffset: 620;
      animation: agy-line-draw 780ms cubic-bezier(0.22, 1, 0.36, 1) 80ms forwards;
    }
    .agy-animate .burn-area {
      animation: agy-area-fade 650ms ease 120ms both;
    }
    .burn-dot-halo { fill: var(--agy-accent); fill-opacity: 0.20; }
    .burn-dot-peak { fill: var(--agy-accent); stroke: var(--agy-surface); stroke-width: 1.4; }
    .burn-dot-latest { fill: var(--agy-sky); stroke: var(--agy-surface); stroke-width: 1.3; }
    .burn-hit {
      fill: transparent;
      cursor: pointer;
      outline: none;
    }
    .burn-hit:hover, .burn-hit:focus-visible, .burn-hit.is-active {
      fill: var(--agy-accent-2);
      fill-opacity: 0.11;
    }

    /* 3-Tab Navigation Bar */
    .tab-bar {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 3px;
      padding: 3px;
      border-radius: 9px;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface);
      box-shadow: var(--agy-shadow);
    }
    .tab-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: var(--agy-muted);
      font-family: var(--agy-sans);
      font-size: 11px;
      font-weight: 500;
      padding: 5px 6px;
      border-radius: 6px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      white-space: nowrap;
      transition: background-color 140ms ease, color 140ms ease;
    }
    .tab-btn:hover { color: var(--agy-fg); }
    .tab-btn.active {
      background: rgba(21, 93, 252, 0.15);
      color: var(--agy-accent-2);
      font-weight: 600;
    }
    .tab-count {
      font-size: 9.5px;
      padding: 0 5px;
      border-radius: 999px;
      background: var(--agy-bar-track);
      color: var(--agy-muted);
      line-height: 15px;
    }
    .tab-btn.active .tab-count {
      background: rgba(43, 127, 255, 0.18);
      color: var(--agy-accent-2);
    }
    .tab-panel {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    /* Provider & Tool Badges */
    .mv-svg { display: block; flex-shrink: 0; }
    .mv-badge {
      width: 22px;
      height: 22px;
      border-radius: 6px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      background: rgba(43, 127, 255, 0.13);
      color: var(--agy-accent-2);
    }
    .mv-badge.mv-p-google { background: rgba(49, 134, 255, 0.14); color: #3186ff; }
    .mv-badge.mv-p-anthropic { background: rgba(217, 119, 87, 0.15); color: #d97757; }
    .mv-badge.mv-p-openai { background: rgba(16, 163, 127, 0.15); color: #10a37f; }
    .mv-badge.mv-p-xai { background: rgba(148, 163, 184, 0.16); color: var(--agy-fg); }
    .mv-badge.mv-p-meta { background: rgba(8, 102, 255, 0.14); color: #2b7fff; }
    .mv-badge.mv-p-mistral { background: rgba(249, 115, 22, 0.15); color: #f97316; }
    .mv-badge.mv-p-deepseek { background: rgba(99, 102, 241, 0.16); color: #6366f1; }
    .mv-badge.mv-p-azure_openai { background: rgba(2, 132, 199, 0.15); color: #0ea5e9; }
    .mv-badge.mv-p-qwen { background: rgba(124, 58, 237, 0.15); color: #8b5cf6; }
    .mv-badge.mv-p-aws_bedrock { background: rgba(245, 158, 11, 0.15); color: #f59e0b; }
    .mv-badge.mv-p-groq { background: rgba(239, 68, 68, 0.14); color: #ef4444; }
    .mv-badge.mv-p-together { background: rgba(37, 99, 235, 0.15); color: #3b82f6; }
    .mv-badge.mv-p-openrouter { background: rgba(99, 102, 241, 0.15); color: #6366f1; }
    .mv-badge.mv-p-ai21 { background: rgba(236, 72, 153, 0.14); color: #ec4899; }
    .mv-badge.mv-p-zai { background: rgba(6, 182, 212, 0.15); color: #06b6d4; }
    .mv-badge.mv-p-writer { background: rgba(139, 92, 246, 0.15); color: #8b5cf6; }
    .mv-badge.mv-p-moonshot { background: rgba(59, 130, 246, 0.15); color: #3b82f6; }
    .mv-badge.mv-p-minimax { background: rgba(225, 29, 72, 0.14); color: #f43f5e; }
    .mv-badge.mv-p-custom_openai { background: rgba(100, 116, 139, 0.16); color: #94a3b8; }
    .mv-badge.mv-p-vertex_partner { background: rgba(43, 127, 255, 0.14); color: #2b7fff; }
    body.vscode-light .mv-badge,
    body.vscode-high-contrast-light .mv-badge {
      background: rgba(20, 71, 230, 0.10);
      color: var(--vscode-textLink-foreground, #1447e6);
    }
    body.vscode-light .mv-badge.mv-p-google,
    body.vscode-high-contrast-light .mv-badge.mv-p-google,
    body.vscode-light .mv-badge.mv-p-meta,
    body.vscode-high-contrast-light .mv-badge.mv-p-meta,
    body.vscode-light .mv-badge.mv-p-vertex_partner,
    body.vscode-high-contrast-light .mv-badge.mv-p-vertex_partner,
    body.vscode-light .mv-badge.mv-p-together,
    body.vscode-high-contrast-light .mv-badge.mv-p-together,
    body.vscode-light .mv-badge.mv-p-moonshot,
    body.vscode-high-contrast-light .mv-badge.mv-p-moonshot {
      color: var(--vscode-textLink-foreground, #1447e6);
    }
    body.vscode-light .mv-badge.mv-p-anthropic,
    body.vscode-high-contrast-light .mv-badge.mv-p-anthropic { color: #9a3412; }
    body.vscode-light .mv-badge.mv-p-openai,
    body.vscode-high-contrast-light .mv-badge.mv-p-openai { color: #047857; }
    body.vscode-light .mv-badge.mv-p-custom_openai,
    body.vscode-high-contrast-light .mv-badge.mv-p-custom_openai { color: #334155; }

    .tool-chip-icon, .os-chip-icon {
      width: 22px;
      height: 22px;
      border-radius: 6px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      background: var(--agy-surface-2);
      border: 1px solid var(--agy-border);
      color: var(--agy-muted);
    }

    /* Bar-overlay Leaderboards (Models & Tools) */
    .lb-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .lb-row {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 5px 7px;
      border-radius: 7px;
      overflow: hidden;
      font-size: 11px;
      border: 1px solid transparent;
      transition: border-color 140ms ease, background-color 140ms ease;
    }
    .lb-row:hover {
      border-color: var(--agy-border);
      background: var(--agy-hover);
    }
    .lb-fill {
      position: absolute;
      inset: 0 auto 0 0;
      background: rgba(43, 127, 255, 0.10);
      pointer-events: none;
      transform-origin: left center;
    }
    .agy-animate .lb-fill {
      animation: agy-bar-grow 460ms cubic-bezier(0.22, 1, 0.36, 1) both;
    }
    .lb-left {
      position: relative;
      z-index: 1;
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
      flex: 1;
    }
    .lb-name {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      font-weight: 500;
      color: var(--agy-fg);
    }
    .lb-val {
      position: relative;
      z-index: 1;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      line-height: 1.2;
      flex-shrink: 0;
    }
    .lb-val-inline {
      position: relative;
      z-index: 1;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      flex-shrink: 0;
    }
    .lb-primary { font-weight: 600; color: var(--agy-fg); font-size: 11px; }
    .lb-sub { font-size: 9.5px; color: var(--agy-muted); }

    /* Latest Calls Preview & Activity Feed */
    .filter-row {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-wrap: wrap;
    }
    .filter-chip {
      appearance: none;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface);
      color: var(--agy-muted);
      font-family: var(--agy-sans);
      font-size: 10.5px;
      font-weight: 500;
      padding: 3px 9px;
      border-radius: 999px;
      cursor: pointer;
      transition: border-color 140ms ease, background-color 140ms ease, color 140ms ease;
    }
    .filter-chip:hover {
      color: var(--agy-fg);
      border-color: var(--agy-border-strong);
    }
    .filter-chip.active {
      border-color: rgba(43, 127, 255, 0.38);
      background: rgba(43, 127, 255, 0.14);
      color: var(--agy-accent-2);
      font-weight: 600;
    }
    .calls-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .call-preview-row {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding: 6px 8px;
      border-radius: 7px;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface-2);
    }
    .call-card {
      border-radius: 8px;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface);
      overflow: hidden;
      transition: border-color 140ms ease;
    }
    .call-card:hover { border-color: var(--agy-border-strong); }
    .call-summary {
      appearance: none;
      width: 100%;
      border: none;
      background: transparent;
      color: inherit;
      font: inherit;
      text-align: left;
      padding: 7px 8px;
      display: flex;
      align-items: flex-start;
      gap: 8px;
      cursor: pointer;
    }
    .call-summary:hover { background: var(--agy-hover); }
    .call-icon-slot {
      padding-top: 1px;
      flex-shrink: 0;
    }
    .call-text {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
      flex: 1;
    }
    .call-row-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      min-width: 0;
    }
    .call-title-row {
      display: flex;
      align-items: center;
      gap: 5px;
      min-width: 0;
      flex: 1;
    }
    .call-model {
      font-weight: 600;
      font-size: 11.5px;
      color: var(--agy-fg);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .call-swap {
      font-size: 10px;
      color: var(--agy-amber);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .call-meta {
      font-size: 10px;
      color: var(--agy-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .call-right {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      flex-shrink: 0;
    }
    .call-chev {
      color: var(--agy-muted);
      display: inline-flex;
      transition: transform 160ms ease;
    }
    .call-card.is-open .call-chev {
      transform: rotate(90deg);
      color: var(--agy-fg);
    }
    .call-drawer {
      padding: 8px 9px 9px;
      border-top: 1px solid var(--agy-border);
      background: var(--agy-surface-2);
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .mini-anatomy-bar {
      width: 100%;
      height: 5px;
      border-radius: 999px;
      overflow: hidden;
      display: flex;
      background: var(--agy-bar-track);
      gap: 1px;
    }
    .drawer-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 6px 8px;
    }
    .drawer-kv {
      display: flex;
      flex-direction: column;
      gap: 1px;
      min-width: 0;
    }
    .drawer-k { font-size: 9.5px; color: var(--agy-muted); }
    .drawer-v { font-size: 10.5px; font-weight: 600; color: var(--agy-fg); }

    .badge {
      font-size: 9.5px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 999px;
      flex-shrink: 0;
      max-width: 148px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .badge-downgrade {
      background: rgba(217, 119, 6, 0.16);
      color: var(--agy-amber-fg);
    }
    .badge-ratelimit {
      background: rgba(217, 119, 6, 0.16);
      color: var(--agy-amber-fg);
    }
    .badge-block {
      background: rgba(220, 38, 38, 0.16);
      color: var(--agy-red-fg);
    }
    .badge-system {
      background: rgba(148, 163, 184, 0.18);
      color: var(--agy-muted);
    }
    .call-reason {
      font-size: 10px;
      color: var(--agy-red-fg);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .call-reason-warn {
      color: var(--agy-amber-fg);
    }
    .call-reason-muted {
      color: var(--agy-muted);
    }
    .drawer-reason {
      font-size: 10px;
      line-height: 1.35;
      padding: 5px 7px;
      border-radius: 6px;
      border: 1px solid rgba(220, 38, 38, 0.28);
      background: rgba(220, 38, 38, 0.08);
      color: var(--agy-red-fg);
      word-break: break-word;
    }
    .drawer-reason-warn {
      border-color: rgba(217, 119, 6, 0.30);
      background: rgba(217, 119, 6, 0.08);
      color: var(--agy-amber-fg);
    }

    .see-all-btn {
      appearance: none;
      width: 100%;
      border: 1px dashed var(--agy-border);
      background: transparent;
      color: var(--agy-accent-2);
      font-family: var(--agy-sans);
      font-size: 11px;
      font-weight: 500;
      padding: 6px 8px;
      border-radius: 7px;
      cursor: pointer;
      transition: background-color 140ms ease, border-color 140ms ease;
    }
    .see-all-btn:hover {
      background: var(--agy-hover);
      border-color: rgba(43, 127, 255, 0.35);
    }

    /* Connection Tab */
    .topo-wrap {
      display: flex;
      justify-content: center;
      padding: 2px 0;
    }
    .routing-status-row {
      display: flex;
      align-items: flex-start;
      gap: 7px;
      font-size: 11.5px;
      color: var(--agy-fg);
    }
    .routing-status-row .dot, .routing-status-row .spinner-dot {
      margin-top: 3px;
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
      line-height: 1.38;
      color: var(--agy-muted);
      padding-top: 6px;
      border-top: 1px solid var(--agy-border);
    }
    .telemetry-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      min-width: 0;
    }
    .telemetry-left {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11.5px;
      font-weight: 500;
      color: var(--agy-fg);
      white-space: nowrap;
    }
    .telemetry-meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .telemetry-repo {
      font-family: var(--agy-mono);
      font-size: 10px;
      color: var(--agy-fg);
      background: var(--agy-surface-2);
      border: 1px solid var(--agy-border);
      padding: 2px 7px;
      border-radius: 999px;
      max-width: 100%;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .dev-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 4px 0;
      font-size: 11px;
    }
    .dev-left {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
    }
    .dev-name {
      font-weight: 500;
      color: var(--agy-fg);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .this-dev {
      font-size: 9.5px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 999px;
      background: rgba(43, 127, 255, 0.14);
      color: var(--agy-accent-2);
      flex-shrink: 0;
    }
    .diag-strip {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 6px;
    }

    /* Scene Graphics */
    .mv-scene {
      display: block;
      max-width: 100%;
      height: auto;
    }
    .mv-svg-label { font-family: var(--agy-sans); }
    .mv-svg-mono { font-family: var(--agy-mono); }
    .mv-flow-dash { animation: agy-dash-flow 1.8s linear infinite; }
    .mv-flow-dot { animation: agy-breathe 2.2s ease-in-out infinite; }
    .mv-flow-dot-2 { animation-delay: 0.9s; }
    .mv-pulse-ring {
      transform-box: fill-box;
      transform-origin: center;
      animation: agy-ring-breathe 2.6s ease-in-out infinite;
    }
    .mv-live-dot { animation: agy-breathe 2s ease-in-out infinite; }
    .agy-animate .mv-spark-line {
      stroke-dasharray: 220;
      stroke-dashoffset: 220;
      animation: agy-line-draw 780ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
    }

    /* Ready-to-Code Card */
    .ready-card {
      border-color: rgba(22, 163, 74, 0.32);
      background: linear-gradient(180deg, rgba(22, 163, 74, 0.07) 0%, var(--agy-surface) 100%);
      align-items: center;
      text-align: center;
      gap: 8px;
    }
    .ready-title {
      font-size: 13.5px;
      font-weight: 600;
      color: var(--agy-fg);
      margin: 0;
    }
    .ready-desc {
      margin: 0;
      font-size: 11.5px;
      color: var(--agy-muted);
      max-width: 270px;
    }
    .ready-meta {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 5px;
    }
    .ready-actions {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 6px;
      width: 100%;
      margin-top: 2px;
    }
    .inline-code {
      font-family: var(--agy-mono);
      font-size: 10.5px;
      padding: 1px 4px;
      border-radius: 4px;
      background: var(--agy-bar-track);
      color: var(--agy-fg);
    }

    /* Buttons & Footer */
    .btn {
      appearance: none;
      border: 1px solid var(--agy-border);
      border-radius: 7px;
      padding: 6px 9px;
      font-family: var(--agy-sans);
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      text-align: center;
      background: var(--agy-btn-sec-bg);
      color: var(--agy-btn-sec-fg);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      transition: background-color 140ms ease, border-color 140ms ease, transform 120ms ease;
    }
    .btn:hover {
      background: var(--agy-hover);
      border-color: var(--agy-border-strong);
    }
    .btn:active { transform: translateY(0.5px); }
    .btn-primary {
      background: var(--agy-btn-bg);
      color: var(--agy-btn-fg);
      border-color: transparent;
      font-weight: 600;
    }
    .btn-primary:hover {
      background: var(--agy-btn-hover);
      border-color: transparent;
    }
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
    }
    .btn-link:hover { text-decoration: underline; }

    .footer-bar {
      display: grid;
      grid-template-columns: 1.35fr 1fr auto;
      gap: 6px;
      padding-top: 2px;
    }

    /* Disconnected & Pending States */
    .empty-state {
      margin-top: 8px;
      padding: 18px 14px 16px;
      border-radius: 12px;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface);
      box-shadow: var(--agy-shadow);
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      gap: 10px;
      overflow: hidden;
      max-width: 100%;
    }
    .banner + .empty-state {
      margin-top: 0;
    }
    .brand-lockup {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-size: 12.5px;
      font-weight: 600;
      letter-spacing: -0.015em;
      white-space: nowrap;
      max-width: 100%;
      color: var(--agy-fg);
    }
    .brand-lockup > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .brand-lockup-sub { font-weight: 400; color: var(--agy-muted); }
    .brand-svg { display: block; flex-shrink: 0; }
    .empty-title { font-size: 15px; font-weight: 650; margin: 0; letter-spacing: -0.015em; }
    .empty-desc { font-size: 11.5px; color: var(--agy-muted); margin: 0; max-width: 270px; line-height: 1.45; }
    .empty-actions {
      display: flex;
      flex-direction: column;
      gap: 6px;
      width: 100%;
      max-width: 248px;
      margin-top: 2px;
    }
    .empty-visual {
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      gap: 6px;
      padding: 6px 0 2px;
    }
    .empty-hint { font-size: 11px; color: var(--agy-muted); }

    .step-flow {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-wrap: wrap;
      gap: 5px;
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid var(--agy-border);
      background: var(--agy-surface-2);
      font-size: 10.5px;
      color: var(--agy-fg);
    }
    .step-item {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      white-space: nowrap;
    }
    .step-idx {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 15px;
      height: 15px;
      border-radius: 999px;
      font-size: 9.5px;
      font-weight: 700;
      background: rgba(43, 127, 255, 0.16);
      color: var(--agy-accent-2);
    }
    .step-sep { color: var(--agy-muted); opacity: 0.6; }

    .device-code-box {
      width: 100%;
      max-width: 240px;
      padding: 12px 14px;
      border-radius: 10px;
      border: 1px solid rgba(43, 127, 255, 0.38);
      background: rgba(43, 127, 255, 0.09);
      text-align: center;
      animation: agy-code-glow 2.4s ease-in-out infinite;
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

    /* Narrow sidebar responsiveness (280px and below) */
    @media (max-width: 295px) {
      .token-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 8px; }
      .hero-spend { font-size: 23px; }
      .ready-actions { grid-template-columns: 1fr; }
      .footer-bar { grid-template-columns: 1fr 1fr; }
      .footer-bar .footer-cli { grid-column: 1 / -1; }
    }
    @media (max-width: 249px) {
      .budget-grid { grid-template-columns: 1fr; }
      .hero-main { flex-direction: column; align-items: flex-start; }
    }

    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after {
        animation: none !important;
        transition: none !important;
      }
    }
  `;

  const script = `
    (function () {
      const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;

      function switchTab(nextTab, notifyHost) {
        if (!nextTab) return;
        const tabBtns = document.querySelectorAll('[data-tab]');
        const panels = document.querySelectorAll('[data-tab-panel]');
        let matched = false;
        tabBtns.forEach(function (btn) {
          const isMatch = btn.getAttribute('data-tab') === nextTab;
          if (isMatch) matched = true;
          btn.classList.toggle('active', isMatch);
          btn.setAttribute('aria-selected', isMatch ? 'true' : 'false');
        });
        if (!matched) return;
        panels.forEach(function (panel) {
          const isMatch = panel.getAttribute('data-tab-panel') === nextTab;
          panel.classList.toggle('is-hidden', !isMatch);
          panel.classList.remove('tab-enter');
          if (isMatch) {
            void panel.offsetWidth;
            panel.classList.add('tab-enter');
          }
        });
        if (notifyHost && vscode) {
          vscode.postMessage({ type: 'setTab', tab: nextTab });
        }
      }

      function applyCallFilter(filterKey) {
        const chips = document.querySelectorAll('[data-call-filter]');
        chips.forEach(function (chip) {
          const active = chip.getAttribute('data-call-filter') === filterKey;
          chip.classList.toggle('active', active);
          chip.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        const rows = document.querySelectorAll('[data-call-action]');
        let visibleCount = 0;
        rows.forEach(function (row) {
          const action = row.getAttribute('data-call-action') || 'allowed';
          const show = filterKey === 'all' || action === filterKey;
          row.classList.toggle('is-hidden', !show);
          if (show) visibleCount += 1;
        });
        const emptyEl = document.querySelector('[data-filter-empty]');
        if (emptyEl) {
          emptyEl.classList.toggle('is-hidden', visibleCount > 0);
        }
      }

      function setBurnReadout(hitEl) {
        const chart = hitEl && hitEl.closest ? hitEl.closest('[data-burn-chart]') : null;
        if (!chart) return;
        const readout = chart.querySelector('[data-burn-readout]');
        const text = hitEl.getAttribute('data-burn-text');
        chart.querySelectorAll('[data-burn-day]').forEach(function (el) {
          el.classList.toggle('is-active', el === hitEl);
        });
        if (readout && text) {
          readout.textContent = text;
          readout.classList.add('is-hovering');
        }
      }

      function resetBurnReadout(chart) {
        if (!chart) return;
        const readout = chart.querySelector('[data-burn-readout]');
        chart.querySelectorAll('[data-burn-day]').forEach(function (el) {
          el.classList.remove('is-active');
        });
        if (readout) {
          readout.textContent = readout.getAttribute('data-burn-default') || '';
          readout.classList.remove('is-hovering');
        }
      }

      document.addEventListener('click', function (ev) {
        const target = ev.target && ev.target.closest
          ? ev.target.closest('[data-tab], [data-tab-jump], [data-call-filter], [data-call-toggle], [data-period], [data-action]')
          : null;
        if (!target) return;

        const tab = target.getAttribute('data-tab');
        if (tab) {
          switchTab(tab, true);
          return;
        }
        const jumpTab = target.getAttribute('data-tab-jump');
        if (jumpTab) {
          switchTab(jumpTab, true);
          return;
        }
        const filterKey = target.getAttribute('data-call-filter');
        if (filterKey) {
          applyCallFilter(filterKey);
          return;
        }
        if (target.hasAttribute('data-call-toggle')) {
          const card = target.closest('.call-card');
          const drawer = card ? card.querySelector('.call-drawer') : null;
          if (card && drawer) {
            const willOpen = drawer.classList.contains('is-hidden');
            drawer.classList.toggle('is-hidden', !willOpen);
            card.classList.toggle('is-open', willOpen);
            target.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
          }
          return;
        }
        const period = target.getAttribute('data-period');
        if (period) {
          if (vscode) vscode.postMessage({ type: 'setPeriod', period: period });
          return;
        }
        const action = target.getAttribute('data-action');
        if (action) {
          if (action === 'refresh') {
            target.classList.add('is-spinning');
          }
          if (vscode) {
            const payload = { type: action };
            if (action === 'requestTopUp') {
              const scopeAttr = target.getAttribute('data-scope');
              const teamIdAttr = target.getAttribute('data-team-id');
              const teamNameAttr = target.getAttribute('data-team-name');
              if (scopeAttr) payload.scope = scopeAttr;
              if (teamIdAttr) payload.teamId = teamIdAttr;
              if (teamNameAttr) payload.teamName = teamNameAttr;
            }
            vscode.postMessage(payload);
          }
        }
      });

      document.addEventListener('pointerover', function (ev) {
        const hit = ev.target && ev.target.closest ? ev.target.closest('[data-burn-day]') : null;
        if (hit) setBurnReadout(hit);
      });

      document.addEventListener('pointerout', function (ev) {
        const chart = ev.target && ev.target.closest ? ev.target.closest('[data-burn-chart]') : null;
        if (!chart) return;
        const related = ev.relatedTarget;
        if (!related || !chart.contains(related)) {
          resetBurnReadout(chart);
        }
      });

      document.addEventListener('focusin', function (ev) {
        const hit = ev.target && ev.target.closest ? ev.target.closest('[data-burn-day]') : null;
        if (hit) setBurnReadout(hit);
      });

      document.addEventListener('focusout', function (ev) {
        const chart = ev.target && ev.target.closest ? ev.target.closest('[data-burn-chart]') : null;
        if (!chart) return;
        const related = ev.relatedTarget;
        if (!related || !chart.contains(related)) {
          resetBurnReadout(chart);
        }
      });

      document.addEventListener('keydown', function (ev) {
        const tabBtn = ev.target && ev.target.closest ? ev.target.closest('[data-tab]') : null;
        if (!tabBtn) return;
        if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft') return;
        const allTabs = Array.from(document.querySelectorAll('[data-tab]'));
        const idx = allTabs.indexOf(tabBtn);
        if (idx < 0 || allTabs.length < 2) return;
        ev.preventDefault();
        const nextIdx = (idx + (ev.key === 'ArrowRight' ? 1 : -1) + allTabs.length) % allTabs.length;
        const nextBtn = allTabs[nextIdx];
        if (nextBtn) {
          nextBtn.focus();
          switchTab(nextBtn.getAttribute('data-tab'), true);
        }
      });
    })();
  `;

  const rootAnimCls = animate ? 'wrap agy-animate' : 'wrap';
  let bodyHtml = '';

  if (pendingSignIn) {
    const expiryText = formatPendingExpiry(pendingSignIn.expiresAt, nowMs);
    bodyHtml = `
      <div class="${rootAnimCls}">
        ${updateBannerHtml}
        <div class="empty-state anim-rise d-0">
          ${renderSceneGraphic('pending', { uidPrefix: 'sc-pend' })}
          <div class="brand-lockup">
            ${renderPlatformLogoSvg(18, 'pending')}
            <span>${escapeHtml(BRAND_PRIMARY)} <span class="brand-lockup-sub">${escapeHtml(BRAND_SECONDARY)}</span></span>
          </div>
          <h2 class="empty-title">Approve this device</h2>
          <p class="empty-desc">Match this code in the browser tab we opened.</p>
          <div class="device-code-box" aria-label="Device verification code">
            <span class="device-code mono">${escapeHtml(pendingSignIn.userCode || '')}</span>
          </div>
          <div class="pending-status">
            <span class="dot dot-live-warn"></span>
            <span>Waiting for approval${expiryText ? ` · ${escapeHtml(expiryText)}` : '…'}</span>
          </div>
          <div class="empty-actions">
            <button type="button" class="btn btn-primary" data-action="copyDeviceCode">${renderUiIconSvg('copy', 13)}Copy code</button>
            <button type="button" class="btn" data-action="reopenVerificationUrl">${renderUiIconSvg('external', 13)}Reopen browser</button>
            <button type="button" class="btn-link" data-action="cancelSignIn">Cancel</button>
          </div>
        </div>
      </div>
    `;
  } else if (!connected) {
    const escapedPreconfiguredHost = escapeHtml(preconfiguredHost);
    const hostPillHtml = preconfiguredHost
      ? `<span class="pill pill-accent host-pill" title="Pre-configured for ${escapedPreconfiguredHost}"><span class="host-pill-icon" aria-hidden="true">${renderUiIconSvg('shield', 11)}</span><span class="host-pill-text">Pre-configured for ${escapedPreconfiguredHost}</span></span>`
      : '';
    const disconnectedAuthFallback = (() => {
      const code = authError && typeof authError.code === 'string' ? authError.code.trim().toUpperCase() : '';
      const reason =
        authError && typeof authError.revokeReason === 'string'
          ? authError.revokeReason.trim().toLowerCase()
          : '';
      if (code === 'DEVICE_REVOKED' && (reason === 'max_devices_exceeded' || reason === 'inactivity_expired')) {
        return formatRenewalFailureMessage({ authError });
      }
      if (code === 'DEVICE_REVOKED') {
        return 'Previous device was signed out. Sign in again to reconnect.';
      }
      if (code === 'DEVICE_NOT_FOUND') {
        return 'Previous device registration was removed. Sign in again to reconnect.';
      }
      if (code === 'INVALID_REFRESH_TOKEN') {
        return 'Your saved sign-in is no longer valid. Sign in again to reconnect.';
      }
      if (code === 'REFRESH_TOKEN_REUSE' || code === 'TOKEN_REUSE_DETECTED') {
        return 'Previous session was signed out for security. Sign in again to reconnect.';
      }
      if (code === 'USER_INACTIVE') {
        return 'Your account is inactive. Contact your administrator, then sign in again.';
      }
      return 'Previous session ended. Sign in again to reconnect.';
    })();
    const disconnectedAuthMessage =
      (authError && authError.shortMessage) ||
      (authError && authError.code === 'DEVICE_REVOKED' && authError.revokeReason
        ? formatRenewalFailureMessage({ authError })
        : '') ||
      (authError && (authError.fix || authError.message)) ||
      disconnectedAuthFallback;
    const disconnectedAuthBannerHtml = authError
      ? renderTopStatusCard({
          kind: 'auth',
          tone: 'error',
          title: `Reconnect required${authError.code ? ` (${authError.code})` : ''}`,
          message: disconnectedAuthMessage,
          testId: 'disconnected-auth-banner',
          role: 'alert',
        })
      : '';
    const disconnectedUpdateFooterHtml = renderExtensionUpdatesCard(updateState, { compact: true });
    bodyHtml = `
      <div class="${rootAnimCls}">
        ${updateBannerHtml}
        ${disconnectedAuthBannerHtml}
        <div class="empty-state anim-rise d-0">
          ${renderSceneGraphic('disconnected', { uidPrefix: 'sc-disc' })}
          <div class="brand-lockup">
            ${renderPlatformLogoSvg(20, 'disc')}
            <span>${escapeHtml(BRAND_PRIMARY)} <span class="brand-lockup-sub">${escapeHtml(BRAND_SECONDARY)}</span></span>
          </div>
          <h2 class="empty-title">Connect to your team gateway</h2>
          <p class="empty-desc">Sign in once in your browser to use team models and track spend — no API keys needed.</p>
          ${hostPillHtml}
          <div class="step-flow" aria-label="Onboarding steps">
            <span class="step-item"><span class="step-idx mono">1</span>Sign in</span>
            <span class="step-sep">·</span>
            <span class="step-item"><span class="step-idx mono">2</span>Approve</span>
            <span class="step-sep">·</span>
            <span class="step-item"><span class="step-idx mono">3</span>Code</span>
          </div>
          <div class="empty-actions">
            <button type="button" class="btn btn-primary" data-action="signIn">Sign in with browser</button>
            <button type="button" class="btn" data-action="connectWithCode">Enter code or link</button>
            <button type="button" class="btn-link" data-action="openPortal">Open web portal</button>
          </div>
        </div>
        ${disconnectedUpdateFooterHtml}
      </div>
    `;
  } else {
    const metrics = resolveWindowMetrics(snapshot, period);
    const liveTokPerSec =
      local && local.liveTokensPerSec > 0 ? local.liveTokensPerSec : metrics.avgTokensPerSec;

    // Routing state resolution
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

    const copilotState = state.copilot && typeof state.copilot === 'object' ? state.copilot : null;
    const copilotReady = Boolean(
      copilotState &&
        (copilotState.state === 'ready' ||
          (copilotState.cli === 'ready' &&
            !['off', 'signed_out', 'remote', 'connecting'].includes(copilotState.state))),
    );
    const renewalFailed = Boolean(!authError && !hasValidToken && refreshError);
    const renewalMessage = renewalFailed
      ? formatRenewalFailureMessage({ clockSkewSec, authError: null })
      : '';
    const copilotOnlyReady = Boolean(
      routingExtensionMissing && copilotReady && hasValidToken && !authError && !externalDaemonStopped,
    );

    const routingRestarting = routingStatus === 'restarting';
    const noModels =
      routingModelCount === 0 && !routingReloadRecommended && !routingRestarting && !authError;
    const restartText = 'Restart to load gateway models';
    const noModelsText = 'No models are enabled for your team yet';
    const restartLabel =
      routing && routing.restartedVia === 'reloadWindow'
        ? 'Reload window'
        : routing && routing.restartedVia === 'restartExtensionHost'
          ? 'Restart extensions'
          : 'Restart Antigravity';
    const restartButtonHtml = `<button type="button" class="btn btn-primary" data-action="restartAntigravity">${restartLabel}</button>`;

    const modelCountText =
      routingModelCount !== null
        ? `${routingModelCount} ${routingModelCount === 1 ? 'model' : 'models'}`
        : '';
    const latencyText = routingLatencyMs !== null ? `${routingLatencyMs}ms` : '';

    // Effective routing severity for header pill & conditional action banner
    const routingNeedsAttention =
      routingStatus === 'restarting' ||
      routingReloadRecommended ||
      (routingExtensionMissing && !copilotOnlyReady) ||
      noModels ||
      routingStatus === 'error';

    // Sync clock for header live pill
    const syncClockHm = formatSyncClockHm(
      (snapshot && snapshot.lastCloudSyncAt) || (cloud && cloud.syncedAt),
    );
    const budgetStopState = resolveBudgetStopState(snapshot);
    const latestTopUpReq =
      cloud && cloud.latestTopUpRequest && typeof cloud.latestTopUpRequest === 'object'
        ? cloud.latestTopUpRequest
        : null;
    const budgetStopTitle = budgetStopState
      ? budgetStopState.scope === 'user_daily'
        ? 'Stopped for today'
        : budgetStopState.scope === 'org_monthly'
          ? 'Company budget used up'
          : 'Stopped for this month'
      : '';

    let healthPillTone = 'pill-ok';
    let healthDotClass = 'dot-live';
    let healthPillLabel = 'Live';
    let healthPillTitle = 'Connection healthy. Click to inspect routing and devices.';

    if (authError) {
      healthPillTone = 'pill-err';
      healthDotClass = 'dot-err';
      healthPillLabel = 'Error';
      healthPillTitle = authError.shortMessage || authError.message || 'Sign in again to reconnect.';
    } else if (renewalFailed) {
      healthPillTone = 'pill-err';
      healthDotClass = 'dot-err';
      healthPillLabel = 'Cannot renew';
      healthPillTitle = renewalMessage;
    } else if (!hasValidToken) {
      healthPillTone = 'pill-warn';
      healthDotClass = 'dot-warn';
      healthPillLabel = 'Sign-in expired';
      healthPillTitle = 'Waiting for a fresh sign-in token.';
    } else if (externalDaemonStopped) {
      healthPillTone = 'pill-err';
      healthDotClass = 'dot-err';
      healthPillLabel = 'Service stopped';
      healthPillTitle = 'The agy-connect service is stopped.';
    } else if (routingStatus === 'error') {
      healthPillTone = 'pill-err';
      healthDotClass = 'dot-err';
      healthPillLabel = 'Error';
      healthPillTitle = routingLastError || 'Gateway route check failed';
    } else if (budgetStopState) {
      healthPillTone = 'pill-err';
      healthDotClass = 'dot-err';
      healthPillLabel = 'Stopped';
      healthPillTitle = budgetStopTitle || 'Budget limit reached';
    } else if (routingReloadRecommended) {
      healthPillTone = 'pill-warn';
      healthDotClass = 'dot-warn';
      healthPillLabel = 'Restart';
      healthPillTitle = restartText;
    } else if (routingExtensionMissing && !copilotOnlyReady) {
      healthPillTone = 'pill-warn';
      healthDotClass = 'dot-warn';
      healthPillLabel = 'Check route';
      healthPillTitle = 'Install Google Antigravity to chat in VS Code';
    } else if (routingStatus === 'restarting') {
      healthPillTone = 'pill-warn';
      healthDotClass = 'dot-live-warn';
      healthPillLabel = 'Restarting';
      healthPillTitle = 'Restarting Antigravity…';
    } else if (noModels) {
      healthPillTone = 'pill-warn';
      healthDotClass = 'dot-warn';
      healthPillLabel = 'No models';
      healthPillTitle = noModelsText;
    } else if (modelCountText) {
      healthPillLabel = `Live · ${modelCountText}`;
      healthPillTitle = `Gateway active · ${modelCountText}${latencyText ? ` · ${latencyText}` : ''}`;
    } else if (snapshot && snapshot.stale) {
      healthPillTone = 'pill-warn';
      healthDotClass = 'dot-warn';
      healthPillLabel = syncClockHm ? `Stale · ${syncClockHm}` : 'Stale';
      healthPillTitle = 'Showing cached usage data';
    } else if (syncClockHm) {
      healthPillLabel = `Live · ${syncClockHm}`;
      healthPillTitle = `Synced at ${syncClockHm}`;
    }

    // Header identity (team name or user email, crisp ellipsis)
    const primaryIdentity = teamName || userEmail;
    const secondaryIdentity = teamName && userEmail && teamName !== userEmail ? userEmail : '';

    // Single reusable top status card (highest priority wins)
    const authCardMessage =
      authError && authError.shortMessage
        ? authError.shortMessage
        : authError &&
            (authError.code === 'DEVICE_REVOKED' || authError.code === 'INVALID_REFRESH_TOKEN') &&
            (authError.revokeReason || authError.code === 'INVALID_REFRESH_TOKEN')
          ? formatRenewalFailureMessage({ clockSkewSec, authError })
          : authError && (authError.fix || authError.message)
            ? authError.fix || authError.message
            : 'Sign in again to reconnect this device.';
    const authBannerHtml = authError
      ? renderTopStatusCard({
          kind: 'auth',
          tone: 'error',
          title: `Reconnect required${authError.code ? ` (${authError.code})` : ''}`,
          message: authCardMessage,
          role: 'alert',
          actionsHtml:
            '<button type="button" class="btn btn-primary" data-action="signIn">Reconnect device</button>',
        })
      : '';

    const renewalBannerHtml = renewalFailed
      ? renderTopStatusCard({
          kind: 'renewal',
          tone: 'error',
          title: 'Cannot renew your sign-in',
          message: renewalMessage,
          role: 'alert',
          actionsHtml:
            '<button type="button" class="btn btn-primary" data-action="refresh">Try again</button>' +
            '<button type="button" class="btn" data-action="signIn">Sign in again</button>',
        })
      : '';

    const serviceStoppedBannerHtml =
      !authError && !renewalFailed && externalDaemonStopped
        ? renderTopStatusCard({
            kind: 'service_stopped',
            tone: 'error',
            title: 'Service stopped',
            message: 'The agy-connect service is not running. Start it again to keep using company models.',
            role: 'alert',
            actionsHtml:
              '<button type="button" class="btn btn-primary" data-action="refresh">Check again</button>' +
              '<button type="button" class="btn" data-action="status">Connection details</button>',
          })
        : '';

    const cloudErrorBannerHtml =
      !authError && !renewalFailed && !externalDaemonStopped && snapshot && snapshot.lastCloudError
        ? renderTopStatusCard({
            kind: 'cloud_sync',
            tone: 'warn',
            title: 'Cloud sync paused',
            message: `Showing local data. ${snapshot.lastCloudError}`,
            role: 'status',
          })
        : '';

    let routingAttentionBannerHtml = '';
    if (!authError && !renewalFailed && !externalDaemonStopped && routingNeedsAttention) {
      if (routingStatus === 'restarting') {
        routingAttentionBannerHtml = renderTopStatusCard({
          kind: 'routing',
          tone: 'warn',
          title: 'Restarting Antigravity…',
          spinner: true,
          ariaLabel: 'Gateway routing status',
        });
      } else if (routingReloadRecommended) {
        routingAttentionBannerHtml = renderTopStatusCard({
          kind: 'routing',
          tone: 'warn',
          title: restartText,
          role: 'alert',
          ariaLabel: 'Gateway routing action required',
          extraHtml:
            modelCountText || latencyText
              ? `<div class="routing-metrics">
                    ${modelCountText ? `<span class="pill mono">${escapeHtml(modelCountText)} verified</span>` : ''}
                    ${latencyText ? `<span class="pill mono">${escapeHtml(latencyText)}</span>` : ''}
                  </div>`
              : '',
          actionsHtml: `${restartButtonHtml}<button type="button" class="btn" data-action="verifyRoute">Check connection</button>`,
        });
      } else if (routingExtensionMissing && !copilotOnlyReady) {
        routingAttentionBannerHtml = renderTopStatusCard({
          kind: 'routing',
          tone: 'warn',
          title: 'Install Google Antigravity to chat in VS Code',
          role: 'alert',
          ariaLabel: 'Gateway routing action required',
          actionsHtml:
            '<button type="button" class="btn btn-primary" data-action="installAntigravity">Install Antigravity</button>' +
            '<button type="button" class="btn" data-action="verifyRoute">Check connection</button>',
        });
      } else if (routingStatus === 'error') {
        const errTitle = routingLastError
          ? `Gateway route error: ${routingLastError}`
          : 'Gateway route check failed';
        routingAttentionBannerHtml = renderTopStatusCard({
          kind: 'routing',
          tone: 'error',
          title: errTitle,
          role: 'alert',
          ariaLabel: 'Gateway routing error',
          actionsHtml:
            `<button type="button" class="btn btn-primary" data-action="verifyRoute">Check connection</button>` +
            `<button type="button" class="btn" data-action="restartAntigravity">${restartLabel}</button>`,
        });
      } else if (noModels) {
        routingAttentionBannerHtml = renderTopStatusCard({
          kind: 'routing',
          tone: 'warn',
          title: noModelsText,
          message: 'Ask your administrator to enable one, then check again.',
          ariaLabel: 'Gateway models',
          actionsHtml:
            '<button type="button" class="btn btn-primary" data-action="verifyRoute">Check again</button>',
        });
      }
    }

    let budgetStatusCardHtml = '';
    if (!authError && !renewalFailed && !externalDaemonStopped) {
      if (latestTopUpReq && latestTopUpReq.status === 'pending') {
        const amtText = formatCompactUsd(latestTopUpReq.requestedUsd);
        const askedTime = formatSyncClockHm(latestTopUpReq.createdAt);
        const pendingMsg = askedTime
          ? `You asked for $${amtText} more at ${askedTime}. You will see the answer here.`
          : `You asked for $${amtText} more. You will see the answer here.`;
        budgetStatusCardHtml = renderTopStatusCard({
          kind: 'budget_pending',
          tone: 'info',
          title: 'Waiting for approval',
          message: pendingMsg,
          testId: 'budget-status-card',
          role: 'status',
          dataAttrs: {
            'budget-state': 'pending',
            'request-id': latestTopUpReq.requestId || '',
          },
          extraHtml:
            '<div class="budget-steps" aria-label="Request progress">' +
            '<span class="budget-step is-done"><span class="budget-step-dot is-filled" aria-hidden="true"></span>Asked</span>' +
            '<span class="budget-step-line" aria-hidden="true"></span>' +
            '<span class="budget-step"><span class="budget-step-dot" aria-hidden="true"></span>Approved</span>' +
            '<span class="budget-step-line" aria-hidden="true"></span>' +
            '<span class="budget-step"><span class="budget-step-dot" aria-hidden="true"></span>Back to work</span>' +
            '</div>',
        });
      } else if (budgetStopState) {
        const resetPhrase = formatBudgetResetPhrase(budgetStopState.resetAtIso, budgetStopState.scope);
        let stopMessage = '';
        if (budgetStopState.scope === 'user_daily') {
          stopMessage =
            budgetStopState.spendUsd !== null &&
            budgetStopState.limitUsd !== null &&
            budgetStopState.limitUsd > 0
              ? `You used ${formatMoney(budgetStopState.spendUsd, currency)} of ${formatMoney(budgetStopState.limitUsd, currency, { compact: true })}, and your budget starts again ${resetPhrase}.`
              : `Your daily budget is used up, and it starts again ${resetPhrase}.`;
        } else if (budgetStopState.scope === 'user_monthly') {
          stopMessage =
            budgetStopState.spendUsd !== null &&
            budgetStopState.limitUsd !== null &&
            budgetStopState.limitUsd > 0
              ? `You used ${formatMoney(budgetStopState.spendUsd, currency)} of ${formatMoney(budgetStopState.limitUsd, currency, { compact: true })} this month, and your budget resets ${resetPhrase}.`
              : `Your monthly budget is used up, and it resets ${resetPhrase}.`;
        } else if (budgetStopState.scope === 'team_monthly') {
          const teamLabel = budgetStopState.teamName
            ? `The ${budgetStopState.teamName} budget`
            : 'Your team budget';
          stopMessage = `${teamLabel} for this month is used up, and it resets ${resetPhrase}.`;
        } else if (budgetStopState.scope === 'bu_monthly') {
          const buLabel = budgetStopState.scopeName
            ? `The ${budgetStopState.scopeName} budget`
            : 'Your business unit budget';
          stopMessage = `${buLabel} for this month is used up, and it resets ${resetPhrase}.`;
        } else {
          stopMessage = budgetStopState.resetAtIso
            ? `The company budget for this month is used up, and it resets ${resetPhrase}. Your admins have been told.`
            : 'The company budget for this month is used up. Your admins have been told.';
        }
        const scopeAttr = ` data-scope="${escapeHtml(budgetStopState.scope)}"`;
        const teamIdAttr = budgetStopState.teamId
          ? ` data-team-id="${escapeHtml(budgetStopState.teamId)}"`
          : '';
        const teamNameAttr = budgetStopState.teamName
          ? ` data-team-name="${escapeHtml(budgetStopState.teamName)}"`
          : '';
        const stopActionsHtml =
          budgetStopState.scope === 'org_monthly'
            ? '<button type="button" class="btn budget-card-btn" data-action="openPortal">Open portal</button>'
            : `<button type="button" class="btn btn-primary budget-card-btn" data-action="requestTopUp"${scopeAttr}${teamIdAttr}${teamNameAttr}>Ask for more</button>` +
              '<button type="button" class="btn budget-card-btn" data-action="openPortal">Open portal</button>';
        budgetStatusCardHtml = renderTopStatusCard({
          kind: 'budget_stopped',
          tone: 'error',
          title: budgetStopTitle,
          message: stopMessage,
          testId: 'budget-status-card',
          role: 'alert',
          dataAttrs: {
            'budget-state': 'stopped',
            'budget-scope': budgetStopState.scope,
          },
          extraHtml:
            '<div class="budget-stop-bar" aria-hidden="true"><span class="budget-stop-bar-fill"></span></div>',
          actionsHtml: stopActionsHtml,
        });
      }
    }

    const topStatusCardHtml =
      authBannerHtml ||
      renewalBannerHtml ||
      serviceStoppedBannerHtml ||
      updateBannerHtml ||
      routingAttentionBannerHtml ||
      budgetStatusCardHtml ||
      cloudErrorBannerHtml;

    // Zero-request Ready-to-Code card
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
      !authError &&
      !renewalFailed &&
      !externalDaemonStopped &&
      hasValidToken &&
      !routingReloadRecommended &&
      !routingRestarting &&
      !noModels &&
      !budgetStatusCardHtml &&
      totalObservedRequests === 0
        ? `
          <section class="card ready-card anim-rise d-0" aria-label="Ready to code">
            ${renderSceneGraphic('ready', { uidPrefix: 'sc-ready' })}
            <h3 class="ready-title">You're connected</h3>
            <p class="ready-desc">Send a prompt in Antigravity or run <span class="inline-code">agy</span> in a terminal. Live usage appears here.</p>
            <div class="ready-meta">
              <span class="pill mono">127.0.0.1:${escapeHtml(String(displayPort))}</span>
              <span class="pill">Config backed up</span>
            </div>
            <div class="ready-actions">
              <button type="button" class="btn btn-primary" data-action="openTestTerminal">${renderUiIconSvg('terminal', 13)}Run quick check</button>
              <button type="button" class="btn" data-action="copyTestCommand">${renderUiIconSvg('copy', 13)}Copy agy command</button>
            </div>
          </section>
        `
        : '';

    // Period Switcher + Live Pace Strip
    const periodButtonsHtml = PERIOD_KEYS.map(
      (k) =>
        `<button type="button" class="seg-btn${period === k ? ' active' : ''}" data-period="${k}" aria-pressed="${period === k ? 'true' : 'false'}">${PERIOD_LABELS[k]}</button>`,
    ).join('');
    const callsWord = metrics.requestCount === 1 ? 'call' : 'calls';
    const paceLabel =
      liveTokPerSec > 0
        ? `${metrics.requestCount} ${callsWord} · ${Math.round(liveTokPerSec)} tok/s`
        : `${metrics.requestCount} ${callsWord}`;

    // Hero Spend & Token Donut
    let heroSavingsPillHtml = '';
    if (metrics.cacheSavedUsd > 0) {
      const cachePctPart =
        metrics.cacheHitRatePct > 0 ? ` · ${Math.round(metrics.cacheHitRatePct)}% cached` : '';
      heroSavingsPillHtml = `<span class="pill pill-saved mono">Saved ${escapeHtml(formatMoney(metrics.cacheSavedUsd, currency))}${escapeHtml(cachePctPart)}</span>`;
    } else if (metrics.cacheHitRatePct > 0) {
      heroSavingsPillHtml = `<span class="pill pill-accent mono">${escapeHtml(String(Math.round(metrics.cacheHitRatePct)))}% cached</span>`;
    }

    const donutHtml = renderTokenDonutSvg(metrics, addDonutSegmentClass);

    // Daily-First Personal Allowance: render Today's Daily Allowance gauge card +
    // compact informational Month-to-date pill ("No personal monthly cap") unless an
    // explicit personal monthly ceiling (uncapped === false) is configured.
    const limitObjs = [];
    let mtdInfoSpendUsd = null;
    if (cloud && cloud.limits) {
      const dailyLim = cloud.limits.daily || null;
      const monthlyLim = cloud.limits.monthly || null;
      if (dailyLim) {
        limitObjs.push(dailyLim);
      }
      const hasExplicitMonthlyCap = Boolean(
        monthlyLim &&
          !monthlyLim.uncapped &&
          monthlyLim.limitUsd !== null &&
          monthlyLim.limitUsd !== undefined,
      );
      if (hasExplicitMonthlyCap) {
        limitObjs.push(monthlyLim);
      } else if (monthlyLim && typeof monthlyLim.spendUsd === 'number') {
        mtdInfoSpendUsd = Math.max(0, monthlyLim.spendUsd);
      } else if (cloud.windows && cloud.windows.month && typeof cloud.windows.month.spendUsd === 'number') {
        mtdInfoSpendUsd = Math.max(0, cloud.windows.month.spendUsd);
      }
    } else if (
      local &&
      (typeof local.lastHeaderSpendUsd === 'number' ||
        typeof local.lastHeaderDailySpendUsd === 'number')
    ) {
      if (typeof local.lastHeaderDailySpendUsd === 'number') {
        const dPct = typeof local.lastHeaderDailyPct === 'number' ? local.lastHeaderDailyPct : 0;
        const explicitDailyLimit =
          typeof local.lastHeaderDailyLimitUsd === 'number' && local.lastHeaderDailyLimitUsd > 0
            ? local.lastHeaderDailyLimitUsd
            : null;
        const derivedDailyLimit =
          explicitDailyLimit !== null
            ? explicitDailyLimit
            : dPct > 0
              ? (local.lastHeaderDailySpendUsd / dPct) * 100
              : null;
        const effectiveDailyPct =
          dPct > 0
            ? dPct
            : derivedDailyLimit && derivedDailyLimit > 0
              ? (local.lastHeaderDailySpendUsd / derivedDailyLimit) * 100
              : 0;
        limitObjs.push({
          scope: 'user_daily',
          label: 'Today',
          spendUsd: local.lastHeaderDailySpendUsd,
          limitUsd: derivedDailyLimit,
          uncapped: Boolean(local.lastHeaderDailyUncapped) || derivedDailyLimit === null,
          utilizationPct: effectiveDailyPct,
          remainingPct: Math.max(0, 100 - effectiveDailyPct),
          status:
            effectiveDailyPct >= 100
              ? 'blocked'
              : effectiveDailyPct >= 90
                ? 'downgraded'
                : effectiveDailyPct >= 70
                  ? 'warning'
                  : 'healthy',
        });
      }
      if (typeof local.lastHeaderSpendUsd === 'number') {
        const mPct = typeof local.lastHeaderPct === 'number' ? local.lastHeaderPct : 0;
        const uncapped = local.lastHeaderLimitUsd === null || !(local.lastHeaderLimitUsd > 0);
        if (!uncapped) {
          limitObjs.push({
            scope: 'user_monthly',
            label: 'This month',
            spendUsd: local.lastHeaderSpendUsd,
            limitUsd: local.lastHeaderLimitUsd,
            uncapped: false,
            utilizationPct: mPct,
            remainingPct: Math.max(0, 100 - mPct),
            status:
              mPct >= 100
                ? 'blocked'
                : mPct >= 90
                  ? 'downgraded'
                  : mPct >= 70
                    ? 'warning'
                    : 'healthy',
          });
        } else {
          mtdInfoSpendUsd = Math.max(0, local.lastHeaderSpendUsd);
        }
      }
    }

    const mtdInfoStripHtml =
      mtdInfoSpendUsd !== null
        ? `<div class="mtd-info-pill" data-mtd-info="true">
            <div class="mtd-info-left">
              <span class="mtd-info-label">This month:</span>
              <span class="mtd-info-val mono">${escapeHtml(formatMoney(mtdInfoSpendUsd, currency))}</span>
            </div>
            <span class="mtd-info-sub muted">No personal monthly cap</span>
          </div>`
        : '';

    const budgetTilesHtml =
      limitObjs.length > 0
        ? `<div class="budget-grid${limitObjs.length === 1 ? ' single-col' : ''}">${limitObjs
            .map((lim, idx) => renderBudgetGaugeTile(lim, currency, nowMs, addGaugeRingClass, idx))
            .join('')}</div>${mtdInfoStripHtml}`
        : mtdInfoStripHtml ||
          '<div class="empty-hint">Personal allowance appears after your first sync.</div>';

    const sharedPoolNotice = resolveSharedPoolNotice(cloud);
    const sharedPoolNoticeHtml = renderSharedPoolNotice(sharedPoolNotice);

    const dailyLimitObj = cloud && cloud.limits ? cloud.limits.daily : null;
    const dailyLimitUsd =
      dailyLimitObj &&
      !dailyLimitObj.uncapped &&
      typeof dailyLimitObj.limitUsd === 'number' &&
      Number.isFinite(dailyLimitObj.limitUsd) &&
      dailyLimitObj.limitUsd > 0
        ? dailyLimitObj.limitUsd
        : null;
    const dailyDowngradePct =
      dailyLimitObj &&
      typeof dailyLimitObj.downgradePct === 'number' &&
      Number.isFinite(dailyLimitObj.downgradePct) &&
      dailyLimitObj.downgradePct > 0
        ? dailyLimitObj.downgradePct
        : 90;

    const dailyBurnHtml = renderDailyBurnChart(
      cloud && cloud.dailyBurn14d,
      currency,
      dailyLimitUsd,
      dailyDowngradePct,
    );

    // Merged Recent Calls (up to 12)
    const recentCalls = mergeRecentCalls(snapshot, 12);
    const isRejectedCall = (c) =>
      c.budgetAction === 'blocked' ||
      c.budgetAction === 'rate_limited' ||
      c.budgetAction === 'policy_blocked' ||
      Boolean(c.errorCode) ||
      c.statusCode >= 400;
    const downgradedCount = recentCalls.filter((c) => c.budgetAction === 'downgraded').length;
    const blockedCount = recentCalls.filter(isRejectedCall).length;

    // TAB 1: OVERVIEW — Models used, Top tools, Latest 4 calls
    const topModels = cloud && Array.isArray(cloud.topModels) ? cloud.topModels.slice(0, 6) : [];
    const maxModelTokens = topModels.reduce((m, x) => Math.max(m, toSafeNumber(x.totalTokens, 0)), 1);
    const modelsHtml =
      topModels.length > 0
        ? topModels
            .map((m, idx) => {
              const disp = formatModelDisplay(m.modelId, {
                displayName: m.displayName,
                provider: m.provider,
                catalogNameMap,
              });
              const share = Math.max(
                0,
                Math.min(
                  100,
                  toSafeNumber(
                    m.spendSharePct,
                    (toSafeNumber(m.totalTokens, 0) / maxModelTokens) * 100,
                  ),
                ),
              );
              const widthCls = addWidthClass(Math.max(4, share));
              const delayCls = `d-${Math.min(7, idx)}`;
              return `
                <div class="lb-row" title="${escapeHtml(m.modelId || '')}">
                  <div class="lb-fill ${widthCls} ${delayCls}"></div>
                  <div class="lb-left">
                    ${renderModelIconBadge(m.modelId, disp.provider, 14)}
                    <span class="lb-name">${escapeHtml(disp.baseName)}</span>
                    ${disp.effortLabel ? `<span class="pill-effort">${escapeHtml(disp.effortLabel)}</span>` : ''}
                  </div>
                  <div class="lb-val mono">
                    <span class="lb-primary">${escapeHtml(formatMoney(m.spendUsd, currency))}</span>
                    <span class="lb-sub">${escapeHtml(formatTokensCompact(m.totalTokens || 0))} · ${escapeHtml(String(Math.round(share)))}%</span>
                  </div>
                </div>
              `;
            })
            .join('')
        : `<div class="empty-visual">${renderSceneGraphic('empty_list', { uidPrefix: 'sc-emodels' })}<div class="empty-hint">No model usage in this window.</div></div>`;

    const topTools = cloud && Array.isArray(cloud.topTools) ? cloud.topTools.slice(0, 6) : [];
    const maxToolInv = topTools.reduce((m, x) => Math.max(m, toSafeNumber(x.invocations, 0)), 1);
    const toolsHtml =
      topTools.length > 0
        ? topTools
            .map((t, idx) => {
              const inv = Math.max(0, Math.round(toSafeNumber(t.invocations, 0)));
              const widthPct = Math.max(6, Math.min(100, (inv / maxToolInv) * 100));
              const errs = Math.max(0, Math.round(toSafeNumber(t.errorCount, 0)));
              const widthCls = addWidthClass(widthPct);
              const delayCls = `d-${Math.min(7, idx)}`;
              const catLabel = formatToolCategoryLabel(t.category);
              return `
                <div class="lb-row">
                  <div class="lb-fill ${widthCls} ${delayCls}"></div>
                  <div class="lb-left">
                    <span class="tool-chip-icon" aria-hidden="true">${renderToolIconSvg(t.category, t.toolName, 13)}</span>
                    <span class="lb-name mono">${escapeHtml(t.toolName || 'tool')}</span>
                  </div>
                  <div class="lb-val-inline mono">
                    <span class="lb-primary">${escapeHtml(String(inv))}×</span>
                    ${
                      errs > 0
                        ? `<span class="lb-sub text-danger">${escapeHtml(String(errs))} err</span>`
                        : `<span class="lb-sub">${escapeHtml(catLabel)}</span>`
                    }
                  </div>
                </div>
              `;
            })
            .join('')
        : '<div class="empty-hint">No tool calls recorded yet.</div>';

    // Helper for formatting a call's display model name, honest block reason & status marker
    const formatCallRowData = (c) => {
      const servedDisp = formatModelDisplay(c.servedModel, {
        displayName: c.servedDisplayName,
        provider: c.provider,
        catalogNameMap,
      });
      const reqDisp = formatModelDisplay(c.requestedModel, {
        displayName: c.requestedDisplayName,
        catalogNameMap,
      });
      const isSwapped =
        Boolean(c.requestedModel && c.servedModel && c.requestedModel !== c.servedModel) &&
        reqDisp.baseName !== servedDisp.baseName;
      const modelTitleHtml = escapeHtml(servedDisp.baseName);
      const swappedNoteHtml = isSwapped
        ? `<div class="call-swap">Switched from ${escapeHtml(reqDisp.baseName)}</div>`
        : '';
      const effortHtml = servedDisp.effortLabel
        ? `<span class="pill-effort">${escapeHtml(servedDisp.effortLabel)}</span>`
        : '';

      const rejected = isRejectedCall(c);
      let statusIndicatorHtml = '<span class="dot dot-ok" title="Allowed"></span>';
      let blockInfo = null;
      const tool = c.isCopilot ? 'Copilot · ' : '';
      let metaHtml = `<div class="call-meta mono">${escapeHtml(`${tool}${formatTokensCompact(c.totalTokens)} · ${c.cachePct}% cache · ${formatMoney(c.costUsd, currency)}`)}</div>`;
      let drawerReasonHtml = '';
      let filterAction = c.budgetAction;

      if (rejected) {
        filterAction = 'blocked';
        const formatted = formatBlockReason({
          errorCode: c.errorCode,
          blockCategory: c.blockCategory,
          triggeredScope: c.triggeredScope,
          httpStatus: c.statusCode,
          budgetAction: c.budgetAction,
          retryAfterSec: c.retryAfterSec,
        });
        const category = c.blockCategory || formatted.category;
        const fullReason = c.blockReasonLabel || formatted.label;
        const badgeLabel =
          formatted.shortLabel && formatted.shortLabel !== 'Blocked'
            ? formatted.shortLabel
            : fullReason;
        const badgeCls =
          category === 'rate_limit'
            ? 'badge badge-ratelimit'
            : category === 'system'
              ? 'badge badge-system'
              : 'badge badge-block';
        statusIndicatorHtml = `<span class="${badgeCls}" title="${escapeHtml(fullReason)}">${escapeHtml(badgeLabel)}</span>`;
        blockInfo = { category, fullReason, badgeLabel };

        const reasonCls =
          category === 'rate_limit'
            ? 'call-reason call-reason-warn'
            : category === 'system'
              ? 'call-reason call-reason-muted'
              : 'call-reason';
        const detailParts = [fullReason];
        if (c.totalTokens > 0) {
          detailParts.push(`${formatTokensCompact(c.totalTokens)} tok`);
        }
        if (c.costUsd > 0) {
          detailParts.push(formatMoney(c.costUsd, currency));
        }
        metaHtml = `<div class="${reasonCls}" title="${escapeHtml(fullReason)}">${escapeHtml(tool + detailParts.join(' · '))}</div>`;

        const drawerCls =
          category === 'rate_limit' ? 'drawer-reason drawer-reason-warn' : 'drawer-reason';
        const codeSuffix = c.errorCode
          ? ` <span class="mono muted">(${escapeHtml(c.errorCode)})</span>`
          : '';
        drawerReasonHtml = `<div class="${drawerCls}">${escapeHtml(fullReason)}${codeSuffix}</div>`;
      } else if (c.budgetAction === 'downgraded') {
        statusIndicatorHtml = '<span class="badge badge-downgrade">Downgraded</span>';
      }

      const relTime = formatRelativeTime(c.timestamp, nowMs);
      return {
        servedDisp,
        modelTitleHtml,
        swappedNoteHtml,
        effortHtml,
        statusIndicatorHtml,
        metaHtml,
        drawerReasonHtml,
        filterAction,
        blockInfo,
        relTime,
      };
    };

    const previewCalls = recentCalls.slice(0, 4);
    const previewCallsHtml =
      previewCalls.length > 0
        ? `
          <div class="calls-list">
            ${previewCalls
              .map((c) => {
                const row = formatCallRowData(c);
                return `
                  <div class="call-preview-row">
                    <div class="call-icon-slot">${renderModelIconBadge(c.servedModel, row.servedDisp.provider, 14)}</div>
                    <div class="call-text">
                      <div class="call-row-head">
                        <div class="call-title-row">
                          <span class="call-model">${row.modelTitleHtml}</span>
                          ${row.effortHtml}
                        </div>
                        <div class="call-right">
                          ${row.statusIndicatorHtml}
                          <span class="mono muted text-xs">${escapeHtml(row.relTime)}</span>
                        </div>
                      </div>
                      ${row.swappedNoteHtml}
                      ${row.metaHtml}
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
          ${
            recentCalls.length > 4
              ? `<button type="button" class="see-all-btn" data-tab-jump="activity">See all ${escapeHtml(String(recentCalls.length))} calls &rarr;</button>`
              : ''
          }
        `
        : '<div class="empty-hint">Calls appear here as you code.</div>';

    // TAB 2: ACTIVITY — Filter chips + expandable full call list
    const activityListHtml =
      recentCalls.length > 0
        ? `
          <div class="calls-list">
            ${recentCalls
              .map((c) => {
                const row = formatCallRowData(c);
                const tokSum = Math.max(
                  1,
                  c.cachedInputTokens + c.inputTokens + c.outputTokens + c.thinkingTokens,
                );
                const wCache = addWidthClass((c.cachedInputTokens / tokSum) * 100);
                const wIn = addWidthClass((c.inputTokens / tokSum) * 100);
                const wOut = addWidthClass((c.outputTokens / tokSum) * 100);
                const wThink = addWidthClass((c.thinkingTokens / tokSum) * 100);
                const latencyStr = c.latencyMs > 0 ? `${c.latencyMs}ms` : '—';
                const speedStr = c.tokensPerSec > 0 ? `${Math.round(c.tokensPerSec)} tok/s` : '—';
                return `
                  <div class="call-card" data-call-action="${escapeHtml(row.filterAction)}">
                    <button type="button" class="call-summary" data-call-toggle aria-expanded="false">
                      <div class="call-icon-slot">${renderModelIconBadge(c.servedModel, row.servedDisp.provider, 14)}</div>
                      <div class="call-text">
                        <div class="call-row-head">
                          <div class="call-title-row">
                            <span class="call-model">${row.modelTitleHtml}</span>
                            ${row.effortHtml}
                          </div>
                          <div class="call-right">
                            ${row.statusIndicatorHtml}
                            <span class="mono muted text-xs">${escapeHtml(row.relTime)}</span>
                            <span class="call-chev" aria-hidden="true">${renderUiIconSvg('chevron', 12)}</span>
                          </div>
                        </div>
                        ${row.swappedNoteHtml}
                        ${row.metaHtml}
                      </div>
                    </button>
                    <div class="call-drawer is-hidden">
                      ${row.drawerReasonHtml}
                      <div class="mini-anatomy-bar" aria-label="Call token split">
                        <div class="seg-cached ${wCache}" title="Cached"></div>
                        <div class="seg-input ${wIn}" title="Input"></div>
                        <div class="seg-output ${wOut}" title="Output"></div>
                        <div class="seg-thinking ${wThink}" title="Thinking"></div>
                      </div>
                      <div class="drawer-grid mono">
                        <div class="drawer-kv"><span class="drawer-k">Input</span><span class="drawer-v">${escapeHtml(formatTokensCompact(c.inputTokens))}</span></div>
                        <div class="drawer-kv"><span class="drawer-k">Cached</span><span class="drawer-v">${escapeHtml(formatTokensCompact(c.cachedInputTokens))}</span></div>
                        <div class="drawer-kv"><span class="drawer-k">Thinking</span><span class="drawer-v">${escapeHtml(formatTokensCompact(c.thinkingTokens))}</span></div>
                        <div class="drawer-kv"><span class="drawer-k">Output</span><span class="drawer-v">${escapeHtml(formatTokensCompact(c.outputTokens))}</span></div>
                        <div class="drawer-kv"><span class="drawer-k">Latency</span><span class="drawer-v">${escapeHtml(latencyStr)}</span></div>
                        <div class="drawer-kv"><span class="drawer-k">Speed</span><span class="drawer-v">${escapeHtml(speedStr)}</span></div>
                      </div>
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
          <div class="empty-hint is-hidden" data-filter-empty>No calls match this filter.</div>
        `
        : `<div class="empty-visual">${renderSceneGraphic('empty_list', { uidPrefix: 'sc-ecalls' })}<div class="empty-hint">No recent calls yet.</div></div>`;

    // TAB 3: CONNECTION — Topology, routing actions, telemetry, devices, diagnostics
    let routingDotEl = '<span class="dot dot-ok"></span>';
    let routingSummaryText = 'Gateway proxy ready';
    let routingButtonsHtml = `
      <button type="button" class="btn" data-action="verifyRoute">Check connection</button>
      <button type="button" class="btn" data-action="restartAntigravity">${restartLabel}</button>
    `;

    let antigravityQuietHintHtml = '';
    if (externalDaemonStopped) {
      routingDotEl = '<span class="dot dot-err"></span>';
      routingSummaryText = 'The agy-connect service stopped';
      routingButtonsHtml = `
        <button type="button" class="btn btn-primary" data-action="refresh">Check again</button>
      `;
    } else if (routingStatus === 'restarting') {
      routingDotEl = '<span class="spinner-dot" aria-hidden="true"></span>';
      routingSummaryText = 'Restarting Antigravity…';
    } else if (routingReloadRecommended) {
      routingDotEl = '<span class="dot dot-warn"></span>';
      routingSummaryText = restartText;
      routingButtonsHtml = `
        ${restartButtonHtml}
        <button type="button" class="btn" data-action="verifyRoute">Check connection</button>
      `;
    } else if (routingExtensionMissing && copilotOnlyReady) {
      routingDotEl = '<span class="dot dot-live"></span>';
      routingSummaryText = 'Gateway routing active for Copilot';
      routingButtonsHtml = `
        <button type="button" class="btn" data-action="verifyRoute">Check connection</button>
      `;
      antigravityQuietHintHtml =
        '<div class="routing-note">Want Antigravity too? <button type="button" class="btn-link" data-action="installAntigravity">Install Google Antigravity</button>.</div>';
    } else if (routingExtensionMissing) {
      routingDotEl = '<span class="dot dot-warn"></span>';
      routingSummaryText = 'Install Google Antigravity to chat in VS Code';
      routingButtonsHtml = `
        <button type="button" class="btn btn-primary" data-action="installAntigravity">Install Antigravity</button>
        <button type="button" class="btn" data-action="verifyRoute">Check connection</button>
      `;
    } else if (routingStatus === 'error') {
      routingDotEl = '<span class="dot dot-err"></span>';
      routingSummaryText = routingLastError
        ? `Gateway route error: ${routingLastError}`
        : 'Gateway route check failed';
      routingButtonsHtml = `
        <button type="button" class="btn btn-primary" data-action="verifyRoute">Check connection</button>
        <button type="button" class="btn" data-action="restartAntigravity">${restartLabel}</button>
      `;
    } else if (noModels) {
      routingDotEl = '<span class="dot dot-warn"></span>';
      routingSummaryText = noModelsText;
    } else if (routingStatus === 'active' || routingModelCount !== null) {
      routingDotEl = '<span class="dot dot-live"></span>';
      routingSummaryText = 'Gateway routing active';
    }

    const topoStatus = externalDaemonStopped
      ? 'error'
      : routingReloadRecommended || noModels
        ? 'reload_needed'
        : routingExtensionMissing && !copilotOnlyReady
          ? 'extension_missing'
          : routingStatus === 'idle' || copilotOnlyReady
            ? 'active'
            : routingStatus;

    // Telemetry & workspace card
    const otlpEventsSent = Math.max(0, Math.round(toSafeNumber(local && local.otlpEventsSent, 0)));
    const lastOtlpAt = local && typeof local.lastOtlpAt === 'string' ? local.lastOtlpAt : null;
    const otlpEnabled = state.otlpEnabled !== undefined ? Boolean(state.otlpEnabled) : true;
    const repoSlug =
      typeof state.repoSlug === 'string' && state.repoSlug.trim() ? state.repoSlug.trim() : '';
    const projectTag =
      typeof state.projectTag === 'string' && state.projectTag.trim() ? state.projectTag.trim() : '';
    const otlpDotClass = otlpEnabled ? 'dot-live' : 'dot-muted';
    const otlpStatusText = otlpEnabled ? 'Telemetry active' : 'Telemetry off';
    const otlpTitle =
      otlpEnabled && lastOtlpAt
        ? `Last telemetry export ${formatRelativeTime(lastOtlpAt, nowMs)}`
        : otlpEnabled
          ? 'Local OTLP telemetry routed via loopback proxy'
          : 'Telemetry disabled in settings';
    const workspaceLabel = repoSlug || projectTag;
    const workspaceTitle =
      repoSlug && projectTag
        ? `Repo: ${repoSlug} · Project: ${projectTag}`
        : repoSlug
          ? `Repo: ${repoSlug}`
          : projectTag
            ? `Project: ${projectTag}`
            : '';

    // Enrolled devices with OS icons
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
                    <span class="os-chip-icon" aria-hidden="true">${renderDeviceOsIconSvg(d.os, 14)}</span>
                    <span class="dev-name">${name}</span>
                    ${d.isCurrentDevice ? '<span class="this-dev">This device</span>' : ''}
                  </span>
                  <span class="mono muted text-xs">${platform}${d.lastSeenAt ? ` · ${escapeHtml(formatRelativeTime(d.lastSeenAt, nowMs))}` : ''}</span>
                </div>
              `;
            })
            .join('')
        : '<div class="empty-hint">Syncing your devices…</div>';

    bodyHtml = `
      <div class="${rootAnimCls}">
        <header class="compact-header">
          <div class="hdr-identity">
            ${renderPlatformLogoSvg(20, 'connected')}
            <div class="hdr-stack">
              <span class="hdr-primary" title="${escapeHtml(primaryIdentity)}">${escapeHtml(primaryIdentity)}</span>
              ${secondaryIdentity ? `<span class="hdr-secondary" title="${escapeHtml(secondaryIdentity)}">${escapeHtml(secondaryIdentity)}</span>` : ''}
            </div>
          </div>
          <div class="hdr-right">
            <button type="button" class="health-pill ${healthPillTone}" data-tab-jump="connection" title="${escapeHtml(healthPillTitle)}">
              <span class="dot ${healthDotClass}"></span>
              <span>${escapeHtml(healthPillLabel)}</span>
            </button>
            <button type="button" class="icon-only-btn" data-action="refresh" aria-label="Refresh usage" title="Refresh usage">
              ${renderUiIconSvg('refresh', 13)}
            </button>
          </div>
        </header>

        ${topStatusCardHtml}
        ${readyCardHtml}

        <div class="switcher-row">
          <div class="segmented" role="group" aria-label="Usage period">
            ${periodButtonsHtml}
          </div>
          <span class="pace-pill mono">${escapeHtml(paceLabel)}</span>
        </div>

        <section class="card hero-card anim-rise d-0" aria-label="Usage summary">
          <div class="hero-main">
            <div class="hero-left">
              <div class="hero-eyebrow">${escapeHtml(PERIOD_EYEBROWS[period])}</div>
              <div class="hero-spend mono">${escapeHtml(formatMoney(metrics.spendUsd, currency))}</div>
              <div class="hero-tokens-sub mono" title="${escapeHtml(formatTokensFull(metrics.totalTokens))} tokens">${escapeHtml(formatTokensFull(metrics.totalTokens))} tokens</div>
              ${heroSavingsPillHtml}
            </div>
            ${donutHtml}
          </div>
          <div class="token-strip" aria-label="Token breakdown">
            <div class="tok-chip">
              <span class="tok-chip-label"><span class="swatch seg-cached"></span>Cached</span>
              <span class="tok-chip-val mono">${escapeHtml(formatTokensCompact(metrics.cachedInputTokens))}</span>
            </div>
            <div class="tok-chip">
              <span class="tok-chip-label"><span class="swatch seg-input"></span>Input</span>
              <span class="tok-chip-val mono">${escapeHtml(formatTokensCompact(metrics.inputTokens))}</span>
            </div>
            <div class="tok-chip">
              <span class="tok-chip-label"><span class="swatch seg-output"></span>Output</span>
              <span class="tok-chip-val mono">${escapeHtml(formatTokensCompact(metrics.outputTokens))}</span>
            </div>
            <div class="tok-chip">
              <span class="tok-chip-label"><span class="swatch seg-thinking"></span>Thinking</span>
              <span class="tok-chip-val mono">${escapeHtml(formatTokensCompact(metrics.thinkingTokens))}</span>
            </div>
          </div>
        </section>

        <section class="card budget-card anim-rise d-1" aria-label="Personal allowance and daily spend">
          <div class="section-head">
            <span>Personal allowance</span>
            <span class="pill mono">${escapeHtml(currency.code || 'USD')}</span>
          </div>
          ${budgetTilesHtml}
          ${sharedPoolNoticeHtml}
          ${dailyBurnHtml}
        </section>

        <nav class="tab-bar" role="tablist" aria-label="Usage sections">
          <button type="button" class="tab-btn${selectedTab === 'overview' ? ' active' : ''}" role="tab" aria-selected="${selectedTab === 'overview' ? 'true' : 'false'}" data-tab="overview">Overview</button>
          <button type="button" class="tab-btn${selectedTab === 'activity' ? ' active' : ''}" role="tab" aria-selected="${selectedTab === 'activity' ? 'true' : 'false'}" data-tab="activity">Activity${recentCalls.length > 0 ? `<span class="tab-count mono">${escapeHtml(String(recentCalls.length))}</span>` : ''}</button>
          <button type="button" class="tab-btn${selectedTab === 'connection' ? ' active' : ''}" role="tab" aria-selected="${selectedTab === 'connection' ? 'true' : 'false'}" data-tab="connection">${routingNeedsAttention ? '<span class="dot dot-warn"></span>' : ''}Connection</button>
        </nav>

        <div class="tab-panel${selectedTab === 'overview' ? '' : ' is-hidden'}" data-tab-panel="overview" role="tabpanel" aria-label="Overview">
          <section class="card" aria-label="Models used">
            <div class="section-head">
              <span>Models used</span>
              <span class="section-count mono">${escapeHtml(String(topModels.length))}</span>
            </div>
            <div class="lb-list">${modelsHtml}</div>
          </section>

          <section class="card" aria-label="Top tools">
            <div class="section-head">
              <span>Top tools</span>
              <span class="section-count mono">${escapeHtml(String(topTools.length))}</span>
            </div>
            <div class="lb-list">${toolsHtml}</div>
          </section>

          <section class="card" aria-label="Latest activity">
            <div class="section-head">
              <span>Latest activity</span>
              <span class="section-count mono">${escapeHtml(String(recentCalls.length))}</span>
            </div>
            ${previewCallsHtml}
          </section>
        </div>

        <div class="tab-panel${selectedTab === 'activity' ? '' : ' is-hidden'}" data-tab-panel="activity" role="tabpanel" aria-label="Activity">
          <section class="card" aria-label="Recent activity feed">
            <div class="filter-row" role="group" aria-label="Filter calls">
              <button type="button" class="filter-chip active" data-call-filter="all" aria-pressed="true">All (${escapeHtml(String(recentCalls.length))})</button>
              <button type="button" class="filter-chip" data-call-filter="downgraded" aria-pressed="false">Downgraded (${escapeHtml(String(downgradedCount))})</button>
              <button type="button" class="filter-chip" data-call-filter="blocked" aria-pressed="false">Blocked (${escapeHtml(String(blockedCount))})</button>
            </div>
            ${activityListHtml}
          </section>
        </div>

        <div class="tab-panel${selectedTab === 'connection' ? '' : ' is-hidden'}" data-tab-panel="connection" role="tabpanel" aria-label="Connection">
          <section class="card" aria-label="Gateway routing">
            <div class="section-head">
              <span>Gateway routing</span>
              ${routingTargetLabel ? `<span class="pill">${escapeHtml(routingTargetLabel)}</span>` : ''}
            </div>
            <div class="topo-wrap">
              ${renderSceneGraphic('topology', { uidPrefix: 'sc-topo', status: topoStatus, port: displayPort })}
            </div>
            <div class="routing-status-row">
              ${routingDotEl}
              <span class="routing-status-text">${escapeHtml(routingSummaryText)}</span>
            </div>
            ${
              modelCountText || latencyText
                ? `<div class="routing-metrics">
                    ${modelCountText ? `<span class="pill mono">${escapeHtml(modelCountText)}</span>` : ''}
                    ${latencyText ? `<span class="pill mono">${escapeHtml(latencyText)}</span>` : ''}
                  </div>`
                : ''
            }
            <div class="routing-actions">
              ${routingButtonsHtml}
            </div>
            <div class="routing-note">Disconnecting or uninstalling restores your default models automatically.</div>
            <div class="routing-note">The agy CLI and desktop app route through the gateway while VS Code is open. Install agy-connect to keep them routed after closing VS Code.</div>
            ${antigravityQuietHintHtml}
          </section>

          ${renderCopilotCard(state.copilot)}
          ${renderClaudeCodeCard(state.claudeCode)}
          ${renderCodexCard(state.codex)}

          <section class="card" aria-label="Telemetry and workspace">
            <div class="telemetry-row" title="${escapeHtml(otlpTitle)}">
              <span class="telemetry-left">
                <span class="dot ${otlpDotClass}"></span>
                <span>${escapeHtml(otlpStatusText)}</span>
              </span>
              <span class="pill mono">${otlpEventsSent > 0 ? `${escapeHtml(String(otlpEventsSent))} sent` : `:${escapeHtml(String(displayPort))}`}</span>
            </div>
            ${
              workspaceLabel
                ? `<div class="telemetry-meta"><span class="telemetry-repo" title="${escapeHtml(workspaceTitle)}">${escapeHtml(workspaceLabel)}</span></div>`
                : ''
            }
          </section>

          <section class="card" aria-label="Your devices">
            <div class="section-head">
              <span>Your devices</span>
              <span class="section-count mono">${escapeHtml(String(devices.length))}</span>
            </div>
            <div>${devicesHtml}</div>
          </section>

          ${renderExtensionUpdatesCard(updateState, { compact: false })}

          <div class="diag-strip">
            <button type="button" class="btn" data-action="copyCliCmd">${renderUiIconSvg('copy', 13)}Copy CLI command</button>
            <button type="button" class="btn" data-action="status">${renderUiIconSvg('shield', 13)}Connection details</button>
          </div>
        </div>

        <footer class="footer-bar">
          ${budgetStopState && budgetStopState.scope === 'org_monthly' ? '' : '<button type="button" class="btn btn-primary" data-action="requestTopUp">Request budget</button>'}
          <button type="button" class="btn" data-action="openPortal">Open portal</button>
          <button type="button" class="btn footer-cli" data-action="copyCliCmd">CLI</button>
        </footer>
      </div>
    `;
  }

  const finalStyles =
    dynamicRules.length > 0 ? `${baseStyles}\n    ${dynamicRules.join('\n    ')}` : baseStyles;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <title>${escapeHtml(PANEL_TITLE)}</title>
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
 * Persists both `selectedPeriod` and `selectedTab` across refreshes, updates `selectedTab`
 * silently without causing a full HTML flicker, and defaults `refresh()` to `animate: false`
 * for calm background polling.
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
  let lastVisible = false;
  let selectedPeriod = 'today';
  let selectedTab = 'overview';

  function isVisible() {
    const viewVisible = Boolean(
      activeView && (activeView.visible !== undefined ? activeView.visible : true),
    );
    const panelVisible = Boolean(
      activePanel && (activePanel.visible !== undefined ? activePanel.visible : true),
    );
    return viewVisible || panelVisible;
  }

  function notifyVisibility() {
    const next = isVisible();
    if (next === lastVisible) return;
    lastVisible = next;
    if (typeof onAction === 'function') {
      Promise.resolve(onAction({ type: 'visibilityChanged', visible: next })).catch(() => {});
    }
  }

  function buildHtml({ animate = false } = {}) {
    const snap = typeof getUsageSnapshot === 'function' ? getUsageSnapshot() : null;
    const baseState = typeof getUiState === 'function' ? getUiState() : {};
    return renderUsageWebviewHtml(snap, {
      nonce: resolveNonce(),
      state: {
        ...baseState,
        period: selectedPeriod,
        tab: selectedTab,
        animate: Boolean(animate),
      },
    });
  }

  function renderInto(webview, opts = {}) {
    if (!webview) return;
    webview.html = buildHtml(opts);
  }

  function refresh(opts = {}) {
    const animate = Boolean(opts && opts.animate);
    if (activeView && activeView.webview) {
      renderInto(activeView.webview, { animate });
    }
    if (activePanel && activePanel.webview) {
      renderInto(activePanel.webview, { animate });
    }
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'setTab' && TAB_KEYS.includes(msg.tab)) {
      selectedTab = msg.tab;
      return;
    }
    if (msg.type === 'setPeriod' && PERIOD_KEYS.includes(msg.period)) {
      selectedPeriod = msg.period;
      refresh({ animate: true });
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
    renderInto(webviewView.webview, { animate: true });

    if (typeof webviewView.webview.onDidReceiveMessage === 'function') {
      webviewView.webview.onDidReceiveMessage(handleMessage);
    }
    if (typeof webviewView.onDidChangeVisibility === 'function') {
      webviewView.onDidChangeVisibility(() => {
        notifyVisibility();
      });
    }
    if (typeof webviewView.onDidDispose === 'function') {
      webviewView.onDidDispose(() => {
        if (activeView === webviewView) {
          activeView = null;
          notifyVisibility();
        }
      });
    }
    notifyVisibility();
    if (typeof onAction === 'function') {
      Promise.resolve(onAction({ type: 'viewOpened' })).catch(() => {});
    }
  }

  function setActivePanel(panel) {
    activePanel = panel;
    if (panel && panel.webview) {
      renderInto(panel.webview, { animate: true });
      if (typeof panel.webview.onDidReceiveMessage === 'function') {
        panel.webview.onDidReceiveMessage(handleMessage);
      }
      if (typeof panel.onDidChangeViewState === 'function') {
        panel.onDidChangeViewState(() => {
          notifyVisibility();
        });
      }
      if (typeof panel.onDidDispose === 'function') {
        panel.onDidDispose(() => {
          if (activePanel === panel) {
            activePanel = null;
            notifyVisibility();
          }
        });
      }
    }
    notifyVisibility();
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
    notifyVisibility();
  }

  return {
    resolveWebviewView,
    refresh,
    setActivePanel,
    getActivePanel,
    isVisible,
    getSelectedPeriod: () => selectedPeriod,
    getSelectedTab: () => selectedTab,
    dispose,
  };
}

/**
 * Opens or reveals the standalone AI Enterprise Gateway Usage WebviewPanel editor tab.
 * @param {{
 *   vscodeApi: any,
 *   provider: ReturnType<typeof createUsageViewProvider>
 * }} options
 */
function openUsagePanel({ vscodeApi, provider }) {
  if (!vscodeApi || !vscodeApi.window || typeof vscodeApi.window.createWebviewPanel !== 'function') {
    return null;
  }
  const existing =
    provider && typeof provider.getActivePanel === 'function' ? provider.getActivePanel() : null;
  if (existing && typeof existing.reveal === 'function') {
    existing.reveal();
    provider.refresh({ animate: true });
    return existing;
  }

  const viewCol =
    vscodeApi.ViewColumn && vscodeApi.ViewColumn.Beside !== undefined
      ? vscodeApi.ViewColumn.Beside
      : 2;
  const panel = vscodeApi.window.createWebviewPanel(
    'agyConnect.usagePanel',
    PANEL_TITLE,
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
  TAB_KEYS,
  escapeHtml,
  resolveNonce,
  formatTokensCompact,
  formatTokensFull,
  formatMoney,
  formatResetCountdown,
  formatResetShort,
  formatRelativeTime,
  formatBudgetTileTitle,
  resolveBudgetStopState,
  resolveSharedPoolNotice,
  formatSharedPoolNoticeText,
  renderUpdateBanner,
  renderExtensionUpdatesCard,
  renderDailyBurnChart,
  buildModelCatalogMap,
  mergeRecentCalls,
  resolveWindowMetrics,
  formatRenewalFailureMessage,
  renderTopStatusCard,
  renderUsageWebviewHtml,
  createUsageViewProvider,
  openUsagePanel,
};
