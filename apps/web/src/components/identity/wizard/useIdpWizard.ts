import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DiscoveredIdpGroup,
  IdpGroupMapping,
  IdpLiveTestResponse,
  IdpProvider,
  IdpSourceConfig,
  IdpStatusSummary,
  OpsCapabilities,
  StagedIdpGroupMappingInput,
} from '@agy/shared';
import {
  createIdpMapping,
  createIdpSource,
  deleteIdpMapping,
  previewCandidateIdpSync,
  syncIdpSource,
  testIdpConnection,
  updateIdpConfig,
  updateIdpMapping,
  updateIdpSource,
} from '../../../api/client';
import { isLocalProvider, type DetailedIdpSyncResult } from '../../access/signInData';
import { useToast } from '../../ToastProvider';
import {
  EMPTY_FORM,
  clampPriority,
  connectionOf,
  defaultSourceName,
  entraIssuerFor,
  formOfSource,
  getProviderCompatibility,
  parseDomains,
  policyOf,
  type StagedRule,
  type WizardForm,
  type WizardStep,
} from './wizardData';

export interface IdpSetupWizardProps {
  open: boolean;
  mode: 'add' | 'edit';
  existingSource: IdpSourceConfig | null;
  initialStep?: 1 | 2 | 3 | 4;
  existingSources: IdpSourceConfig[];
  existingMappings: IdpGroupMapping[];
  capabilities: OpsCapabilities | null;
  businessUnits: Array<{ buId: string; orgId?: string; name: string; teams: Array<{ teamId: string; name: string; active: boolean }> }>;
  allTeamsFlat: Array<{ teamId: string; name: string; buId: string; buName: string; userCount?: number }>;
  status: IdpStatusSummary | null;
  onClose: () => void;
  onApplied: () => Promise<void>;
}

const messageOf = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

/** Everything the setup wizard knows and does. Nothing is saved before the last step. */
export function useIdpWizard({
  open,
  mode,
  existingSource,
  initialStep,
  existingSources,
  existingMappings,
  capabilities,
  businessUnits,
  allTeamsFlat,
  status,
  onClose,
  onApplied,
}: IdpSetupWizardProps) {
  const { pushToast } = useToast();
  const editing = mode === 'edit' ? existingSource : null;
  const authMode = capabilities?.authMode ?? status?.authMode;

  const [step, setStep] = useState<WizardStep>(1);
  const [form, setForm] = useState<WizardForm>(EMPTY_FORM);
  const [nameTouched, setNameTouched] = useState(false);
  const [showThaid, setShowThaid] = useState(false);
  const [stepError, setStepError] = useState<string | null>(null);
  const set = useCallback((patch: Partial<WizardForm>) => {
    setStepError(null);
    setForm((f) => ({ ...f, ...patch }));
  }, []);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<IdpLiveTestResponse | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [testedWith, setTestedWith] = useState<string | null>(null);
  const [warningAccepted, setWarningAccepted] = useState(false);
  const [testUserEmail, setTestUserEmail] = useState('');
  const [sampleGroups, setSampleGroups] = useState('');
  const [foundGroups, setFoundGroups] = useState<DiscoveredIdpGroup[]>([]);
  const autoTested = useRef<string | null>(null);

  const [originalRules, setOriginalRules] = useState<IdpGroupMapping[]>([]);
  const [rules, setRules] = useState<StagedRule[]>([]);
  const [passwordsOff, setPasswordsOff] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<DetailedIdpSyncResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [syncAfter, setSyncAfter] = useState(false);
  const syncAfterTouched = useRef(false);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  const local = isLocalProvider(form.provider);
  const domains = useMemo(() => parseDomains(form.allowedDomains), [form.allowedDomains]);
  const teamById = useMemo(() => new Map(allTeamsFlat.map((t) => [t.teamId, t])), [allTeamsFlat]);
  const orgId = businessUnits[0]?.orgId ?? existingMappings[0]?.orgId ?? 'org-enterprise';

  // Fills the wizard once, when it opens. Later changes of the lists behind it must not undo what was typed.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (!open) {
      wasOpen.current = false;
      return;
    }
    if (wasOpen.current) return;
    wasOpen.current = true;

    setStepError(null);
    setTestResult(null);
    setTestError(null);
    setTestedWith(null);
    setWarningAccepted(false);
    setTestUserEmail('');
    setSampleGroups('');
    setFoundGroups([]);
    setPreview(null);
    setPreviewError(null);
    setApplyError(null);
    setSyncAfter(false);
    syncAfterTouched.current = false;
    autoTested.current = null;
    setPasswordsOff(Boolean(status?.bootstrapAdminRetired));
    const firstTeam = allTeamsFlat[0]?.teamId ?? '';

    if (editing) {
      const next = formOfSource(editing, firstTeam);
      setForm(next);
      setNameTouched(true);
      setShowThaid(Boolean(next.oidcCitizenIdClaim.trim() || next.oidcAcrValues.trim() || next.oidcScopes.split(' ').includes('pid')));
      const sameKind = existingSources.filter((s) => s.provider === editing.provider).length;
      const own = existingMappings.filter((m) =>
        m.sourceId ? m.sourceId === editing.sourceId : m.idpProvider === editing.provider && (editing.isPrimary || sameKind <= 1),
      );
      setOriginalRules(own);
      setRules(
        own.map((m) => ({
          localId: m.mappingId,
          existingId: m.mappingId,
          groupId: m.idpGroupId,
          groupName: m.idpGroupName,
          teamId: m.teamId,
          role: m.assignedRole,
          priority: String(m.priority),
        })),
      );
      setStep(initialStep ?? 2);
      return;
    }

    const second = existingSources.length > 0;
    const provider: IdpProvider =
      authMode === 'local_pilot' || authMode === 'self_serve'
        ? 'standalone_local'
        : second && existingSources.some((s) => s.provider === 'gcp_cloud_identity')
          ? 'entra_id'
          : 'gcp_cloud_identity';
    const last = existingSources.reduce((max, s) => Math.max(max, s.priority), 10);
    setForm({
      ...EMPTY_FORM,
      provider,
      name: defaultSourceName(provider, second),
      isPrimary: !second,
      priority: second ? String(Math.min(1000, last + 10)) : '10',
      defaultTeamId: firstTeam,
    });
    setNameTouched(false);
    setShowThaid(false);
    setOriginalRules([]);
    setRules([]);
    setStep(initialStep ?? 1);
  }, [open, editing, initialStep, existingSources, existingMappings, authMode, allTeamsFlat, status?.bootstrapAdminRetired]);

  // A test counts only for the values it was run with.
  const fingerprint = useMemo(
    () => JSON.stringify({ provider: form.provider, isPrimary: form.isPrimary, priority: form.priority.trim(), ...connectionOf(form) }),
    [form],
  );
  const stale = Boolean(testedWith && testedWith !== fingerprint);
  useEffect(() => {
    if (stale) setWarningAccepted(false);
  }, [stale]);

  // Suggests a first sync once the directory was really read.
  useEffect(() => {
    if (!syncAfterTouched.current && testResult) setSyncAfter(testResult.directorySyncMode === 'directory_api_live');
  }, [testResult]);

  const testPassed = Boolean(
    testResult &&
      !stale &&
      testResult.canApply &&
      testResult.overallStatus !== 'failed' &&
      (testResult.overallStatus === 'passed' || warningAccepted),
  );

  const stagedRules = useCallback(
    (): StagedIdpGroupMappingInput[] =>
      rules
        .filter((r) => r.groupId.trim() && r.teamId.trim())
        .map((r) => ({
          ...(r.existingId ? { mappingId: r.existingId } : {}),
          ...(editing ? { sourceId: editing.sourceId } : {}),
          idpProvider: form.provider,
          idpGroupId: r.groupId.trim(),
          idpGroupName: r.groupName.trim() || r.groupId.trim(),
          orgId,
          buId: teamById.get(r.teamId)?.buId ?? businessUnits[0]?.buId ?? '',
          teamId: r.teamId,
          assignedRole: r.role,
          priority: clampPriority(r.priority),
        })),
    [rules, editing, form.provider, orgId, teamById, businessUnits],
  );

  const runTest = useCallback(async () => {
    autoTested.current = fingerprint;
    setTesting(true);
    setTestError(null);
    setWarningAccepted(false);
    const email = testUserEmail.trim();
    const groups = sampleGroups
      .split(',')
      .map((g) => g.trim())
      .filter(Boolean);
    try {
      const res = await testIdpConnection({
        ...(editing ? { sourceId: editing.sourceId } : {}),
        provider: form.provider,
        ...connectionOf(form),
        ...policyOf(form),
        stagedMappings: stagedRules(),
        ...(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? { testUserEmail: email } : {}),
        ...(groups.length > 0 ? { sampleGroups: groups } : {}),
        persistStatus: false,
      });
      setTestResult(res);
      setTestedWith(fingerprint);
      if (Array.isArray(res.discoveredGroups)) setFoundGroups(res.discoveredGroups);
    } catch (err) {
      setTestError(messageOf(err, 'The test could not run'));
      setTestResult(null);
      setTestedWith(null);
    } finally {
      setTesting(false);
    }
  }, [fingerprint, testUserEmail, sampleGroups, editing, form, stagedRules]);

  // Runs by itself when the test step opens and there is no result for these values.
  useEffect(() => {
    if (!open || step !== 3 || testing) return;
    if ((!testResult || stale) && autoTested.current !== fingerprint) void runTest();
  }, [open, step, testing, testResult, stale, fingerprint, runTest]);

  /** Says what is wrong with a step, or null. */
  function problemWith(at: WizardStep): string | null {
    if (at === 1) {
      if (form.name.trim().length < 2) return 'Enter a name with at least 2 characters.';
      const compatible = getProviderCompatibility(authMode, form.provider, form.isPrimary);
      if (compatible.blocked) return compatible.warning ?? 'This site cannot use this source.';
      const priority = Number(form.priority);
      if (!Number.isFinite(priority) || priority < 1 || priority > 1000) return 'Priority must be a whole number from 1 to 1000.';
    }
    if (at === 2) {
      if (domains.invalid.length > 0) return `Not a domain: ${domains.invalid.join(', ')}. Write it like corp.example.com.`;
      const issuer = form.provider === 'entra_id' ? form.entraIssuerUrl.trim() : form.oidcIssuerUrl.trim();
      if (form.provider === 'generic_oidc' && !issuer) return 'Enter the issuer address first.';
      if ((form.provider === 'generic_oidc' || form.provider === 'entra_id') && issuer && !issuer.startsWith('https://')) {
        return 'The issuer address must begin with https://.';
      }
    }
    if (at === 4) {
      if (!local) {
        if (rules.some((r) => r.groupId.trim().length < 2 || r.groupName.trim().length < 2)) return 'Every rule needs a group and a name.';
        if (rules.some((r) => !r.teamId)) return 'Every rule needs a team.';
      }
      if (form.unmappedUserPolicy === 'jit_default_team' && !form.defaultTeamId && allTeamsFlat.length === 0) {
        return 'Create a team first. People without a rule need one to join.';
      }
    }
    return null;
  }

  /** Moves on when everything on the current step is right. */
  function next() {
    const problem = problemWith(step);
    setStepError(problem);
    if (problem || (step >= 3 && !testPassed)) return;
    setStep((s) => Math.min(5, s + 1) as WizardStep);
  }

  function back() {
    setStepError(null);
    setStep((s) => Math.max(1, s - 1) as WizardStep);
  }

  const canJumpTo = (to: WizardStep) => to < step || (to === 2 && step === 1) || (to >= 4 && testPassed);

  function jumpTo(to: WizardStep) {
    if (to === step || !canJumpTo(to)) return;
    const problem = to < step ? null : to === 2 ? problemWith(1) : to === 5 ? problemWith(4) : null;
    setStepError(problem);
    if (!problem) setStep(to);
  }

  function chooseProvider(provider: IdpProvider) {
    if (getProviderCompatibility(authMode, provider, form.isPrimary).blocked) return;
    setStepError(null);
    set({ provider, ...(nameTouched ? {} : { name: defaultSourceName(provider, !form.isPrimary && existingSources.length > 0) }) });
  }

  function setName(name: string) {
    setNameTouched(true);
    set({ name });
  }

  function setPrimary(isPrimary: boolean) {
    const at = Number(form.priority);
    set({ isPrimary, ...(isPrimary && at > 10 ? { priority: '10' } : !isPrimary && at <= 10 ? { priority: '20' } : {}) });
  }

  function setEntraTenant(entraTenantId: string) {
    // The address follows the tenant until someone writes their own.
    const follows = !form.entraIssuerUrl.trim() || form.entraIssuerUrl.trim() === entraIssuerFor(form.entraTenantId);
    set({ entraTenantId, ...(follows ? { entraIssuerUrl: entraIssuerFor(entraTenantId) } : {}) });
  }

  function toggleThaid() {
    if (!showThaid) {
      set({ oidcScopes: 'openid pid given_name family_name email', oidcCitizenIdClaim: 'pid', unmappedUserPolicy: 'jit_default_team' });
    }
    setShowThaid((v) => !v);
  }

  function addRule(group?: DiscoveredIdpGroup) {
    if (group && rules.some((r) => r.groupId.toLowerCase() === group.groupId.toLowerCase())) return;
    setRules((all) => [
      ...all,
      {
        localId: `new-${Date.now()}-${all.length}`,
        existingId: null,
        groupId: group?.groupId ?? '',
        groupName: group?.displayName ?? '',
        teamId: form.defaultTeamId || allTeamsFlat[0]?.teamId || '',
        role: 'developer',
        priority: String((all.length + 1) * 10),
      },
    ]);
  }
  const changeRule = (localId: string, patch: Partial<StagedRule>) =>
    setRules((all) => all.map((r) => (r.localId === localId ? { ...r, ...patch } : r)));
  const removeRule = (localId: string) => setRules((all) => all.filter((r) => r.localId !== localId));

  async function runPreview() {
    setPreviewError(null);
    const problem = problemWith(4);
    setStepError(problem);
    if (problem) return;
    setPreviewing(true);
    try {
      setPreview(
        (await previewCandidateIdpSync({
          ...(editing ? { sourceId: editing.sourceId } : {}),
          candidateConfig: {
            provider: form.provider,
            activeProvider: form.provider,
            name: form.name.trim(),
            enabled: true,
            isPrimary: form.isPrimary,
            priority: clampPriority(form.priority),
            ...connectionOf(form),
            ...policyOf(form),
          },
          candidateMappings: stagedRules(),
        })) as DetailedIdpSyncResult,
      );
    } catch (err) {
      setPreview(null);
      setPreviewError(messageOf(err, 'The preview could not run'));
    } finally {
      setPreviewing(false);
    }
  }

  const isChanged = (rule: StagedRule, before: IdpGroupMapping | undefined) =>
    !before ||
    before.idpGroupName !== rule.groupName.trim() ||
    before.teamId !== rule.teamId ||
    before.assignedRole !== rule.role ||
    before.priority !== clampPriority(rule.priority);

  const originalById = new Map(originalRules.map((m) => [m.mappingId, m]));
  const removedRules = originalRules.filter((m) => !rules.some((r) => r.existingId === m.mappingId));
  const ruleChanges = {
    added: rules.filter((r) => !r.existingId).length,
    updated: rules.filter((r) => r.existingId && isChanged(r, originalById.get(r.existingId))).length,
    removed: removedRules.length,
  };

  async function saveRules(sourceId: string) {
    for (const rule of rules) {
      const fields = {
        sourceId,
        idpGroupName: rule.groupName.trim(),
        buId: teamById.get(rule.teamId)?.buId ?? businessUnits[0]?.buId ?? '',
        teamId: rule.teamId,
        assignedRole: rule.role,
        priority: clampPriority(rule.priority),
      };
      if (rule.existingId) {
        const before = originalById.get(rule.existingId);
        if (before?.sourceId !== sourceId || isChanged(rule, before)) await updateIdpMapping(rule.existingId, fields);
      } else {
        await createIdpMapping({ ...fields, idpProvider: form.provider, idpGroupId: rule.groupId.trim(), orgId });
      }
    }
    for (const rule of removedRules) await deleteIdpMapping(rule.mappingId);
  }

  async function apply() {
    setApplyError(null);
    if (!testPassed || !testResult) {
      setApplyError('Run the test again before you save.');
      return;
    }
    const problem = problemWith(1) ?? problemWith(2) ?? problemWith(4);
    if (problem) {
      setApplyError(problem);
      return;
    }
    setApplying(true);
    try {
      const fields = {
        name: form.name.trim(),
        provider: form.provider,
        enabled: true,
        isPrimary: form.isPrimary,
        priority: clampPriority(form.priority),
        ...connectionOf(form),
        ...policyOf(form),
      };
      const tested = {
        lastLiveTestAt: testResult.testedAt,
        lastLiveTestStatus: testResult.overallStatus,
        lastLiveTestSummary: testResult.message.slice(0, 500),
      };
      const saved = editing
        ? await updateIdpSource(editing.sourceId, { ...fields, ...tested })
        : await updateIdpSource((await createIdpSource(fields)).sourceId, tested);

      let note = '';
      if (!local) {
        if (passwordsOff !== Boolean(status?.bootstrapAdminRetired)) await updateIdpConfig({ bootstrapAdminRetired: passwordsOff });
        await saveRules(saved.sourceId);
        if (syncAfter) {
          try {
            const res = await syncIdpSource(saved.sourceId);
            note = `First sync: ${res.usersCreated} added, ${res.usersUpdated} updated.`;
          } catch (err) {
            note = `Saved, but the first sync failed: ${messageOf(err, 'try again later')}.`;
          }
        }
      }
      await onApplied();
      pushToast({ variant: 'success', title: editing ? `Updated "${saved.name}"` : `Connected "${saved.name}"`, description: note || undefined });
      onClose();
    } catch (err) {
      setApplyError(messageOf(err, 'The sign-in source could not be saved'));
    } finally {
      setApplying(false);
    }
  }

  return {
    editing,
    authMode,
    status,
    local,
    domains,
    allTeamsFlat,
    teamName: (id: string) => teamById.get(id)?.name ?? id,
    showRank: existingSources.length > (editing ? 1 : 0),
    serviceAccount:
      testResult?.controlPlaneServiceAccountEmail ??
      status?.controlPlaneServiceAccountEmail ??
      capabilities?.controlPlaneServiceAccountEmail ??
      null,
    redirectUri: status?.oidcRedirectUri ?? `${window.location.origin}/api/v1/auth/oidc/callback`,
    step,
    stepError,
    next,
    back,
    canJumpTo,
    jumpTo,
    form,
    set,
    setName,
    setPrimary,
    setEntraTenant,
    chooseProvider,
    showThaid,
    toggleThaid,
    testing,
    testResult,
    testError,
    stale,
    testPassed,
    runTest,
    warningAccepted,
    setWarningAccepted,
    testUserEmail,
    setTestUserEmail,
    sampleGroups,
    setSampleGroups,
    foundGroups,
    rules,
    addRule,
    changeRule,
    removeRule,
    ruleChanges,
    passwordsOff,
    setPasswordsOff,
    preview,
    previewing,
    previewError,
    runPreview,
    syncAfter,
    setSyncAfter: (value: boolean) => {
      syncAfterTouched.current = true;
      setSyncAfter(value);
    },
    applying,
    applyError,
    apply,
  };
}

export type IdpWizard = ReturnType<typeof useIdpWizard>;
