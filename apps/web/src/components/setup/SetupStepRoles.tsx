import { ROLE_PERMISSIONS_MATRIX, type RolePermissionEntry, type UserRole } from '@agy/shared';
import { Check, Hourglass, Minus, MonitorCog, Network, ShieldCheck, UserPlus, UserX } from 'lucide-react';
import { Card } from '../ui/Card';
import { Choices } from '../ui/Choices';
import { Table, Th } from '../ui/Table';
import { GroupRules } from './GroupRules';
import { Disclosure, TeamSelect } from './parts';
import type { SetupTeam } from './types';
import type { RolesStep } from './useRolesStep';

const ROLE_SUMMARY: Record<UserRole, { label: string; detail: string }> = {
  org_admin: { label: 'Organization admin', detail: 'Full control of budgets, users, models, guardrails, SSO, and audit logs.' },
  bu_admin: { label: 'Business unit admin', detail: 'Manages teams, users, spending limits, approvals, and audit logs within their own business unit.' },
  team_manager: { label: 'Team manager', detail: 'Manages spending limits, approvals, and devices for their own team.' },
  finops_viewer: { label: 'FinOps viewer', detail: 'Read-only view of costs, savings, adoption, and system health.' },
  security_auditor: { label: 'Security auditor', detail: 'Read-only view of security findings, request logs, admin changes, and system health.' },
  developer: { label: 'Developer', detail: 'Views My usage, connects devices, and requests budget top-ups.' },
};

const RIGHTS: ReadonlyArray<{ key: keyof RolePermissionEntry['permissions']; label: string }> = [
  { key: 'viewOverview', label: 'Console' },
  { key: 'manageBudgets', label: 'Budgets' },
  { key: 'approveTopups', label: 'Approvals' },
  { key: 'manageModelsAndOps', label: 'Models' },
  { key: 'viewFinopsLogs', label: 'Requests' },
  { key: 'viewSocAuditLogs', label: 'Security' },
  { key: 'useDeveloperPortal', label: 'My usage' },
];

export function SetupStepRoles({
  formId,
  roles,
  teams,
  local,
  selfRegistration,
  setupRanBefore,
  onSave,
}: {
  formId: string;
  roles: RolesStep;
  teams: readonly SetupTeam[];
  /** Local accounts have no groups to read roles from. */
  local: boolean;
  selfRegistration: boolean;
  setupRanBefore: boolean;
  onSave: () => void;
}) {
  const byGroup = roles.mode === 'idp_group_mapped';
  return (
    <form
      id={formId}
      data-testid="onboarding-step-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
      className="space-y-[18px]"
    >
      {local ? (
        <Card
          testId="onboarding-standalone-role-summary"
          icon={UserPlus}
          title="New people"
          finding={selfRegistration ? 'People who register themselves start as developers.' : 'Only administrators create accounts.'}
          info="You choose each person’s role when you create their account, in the next step or later under People."
        >
          <TeamSelect
            id="onboarding-standalone-default-team"
            testId="onboarding-standalone-default-team"
            label="Default team"
            value={roles.defaultTeamId}
            onChange={roles.setDefaultTeamId}
            teams={teams}
            className="max-w-md"
          />
        </Card>
      ) : (
        <>
          <Card
            testId="onboarding-role-mode-section"
            icon={ShieldCheck}
            title="Role assignment"
            info="Start by managing roles in this console, or map directory groups if your organization maintains one group per team and role."
          >
            <Choices
              label="Role assignment"
              value={roles.mode}
              onChange={roles.setMode}
              options={[
                {
                  id: 'platform_managed',
                  icon: MonitorCog,
                  label: 'Manage in console',
                  badge: 'Recommended',
                  detail: 'Administrators assign roles under People',
                  testId: 'onboarding-role-mode-platform',
                },
                {
                  id: 'idp_group_mapped',
                  icon: Network,
                  label: 'Directory groups',
                  detail: 'Map directory groups to teams and roles',
                  testId: 'onboarding-role-mode-groups',
                },
              ]}
            />
            {!byGroup ? (
              <TeamSelect
                id="onboarding-platform-default-team"
                testId="onboarding-platform-default-team"
                label="Default team"
                info="New users start in this team as developers until reassigned."
                value={roles.defaultTeamId}
                onChange={roles.setDefaultTeamId}
                teams={teams}
                className="mt-4 max-w-md"
              />
            ) : null}
          </Card>

          {byGroup ? (
            <>
              <GroupRules roles={roles} teams={teams} replacesSaved={setupRanBefore} />
              <Card
                testId="onboarding-unmapped-policy-section"
                icon={UserX}
                title="Unmapped users"
                info="Controls what happens when a user signs in without belonging to any mapped directory group."
              >
                <Choices
                  label="Unmapped users"
                  value={roles.others}
                  onChange={roles.setOthers}
                  options={[
                    {
                      id: 'deny',
                      icon: Hourglass,
                      label: 'Block access',
                      badge: 'Recommended',
                      detail: 'Require membership in a mapped directory group',
                      testId: 'onboarding-policy-deny',
                    },
                    {
                      id: 'jit_default_team',
                      icon: UserPlus,
                      label: 'Assign default team',
                      detail: 'Provision as Developer in the default team',
                      testId: 'onboarding-policy-jit',
                    },
                  ]}
                />
                {roles.others === 'jit_default_team' ? (
                  <TeamSelect
                    id="onboarding-default-team"
                    testId="onboarding-default-team"
                    label="Default team"
                    value={roles.defaultTeamId}
                    onChange={roles.setDefaultTeamId}
                    teams={teams}
                    className="mt-4 max-w-md"
                  />
                ) : null}
              </Card>
            </>
          ) : null}
        </>
      )}

      <Disclosure icon={ShieldCheck} title="Role permissions" finding={`${ROLE_PERMISSIONS_MATRIX.length} roles compared`}>
        <Table bare minWidth={720} label="Role permissions" testId="onboarding-rbac-matrix">
          <thead>
            <tr>
              <Th>Role</Th>
              {RIGHTS.map((r) => (
                <Th key={r.key} align="center">
                  {r.label}
                </Th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ROLE_PERMISSIONS_MATRIX.map((entry) => {
              const copy = ROLE_SUMMARY[entry.role];
              return (
                <tr key={entry.role}>
                  <td>
                    <p className="font-semibold text-ink">{copy?.label ?? entry.label}</p>
                    <p className="text-caption text-mid">{copy?.detail ?? entry.description}</p>
                  </td>
                  {RIGHTS.map((r) => (
                    <td key={r.key} className="text-center">
                      {entry.permissions[r.key] ? (
                        <Check role="img" aria-label="Yes" className="inline size-4 text-good" strokeWidth={2} />
                      ) : (
                        <Minus role="img" aria-label="No" className="inline size-4 text-muted" strokeWidth={1.75} />
                      )}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </Table>
      </Disclosure>
    </form>
  );
}
