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
  org_admin: { label: 'Organization admin', detail: 'Full control of budgets, people, models, guardrails, sign-in and audit logs.' },
  bu_admin: { label: 'Unit admin', detail: 'Manages teams, people, caps, approvals and audit logs in their own unit.' },
  team_manager: { label: 'Team manager', detail: 'Manages caps, approvals and laptops for their own team.' },
  finops_viewer: { label: 'FinOps viewer', detail: 'Read-only view of costs, savings, adoption and system health.' },
  security_auditor: { label: 'Security auditor', detail: 'Read-only view of security findings, request logs, admin changes and system health.' },
  developer: { label: 'Developer', detail: 'Sees My usage, connects laptops and asks for extra budget.' },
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
            title="Who decides roles"
            info="Start with roles in this console. Use groups when your company already keeps one group per team and role. Then teams and roles are updated at every sign-in and sync."
          >
            <Choices
              label="Who decides roles"
              value={roles.mode}
              onChange={roles.setMode}
              options={[
                {
                  id: 'platform_managed',
                  icon: MonitorCog,
                  label: 'This console',
                  badge: 'Recommended',
                  detail: 'Administrators set them under People',
                  testId: 'onboarding-role-mode-platform',
                },
                {
                  id: 'idp_group_mapped',
                  icon: Network,
                  label: 'Directory groups',
                  detail: 'Each group leads to a team and a role',
                  testId: 'onboarding-role-mode-groups',
                },
              ]}
            />
            {!byGroup ? (
              <TeamSelect
                id="onboarding-platform-default-team"
                testId="onboarding-platform-default-team"
                label="Default team"
                info="New people start here as developers, until you move them."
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
                title="People without a group"
                info="What happens when someone signs in and is in none of the groups above."
              >
                <Choices
                  label="People without a group"
                  value={roles.others}
                  onChange={roles.setOthers}
                  options={[
                    {
                      id: 'deny',
                      icon: Hourglass,
                      label: 'They wait',
                      badge: 'Recommended',
                      detail: 'Until they are added to a group',
                      testId: 'onboarding-policy-deny',
                    },
                    {
                      id: 'jit_default_team',
                      icon: UserPlus,
                      label: 'They get in',
                      detail: 'As developers in a default team',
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

      <Disclosure icon={ShieldCheck} title="What each role can do" finding={`${ROLE_PERMISSIONS_MATRIX.length} roles compared`}>
        <Table bare minWidth={720} label="What each role can do" testId="onboarding-rbac-matrix">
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
