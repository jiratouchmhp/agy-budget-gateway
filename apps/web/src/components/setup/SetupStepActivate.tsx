import React, { useState } from 'react';
import type {
  DeploymentProfile,
  IdpProvider,
  IdpRoleManagementMode,
  IdpSyncResult,
  OnboardingStatusResponse,
  PaginatedUsersResponse,
  UserRole,
} from '@agy/shared';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  Download,
  Eye,
  EyeOff,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import { getMdmConfig } from '../../api/client';
import {
  formatCurrency,
  formatDateTime,
  formatIdpProviderLabel,
  formatRoleLabel,
  formatSyncModeLabel,
} from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { StatusTag, UserStatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import {
  isStandaloneProvider,
  type EditablePilotUserRow,
  type UserBudgetLookup,
} from './types';

export interface SetupStepActivateProps {
  status: OnboardingStatusResponse | null;
  activeProvider: IdpProvider;
  deploymentProfile: DeploymentProfile;
  roleManagementMode: IdpRoleManagementMode;
  mappingCount: number;
  isNonIapMode: boolean;
  hasVerifiedAdminSso: boolean;
  verifiedAdminSsoAt: string | null;
  verifiedAdminSsoEmail: string | null;
  retireBootstrapAdmin: boolean;
  setRetireBootstrapAdmin: (val: boolean) => void;
  newAdminPassword: string;
  setNewAdminPassword: (val: string) => void;
  syncingUsers: boolean;
  syncResult: IdpSyncResult | null;
  onSyncIdpUsersNow: () => void;
  step4UsersRes: PaginatedUsersResponse | null;
  step4UserSearch: string;
  setStep4UserSearch: (val: string) => void;
  step4ShowOffboarded: boolean;
  setStep4ShowOffboarded: React.Dispatch<React.SetStateAction<boolean>>;
  step4UserPage: number;
  setStep4UserPage: (page: number) => void;
  userBudgetsById: Record<string, UserBudgetLookup>;
  teamNameById: ReadonlyMap<string, string>;
  availableTeams: Array<{ teamId: string; name: string; buName: string }>;
  pilotUsers: EditablePilotUserRow[];
  onAddPilotUserRow: () => void;
  onUpdatePilotUserRow: (localId: string, patch: Partial<EditablePilotUserRow>) => void;
  onRemovePilotUserRow: (localId: string) => void;
  savingUsers: boolean;
  onSavePilotUsers: () => void;
  distributionChannel: 'ide_extension' | 'desktop_installer';
  setDistributionChannel: (val: 'ide_extension' | 'desktop_installer') => void;
  workstationAuthMode: 'zero_exposure' | 'mtls' | 'phase1';
  setWorkstationAuthMode: (val: 'zero_exposure' | 'mtls' | 'phase1') => void;
  controlPlaneOrigin: string;
  developerPortalUrl: string;
  ssoLandingUrl: string;
  agyCliSetupSnippet: string;
  completing: boolean;
  onBack: () => void;
  onComplete: () => void;
}

export function SetupStepActivate({
  status,
  activeProvider,
  deploymentProfile,
  roleManagementMode,
  mappingCount,
  isNonIapMode,
  hasVerifiedAdminSso,
  verifiedAdminSsoAt,
  verifiedAdminSsoEmail,
  retireBootstrapAdmin,
  setRetireBootstrapAdmin,
  newAdminPassword,
  setNewAdminPassword,
  syncingUsers,
  syncResult,
  onSyncIdpUsersNow,
  step4UsersRes,
  step4UserSearch,
  setStep4UserSearch,
  step4ShowOffboarded,
  setStep4ShowOffboarded,
  step4UserPage,
  setStep4UserPage,
  userBudgetsById,
  teamNameById,
  availableTeams,
  pilotUsers,
  onAddPilotUserRow,
  onUpdatePilotUserRow,
  onRemovePilotUserRow,
  savingUsers,
  onSavePilotUsers,
  distributionChannel,
  setDistributionChannel,
  workstationAuthMode,
  setWorkstationAuthMode,
  controlPlaneOrigin,
  developerPortalUrl,
  ssoLandingUrl,
  agyCliSetupSnippet,
  completing,
  onBack,
  onComplete,
}: SetupStepActivateProps) {
  const { pushToast } = useToast();
  const isStandalone = isStandaloneProvider(activeProvider);
  const existingUsers = status?.hierarchySummary?.users ?? [];

  const [showNewAdminPassword, setShowNewAdminPassword] = useState(false);
  const [installOs, setInstallOs] = useState<'macos' | 'linux' | 'windows'>('macos');
  const [downloadingMdm, setDownloadingMdm] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  function copyValue(key: string, value: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(value);
    }
    setCopiedId(key);
    window.setTimeout(() => setCopiedId((prev) => (prev === key ? null : prev)), 1800);
  }

  const nonActiveUsersCount = step4UsersRes
    ? step4UsersRes.facets.offboarded + step4UsersRes.facets.suspended
    : (status?.hierarchySummary?.offboardedUserCount ??
      existingUsers.filter((u) => u.status !== 'active').length);
  const activeHeadingCount =
    status?.hierarchySummary?.activeUserCount ??
    step4UsersRes?.facets.active ??
    existingUsers.filter((u) => u.status === 'active').length;

  const visibleStep4Users = step4UsersRes
    ? step4UsersRes.items.map((item) => ({
        userId: item.userId,
        displayName: item.displayName,
        email: item.email,
        teamLabel: `${item.teamName} (${item.buName})`,
        role: item.role,
        monthlyUsdLimit: item.effectiveLimitUsd,
        monthlyUncapped: Boolean(item.monthlyUncapped),
        dailyUsdLimit: item.dailyLimitUsd,
        idpProvider: item.idpProvider,
        status: item.userStatus,
      }))
    : (step4ShowOffboarded
        ? existingUsers
        : existingUsers.filter((u) => u.status === 'active')
      ).map((u) => {
        const cap = userBudgetsById[u.userId];
        return {
          userId: u.userId,
          displayName: u.displayName,
          email: u.email,
          teamLabel: teamNameById.get(u.teamId) ?? u.teamId,
          role: u.role,
          monthlyUsdLimit: cap?.monthlyUsdLimit ?? null,
          monthlyUncapped: false,
          dailyUsdLimit: cap?.dailyUsdLimit ?? null,
          idpProvider: u.idpProvider,
          status: u.status,
        };
      });

  const gwUrl = status?.opsSettings?.gatewayPublicHost || 'https://agy-gateway.company.com';
  const brokerUrl =
    status?.capabilities?.brokerPublicUrl || `${controlPlaneOrigin}/api/v1/broker`;
  const isMtls = workstationAuthMode === 'mtls';
  const isZeroExposure = workstationAuthMode === 'zero_exposure';

  const osCmd = isZeroExposure
    ? distributionChannel === 'ide_extension'
      ? `# 1. People sign in at ${developerPortalUrl}\n# 2. Install the Antigravity Connect extension\n# 3. Click Connect IDE — no static keys saved to disk.`
      : `# 1. People sign in at ${developerPortalUrl} and install agy-connect\n# 2. Link their laptop:\nagy-connect login --broker-url "${brokerUrl}" --gateway-url "${gwUrl}"`
    : installOs === 'windows'
      ? isMtls
        ? `.\\client\\setup\\setup_laptop_windows.ps1 -Mode mtls -GatewayUrl "${gwUrl}" -ClientCertPath .\\client.pem -ClientKeyPath .\\client.key`
        : `.\\client\\setup\\setup_laptop_windows.ps1 -GatewayUrl "${gwUrl}" -ApiKey "<PASTE_PERSONAL_KEY>"`
      : isMtls
        ? `sudo bash client/setup/setup_laptop_unix.sh --mode mtls --gateway-url "${gwUrl}" --cert ./client.pem --key ./client.key`
        : `bash client/setup/setup_laptop_unix.sh --gateway-url "${gwUrl}" --api-key "<PASTE_PERSONAL_KEY>"\n\n${agyCliSetupSnippet}`;

  return (
    <div data-testid="onboarding-step-4" className="space-y-8">
      {/* Sync from IdP OR rotate local admin password */}
      {!isStandalone ? (
        <section
          data-testid="onboarding-idp-sync-card"
          className="space-y-4 border-t border-line pt-6"
        >
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0 max-w-[68ch]">
              <h3 className="text-lead font-semibold text-ink">
                Sync people from {formatIdpProviderLabel(activeProvider)}
              </h3>
              <p className="mt-0.5 text-small text-muted">
                {roleManagementMode === 'platform_managed'
                  ? 'Imports active directory accounts and keeps leavers offboarded automatically.'
                  : `Pulls members from ${mappingCount} mapped group${mappingCount === 1 ? '' : 's'} and assigns their teams and caps.`}
              </p>
            </div>
            <button
              type="button"
              id="btn-onboarding-sync-idp-users"
              data-testid="btn-onboarding-sync-idp-users"
              disabled={syncingUsers}
              onClick={onSyncIdpUsersNow}
              className="ledger-btn-secondary shrink-0"
            >
              <RefreshCw
                className={`size-3.5 ${syncingUsers ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              {syncingUsers ? 'Syncing directory…' : 'Sync people now'}
            </button>
          </div>

          {syncResult ? (
            <div data-testid="onboarding-sync-result" className="space-y-3">
              <div className="grid grid-cols-2 gap-4 border-y border-line py-4 sm:grid-cols-5">
                <div>
                  <p className="text-caption text-muted">Sync mode</p>
                  <div className="mt-1">
                    <StatusTag
                      label={formatSyncModeLabel(syncResult.syncMode)}
                      tone={
                        syncResult.syncMode === 'directory_api_live'
                          ? 'healthy'
                          : syncResult.syncMode === 'jit_claims_only'
                            ? 'alert'
                            : 'neutral'
                      }
                    />
                  </div>
                </div>
                <div>
                  <p className="text-caption text-muted">Groups found</p>
                  <p className="mt-0.5 font-mono-tabular text-title font-semibold text-ink">
                    {syncResult.groupsDiscovered}
                  </p>
                </div>
                <div>
                  <p className="text-caption text-muted">Added</p>
                  <p className="mt-0.5 font-mono-tabular text-title font-semibold text-positive">
                    {syncResult.usersCreated}
                  </p>
                </div>
                <div>
                  <p className="text-caption text-muted">Updated</p>
                  <p className="mt-0.5 font-mono-tabular text-title font-semibold text-plot">
                    {syncResult.usersUpdated}
                  </p>
                </div>
                <div>
                  <p className="text-caption text-muted">Keys revoked</p>
                  <p className="mt-0.5 font-mono-tabular text-title font-semibold text-ink">
                    {syncResult.keysRevoked}
                  </p>
                </div>
              </div>

              {syncResult.warning || syncResult.actionRequired ? (
                <div
                  data-testid="onboarding-sync-action-required"
                  className="flex items-start gap-2.5 rounded-lg border border-status-alert-border bg-status-alert-bg px-3.5 py-3 text-small"
                >
                  <AlertTriangle
                    className="mt-0.5 size-4 shrink-0 text-status-alert"
                    aria-hidden="true"
                  />
                  <div className="space-y-1 text-ink">
                    {syncResult.warning ? <p className="font-medium">{syncResult.warning}</p> : null}
                    {syncResult.actionRequired ? (
                      <p className="text-mid">{syncResult.actionRequired}</p>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : (
        <section
          data-testid="onboarding-standalone-password-card"
          className="space-y-3 border-t border-line pt-6"
        >
          <div>
            <h3 className="text-lead font-semibold text-ink">
              Update administrator password (optional)
            </h3>
            <p className="mt-0.5 text-small text-muted">
              Replace the initial setup password when activation finishes.
            </p>
          </div>
          <div className="max-w-md">
            <label htmlFor="onboarding-new-admin-password" className="ledger-label">
              New password (at least 10 characters)
            </label>
            <div className="relative">
              <input
                id="onboarding-new-admin-password"
                data-testid="onboarding-new-admin-password"
                type={showNewAdminPassword ? 'text' : 'password'}
                minLength={10}
                autoComplete="new-password"
                placeholder="Leave blank to keep your current password"
                value={newAdminPassword}
                onChange={(e) => setNewAdminPassword(e.target.value)}
                className="ledger-input pr-10"
              />
              <button
                type="button"
                onClick={() => setShowNewAdminPassword((v) => !v)}
                aria-label={showNewAdminPassword ? 'Hide password' : 'Show password'}
                className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1.5 text-muted hover:text-ink"
              >
                {showNewAdminPassword ? (
                  <EyeOff className="size-4" aria-hidden="true" />
                ) : (
                  <Eye className="size-4" aria-hidden="true" />
                )}
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Paginated active people table */}
      <section className="space-y-3 border-t border-line pt-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-lead font-semibold text-ink">
              People with access ({activeHeadingCount.toLocaleString('en-US')})
            </h3>
            <p className="mt-0.5 text-small text-muted">
              Assigned teams, roles, and personal monthly caps.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {nonActiveUsersCount > 0 || step4ShowOffboarded ? (
              <button
                type="button"
                data-testid="onboarding-toggle-offboarded"
                aria-pressed={step4ShowOffboarded}
                onClick={() => {
                  setStep4ShowOffboarded((prev) => !prev);
                  setStep4UserPage(1);
                }}
                className="ledger-btn-secondary"
              >
                {step4ShowOffboarded
                  ? 'Hide offboarded'
                  : `Show offboarded (${nonActiveUsersCount})`}
              </button>
            ) : null}
            <div className="relative w-full sm:w-56">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted"
                aria-hidden="true"
              />
              <input
                type="text"
                aria-label="Search people by name or email"
                value={step4UserSearch}
                onChange={(e) => {
                  setStep4UserSearch(e.target.value);
                  setStep4UserPage(1);
                }}
                placeholder="Search by name or email…"
                className="ledger-input pl-8.5"
              />
            </div>
          </div>
        </div>

        <div className="overflow-x-auto rounded-lg border border-line">
          <table
            data-testid="onboarding-synced-users-table"
            className="w-full min-w-[680px] border-collapse text-left text-body"
          >
            <thead>
              <tr>
                <th scope="col" className="ledger-th">
                  Person
                </th>
                <th scope="col" className="ledger-th">
                  Team
                </th>
                <th scope="col" className="ledger-th">
                  Role
                </th>
                <th scope="col" className="ledger-th text-right">
                  Monthly cap
                </th>
                <th scope="col" className="ledger-th">
                  Status
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {visibleStep4Users.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-small text-muted">
                    No matching people found.
                  </td>
                </tr>
              ) : (
                visibleStep4Users.map((u) => (
                  <tr key={u.userId} className="hover:bg-surface-hover">
                    <td className="px-3.5 py-2.5">
                      <p className="font-medium text-ink">{u.displayName}</p>
                      <p className="font-mono-tabular text-caption text-muted">{u.email}</p>
                    </td>
                    <td className="px-3.5 py-2.5 text-small text-mid">{u.teamLabel}</td>
                    <td className="px-3.5 py-2.5 text-small text-ink">
                      {formatRoleLabel(u.role)}
                    </td>
                    <td className="px-3.5 py-2.5 text-right font-mono-tabular text-small text-ink">
                      {u.monthlyUncapped
                        ? 'No cap'
                        : u.monthlyUsdLimit !== null
                          ? `${formatCurrency(u.monthlyUsdLimit, 0)}/mo`
                          : 'No cap'}
                    </td>
                    <td className="px-3.5 py-2.5">
                      {u.status === 'active' ? (
                        <span className="text-small text-mid">Active</span>
                      ) : (
                        <UserStatusTag status={u.status} />
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
          {step4UsersRes && (step4UsersRes.total > step4UsersRes.pageSize || step4UserPage > 1) ? (
            <PaginationBar
              page={step4UsersRes.page}
              pageSize={step4UsersRes.pageSize}
              total={step4UsersRes.total}
              totalPages={step4UsersRes.totalPages}
              itemLabel="people"
              onPageChange={setStep4UserPage}
            />
          ) : null}
        </div>
      </section>

      {/* Safe bootstrap handoff */}
      {!isStandalone && isNonIapMode ? (
        <section
          data-testid="onboarding-bootstrap-handoff"
          className="rounded-xl border border-line bg-paper p-4"
        >
          <label
            className={`flex items-start gap-3 ${
              hasVerifiedAdminSso ? 'cursor-pointer' : 'cursor-not-allowed opacity-85'
            }`}
          >
            <input
              id="onboarding-retire-bootstrap"
              data-testid="onboarding-retire-bootstrap"
              type="checkbox"
              disabled={!hasVerifiedAdminSso}
              checked={retireBootstrapAdmin}
              onChange={(e) => setRetireBootstrapAdmin(e.target.checked)}
              className="mt-1 size-4 accent-plot"
            />
            <div className="space-y-1 text-small">
              <p className="font-semibold text-ink">
                Turn off the temporary setup password once activation finishes
              </p>
              {hasVerifiedAdminSso ? (
                <p
                  data-testid="onboarding-sso-verified-meta"
                  className="text-caption font-medium text-positive"
                >
                  Verified by {verifiedAdminSsoEmail || 'an organization admin'} on{' '}
                  {formatDateTime(verifiedAdminSsoAt)}.
                </p>
              ) : (
                <p className="text-caption text-status-alert">
                  Sign in once with your company identity provider as an organization admin before
                  turning off the backup password.
                </p>
              )}
            </div>
          </label>
        </section>
      ) : null}

      {/* Manual user provisioning (collapsible in IdP mode, direct in standalone mode) */}
      {!isStandalone ? (
        <details
          data-testid="onboarding-exception-users-details"
          className="group border-y border-line py-3.5"
        >
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-body font-semibold text-ink">
            <span>
              Add an individual exception account (optional)
              {pilotUsers.length > 0 ? ` · ${pilotUsers.length} queued` : ''}
            </span>
            <ChevronDown
              className="size-4 text-muted transition-transform group-open:rotate-180"
              aria-hidden="true"
            />
          </summary>
          <div className="mt-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-small text-muted">
                Add a contractor or backup account outside your directory sync.
              </p>
              <button
                type="button"
                id="btn-onboarding-add-user"
                data-testid="btn-onboarding-add-user"
                onClick={onAddPilotUserRow}
                className="ledger-btn-secondary"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                Add person
              </button>
            </div>
            {pilotUsers.map((row, idx) => (
              <div
                key={row.localId}
                data-testid={`onboarding-user-row-${idx}`}
                className="space-y-3 rounded-xl border border-line bg-paper p-4"
              >
                <div className="flex items-center justify-between">
                  <span className="text-small font-semibold text-ink">Person {idx + 1}</span>
                  <button
                    type="button"
                    aria-label="Remove user row"
                    onClick={() => onRemovePilotUserRow(row.localId)}
                    className="inline-flex items-center gap-1 text-caption font-medium text-status-blocked hover:underline"
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                    Remove
                  </button>
                </div>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                  <div>
                    <label className="ledger-label">Work email</label>
                    <input
                      type="email"
                      aria-label="Work email"
                      placeholder="engineer@company.example"
                      value={row.email}
                      onChange={(e) => onUpdatePilotUserRow(row.localId, { email: e.target.value })}
                      className="ledger-input font-mono-tabular"
                    />
                  </div>
                  <div>
                    <label className="ledger-label">Full name</label>
                    <input
                      type="text"
                      aria-label="Display name"
                      placeholder="Jordan Lee"
                      value={row.displayName}
                      onChange={(e) =>
                        onUpdatePilotUserRow(row.localId, { displayName: e.target.value })
                      }
                      className="ledger-input"
                    />
                  </div>
                  <div>
                    <label className="ledger-label">Team</label>
                    <select
                      aria-label="Engineering team"
                      value={row.teamId}
                      onChange={(e) =>
                        onUpdatePilotUserRow(row.localId, { teamId: e.target.value })
                      }
                      className="ledger-input"
                    >
                      {availableTeams.map((t) => (
                        <option key={t.teamId} value={t.teamId}>
                          {t.name} ({t.buName})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="ledger-label">Role</label>
                    <select
                      aria-label="Assigned role"
                      value={row.role}
                      onChange={(e) =>
                        onUpdatePilotUserRow(row.localId, { role: e.target.value as UserRole })
                      }
                      className="ledger-input"
                    >
                      <option value="developer">Developer</option>
                      <option value="team_manager">Team manager</option>
                      <option value="bu_admin">Unit admin</option>
                      <option value="org_admin">Organization admin</option>
                      <option value="finops_viewer">FinOps viewer</option>
                    </select>
                  </div>
                  <div>
                    <label className="ledger-label">Monthly cap (USD)</label>
                    <input
                      type="number"
                      aria-label="Monthly cap in USD"
                      min="0"
                      value={row.monthlyUsdLimit}
                      onChange={(e) =>
                        onUpdatePilotUserRow(row.localId, { monthlyUsdLimit: e.target.value })
                      }
                      className="ledger-input font-mono-tabular"
                    />
                  </div>
                  <div>
                    <label className="ledger-label">Daily cap (USD)</label>
                    <input
                      type="number"
                      aria-label="Daily cap in USD"
                      min="0"
                      value={row.dailyUsdLimit}
                      onChange={(e) =>
                        onUpdatePilotUserRow(row.localId, { dailyUsdLimit: e.target.value })
                      }
                      className="ledger-input font-mono-tabular"
                    />
                  </div>
                </div>
              </div>
            ))}
            {pilotUsers.length > 0 ? (
              <div className="flex justify-end">
                <button
                  type="button"
                  id="btn-onboarding-save-users"
                  data-testid="btn-onboarding-save-users"
                  disabled={savingUsers}
                  onClick={onSavePilotUsers}
                  className="ledger-btn-secondary"
                >
                  {savingUsers ? 'Saving…' : `Save ${pilotUsers.length} account(s)`}
                </button>
              </div>
            ) : null}
          </div>
        </details>
      ) : (
        <section className="space-y-4 border-t border-line pt-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-lead font-semibold text-ink">Add initial people</h3>
              <p className="mt-0.5 text-small text-muted">
                Create local accounts with starting monthly caps, or add them later in People.
              </p>
            </div>
            <button
              type="button"
              id="btn-onboarding-add-user"
              data-testid="btn-onboarding-add-user"
              onClick={onAddPilotUserRow}
              className="ledger-btn-secondary"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              Add person
            </button>
          </div>
          {pilotUsers.map((row, idx) => (
            <div
              key={row.localId}
              data-testid={`onboarding-user-row-${idx}`}
              className="space-y-3 rounded-xl border border-line bg-paper p-4"
            >
              <div className="flex items-center justify-between">
                <span className="text-small font-semibold text-ink">Person {idx + 1}</span>
                <button
                  type="button"
                  aria-label="Remove initial user row"
                  onClick={() => onRemovePilotUserRow(row.localId)}
                  className="inline-flex items-center gap-1 text-caption font-medium text-status-blocked hover:underline"
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  Remove
                </button>
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <div>
                  <label className="ledger-label">Work email</label>
                  <input
                    type="email"
                    aria-label="Standalone account work email"
                    placeholder="engineer@company.example"
                    value={row.email}
                    onChange={(e) => onUpdatePilotUserRow(row.localId, { email: e.target.value })}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
                <div>
                  <label className="ledger-label">Full name</label>
                  <input
                    type="text"
                    aria-label="Standalone account display name"
                    placeholder="Jordan Lee"
                    value={row.displayName}
                    onChange={(e) =>
                      onUpdatePilotUserRow(row.localId, { displayName: e.target.value })
                    }
                    className="ledger-input"
                  />
                </div>
                <div>
                  <label className="ledger-label">Team</label>
                  <select
                    aria-label="Standalone account engineering team"
                    value={row.teamId}
                    onChange={(e) => onUpdatePilotUserRow(row.localId, { teamId: e.target.value })}
                    className="ledger-input"
                  >
                    {availableTeams.map((t) => (
                      <option key={t.teamId} value={t.teamId}>
                        {t.name} ({t.buName})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="ledger-label">Role</label>
                  <select
                    aria-label="Standalone account role"
                    value={row.role}
                    onChange={(e) =>
                      onUpdatePilotUserRow(row.localId, { role: e.target.value as UserRole })
                    }
                    className="ledger-input"
                  >
                    <option value="developer">Developer</option>
                    <option value="team_manager">Team manager</option>
                    <option value="bu_admin">Unit admin</option>
                    <option value="org_admin">Organization admin</option>
                    <option value="finops_viewer">FinOps viewer</option>
                  </select>
                </div>
                <div>
                  <label className="ledger-label">Monthly cap (USD)</label>
                  <input
                    type="number"
                    aria-label="Standalone account monthly cap in USD"
                    min="0"
                    value={row.monthlyUsdLimit}
                    onChange={(e) =>
                      onUpdatePilotUserRow(row.localId, { monthlyUsdLimit: e.target.value })
                    }
                    className="ledger-input font-mono-tabular"
                  />
                </div>
                <div>
                  <label className="ledger-label">Daily cap (USD)</label>
                  <input
                    type="number"
                    aria-label="Standalone account daily cap in USD"
                    min="0"
                    value={row.dailyUsdLimit}
                    onChange={(e) =>
                      onUpdatePilotUserRow(row.localId, { dailyUsdLimit: e.target.value })
                    }
                    className="ledger-input font-mono-tabular"
                  />
                </div>
                <div className="md:col-span-3">
                  <label className="ledger-label">Initial password (optional, min 10 chars)</label>
                  <input
                    type="password"
                    aria-label="Standalone account initial password"
                    minLength={10}
                    placeholder="Temporary password"
                    value={row.tempPassword}
                    onChange={(e) =>
                      onUpdatePilotUserRow(row.localId, { tempPassword: e.target.value })
                    }
                    className="ledger-input"
                  />
                </div>
              </div>
            </div>
          ))}
          {pilotUsers.length > 0 ? (
            <div className="flex justify-end">
              <button
                type="button"
                id="btn-onboarding-save-users"
                data-testid="btn-onboarding-save-users"
                disabled={savingUsers}
                onClick={onSavePilotUsers}
                className="ledger-btn-secondary"
              >
                {savingUsers ? 'Saving…' : `Save ${pilotUsers.length} account(s)`}
              </button>
            </div>
          ) : null}
        </section>
      )}

      {/* Laptop connection defaults */}
      <section
        data-testid="onboarding-workstation-kit"
        className="space-y-5 border-t border-line pt-6"
      >
        <div>
          <h3 className="text-lead font-semibold text-ink">How laptops connect</h3>
          <p className="mt-0.5 text-small text-muted">
            Choose the default setup path shown on My usage and whether temporary personal keys are
            allowed.
          </p>
        </div>

        <div
          role="radiogroup"
          aria-label="Primary distribution channel"
          className="grid grid-cols-1 gap-3 md:grid-cols-2"
        >
          <button
            type="button"
            id="onboarding-dist-ide-extension"
            data-testid="onboarding-dist-ide-extension"
            role="radio"
            aria-checked={distributionChannel === 'ide_extension'}
            onClick={() => setDistributionChannel('ide_extension')}
            className={`rounded-xl border p-4 text-left transition-colors ${
              distributionChannel === 'ide_extension'
                ? 'border-plot bg-accent-subtle'
                : 'border-line bg-card hover:bg-surface-hover'
            }`}
          >
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-body font-semibold text-ink">IDE extension</span>
              <span className="text-caption font-medium text-positive">Recommended</span>
            </div>
            <p className="mt-1 text-small text-mid">
              Connect directly inside Antigravity IDE or VS Code with automatic config backup.
            </p>
          </button>

          <button
            type="button"
            id="onboarding-dist-desktop-installer"
            data-testid="onboarding-dist-desktop-installer"
            role="radio"
            aria-checked={distributionChannel === 'desktop_installer'}
            onClick={() => setDistributionChannel('desktop_installer')}
            className={`rounded-xl border p-4 text-left transition-colors ${
              distributionChannel === 'desktop_installer'
                ? 'border-plot bg-accent-subtle'
                : 'border-line bg-card hover:bg-surface-hover'
            }`}
          >
            <p className="text-body font-semibold text-ink">Desktop installer (IDE and CLI)</p>
            <p className="mt-1 text-small text-mid">
              Native helper covering Antigravity Desktop, VS Code, JetBrains, and the terminal CLI.
            </p>
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <button
            type="button"
            id="onboarding-auth-zero-exposure"
            data-testid="onboarding-auth-zero-exposure"
            onClick={() => setWorkstationAuthMode('zero_exposure')}
            className={`rounded-xl border p-4 text-left transition-colors ${
              workstationAuthMode === 'zero_exposure'
                ? 'border-plot bg-accent-subtle'
                : 'border-line bg-card hover:bg-surface-hover'
            }`}
          >
            <p className="text-body font-semibold text-ink">Device-bound sign-in</p>
            <p className="mt-1 text-small text-mid">
              Short-lived tokens with automatic rotation. Keeps personal static keys closed.
            </p>
          </button>

          <button
            type="button"
            id="onboarding-auth-mtls"
            data-testid="onboarding-auth-mtls"
            disabled={deploymentProfile === 'government_citizen'}
            onClick={() => setWorkstationAuthMode('mtls')}
            className={`rounded-xl border p-4 text-left transition-colors ${
              deploymentProfile === 'government_citizen'
                ? 'cursor-not-allowed border-line bg-well/60 opacity-60'
                : workstationAuthMode === 'mtls'
                  ? 'border-plot bg-accent-subtle'
                  : 'border-line bg-card hover:bg-surface-hover'
            }`}
          >
            <p className="text-body font-semibold text-ink">Managed device certificates</p>
            <p className="mt-1 text-small text-mid">
              MDM-pushed workstation certificates with personal static keys closed.
            </p>
          </button>

          <button
            type="button"
            id="onboarding-auth-phase1"
            data-testid="onboarding-auth-phase1"
            disabled={deploymentProfile === 'government_citizen'}
            onClick={() => setWorkstationAuthMode('phase1')}
            className={`rounded-xl border p-4 text-left transition-colors ${
              deploymentProfile === 'government_citizen'
                ? 'cursor-not-allowed border-line bg-well/60 opacity-60'
                : workstationAuthMode === 'phase1'
                  ? 'border-plot bg-accent-subtle'
                  : 'border-line bg-card hover:bg-surface-hover'
            }`}
          >
            <p className="text-body font-semibold text-ink">Allow personal keys</p>
            <p className="mt-1 text-small text-mid">
              {deploymentProfile === 'government_citizen'
                ? 'Unavailable under the citizen program profile.'
                : 'Allow temporary personal API keys for pilot testing; turn off anytime in Settings.'}
            </p>
          </button>
        </div>

        {/* Shareable onboarding snippet */}
        <div className="space-y-3 rounded-xl border border-line bg-paper p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-small font-semibold text-ink">Laptop setup instructions</span>
              <div
                role="tablist"
                aria-label="Workstation operating system"
                className="inline-flex rounded-lg border border-line bg-well p-0.5"
              >
                {(['macos', 'linux', 'windows'] as const).map((os) => (
                  <button
                    key={os}
                    type="button"
                    role="tab"
                    aria-selected={installOs === os}
                    onClick={() => setInstallOs(os)}
                    className={`rounded-md px-2 py-0.5 text-caption font-medium transition-colors ${
                      installOs === os
                        ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                        : 'text-mid hover:text-ink'
                    }`}
                  >
                    {os === 'macos' ? 'macOS' : os === 'linux' ? 'Linux' : 'Windows'}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {!isZeroExposure ? (
                <button
                  type="button"
                  id="btn-onboarding-download-mdm"
                  disabled={downloadingMdm}
                  onClick={async () => {
                    setDownloadingMdm(true);
                    try {
                      const cfg = await getMdmConfig(
                        isMtls ? 'mtls' : 'phase1',
                        isMtls ? { os: installOs } : undefined,
                      );
                      const blob = new Blob([`${JSON.stringify(cfg, null, 2)}\n`], {
                        type: 'application/json',
                      });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = isMtls ? 'admin_settings.mtls.json' : 'admin_settings.json';
                      a.click();
                      URL.revokeObjectURL(url);
                    } catch (err) {
                      pushToast({
                        variant: 'error',
                        title: 'Download failed',
                        description:
                          err instanceof Error ? err.message : 'Could not download MDM config',
                      });
                    } finally {
                      setDownloadingMdm(false);
                    }
                  }}
                  className="ledger-btn-secondary px-2.5 py-1 text-caption"
                >
                  <Download className="size-3.5" aria-hidden="true" />
                  {downloadingMdm ? 'Preparing…' : 'Download MDM config'}
                </button>
              ) : null}
              <button
                type="button"
                id="btn-copy-cli-setup"
                onClick={() => copyValue('cli', osCmd)}
                className="ledger-btn-secondary px-2.5 py-1 text-caption"
              >
                {copiedId === 'cli' ? (
                  <Check className="size-3.5 text-positive" aria-hidden="true" />
                ) : (
                  <Copy className="size-3.5" aria-hidden="true" />
                )}
                {copiedId === 'cli' ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>

          <pre
            data-testid="onboarding-cli-snippet"
            className="overflow-x-auto text-caption leading-relaxed text-ink"
          >
            {osCmd}
          </pre>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5 text-caption text-muted">
            <span>
              Share this link:{' '}
              <code data-testid="onboarding-portal-url" className="text-ink">
                {isStandalone ? developerPortalUrl : ssoLandingUrl}
              </code>
            </span>
            <button
              type="button"
              id="btn-copy-portal-url"
              onClick={() => copyValue('url', isStandalone ? developerPortalUrl : ssoLandingUrl)}
              className="font-medium text-plot hover:underline"
            >
              {copiedId === 'url' ? 'Copied link' : 'Copy link'}
            </button>
          </div>
        </div>
      </section>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-5">
        <button type="button" onClick={onBack} className="ledger-btn-secondary">
          Back to roles and access
        </button>
        <button
          type="button"
          id="btn-onboarding-complete"
          data-testid="btn-onboarding-complete"
          disabled={completing}
          onClick={onComplete}
          className="ledger-btn-primary px-5 py-2.5 text-body"
        >
          {completing ? 'Finishing setup…' : 'Finish setup'}
        </button>
      </div>
    </div>
  );
}
