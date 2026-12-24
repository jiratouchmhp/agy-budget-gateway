import { useCallback, useEffect, useState } from 'react';
import type {
  IdpSyncResult,
  OnboardingState,
  OnboardingHierarchySummary,
  OnboardingStatusResponse,
  PaginatedUsersResponse,
} from '@agy/shared';
import {
  completeOnboarding,
  getPaginatedUsers,
  saveOnboardingUsers,
  syncOnboardingIdpUsers,
  updateOpsSettings,
  type OnboardingUserItemInput,
} from '../../api/client';
import { problemText } from './problemText';
import { formatSyncModeLabel } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { oidcClaims, type SignInForm } from './useSignInStep';
import {
  isStandaloneProvider,
  makeLocalId,
  type EditablePilotUserRow,
  type ExtendedCompleteInput,
  type LaptopApp,
  type LaptopSignIn,
} from './types';

const PAGE_SIZE = 15;
export const MIN_PASSWORD = 10;

export function usePeopleStep({
  open,
  signIn,
  canRetirePassword,
  defaultTeamId,
  setProblem,
  onPeopleChanged,
}: {
  /** The list of people is only asked for while this step is on screen. */
  open: boolean;
  signIn: SignInForm;
  /** Google sign-in in front of the console has no setup password to turn off. */
  canRetirePassword: boolean;
  defaultTeamId: string;
  setProblem: (message: string | null) => void;
  onPeopleChanged: (state: OnboardingState, summary?: OnboardingHierarchySummary) => Promise<void> | void;
}) {
  const { pushToast } = useToast();
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<IdpSyncResult | null>(null);
  const [people, setPeople] = useState<PaginatedUsersResponse | null>(null);
  const [search, setSearchText] = useState('');
  const [showLeft, setShowLeft] = useState(false);
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<EditablePilotUserRow[]>([]);
  const [savingRows, setSavingRows] = useState(false);
  const [adminPassword, setAdminPassword] = useState('');
  const [retirePassword, setRetirePassword] = useState(false);
  const [laptopApp, setLaptopApp] = useState<LaptopApp>('ide_extension');
  const [laptopSignIn, setLaptopSignIn] = useState<LaptopSignIn>('zero_exposure');
  const [finishing, setFinishing] = useState(false);

  const local = isStandaloneProvider(signIn.activeProvider);
  const citizen = signIn.deploymentProfile === 'government_citizen';

  function load(res: OnboardingStatusResponse) {
    const ops = res.opsSettings;
    if (!ops) return;
    setLaptopApp(ops.primaryDistributionChannel === 'desktop_installer' ? 'desktop_installer' : 'ide_extension');
    const profile = ops.deploymentProfile ?? res.capabilities?.deploymentProfile ?? 'enterprise';
    if (profile === 'government_citizen') setLaptopSignIn('zero_exposure');
    else if (ops.allowPhase1StaticKeys === false) setLaptopSignIn(res.capabilities?.mtlsEnabled ? 'mtls' : 'zero_exposure');
    else setLaptopSignIn('phase1');
  }

  const loadPeople = useCallback(async () => {
    try {
      setPeople(
        await getPaginatedUsers({
          q: search.trim() || undefined,
          userStatus: showLeft ? undefined : 'active',
          page,
          pageSize: PAGE_SIZE,
          sortBy: 'name_asc',
        }),
      );
    } catch {
      // The first people from the setup status stay on screen.
    }
  }, [search, showLeft, page]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => void loadPeople(), 150);
    return () => window.clearTimeout(timer);
  }, [open, loadPeople]);

  async function sync() {
    setProblem(null);
    setSyncing(true);
    try {
      const res = await syncOnboardingIdpUsers();
      setSyncResult(res.syncResult);
      await onPeopleChanged(res.onboardingState, res.hierarchySummary);
      await loadPeople();
      pushToast({
        variant: res.syncResult.actionRequired || res.syncResult.warning ? 'warning' : 'success',
        title: `Directory sync finished (${formatSyncModeLabel(res.syncResult.syncMode)})`,
        description: `${res.syncResult.usersCreated} added, ${res.syncResult.usersUpdated} updated.`,
      });
    } catch (err) {
      setProblem(problemText(err, 'Could not sync people from your directory.'));
    } finally {
      setSyncing(false);
    }
  }

  const addRow = () =>
    setRows((prev) => [
      ...prev,
      {
        localId: makeLocalId('user'),
        email: '',
        displayName: '',
        teamId: defaultTeamId,
        role: 'developer',
        monthlyUsdLimit: '100',
        dailyUsdLimit: '25',
        tempPassword: '',
      },
    ]);

  /** Rows with something in them, ready to send. Says what is wrong and returns null when one is not. */
  function readRows(): OnboardingUserItemInput[] | null {
    const problem = (message: string) => {
      setProblem(message);
      return null;
    };
    const items: OnboardingUserItemInput[] = [];
    for (const row of rows) {
      const email = row.email.trim();
      const displayName = row.displayName.trim();
      if (!email && !displayName) continue;
      if (!email.includes('@')) return problem('Enter a valid email address for every person.');
      if (displayName.length < 2) return problem(`Enter at least 2 characters for ${email}’s name.`);
      if (!row.teamId) return problem(`Choose a team for ${email}.`);
      if (row.tempPassword && row.tempPassword.length < MIN_PASSWORD) {
        return problem(`Initial password for ${email} must be at least ${MIN_PASSWORD} characters.`);
      }
      const monthly = Number(row.monthlyUsdLimit);
      const daily = row.dailyUsdLimit.trim() === '' ? null : Number(row.dailyUsdLimit);
      items.push({
        email: email.toLowerCase(),
        displayName,
        teamId: row.teamId,
        role: row.role,
        monthlyUsdLimit: Number.isFinite(monthly) && monthly >= 0 ? monthly : 100,
        dailyUsdLimit: daily !== null && Number.isFinite(daily) && daily >= 0 ? daily : null,
        ...(row.tempPassword ? { tempPassword: row.tempPassword } : {}),
      });
    }
    return items;
  }

  async function saveRows() {
    setProblem(null);
    const users = readRows();
    if (!users) return;
    if (users.length === 0) {
      setProblem('Add at least one person before saving.');
      return;
    }
    setSavingRows(true);
    try {
      const res = await saveOnboardingUsers({ users });
      setRows([]);
      pushToast({
        variant: 'success',
        title: 'People saved',
        description: `${res.createdCount} added, ${res.updatedCount} updated.`,
      });
      await onPeopleChanged(res.onboardingState);
      await loadPeople();
    } catch (err) {
      setProblem(problemText(err, 'Could not save these people.'));
    } finally {
      setSavingRows(false);
    }
  }

  /** True when setup is finished. */
  async function finish(): Promise<boolean> {
    setProblem(null);
    const users = readRows();
    if (!users) return false;
    if (local && adminPassword && adminPassword.length < MIN_PASSWORD) {
      setProblem(`New admin password must be at least ${MIN_PASSWORD} characters, or empty.`);
      return false;
    }
    setFinishing(true);
    try {
      if (users.length > 0) {
        await saveOnboardingUsers({ users });
        setRows([]);
      }
      await updateOpsSettings({
        primaryDistributionChannel: laptopApp,
        deploymentProfile: signIn.deploymentProfile,
      });
      const payload: ExtendedCompleteInput = {
        allowPhase1StaticKeys: !citizen && laptopSignIn === 'phase1',
        deploymentProfile: signIn.deploymentProfile,
        ...(signIn.activeProvider === 'generic_oidc' ? oidcClaims(signIn) : {}),
        ...(!local && canRetirePassword ? { retireBootstrapAdmin: retirePassword } : {}),
        ...(local && adminPassword ? { newAdminPassword: adminPassword } : {}),
      };
      await completeOnboarding(payload);
      return true;
    } catch (err) {
      setProblem(problemText(err, 'Could not finish setup.'));
      return false;
    } finally {
      setFinishing(false);
    }
  }

  return {
    load,
    syncing,
    syncResult,
    sync,
    people,
    search,
    setSearch: (text: string) => {
      setSearchText(text);
      setPage(1);
    },
    showLeft,
    toggleLeft: () => {
      setShowLeft((prev) => !prev);
      setPage(1);
    },
    page,
    setPage,
    rows,
    addRow,
    changeRow: (localId: string, patch: Partial<EditablePilotUserRow>) =>
      setRows((prev) => prev.map((r) => (r.localId === localId ? { ...r, ...patch } : r))),
    removeRow: (localId: string) => setRows((prev) => prev.filter((r) => r.localId !== localId)),
    savingRows,
    saveRows,
    adminPassword,
    setAdminPassword,
    retirePassword,
    setRetirePassword,
    laptopApp,
    setLaptopApp,
    laptopSignIn,
    setLaptopSignIn,
    finishing,
    finish,
  };
}

export type PeopleStep = ReturnType<typeof usePeopleStep>;
