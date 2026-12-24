import { useState } from 'react';
import type {
  HierarchyTreeResponse,
  OnboardingHierarchySummary,
  OnboardingStatusResponse,
  OnboardingTestBillingResponse,
} from '@agy/shared';
import { saveOnboardingBilling, testOnboardingBilling, type OnboardingNewTeamInput } from '../../api/client';
import { problemText } from './problemText';
import {
  makeLocalId,
  parseStrictBudgetCap,
  type EditableBuRow,
  type EditableTeamRow,
  type PendingNewTeamRow,
} from './types';

export interface BudgetForm {
  orgId: string;
  orgName: string;
  orgCostCenter: string;
  orgCap: string;
  firstAlert: string;
  secondAlert: string;
  cheaper: string;
  stop: string;
  billingTable: string;
}

const START: BudgetForm = {
  orgId: '',
  orgName: '',
  orgCostCenter: '',
  orgCap: '5000',
  firstAlert: '70',
  secondAlert: '85',
  cheaper: '90',
  stop: '100',
  billingTable: '',
};

const NEW_TEAM = { open: false, buId: '', name: '', managerEmail: '', cap: '1000' };

/** The four limits as whole percentages, or null when one is missing, out of range or out of order. */
export function readLimits(form: BudgetForm): { first: number; second: number; cheaper: number; stop: number } | null {
  const raw = [form.firstAlert, form.secondAlert, form.cheaper, form.stop];
  const [first, second, cheaper, stop] = raw.map((v) => (v.trim() === '' ? NaN : Math.round(Number(v))));
  const ok = first >= 1 && first <= second && second <= cheaper && cheaper <= stop && stop <= 100;
  return ok ? { first, second, cheaper, stop } : null;
}

export function useBudgetStep({ setProblem }: { setProblem: (message: string | null) => void }) {
  const [form, setForm] = useState<BudgetForm>(START);
  const [units, setUnits] = useState<EditableBuRow[]>([]);
  const [teams, setTeams] = useState<EditableTeamRow[]>([]);
  const [newTeams, setNewTeams] = useState<PendingNewTeamRow[]>([]);
  const [draft, setDraft] = useState(NEW_TEAM);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<OnboardingTestBillingResponse | null>(null);
  const [saving, setSaving] = useState(false);

  const change = (patch: Partial<BudgetForm>) => setForm((prev) => ({ ...prev, ...patch }));
  const changeDraft = (patch: Partial<typeof NEW_TEAM>) => setDraft((prev) => ({ ...prev, ...patch }));
  const clearError = (key: string) =>
    setErrors((prev) => {
      if (!prev[key]) return prev;
      const { [key]: _gone, ...rest } = prev;
      return rest;
    });

  function loadStructure(summary: OnboardingHierarchySummary) {
    const org = summary.organization;
    if (org) {
      change({
        orgId: org.orgId,
        orgName: org.name,
        orgCostCenter: org.costCenter ?? '',
        orgCap: String(org.monthlyUsdLimit),
      });
    }
    setUnits(
      summary.businessUnits.map((b) => ({
        buId: b.buId,
        name: b.name,
        costCenter: b.costCenter,
        monthlyUsdLimit: String(b.monthlyUsdLimit),
      })),
    );
    setTeams(
      summary.teams.map((t) => ({
        teamId: t.teamId,
        buId: t.buId,
        buName: t.buName,
        name: t.name,
        monthlyUsdLimit: String(t.monthlyUsdLimit),
      })),
    );
  }

  function load(res: OnboardingStatusResponse, tree: HierarchyTreeResponse | null) {
    if (res.hierarchySummary) loadStructure(res.hierarchySummary);
    if (res.opsSettings) change({ billingTable: res.opsSettings.bqBillingExportTable ?? '' });
    const policy = tree?.organizations[0]?.policy;
    if (policy) {
      change({
        firstAlert: String(policy.alertPct1),
        secondAlert: String(policy.alertPct2),
        cheaper: String(policy.downgradePct),
        stop: String(policy.hardStopPct),
      });
    }
  }

  const changeUnit = (buId: string, patch: Partial<EditableBuRow>) => {
    setUnits((prev) => prev.map((u) => (u.buId === buId ? { ...u, ...patch } : u)));
    if (patch.monthlyUsdLimit !== undefined) clearError(`bu:${buId}`);
  };
  const changeTeam = (teamId: string, patch: Partial<EditableTeamRow>) => {
    setTeams((prev) => prev.map((t) => (t.teamId === teamId ? { ...t, ...patch } : t)));
    if (patch.monthlyUsdLimit !== undefined) clearError(`team:${teamId}`);
  };
  const removeNewTeam = (localId: string) => setNewTeams((prev) => prev.filter((t) => t.localId !== localId));

  /** Checks the team being typed. Says what is wrong and returns null when it cannot be added. */
  function readDraft(): PendingNewTeamRow | null {
    const name = draft.name.trim();
    const unit = units.find((u) => u.buId === draft.buId) ?? units[0];
    if (name.length < 2) {
      setProblem('Team name must be at least 2 characters.');
      return null;
    }
    if (!unit) {
      setProblem('Choose a business unit for the new team.');
      return null;
    }
    const cap = parseStrictBudgetCap(draft.cap, 'New team monthly cap');
    if (!cap.ok) {
      setErrors((prev) => ({ ...prev, newTeamLimit: cap.error }));
      setProblem(cap.error);
      return null;
    }
    clearError('newTeamLimit');
    return {
      localId: makeLocalId('new-team'),
      buId: unit.buId,
      buName: unit.name,
      name,
      managerEmail: draft.managerEmail.trim(),
      monthlyUsdLimit: String(cap.value),
    };
  }

  function addDraft() {
    setProblem(null);
    const team = readDraft();
    if (!team) return;
    setNewTeams((prev) => [...prev, team]);
    setDraft((prev) => ({ ...NEW_TEAM, open: true, buId: prev.buId }));
  }

  async function testBilling() {
    setProblem(null);
    const table = form.billingTable.trim();
    if (!table) return;
    setTesting(true);
    setTestResult(null);
    try {
      setTestResult(await testOnboardingBilling({ bqBillingExportTable: table }));
    } catch (err) {
      setTestResult({
        ok: false,
        tableFqn: table,
        message: problemText(err, 'The table could not be checked.'),
      });
    } finally {
      setTesting(false);
    }
  }

  /** Returns the finished steps and how many caps were written, or null when it was not saved. */
  async function save(): Promise<{ stepsCompleted: Record<string, boolean>; caps: number } | null> {
    setProblem(null);
    const limits = readLimits(form);
    if (!limits) {
      setProblem('The four limits must be between 1% and 100%, each the same as or higher than the one before.');
      return null;
    }

    const found: Record<string, string> = {};
    const cap = (key: string, raw: string, label: string) => {
      const res = parseStrictBudgetCap(raw, label);
      if (!res.ok) found[key] = res.error;
      return res.ok ? res.value : 0;
    };
    const orgCap = cap('org', form.orgCap, 'Organization monthly cap');
    const businessUnits = units.map((u) => ({
      buId: u.buId,
      name: u.name.trim() || undefined,
      monthlyUsdLimit: cap(`bu:${u.buId}`, u.monthlyUsdLimit, `Unit "${u.name || u.buId}" monthly cap`),
    }));
    const savedTeams = teams.map((t) => ({
      teamId: t.teamId,
      name: t.name.trim() || undefined,
      monthlyUsdLimit: cap(`team:${t.teamId}`, t.monthlyUsdLimit, `Team "${t.name || t.teamId}" monthly cap`),
    }));
    setErrors(found);
    const firstError = Object.values(found)[0];
    if (firstError) {
      setProblem(firstError);
      return null;
    }

    // A team that was typed but not added to the list yet is saved too.
    const added = [...newTeams];
    if (draft.open && draft.name.trim()) {
      const team = readDraft();
      if (!team) return null;
      added.push(team);
    }

    setSaving(true);
    try {
      const res = await saveOnboardingBilling({
        orgId: form.orgId || undefined,
        orgName: form.orgName.trim() || undefined,
        orgCostCenter: form.orgCostCenter.trim() || null,
        orgMonthlyUsdLimit: orgCap,
        businessUnits,
        teams: savedTeams,
        ...(added.length > 0
          ? {
              newTeams: added.map(
                (t): OnboardingNewTeamInput => ({
                  buId: t.buId,
                  name: t.name,
                  ...(t.managerEmail ? { managerEmail: t.managerEmail } : {}),
                  monthlyUsdLimit: Number(t.monthlyUsdLimit),
                }),
              ),
            }
          : {}),
        alertPct1: limits.first,
        alertPct2: limits.second,
        downgradePct: limits.cheaper,
        hardStopPct: limits.stop,
        bqBillingExportTable: form.billingTable.trim() || null,
      });
      setNewTeams([]);
      setDraft(NEW_TEAM);
      return { stepsCompleted: res.onboardingState.stepsCompleted, caps: res.syncedPoliciesCount };
    } catch (err) {
      setProblem(problemText(err, 'Could not save budgets and teams.'));
      return null;
    } finally {
      setSaving(false);
    }
  }

  return {
    form,
    change,
    load,
    loadStructure,
    units,
    changeUnit,
    teams,
    changeTeam,
    newTeams,
    removeNewTeam,
    draft,
    changeDraft,
    closeDraft: () => {
      clearError('newTeamLimit');
      setDraft(NEW_TEAM);
    },
    addDraft,
    errors,
    clearError,
    testing,
    testResult,
    clearTest: () => setTestResult(null),
    testBilling,
    saving,
    save,
  };
}

export type BudgetStep = ReturnType<typeof useBudgetStep>;
