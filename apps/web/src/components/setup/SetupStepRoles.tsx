import React from 'react';
import {
  ROLE_PERMISSIONS_MATRIX,
  type DiscoveredIdpGroup,
  type IdpProvider,
  type IdpRoleManagementMode,
  type UnmappedUserPolicy,
  type UserRole,
} from '@agy/shared';
import { Check, Minus, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { formatIdpProviderLabel } from '../../utils/format';
import { isStandaloneProvider, type EditableMappingRow } from './types';

function PermissionMark({ allowed }: { allowed: boolean }) {
  return allowed ? (
    <span aria-label="Allowed" className="inline-flex text-positive">
      <Check className="size-4" aria-hidden="true" />
    </span>
  ) : (
    <span aria-label="Not permitted" className="inline-flex text-muted">
      <Minus className="size-4" aria-hidden="true" />
    </span>
  );
}

export interface SetupStepRolesProps {
  activeProvider: IdpProvider;
  allowLocalSelfRegistration: boolean;
  completedPreviously: boolean;
  roleManagementMode: IdpRoleManagementMode;
  setRoleManagementMode: (val: IdpRoleManagementMode) => void;
  unmappedUserPolicy: UnmappedUserPolicy;
  setUnmappedUserPolicy: (val: UnmappedUserPolicy) => void;
  defaultTeamId: string;
  setDefaultTeamId: (val: string) => void;
  availableTeams: Array<{ teamId: string; name: string; buName: string }>;
  discoveredGroups: DiscoveredIdpGroup[];
  selectedDiscoveredGroupId: string;
  setSelectedDiscoveredGroupId: (val: string) => void;
  discoveringInStep3: boolean;
  onDiscoverGroups: () => void;
  mappingRows: EditableMappingRow[];
  onAddMappingRow: (prefill?: DiscoveredIdpGroup) => void;
  onAddSelectedDiscoveredGroup: () => void;
  onUpdateMappingRow: (localId: string, patch: Partial<EditableMappingRow>) => void;
  onRemoveMappingRow: (localId: string) => void;
  savingStep3: boolean;
  onBack: () => void;
  onSave: (e: React.FormEvent) => void;
}

export function SetupStepRoles({
  activeProvider,
  allowLocalSelfRegistration,
  completedPreviously,
  roleManagementMode,
  setRoleManagementMode,
  unmappedUserPolicy,
  setUnmappedUserPolicy,
  defaultTeamId,
  setDefaultTeamId,
  availableTeams,
  discoveredGroups,
  selectedDiscoveredGroupId,
  setSelectedDiscoveredGroupId,
  discoveringInStep3,
  onDiscoverGroups,
  mappingRows,
  onAddMappingRow,
  onAddSelectedDiscoveredGroup,
  onUpdateMappingRow,
  onRemoveMappingRow,
  savingStep3,
  onBack,
  onSave,
}: SetupStepRolesProps) {
  const isStandalone = isStandaloneProvider(activeProvider);

  return (
    <form onSubmit={onSave} data-testid="onboarding-step-3" className="space-y-8">
      {!isStandalone ? (
        <>
          {/* Role assignment mode */}
          <section
            data-testid="onboarding-role-mode-section"
            className="space-y-4 border-t border-line pt-6"
          >
            <div>
              <h3 className="text-lead font-semibold text-ink">How roles are assigned</h3>
              <p className="mt-0.5 text-small text-muted">
                Start with console-managed roles unless your company already maintains groups per
                team and role.
              </p>
            </div>

            <div
              role="radiogroup"
              aria-label="Role management mode"
              className="grid grid-cols-1 gap-3 md:grid-cols-2"
            >
              <button
                type="button"
                id="onboarding-role-mode-platform"
                data-testid="onboarding-role-mode-platform"
                role="radio"
                aria-checked={roleManagementMode === 'platform_managed'}
                onClick={() => setRoleManagementMode('platform_managed')}
                className={`rounded-xl border p-4 text-left transition-colors ${
                  roleManagementMode === 'platform_managed'
                    ? 'border-plot bg-accent-subtle'
                    : 'border-line bg-card hover:bg-surface-hover'
                }`}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-body font-semibold text-ink">
                    Manage roles in this console
                  </span>
                  <span className="text-caption font-medium text-positive">Recommended</span>
                </div>
                <p className="mt-1 text-small text-mid">
                  Your identity provider handles sign-in and offboarding. Admins assign teams and
                  roles directly in People.
                </p>
              </button>

              <button
                type="button"
                id="onboarding-role-mode-groups"
                data-testid="onboarding-role-mode-groups"
                role="radio"
                aria-checked={roleManagementMode === 'idp_group_mapped'}
                onClick={() => setRoleManagementMode('idp_group_mapped')}
                className={`rounded-xl border p-4 text-left transition-colors ${
                  roleManagementMode === 'idp_group_mapped'
                    ? 'border-plot bg-accent-subtle'
                    : 'border-line bg-card hover:bg-surface-hover'
                }`}
              >
                <p className="text-body font-semibold text-ink">Map identity groups to roles</p>
                <p className="mt-1 text-small text-mid">
                  Match security groups from {formatIdpProviderLabel(activeProvider)} directly to
                  teams and roles on every sign-in and sync.
                </p>
              </button>
            </div>

            {roleManagementMode === 'platform_managed' ? (
              <div className="max-w-md pt-1">
                <label htmlFor="onboarding-platform-default-team" className="ledger-label">
                  Default team for new people
                </label>
                <select
                  id="onboarding-platform-default-team"
                  data-testid="onboarding-platform-default-team"
                  value={defaultTeamId || availableTeams[0]?.teamId || ''}
                  onChange={(e) => setDefaultTeamId(e.target.value)}
                  className="ledger-input"
                >
                  {availableTeams.map((t) => (
                    <option key={t.teamId} value={t.teamId}>
                      {t.name} ({t.buName})
                    </option>
                  ))}
                </select>
                <p className="ledger-hint">
                  People synced from your directory start as developers in this team until moved.
                </p>
              </div>
            ) : null}
          </section>

          {roleManagementMode === 'idp_group_mapped' ? (
            <>
              <datalist id="onboarding-discovered-groups-datalist">
                {discoveredGroups.map((g) => (
                  <option key={g.groupId} value={g.groupId}>
                    {g.displayName}
                  </option>
                ))}
              </datalist>

              {/* Group mappings */}
              <section className="space-y-4 border-t border-line pt-6">
                <div className="flex flex-wrap items-baseline justify-between gap-3">
                  <div>
                    <h3 className="text-lead font-semibold text-ink">Group mapping rules</h3>
                    <p className="mt-0.5 text-small text-muted">
                      Link each directory group to a team and role. Lower priority numbers match
                      first.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      id="btn-onboarding-discover-step3"
                      data-testid="btn-onboarding-discover-step3"
                      disabled={discoveringInStep3}
                      onClick={onDiscoverGroups}
                      className="ledger-btn-secondary"
                    >
                      <RefreshCw
                        className={`size-3.5 ${discoveringInStep3 ? 'animate-spin' : ''}`}
                        aria-hidden="true"
                      />
                      {discoveringInStep3 ? 'Discovering…' : 'Discover groups'}
                    </button>
                    <button
                      type="button"
                      id="btn-onboarding-add-mapping"
                      data-testid="btn-onboarding-add-mapping"
                      onClick={() => onAddMappingRow()}
                      className="ledger-btn-secondary"
                    >
                      <Plus className="size-3.5" aria-hidden="true" />
                      Add rule
                    </button>
                  </div>
                </div>

                {discoveredGroups.length > 0 ? (
                  <div
                    data-testid="onboarding-discovered-quickpick"
                    className="flex flex-wrap items-center gap-2.5 rounded-xl border border-line bg-paper p-3 text-small"
                  >
                    <span className="font-medium text-ink">Discovered group:</span>
                    <select
                      aria-label="Select discovered group"
                      value={selectedDiscoveredGroupId || discoveredGroups[0].groupId}
                      onChange={(e) => setSelectedDiscoveredGroupId(e.target.value)}
                      className="ledger-input max-w-md flex-1"
                    >
                      {discoveredGroups.map((g) => (
                        <option key={g.groupId} value={g.groupId}>
                          {g.displayName} ({g.groupId})
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      id="btn-onboarding-add-discovered-group"
                      data-testid="btn-onboarding-add-discovered-group"
                      onClick={onAddSelectedDiscoveredGroup}
                      className="ledger-btn-secondary"
                    >
                      Map group
                    </button>
                  </div>
                ) : null}

                {mappingRows.length > 0 && completedPreviously ? (
                  <p className="text-small text-status-alert">
                    Saving replaces the current group mapping list. Keep every rule you want active.
                  </p>
                ) : null}

                {mappingRows.length === 0 ? (
                  <p className="border-y border-line py-5 text-small text-muted">
                    No group rules yet. Pick a discovered group above or click Add rule.
                  </p>
                ) : (
                  <div className="divide-y divide-line border-y border-line">
                    {mappingRows.map((row, idx) => (
                      <div
                        key={row.localId}
                        data-testid={`onboarding-mapping-row-${idx}`}
                        className="space-y-3 py-4"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-small font-semibold text-ink">Rule {idx + 1}</span>
                          <button
                            type="button"
                            aria-label="Remove mapping rule"
                            onClick={() => onRemoveMappingRow(row.localId)}
                            className="inline-flex items-center gap-1 text-caption font-medium text-status-blocked hover:underline"
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" />
                            Remove
                          </button>
                        </div>

                        <div className="grid grid-cols-1 gap-x-4 gap-y-3 md:grid-cols-3">
                          <div>
                            <label className="ledger-label">Identity provider</label>
                            <select
                              aria-label="Mapping identity provider"
                              value={row.idpProvider}
                              onChange={(e) =>
                                onUpdateMappingRow(row.localId, {
                                  idpProvider: e.target.value as IdpProvider,
                                })
                              }
                              className="ledger-input"
                            >
                              <option value="gcp_cloud_identity">Google Cloud Identity</option>
                              <option value="entra_id">Microsoft Entra ID</option>
                              <option value="generic_oidc">Other OIDC provider</option>
                            </select>
                          </div>
                          <div>
                            <label className="ledger-label">Group ID or email</label>
                            <input
                              type="text"
                              aria-label="Group ID or email"
                              list="onboarding-discovered-groups-datalist"
                              placeholder="ai-admins@company.example.com"
                              value={row.idpGroupId}
                              onChange={(e) =>
                                onUpdateMappingRow(row.localId, { idpGroupId: e.target.value })
                              }
                              className="ledger-input font-mono-tabular"
                            />
                          </div>
                          <div>
                            <label className="ledger-label">Display label</label>
                            <input
                              type="text"
                              aria-label="Group display label"
                              placeholder="Platform Engineering"
                              value={row.idpGroupName}
                              onChange={(e) =>
                                onUpdateMappingRow(row.localId, { idpGroupName: e.target.value })
                              }
                              className="ledger-input"
                            />
                          </div>
                          <div>
                            <label className="ledger-label">Target team</label>
                            <select
                              aria-label="Target team"
                              value={row.teamId}
                              onChange={(e) =>
                                onUpdateMappingRow(row.localId, { teamId: e.target.value })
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
                            <label className="ledger-label">Assigned role</label>
                            <select
                              aria-label="Assigned role"
                              value={row.assignedRole}
                              onChange={(e) =>
                                onUpdateMappingRow(row.localId, {
                                  assignedRole: e.target.value as UserRole,
                                })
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
                            <label className="ledger-label">Priority</label>
                            <input
                              type="number"
                              aria-label="Match priority"
                              min="1"
                              max="1000"
                              value={row.priority}
                              onChange={(e) =>
                                onUpdateMappingRow(row.localId, { priority: e.target.value })
                              }
                              className="ledger-input font-mono-tabular"
                            />
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Unmapped users policy */}
              <section
                data-testid="onboarding-unmapped-policy-section"
                className="space-y-4 border-t border-line pt-6"
              >
                <div>
                  <h3 className="text-lead font-semibold text-ink">People outside mapped groups</h3>
                  <p className="mt-0.5 text-small text-muted">
                    Choose what happens when someone signs in without belonging to any group above.
                  </p>
                </div>

                <div
                  role="radiogroup"
                  aria-label="Unmapped authenticated user policy"
                  className="grid grid-cols-1 gap-3 md:grid-cols-2"
                >
                  <button
                    type="button"
                    id="onboarding-policy-deny"
                    data-testid="onboarding-policy-deny"
                    role="radio"
                    aria-checked={unmappedUserPolicy === 'deny'}
                    onClick={() => setUnmappedUserPolicy('deny')}
                    className={`rounded-xl border p-4 text-left transition-colors ${
                      unmappedUserPolicy === 'deny'
                        ? 'border-plot bg-accent-subtle'
                        : 'border-line bg-card hover:bg-surface-hover'
                    }`}
                  >
                    <p className="text-body font-semibold text-ink">Hold until added to a group</p>
                    <p className="mt-1 text-small text-mid">
                      Recommended for strict access control. Unmapped sign-ins see an access pending
                      screen.
                    </p>
                  </button>

                  <button
                    type="button"
                    id="onboarding-policy-jit"
                    data-testid="onboarding-policy-jit"
                    role="radio"
                    aria-checked={unmappedUserPolicy === 'jit_default_team'}
                    onClick={() => setUnmappedUserPolicy('jit_default_team')}
                    className={`rounded-xl border p-4 text-left transition-colors ${
                      unmappedUserPolicy === 'jit_default_team'
                        ? 'border-plot bg-accent-subtle'
                        : 'border-line bg-card hover:bg-surface-hover'
                    }`}
                  >
                    <p className="text-body font-semibold text-ink">
                      Enroll automatically into a default team
                    </p>
                    <p className="mt-1 text-small text-mid">
                      New sign-ins start as developers in the team chosen below.
                    </p>
                  </button>
                </div>

                {unmappedUserPolicy === 'jit_default_team' ? (
                  <div className="max-w-md">
                    <label htmlFor="onboarding-default-team" className="ledger-label">
                      Default team
                    </label>
                    <select
                      id="onboarding-default-team"
                      data-testid="onboarding-default-team"
                      value={defaultTeamId || availableTeams[0]?.teamId || ''}
                      onChange={(e) => setDefaultTeamId(e.target.value)}
                      className="ledger-input"
                    >
                      {availableTeams.map((t) => (
                        <option key={t.teamId} value={t.teamId}>
                          {t.name} ({t.buName})
                        </option>
                      ))}
                    </select>
                  </div>
                ) : null}
              </section>
            </>
          ) : null}
        </>
      ) : (
        <section
          data-testid="onboarding-standalone-role-summary"
          className="space-y-4 border-t border-line pt-6"
        >
          <div>
            <h3 className="text-lead font-semibold text-ink">Local account roles</h3>
            <p className="mt-0.5 text-small text-muted">
              Administrators set each person’s role when creating accounts in the next step or under
              People.
              {allowLocalSelfRegistration
                ? ' Anyone who registers themselves starts as a developer.'
                : ' Self-registration is turned off.'}
            </p>
          </div>
          <div className="max-w-md">
            <label htmlFor="onboarding-standalone-default-team" className="ledger-label">
              Default team for new accounts
            </label>
            <select
              id="onboarding-standalone-default-team"
              data-testid="onboarding-standalone-default-team"
              value={defaultTeamId || availableTeams[0]?.teamId || ''}
              onChange={(e) => setDefaultTeamId(e.target.value)}
              className="ledger-input"
            >
              {availableTeams.map((t) => (
                <option key={t.teamId} value={t.teamId}>
                  {t.name} ({t.buName})
                </option>
              ))}
            </select>
          </div>
        </section>
      )}

      {/* Role overview table (collapsed into clean summary table) */}
      <details className="border-y border-line py-3.5">
        <summary className="cursor-pointer text-body font-semibold text-ink">
          What each role can see and do
        </summary>
        <div className="mt-4 overflow-x-auto rounded-lg border border-line">
          <table
            data-testid="onboarding-rbac-matrix"
            className="w-full min-w-[720px] border-collapse text-left text-small"
          >
            <thead>
              <tr>
                <th scope="col" className="ledger-th">
                  Role
                </th>
                <th scope="col" className="ledger-th text-center">
                  Console
                </th>
                <th scope="col" className="ledger-th text-center">
                  Budgets
                </th>
                <th scope="col" className="ledger-th text-center">
                  Approvals
                </th>
                <th scope="col" className="ledger-th text-center">
                  Models
                </th>
                <th scope="col" className="ledger-th text-center">
                  Requests
                </th>
                <th scope="col" className="ledger-th text-center">
                  Security findings
                </th>
                <th scope="col" className="ledger-th text-center">
                  My usage
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {ROLE_PERMISSIONS_MATRIX.map((entry) => (
                <tr key={entry.role} className="hover:bg-surface-hover">
                  <td className="px-3.5 py-2.5">
                    <p className="font-semibold text-ink">{entry.label}</p>
                    <p className="text-caption text-mid">{entry.description}</p>
                  </td>
                  <td className="px-2 py-2.5 text-center">
                    <PermissionMark allowed={entry.permissions.viewOverview} />
                  </td>
                  <td className="px-2 py-2.5 text-center">
                    <PermissionMark allowed={entry.permissions.manageBudgets} />
                  </td>
                  <td className="px-2 py-2.5 text-center">
                    <PermissionMark allowed={entry.permissions.approveTopups} />
                  </td>
                  <td className="px-2 py-2.5 text-center">
                    <PermissionMark allowed={entry.permissions.manageModelsAndOps} />
                  </td>
                  <td className="px-2 py-2.5 text-center">
                    <PermissionMark allowed={entry.permissions.viewFinopsLogs} />
                  </td>
                  <td className="px-2 py-2.5 text-center">
                    <PermissionMark allowed={entry.permissions.viewSocAuditLogs} />
                  </td>
                  <td className="px-2 py-2.5 text-center">
                    <PermissionMark allowed={entry.permissions.useDeveloperPortal} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-5">
        <button type="button" onClick={onBack} className="ledger-btn-secondary">
          Back to budgets and teams
        </button>
        <button
          type="submit"
          id="btn-onboarding-save-step3"
          data-testid="btn-onboarding-save-step3"
          disabled={savingStep3}
          className="ledger-btn-primary px-5 py-2.5 text-body"
        >
          {savingStep3 ? 'Saving…' : 'Save and continue'}
        </button>
      </div>
    </form>
  );
}
