import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BusinessUnitNode,
  HierarchyTreeResponse,
  IssueKeyResponse,
  IssuedKey,
  OpsSettings,
  OrgNode,
  TeamNode,
  TokenExchangeResponse,
  UserNode,
} from '@agy/shared';
import {
  Check,
  Copy,
  KeyRound,
  PlusCircle,
  RefreshCw,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import {
  exchangeOidcToken,
  getHierarchy,
  getIssuedKeys,
  getOpsSettings,
  issuePersonalKey,
  revokePersonalKey,
} from '../api/client';
import { BudgetBar } from '../components/BudgetBar';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import { BudgetStatusTag, StatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { TopUpDrawer, type TopUpDrawerTarget } from '../components/TopUpDrawer';
import {
  formatCurrency,
  formatDateTime,
  formatPercent,
  formatRoleLabel,
} from '../utils/format';

type SetupOsTab = 'unix' | 'windows' | 'jetbrains';

interface FlattenedUser {
  user: UserNode;
  team: TeamNode;
  bu: BusinessUnitNode;
  org: OrgNode;
}

export function DeveloperPortalPage() {
  const { pushToast } = useToast();
  const [tree, setTree] = useState<HierarchyTreeResponse | null>(null);
  const [opsSettings, setOpsSettings] = useState<OpsSettings | null>(null);
  const [userKeys, setUserKeys] = useState<IssuedKey[]>([]);
  const [selectedUserId, setSelectedUserId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Phase 1 Key Issuance
  const [keyAlias, setKeyAlias] = useState('macbook-pro-antigravity');
  const [durationDays, setDurationDays] = useState('30');
  const [issuingKey, setIssuingKey] = useState(false);
  const [issuedResult, setIssuedResult] = useState<IssueKeyResponse | null>(null);
  const [setupOs, setSetupOs] = useState<SetupOsTab>('unix');
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  // Phase 2 Loopback Token Broker
  const [exchanging, setExchanging] = useState(false);
  const [brokerResult, setBrokerResult] = useState<TokenExchangeResponse | null>(null);
  const [copiedBroker, setCopiedBroker] = useState(false);

  // Request Top-Up Drawer
  const [topUpTarget, setTopUpTarget] = useState<TopUpDrawerTarget | null>(null);

  const loadHierarchy = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const [h, ops] = await Promise.all([getHierarchy(), getOpsSettings().catch(() => null)]);
      setTree(h);
      if (ops) setOpsSettings(ops);
      setSelectedUserId((prev) => {
        if (prev) return prev;
        const users: UserNode[] = [];
        for (const org of h.organizations) {
          for (const bu of org.businessUnits) {
            for (const team of bu.teams) {
              for (const u of team.users) users.push(u);
            }
          }
        }
        const preferred =
          users.find((u) => u.userStatus === 'active' && u.role === 'developer') ?? users[0];
        return preferred?.userId ?? '';
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Developer Portal');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadHierarchy(false);
  }, [loadHierarchy]);

  const loadUserKeys = useCallback(async (uid: string) => {
    if (!uid) return;
    try {
      const k = await getIssuedKeys(uid);
      setUserKeys(k);
    } catch {
      setUserKeys([]);
    }
  }, []);

  useEffect(() => {
    if (selectedUserId) {
      setIssuedResult(null);
      setBrokerResult(null);
      void loadUserKeys(selectedUserId);
    }
  }, [selectedUserId, loadUserKeys]);

  const flatUsers = useMemo<FlattenedUser[]>(() => {
    if (!tree) return [];
    const list: FlattenedUser[] = [];
    for (const org of tree.organizations) {
      for (const bu of org.businessUnits) {
        for (const team of bu.teams) {
          for (const user of team.users) {
            list.push({ user, team, bu, org });
          }
        }
      }
    }
    return list;
  }, [tree]);

  const currentCtx = useMemo(
    () => flatUsers.find((f) => f.user.userId === selectedUserId) ?? flatUsers[0] ?? null,
    [flatUsers, selectedUserId],
  );

  async function handleGeneratePhase1Key(e: React.FormEvent) {
    e.preventDefault();
    if (!currentCtx) return;
    setIssuingKey(true);
    try {
      const res = await issuePersonalKey({
        userId: currentCtx.user.userId,
        alias: keyAlias.trim() || 'antigravity-dev-key',
        durationDays: Math.max(1, Math.min(90, Math.round(Number(durationDays) || 30))),
      });
      setIssuedResult(res);
      pushToast({
        variant: 'success',
        title: `Issued ${durationDays}-day virtual key`,
        description: `Bound to ${res.hierarchy.buId} / ${res.hierarchy.teamId}. Copy now — shown once.`,
      });
      await loadUserKeys(currentCtx.user.userId);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Key issuance failed',
        description: err instanceof Error ? err.message : 'Unable to generate virtual key',
      });
    } finally {
      setIssuingKey(false);
    }
  }

  async function handleTestPhase2Exchange() {
    if (!currentCtx) return;
    setExchanging(true);
    try {
      const demoPrefix =
        currentCtx.user.idpProvider === 'gcp_cloud_identity' ? 'gcp-demo' : 'entra-demo';
      const res = await exchangeOidcToken({
        userId: currentCtx.user.userId,
        email: currentCtx.user.email,
        idpProvider: currentCtx.user.idpProvider,
        oidcToken: `${demoPrefix}:${currentCtx.user.email}`,
      });
      setBrokerResult(res);
      pushToast({
        variant: 'success',
        title: 'Minted 4-hour memory-only ephemeral key',
        description: `Loopback broker TTL: ${Math.round(res.ttlSeconds / 3600)}h · Zero static key persisted to disk.`,
      });
      await loadUserKeys(currentCtx.user.userId);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'OIDC token exchange failed',
        description: err instanceof Error ? err.message : 'Unable to reach /api/v1/auth/exchange',
      });
    } finally {
      setExchanging(false);
    }
  }

  async function handleRevokeSingleKey(keyId: string) {
    if (!currentCtx) return;
    try {
      await revokePersonalKey(keyId);
      pushToast({
        variant: 'info',
        title: 'Personal virtual key revoked',
        description: 'Key invalidated immediately across gateway workers.',
      });
      await loadUserKeys(currentCtx.user.userId);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Revocation failed',
        description: err instanceof Error ? err.message : 'Unable to revoke key',
      });
    }
  }

  if (loading && !tree) return <LoadingLedger rows={5} />;
  if (error && !tree) return <ErrorBanner message={error} onRetry={() => void loadHierarchy(false)} />;
  if (!tree || !currentCtx) return null;

  const gatewayUrl = opsSettings?.gatewayPublicHost ?? 'https://agy-gateway.corp.internal';
  const activeKeyToken = issuedResult?.apiKey ?? 'sk-agy-xxxxxxxxxxxxxxxxxxxxxxxx';

  const setupCommands: Record<SetupOsTab, { label: string; note: string; code: string }> = {
    unix: {
      label: 'macOS / Linux',
      note: 'Works for Antigravity App, CLI, and VS Code extension (reads MDM admin_settings.json automatically).',
      code: `# Persist personal key in shell profile (~/.zshrc or ~/.bashrc)
export AGY_LLM_GATEWAY_API_KEY="${activeKeyToken}"
export AGY_LLM_GATEWAY_URL="${gatewayUrl}"

# Verify connectivity via Antigravity CLI
agy -p "Explain binary search in Go"`,
    },
    windows: {
      label: 'Windows PowerShell',
      note: 'Sets user-scoped environment variables without admin elevation.',
      code: `[Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_API_KEY", "${activeKeyToken}", "User")
[Environment]::SetEnvironmentVariable("AGY_LLM_GATEWAY_URL", "${gatewayUrl}", "User")

# Restart terminal or IDE to pick up the new key`,
    },
    jetbrains: {
      label: 'JetBrains ACP',
      note: 'JetBrains IDEs & Zed (ACP 1.3.0+) ignore ~/.antigravity/settings.json — pass env vars in the IDE Agent Server settings.',
      code: `# JetBrains Settings → Tools → AI / ACP Agents → Antigravity → Environment Variables:
AGY_LLM_GATEWAY_API_KEY=${activeKeyToken}
AGY_LLM_GATEWAY_URL=${gatewayUrl}

# Note: ACP requires wireProtocol "genai" (pinned in MDM admin_settings.json).`,
    },
  };

  return (
    <div className="space-y-6" data-testid="developer-portal-page">
      {/* SSO Identity & Persona Switch Strip */}
      <section className="ledger-surface flex flex-wrap items-center justify-between gap-4 p-4">
        <div className="flex flex-wrap items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-full border border-accent-border bg-accent-subtle font-semibold text-accent">
            {currentCtx.user.displayName
              .split(' ')
              .map((p) => p[0])
              .slice(0, 2)
              .join('')}
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-ink-primary">
                {currentCtx.user.displayName}
              </span>
              <StatusTag
                label={
                  currentCtx.user.idpProvider === 'entra_id'
                    ? 'Entra ID SSO'
                    : 'GCP Cloud Identity SSO'
                }
                tone="cobalt"
              />
              <BudgetStatusTag status={currentCtx.user.status} />
            </div>
            <p className="font-mono-tabular text-[11.5px] text-ink-muted">
              {currentCtx.user.email} · {currentCtx.bu.name} / {currentCtx.team.name} ·{' '}
              {formatRoleLabel(currentCtx.user.role)}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <label htmlFor="portal-persona-select" className="text-xs font-medium text-ink-muted">
            Preview as:
          </label>
          <select
            id="portal-persona-select"
            data-testid="portal-persona-select"
            value={selectedUserId}
            onChange={(e) => setSelectedUserId(e.target.value)}
            className="ledger-input w-56 py-1.5 text-xs"
          >
            {flatUsers.map((item) => (
              <option key={item.user.userId} value={item.user.userId}>
                {item.user.displayName} ({item.team.name})
              </option>
            ))}
          </select>
          <button
            type="button"
            id="portal-request-topup-btn"
            data-testid="portal-request-topup-btn"
            onClick={() =>
              setTopUpTarget({
                mode: 'request',
                scopeType: 'user',
                scopeId: currentCtx.user.userId,
                scopeName: currentCtx.user.displayName,
                requesterUserId: currentCtx.user.userId,
              })
            }
            className="ledger-btn-secondary py-1.5 text-xs"
          >
            <PlusCircle className="h-3.5 w-3.5 text-accent" />
            Request Top-Up
          </button>
        </div>
      </section>

      {/* Personal & Inherited Quota Strip */}
      <section
        aria-label="Personal and team budget status"
        className="ledger-surface grid grid-cols-1 overflow-hidden md:grid-cols-2 xl:grid-cols-4"
      >
        <div className="border-b border-border p-4 md:border-r xl:border-b-0">
          <div className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
            <span>My Daily Guardrail</span>
            <span className="font-mono-tabular text-ink-secondary">
              {currentCtx.user.dailyUtilizationPct !== null
                ? formatPercent(currentCtx.user.dailyUtilizationPct)
                : '—'}
            </span>
          </div>
          <p className="mt-1.5 font-mono-tabular text-lg font-semibold text-ink-primary">
            {formatCurrency(currentCtx.user.dailySpendUsd, 2)}{' '}
            <span className="text-xs font-normal text-ink-muted">
              / {currentCtx.user.dailyLimitUsd !== null ? formatCurrency(currentCtx.user.dailyLimitUsd, 0) : '∞'}
            </span>
          </p>
          <div className="mt-2.5">
            <BudgetBar utilizationPct={currentCtx.user.dailyUtilizationPct ?? 0} compact />
          </div>
        </div>

        <div className="border-b border-border p-4 xl:border-r xl:border-b-0">
          <div className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
            <span>My Monthly Quota</span>
            <span className="font-mono-tabular text-ink-secondary">
              {formatPercent(currentCtx.user.utilizationPct)}
            </span>
          </div>
          <p className="mt-1.5 font-mono-tabular text-lg font-semibold text-ink-primary">
            {formatCurrency(currentCtx.user.monthlySpendUsd, 2)}{' '}
            <span className="text-xs font-normal text-ink-muted">
              / {formatCurrency(currentCtx.user.effectiveLimitUsd, 0)}
            </span>
          </p>
          <div className="mt-2.5">
            <BudgetBar
              utilizationPct={currentCtx.user.utilizationPct}
              status={currentCtx.user.status}
              compact
            />
          </div>
        </div>

        <div className="border-b border-border p-4 md:border-r md:border-b-0">
          <div className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
            <span>Team Pool ({currentCtx.team.name})</span>
            <span className="font-mono-tabular text-ink-secondary">
              {formatPercent(currentCtx.team.utilizationPct)}
            </span>
          </div>
          <p className="mt-1.5 font-mono-tabular text-lg font-semibold text-ink-primary">
            {formatCurrency(currentCtx.team.monthlySpendUsd, 2)}{' '}
            <span className="text-xs font-normal text-ink-muted">
              / {formatCurrency(currentCtx.team.effectiveLimitUsd, 0)}
            </span>
          </p>
          <div className="mt-2.5">
            <BudgetBar
              utilizationPct={currentCtx.team.utilizationPct}
              status={currentCtx.team.status}
              compact
            />
          </div>
        </div>

        <div className="p-4">
          <div className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
            <span>BU Pool ({currentCtx.bu.name})</span>
            <span className="font-mono-tabular text-ink-secondary">
              {formatPercent(currentCtx.bu.utilizationPct)}
            </span>
          </div>
          <p className="mt-1.5 font-mono-tabular text-lg font-semibold text-ink-primary">
            {formatCurrency(currentCtx.bu.monthlySpendUsd, 2)}{' '}
            <span className="text-xs font-normal text-ink-muted">
              / {formatCurrency(currentCtx.bu.effectiveLimitUsd, 0)}
            </span>
          </p>
          <div className="mt-2.5">
            <BudgetBar
              utilizationPct={currentCtx.bu.utilizationPct}
              status={currentCtx.bu.status}
              compact
            />
          </div>
        </div>
      </section>

      {/* Two Onboarding Tracks: Phase 1 vs Phase 2 */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        {/* PHASE 1: Expiring Personal Key (30d) */}
        <section className="ledger-surface space-y-4 p-5 xl:col-span-7" data-testid="portal-phase1">
          <div className="flex items-start justify-between gap-3 border-b border-border pb-3">
            <div>
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-accent" />
                <h2 className="text-[14.5px] font-semibold text-ink-primary">
                  Phase 1: Generate Expiring Personal Key (30d)
                </h2>
              </div>
              <p className="mt-0.5 text-xs text-ink-secondary">
                Self-serve virtual key bound to your identity, auto-expiring and revocable instantly
                on offboarding.
              </p>
            </div>
            <StatusTag label="PHASE 1" tone="healthy" mono />
          </div>

          <form
            onSubmit={handleGeneratePhase1Key}
            className="grid grid-cols-1 gap-3 sm:grid-cols-12"
          >
            <div className="sm:col-span-6">
              <label htmlFor="portal-key-alias" className="mb-1 block text-xs font-medium text-ink-secondary">
                Workstation / Key Alias
              </label>
              <input
                id="portal-key-alias"
                data-testid="portal-key-alias"
                type="text"
                required
                value={keyAlias}
                onChange={(e) => setKeyAlias(e.target.value)}
                className="ledger-input font-mono-tabular text-xs"
              />
            </div>
            <div className="sm:col-span-3">
              <label htmlFor="portal-key-ttl" className="mb-1 block text-xs font-medium text-ink-secondary">
                Expiry TTL
              </label>
              <select
                id="portal-key-ttl"
                value={durationDays}
                onChange={(e) => setDurationDays(e.target.value)}
                className="ledger-input font-mono-tabular text-xs"
              >
                <option value="7">7 days</option>
                <option value="14">14 days</option>
                <option value="30">30 days</option>
                <option value="60">60 days</option>
                <option value="90">90 days</option>
              </select>
            </div>
            <div className="flex items-end sm:col-span-3">
              <button
                type="submit"
                id="btn-generate-personal-key"
                data-testid="btn-generate-personal-key"
                disabled={issuingKey || currentCtx.user.userStatus !== 'active'}
                className="ledger-btn-primary w-full py-2 text-xs"
              >
                {issuingKey ? 'Minting…' : 'Generate Key'}
              </button>
            </div>
          </form>

          {issuedResult ? (
            <div
              data-testid="portal-issued-key-box"
              className="rounded-lg border border-status-healthy-border bg-status-healthy-bg/65 p-3.5 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-status-healthy">
                  New Virtual Key Issued (Copy Now — Displayed Once)
                </span>
                <span className="font-mono-tabular text-[11px] text-ink-secondary">
                  Expires {formatDateTime(issuedResult.expiresAt)}
                </span>
              </div>
              <div className="mt-2 flex items-center gap-2">
                <code className="flex-1 truncate rounded border border-border bg-surface px-2.5 py-1.5 font-mono-tabular text-xs font-semibold text-ink-primary">
                  {issuedResult.apiKey}
                </code>
                <button
                  type="button"
                  id="btn-copy-issued-key"
                  onClick={() => {
                    void navigator.clipboard.writeText(issuedResult.apiKey);
                    setCopiedKey(true);
                    window.setTimeout(() => setCopiedKey(false), 1800);
                  }}
                  className="ledger-btn-secondary shrink-0 px-2.5 py-1.5 text-xs"
                >
                  {copiedKey ? (
                    <Check className="h-3.5 w-3.5 text-status-healthy" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copiedKey ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>
          ) : null}

          {/* One-Click Antigravity Setup Commands */}
          <div className="overflow-hidden rounded-lg border border-border">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-subtle px-3.5 py-2">
              <div className="inline-flex rounded-md border border-border bg-canvas p-0.5">
                {(['unix', 'windows', 'jetbrains'] as SetupOsTab[]).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    id={`portal-setup-${tab}`}
                    onClick={() => setSetupOs(tab)}
                    className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      setupOs === tab
                        ? 'bg-surface text-ink-primary shadow-xs'
                        : 'text-ink-secondary hover:text-ink-primary'
                    }`}
                  >
                    {setupCommands[tab].label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                id="btn-copy-setup-cmd"
                onClick={() => {
                  void navigator.clipboard.writeText(setupCommands[setupOs].code);
                  setCopiedCmd(true);
                  window.setTimeout(() => setCopiedCmd(false), 1800);
                }}
                className="ledger-btn-secondary px-2 py-1 text-[11px]"
              >
                {copiedCmd ? (
                  <Check className="h-3 w-3 text-status-healthy" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                {copiedCmd ? 'Copied' : 'Copy Command'}
              </button>
            </div>
            <div className="bg-[#FCFBF9] p-3.5">
              <p className="mb-2 text-[11.5px] text-ink-secondary">{setupCommands[setupOs].note}</p>
              <pre className="overflow-x-auto font-mono-tabular text-[11.5px] leading-relaxed text-ink-primary">
                {setupCommands[setupOs].code}
              </pre>
            </div>
          </div>

          {/* Personal Issued Keys List */}
          <div>
            <p className="mb-2 text-xs font-semibold text-ink-secondary">
              Your Issued Keys ({userKeys.length})
            </p>
            {userKeys.length === 0 ? (
              <p className="rounded-lg border border-border bg-surface-subtle/40 px-3.5 py-3 text-xs text-ink-muted">
                No keys issued yet for {currentCtx.user.displayName}.
              </p>
            ) : (
              <div className="divide-y divide-border rounded-lg border border-border text-xs">
                {userKeys.slice(0, 5).map((k) => (
                  <div
                    key={k.keyId}
                    className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5"
                  >
                    <div className="flex items-center gap-2">
                      <span className="font-mono-tabular font-semibold text-ink-primary">
                        {k.keyPrefix}…
                      </span>
                      <span className="text-ink-secondary">{k.keyAlias}</span>
                      <StatusTag
                        label={k.authPhase === 'phase2_broker' ? '4h Ephemeral' : 'Phase 1'}
                        tone={k.authPhase === 'phase2_broker' ? 'cobalt' : 'neutral'}
                        mono
                      />
                    </div>
                    <div className="flex items-center gap-2 font-mono-tabular text-[11px] text-ink-muted">
                      {k.revokedAt ? (
                        <StatusTag label="REVOKED" tone="blocked" mono />
                      ) : (
                        <>
                          <span>Expires {formatDateTime(k.expiresAt)}</span>
                          <button
                            type="button"
                            id={`portal-revoke-key-${k.keyId}`}
                            onClick={() => void handleRevokeSingleKey(k.keyId)}
                            className="rounded border border-status-blocked-border bg-status-blocked-bg/70 px-1.5 py-0.5 text-[10.5px] font-medium text-status-blocked hover:bg-status-blocked-bg"
                          >
                            Revoke
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* PHASE 2: Local Loopback SSO Token Broker */}
        <section className="ledger-surface space-y-4 p-5 xl:col-span-5" data-testid="portal-phase2">
          <div className="flex items-start justify-between gap-3 border-b border-border pb-3">
            <div>
              <div className="flex items-center gap-2">
                <Terminal className="h-4 w-4 text-accent" />
                <h2 className="text-[14.5px] font-semibold text-ink-primary">
                  Phase 2: Local Loopback SSO Token Broker
                </h2>
              </div>
              <p className="mt-0.5 text-xs text-ink-secondary">
                Zero static API keys on disk. Local daemon{' '}
                <code className="font-mono-tabular text-ink-primary">127.0.0.1:8787</code>{' '}
                exchanges OIDC tokens for 4-hour memory-only keys.
              </p>
            </div>
            <StatusTag label="PHASE 2" tone="cobalt" mono />
          </div>

          <div className="rounded-lg border border-border bg-surface-subtle/50 p-3.5 text-xs leading-relaxed text-ink-secondary">
            <div className="flex items-center gap-1.5 font-semibold text-ink-primary">
              <ShieldCheck className="h-3.5 w-3.5 text-accent" />
              Endpoint: <code className="font-mono-tabular">POST /api/v1/auth/exchange</code>
            </div>
            <p className="mt-1">
              Validates the developer&apos;s Entra ID / Cloud Identity JWT, resolves Org → BU →
              Team hierarchy claims, and returns a short-lived 4h virtual key held only in helper
              RAM.
            </p>
          </div>

          <button
            type="button"
            id="btn-test-phase2-broker"
            data-testid="btn-test-phase2-broker"
            disabled={exchanging || currentCtx.user.userStatus !== 'active'}
            onClick={() => void handleTestPhase2Exchange()}
            className="ledger-btn-primary w-full py-2.5"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${exchanging ? 'animate-spin' : ''}`} />
            {exchanging
              ? 'Exchanging OIDC Token…'
              : 'Test Local Loopback Token Broker (Mint 4h Key)'}
          </button>

          {brokerResult ? (
            <div
              data-testid="portal-broker-result"
              className="space-y-3 rounded-lg border border-[#BFDBFE] bg-[#EFF6FF]/60 p-4 text-xs"
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[#1D4ED8]">
                  Ephemeral 4-Hour Key Active (Memory-Only)
                </span>
                <span className="font-mono-tabular text-[11px] font-semibold text-[#1D4ED8]">
                  TTL {brokerResult.ttlSeconds.toLocaleString()}s
                </span>
              </div>

              <div className="flex items-center gap-2">
                <code className="flex-1 truncate rounded border border-border bg-surface px-2.5 py-1.5 font-mono-tabular text-xs font-semibold text-ink-primary">
                  {brokerResult.ephemeralKey}
                </code>
                <button
                  type="button"
                  id="btn-copy-broker-key"
                  onClick={() => {
                    void navigator.clipboard.writeText(brokerResult.ephemeralKey);
                    setCopiedBroker(true);
                    window.setTimeout(() => setCopiedBroker(false), 1800);
                  }}
                  className="ledger-btn-secondary shrink-0 px-2.5 py-1.5 text-xs"
                >
                  {copiedBroker ? (
                    <Check className="h-3.5 w-3.5 text-status-healthy" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copiedBroker ? 'Copied' : 'Copy'}
                </button>
              </div>

              <dl className="grid grid-cols-2 gap-2 border-t border-[#BFDBFE]/70 pt-2.5 font-mono-tabular text-[11px]">
                <div>
                  <dt className="text-ink-muted">Resolved Org / BU</dt>
                  <dd className="font-medium text-ink-primary">
                    {brokerResult.hierarchy.orgId} / {brokerResult.hierarchy.buId}
                  </dd>
                </div>
                <div>
                  <dt className="text-ink-muted">Resolved Team</dt>
                  <dd className="font-medium text-ink-primary">
                    {brokerResult.hierarchy.teamId}
                  </dd>
                </div>
                <div>
                  <dt className="text-ink-muted">Key Prefix</dt>
                  <dd className="font-medium text-ink-primary">{brokerResult.keyPrefix}</dd>
                </div>
                <div>
                  <dt className="text-ink-muted">Expires At</dt>
                  <dd className="font-medium text-ink-primary">
                    {formatDateTime(brokerResult.expiresAt)}
                  </dd>
                </div>
              </dl>
            </div>
          ) : null}

          {/* Local Helper Launch Snippet */}
          <div className="rounded-lg border border-border bg-[#FCFBF9] p-3.5">
            <p className="mb-1.5 text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
              Run Local Loopback Helper (127.0.0.1:8787)
            </p>
            <pre className="overflow-x-auto font-mono-tabular text-[11px] leading-relaxed text-ink-primary">
{`AGY_CONTROL_PLANE_URL="${opsSettings?.controlPlaneHost ?? 'https://ai-portal.corp.internal'}" \\
AGY_REMOTE_GATEWAY_URL="${gatewayUrl}" \\
python3 client/loopback_helper/agy_auth_helper.py`}
            </pre>
          </div>
        </section>
      </div>

      <TopUpDrawer
        target={topUpTarget}
        onClose={() => setTopUpTarget(null)}
        onCompleted={() => void loadHierarchy(true)}
      />
    </div>
  );
}
