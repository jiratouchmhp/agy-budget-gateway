import { useState } from 'react';
import type {
  DiscoveredIdpGroup,
  IdpGroupMapping,
  IdpProvider,
  IdpRoleManagementMode,
  OnboardingStatusResponse,
  UnmappedUserPolicy,
} from '@agy/shared';
import { discoverIdentityGroups, saveOnboardingRoleMappings } from '../../api/client';
import { problemText } from './problemText';
import { useToast } from '../ToastProvider';
import { isStandaloneProvider, makeLocalId, type EditableMappingRow, type SetupTeam } from './types';

const toRule = (m: IdpGroupMapping): EditableMappingRow => ({
  localId: m.mappingId,
  idpProvider: m.idpProvider,
  idpGroupId: m.idpGroupId,
  idpGroupName: m.idpGroupName,
  teamId: m.teamId,
  assignedRole: m.assignedRole,
  priority: String(m.priority),
});

export function useRolesStep({
  activeProvider,
  teams,
  setProblem,
}: {
  activeProvider: IdpProvider;
  teams: readonly SetupTeam[];
  setProblem: (message: string | null) => void;
}) {
  const { pushToast } = useToast();
  const [mode, setMode] = useState<IdpRoleManagementMode>('platform_managed');
  const [rules, setRules] = useState<EditableMappingRow[]>([]);
  const [groups, setGroups] = useState<DiscoveredIdpGroup[]>([]);
  const [groupId, setGroupId] = useState('');
  const [finding, setFinding] = useState(false);
  const [others, setOthers] = useState<UnmappedUserPolicy>('deny');
  const [chosenTeamId, setDefaultTeamId] = useState('');
  const [saving, setSaving] = useState(false);

  // The first team until another one is chosen. A team that no longer exists counts as not chosen.
  const defaultTeamId = teams.some((t) => t.teamId === chosenTeamId) ? chosenTeamId : (teams[0]?.teamId ?? '');

  function load(res: OnboardingStatusResponse) {
    if (res.idpConfig) {
      setMode(res.idpConfig.roleManagementMode ?? 'platform_managed');
      setOthers(res.idpConfig.unmappedUserPolicy ?? 'deny');
      setDefaultTeamId(res.idpConfig.defaultTeamId ?? '');
    }
    if (res.mappings) setRules(res.mappings.map(toRule));
  }

  function showGroups(found: DiscoveredIdpGroup[]) {
    setGroups(found);
    if (found.length > 0) setGroupId(found[0].groupId);
  }

  async function findGroups() {
    setProblem(null);
    setFinding(true);
    try {
      const res = await discoverIdentityGroups();
      showGroups(res.groups);
      if (res.groups.length > 0) {
        pushToast({
          variant: 'success',
          title: `Found ${res.groups.length} ${res.groups.length === 1 ? 'group' : 'groups'}`,
          description: 'Pick one to give it a team and a role.',
        });
      } else {
        pushToast({
          variant: res.warning ? 'warning' : 'info',
          title: 'No groups found',
          description: res.warning ?? 'You can still type a group ID or email.',
        });
      }
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not find groups',
        description: problemText(err, 'Your directory could not be reached.'),
      });
    } finally {
      setFinding(false);
    }
  }

  function addRule(group?: DiscoveredIdpGroup) {
    setRules((prev) => [
      ...prev,
      {
        localId: makeLocalId('map'),
        idpProvider: group?.provider ?? activeProvider,
        idpGroupId: group?.groupId ?? '',
        idpGroupName: group?.displayName ?? '',
        teamId: defaultTeamId,
        assignedRole: 'developer',
        priority: String((prev.length + 1) * 10),
      },
    ]);
  }

  function addChosenGroup() {
    const group = groups.find((g) => g.groupId === groupId);
    if (group) addRule(group);
  }

  function changeRule(localId: string, patch: Partial<EditableMappingRow>) {
    setRules((prev) =>
      prev.map((rule) => {
        if (rule.localId !== localId) return rule;
        const next = { ...rule, ...patch };
        if (patch.idpGroupId && !rule.idpGroupName.trim()) {
          const typed = patch.idpGroupId.trim().toLowerCase();
          const known = groups.find((g) => g.groupId.toLowerCase() === typed);
          if (known) next.idpGroupName = known.displayName;
        }
        return next;
      }),
    );
  }

  /** Returns the finished steps, or null when it was not saved. */
  async function save(): Promise<Record<string, boolean> | null> {
    setProblem(null);
    const local = isStandaloneProvider(activeProvider);
    const byGroup = !local && mode === 'idp_group_mapped';
    const mappings = !byGroup
      ? []
      : rules
          .filter((r) => r.idpGroupId.trim() !== '' || r.idpGroupName.trim() !== '')
          .map((r) => ({
            idpProvider: r.idpProvider,
            idpGroupId: r.idpGroupId.trim(),
            idpGroupName: r.idpGroupName.trim(),
            teamId: r.teamId,
            assignedRole: r.assignedRole,
            priority: Math.max(1, Math.min(1000, Math.round(Number(r.priority) || 100))),
          }));

    if (mappings.some((m) => m.idpGroupId.length < 2 || m.idpGroupName.length < 2)) {
      setProblem('Each rule needs a group ID or email, and a name.');
      return null;
    }
    if (mappings.some((m) => !m.teamId)) {
      setProblem('Choose a team for every rule.');
      return null;
    }
    if (!local && (mode === 'platform_managed' || others === 'jit_default_team') && !defaultTeamId) {
      setProblem('Choose a default team for new people.');
      return null;
    }

    setSaving(true);
    try {
      const res = await saveOnboardingRoleMappings({
        replaceExisting: byGroup,
        mappings,
        roleManagementMode: byGroup ? 'idp_group_mapped' : 'platform_managed',
        unmappedUserPolicy: byGroup ? others : 'jit_default_team',
        defaultTeamId: defaultTeamId || null,
      });
      setRules(res.mappings.map(toRule));
      return res.onboardingState.stepsCompleted;
    } catch (err) {
      setProblem(problemText(err, 'Could not save role settings.'));
      return null;
    } finally {
      setSaving(false);
    }
  }

  return {
    mode,
    setMode,
    rules,
    addRule,
    changeRule,
    removeRule: (localId: string) => setRules((prev) => prev.filter((r) => r.localId !== localId)),
    groups,
    showGroups,
    groupId,
    setGroupId,
    addChosenGroup,
    finding,
    findGroups,
    others,
    setOthers,
    defaultTeamId,
    setDefaultTeamId,
    saving,
    save,
    load,
  };
}

export type RolesStep = ReturnType<typeof useRolesStep>;
