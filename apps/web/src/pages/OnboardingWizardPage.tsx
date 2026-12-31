import { useCallback, useEffect, useRef, useState } from 'react';
import {
  formatPageTitle,
  type OnboardingHierarchySummary,
  type OnboardingState,
  type OnboardingStatusResponse,
} from '@agy/shared';
import { ArrowLeft, ArrowRight, Check } from 'lucide-react';
import { getHierarchy, getOnboardingStatus } from '../api/client';
import { BrandMark } from '../components/auth/AuthShell';
import { SetupProgress } from '../components/setup/SetupProgress';
import { SetupStepActivate } from '../components/setup/SetupStepActivate';
import { SetupStepBilling } from '../components/setup/SetupStepBilling';
import { SetupStepIdp } from '../components/setup/SetupStepIdp';
import { SetupStepRoles } from '../components/setup/SetupStepRoles';
import { STEPS, isStandaloneProvider, type WizardStep } from '../components/setup/types';
import { useBudgetStep } from '../components/setup/useBudgetStep';
import { usePeopleStep } from '../components/setup/usePeopleStep';
import { useRolesStep } from '../components/setup/useRolesStep';
import { useSignInStep, type SignInForm } from '../components/setup/useSignInStep';
import { ThemeSegmentedToggle } from '../components/ThemeProvider';
import { useToast } from '../components/ToastProvider';
import { Callout } from '../components/ui/Callout';
import { IconTile } from '../components/ui/Chip';
import { LoadError, Skeleton } from '../components/ui/Page';
import { useSession } from '../session';
import { formatDisplayCurrency, formatIdpProviderLabel, pluralize } from '../utils/format';

const FORM_ID = 'setup-form';

/** Returns a plain-English reason when required sign-in provider details are missing. */
export function getIncompleteSignInReason(
  form: Pick<SignInForm, 'activeProvider' | 'entraTenantId' | 'entraClientId'>,
): string | null {
  if (form.activeProvider === 'entra_id') {
    const missingTenant = !form.entraTenantId.trim();
    const missingClient = !form.entraClientId.trim();
    if (missingTenant && missingClient) {
      return 'Enter the Microsoft Entra ID tenant ID and application client ID before continuing.';
    }
    if (missingTenant) {
      return 'Enter the Microsoft Entra ID tenant ID before continuing.';
    }
    if (missingClient) {
      return 'Enter the Microsoft Entra ID application client ID before continuing.';
    }
  }
  return null;
}

/** True only when sign-in step 1 was saved and all required fields for the chosen provider are filled. */
export function isSignInStepComplete(
  savedDone: boolean,
  form: Pick<SignInForm, 'activeProvider' | 'entraTenantId' | 'entraClientId'>,
): boolean {
  return savedDone && getIncompleteSignInReason(form) === null;
}

const originOf = (address: string | null | undefined): string => {
  try {
    return new URL(address ?? '').origin;
  } catch {
    return window.location.origin;
  }
};

interface OnboardingWizardPageProps {
  adminEmail?: string | null;
  onSkip: () => void;
  onCompleted: () => Promise<void> | void;
}

export function OnboardingWizardPage({ adminEmail, onSkip, onCompleted }: OnboardingWizardPageProps) {
  const { pushToast } = useToast();
  const { reloadTree, refresh: refreshSession, localAuthEnabled: sessionLocalAuthEnabled } = useSession();

  const [status, setStatus] = useState<OnboardingStatusResponse | null>(null);
  const [loadProblem, setLoadProblem] = useState<string | null>(null);
  const [step, setStep] = useState<WizardStep>(1);
  const [stepsDone, setStepsDone] = useState<Record<string, boolean>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  const authMode = status?.capabilities?.authMode;
  const iapProtected = Boolean(status?.capabilities?.iapProtected || authMode === 'gcp_identity');
  const localAuthEnabled =
    typeof status?.capabilities?.localAuthEnabled === 'boolean'
      ? status.capabilities.localAuthEnabled
      : sessionLocalAuthEnabled;
  const teams = status?.hierarchySummary?.teams ?? [];
  // The first two hooks need each other: a sign-in test finds groups, and roles depend on the provider.
  const showGroups = useRef<(groups: Parameters<ReturnType<typeof useRolesStep>['showGroups']>[0]) => void>(() => {});
  const signIn = useSignInStep({
    authMode,
    localAuthEnabled,
    iapProtected,
    setProblem,
    onGroupsFound: (groups) => showGroups.current(groups),
  });
  const { form } = signIn;
  const local = isStandaloneProvider(form.activeProvider);
  const signInIncompleteReason = getIncompleteSignInReason(form);
  const roles = useRolesStep({ activeProvider: form.activeProvider, teams, setProblem });
  showGroups.current = roles.showGroups;
  const budgets = useBudgetStep({ setProblem });
  const canRetirePassword = !iapProtected && authMode !== 'gcp_identity';
  const people = usePeopleStep({
    open: step === 4 && status !== null,
    signIn: form,
    canRetirePassword,
    defaultTeamId: roles.defaultTeamId,
    setProblem,
    onPeopleChanged: async (state: OnboardingState, summary?: OnboardingHierarchySummary) => {
      setStepsDone(state.stepsCompleted);
      const next = summary ?? (await getOnboardingStatus().catch(() => null))?.hierarchySummary;
      if (next) setStatus((prev) => prev && { ...prev, hierarchySummary: next, onboardingState: state });
    },
  });

  /** Fills all four steps from what is saved, and opens the step that comes next. */
  const load = useCallback(async () => {
    setLoadProblem(null);
    setStatus(null);
    try {
      const [res, tree] = await Promise.all([getOnboardingStatus(), getHierarchy({ includeUsers: false }).catch(() => null)]);
      signIn.load(res);
      budgets.load(res, tree);
      roles.load(res);
      people.load(res);
      setStepsDone(res.onboardingState?.stepsCompleted ?? {});
      setStep(Math.min(4, Math.max(1, res.onboardingState?.currentStep || 1)) as WizardStep);
      setStatus(res);
    } catch (err) {
      setLoadProblem(err instanceof Error ? err.message : 'Unable to reach the server.');
    }
    // The steps only set their own state here, so this never has to run again when they change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    document.title = formatPageTitle(`Setup (${step} of 4): ${STEPS[step - 1].label}`);
  }, [step]);

  function goTo(next: WizardStep) {
    setProblem(null);
    setStep(next);
    window.scrollTo(0, 0);
    heading.current?.focus({ preventScroll: true });
  }

  function citizenPreset() {
    signIn.applyCitizenPreset();
    people.setLaptopSignIn('zero_exposure');
    pushToast({
      variant: 'success',
      title: 'ThaID preset applied',
      description: 'National digital ID settings applied for extension-only sign-in.',
    });
  }

  async function saveSignIn() {
    if (signInIncompleteReason) {
      setProblem(signInIncompleteReason);
      return;
    }
    const done = await signIn.save(roles.mode);
    if (!done) return;
    setStepsDone(done);
    pushToast({
      variant: 'success',
      title: 'Sign-in saved',
      description: local ? 'Platform sign-in' : formatIdpProviderLabel(form.activeProvider),
    });
    goTo(2);
  }

  async function saveBudgets() {
    const res = await budgets.save();
    if (!res) return;
    setStepsDone(res.stepsCompleted);
    pushToast({ variant: 'success', title: 'Budgets and teams saved', description: `${pluralize(res.caps, 'budget limit')} saved.` });
    const fresh = await getOnboardingStatus().catch(() => null);
    if (fresh) {
      setStatus(fresh);
      if (fresh.hierarchySummary) budgets.loadStructure(fresh.hierarchySummary);
    }
    // The console behind setup shows these names and caps too.
    void reloadTree();
    goTo(3);
  }

  async function saveRoles() {
    const done = await roles.save();
    if (!done) return;
    setStepsDone(done);
    pushToast({ variant: 'success', title: 'Roles saved' });
    goTo(4);
  }

  async function finish() {
    if (!(await people.finish())) return;
    pushToast({ variant: 'success', title: 'Setup complete', description: 'You can adjust these settings anytime from the console.' });
    await Promise.all([reloadTree(), refreshSession()]);
    await onCompleted();
  }

  const finishedBefore = Boolean(status?.completed);
  const summary = status?.hierarchySummary;
  const activePeople = summary?.activeUserCount ?? 0;
  const step1Saved = finishedBefore || Boolean(stepsDone['1']);
  const step1Done = isSignInStepComplete(step1Saved, form);
  const savedSignInIncompleteReason = status?.idpConfig
    ? getIncompleteSignInReason({
        activeProvider: status.idpConfig.activeProvider,
        entraTenantId: status.idpConfig.entraTenantId ?? '',
        entraClientId: status.idpConfig.entraClientId ?? '',
      })
    : null;
  const steps = {
    done: {
      1: step1Done,
      2: finishedBefore || Boolean(stepsDone['2']),
      3: finishedBefore || Boolean(stepsDone['3']),
      4: finishedBefore || Boolean(stepsDone['4']),
    } satisfies Record<WizardStep, boolean>,
    summary: {
      1: local
        ? 'Platform sign-in'
        : signInIncompleteReason
          ? 'Not connected yet'
          : formatIdpProviderLabel(form.activeProvider),
      2: `${formatDisplayCurrency(Number(budgets.form.orgCap) || 0, { decimals: 0 })}/mo, ${pluralize(budgets.teams.length, 'team')}`,
      3: !local && roles.mode === 'idp_group_mapped' ? `${pluralize(roles.rules.length, 'group rule')}` : 'Managed in console',
      4: `${pluralize(activePeople, 'user')}`,
    } satisfies Record<WizardStep, string>,
  };

  const ops = status?.opsSettings;
  const origin = originOf(ops?.controlPlaneHost);
  const portal = `${origin}/connect`;
  const now = STEPS[step - 1];
  const saving = [signIn.saving, budgets.saving, roles.saving, people.finishing][step - 1];

  return (
    <div data-testid="onboarding-wizard-page" className="min-h-screen bg-canvas text-ink">
      <header className="sticky top-0 z-20 border-b border-line bg-card">
        <div className="mx-auto flex h-[58px] max-w-[1160px] items-center justify-between gap-3 px-4 sm:px-7">
          <BrandMark />
          <div className="flex shrink-0 items-center gap-2.5">
            {adminEmail ? <span className="hidden max-w-64 truncate text-small text-mid md:block">{adminEmail}</span> : null}
            <ThemeSegmentedToggle size="sm" />
            <button
              type="button"
              id="btn-onboarding-skip"
              data-testid="btn-onboarding-skip"
              onClick={onSkip}
              className="ledger-btn-secondary"
            >
              Finish later
            </button>
          </div>
        </div>
      </header>

      <div className="mx-auto grid max-w-[1160px] grid-cols-1 items-start gap-[18px] px-4 pt-[18px] sm:px-7 lg:grid-cols-[264px_minmax(0,1fr)] lg:gap-7 lg:pt-[22px]">
        <SetupProgress current={step} done={steps.done} summary={steps.summary} onSelect={goTo} />

        <main className="flex min-w-0 flex-col gap-[18px]">
          <div className="flex items-center gap-3.5">
            <IconTile icon={now.icon} size="lg" />
            <div className="min-w-0">
              <h1
                ref={heading}
                tabIndex={-1}
                className="text-title font-semibold tracking-[-0.025em] text-balance text-secondary-ink outline-none"
              >
                {now.title}
              </h1>
              <p className="text-body text-mid">
                Step {step} of 4<span className="lg:hidden">. {now.about}</span>
              </p>
            </div>
          </div>

          {loadProblem ? (
            <LoadError what="Setup" detail={loadProblem} onRetry={() => void load()} />
          ) : !status ? (
            <div className="space-y-[18px]" aria-busy="true">
              <Skeleton className="h-[156px] rounded-2xl" />
              <Skeleton className="h-[244px] rounded-2xl" />
              <Skeleton className="h-[260px] rounded-2xl" />
            </div>
          ) : step === 1 ? (
            <>
              {step1Saved && savedSignInIncompleteReason && signInIncompleteReason ? (
                <Callout tone="warn" testId="onboarding-signin-incomplete-notice" title="Not connected yet">
                  <p>{signInIncompleteReason}</p>
                </Callout>
              ) : null}
              <SetupStepIdp
                formId={FORM_ID}
                authMode={authMode}
                localAuthEnabled={localAuthEnabled}
                iapProtected={iapProtected}
                signIn={signIn}
                onCitizenPreset={citizenPreset}
                serviceAccountEmail={
                  signIn.testResult?.controlPlaneServiceAccountEmail ?? status.capabilities?.controlPlaneServiceAccountEmail ?? null
                }
                redirectUri={`${origin}/api/v1/auth/oidc/callback`}
                origin={origin}
                allowedDomains={status.capabilities?.selfServeAllowedDomains ?? []}
                onSave={() => void saveSignIn()}
              />
            </>
          ) : step === 2 ? (
            <SetupStepBilling formId={FORM_ID} budgets={budgets} adminEmail={adminEmail} onSave={() => void saveBudgets()} />
          ) : step === 3 ? (
            <SetupStepRoles
              formId={FORM_ID}
              roles={roles}
              teams={teams}
              local={local}
              selfRegistration={form.allowLocalSelfRegistration}
              setupRanBefore={finishedBefore}
              onSave={() => void saveRoles()}
            />
          ) : (
            <SetupStepActivate
              people={people}
              provider={form.activeProvider}
              citizen={form.deploymentProfile === 'government_citizen'}
              ruleCount={roles.mode === 'idp_group_mapped' ? roles.rules.length : null}
              summary={summary}
              canRetirePassword={canRetirePassword}
              verifiedAt={status.idpConfig?.lastVerifiedAdminSsoAt ?? null}
              verifiedEmail={status.idpConfig?.lastVerifiedAdminSsoEmail ?? null}
              addresses={{
                gateway: ops?.gatewayPublicHost || 'https://<gateway-address>',
                broker: status.capabilities?.brokerPublicUrl || `${origin}/api/v1/broker`,
                portal,
                home: `${origin}/`,
              }}
            />
          )}

          {status ? (
            <footer data-toast-clear-bottom="" className="sticky bottom-0 z-10 -mx-4 space-y-3 border-t border-line bg-canvas/95 px-4 py-3.5 backdrop-blur sm:mx-0 sm:px-0">
              {problem ? (
                <Callout key={problem} tone="bad" alert testId="onboarding-step-error">
                  {problem}
                </Callout>
              ) : null}
              <div className="flex items-center justify-between gap-3">
                {step > 1 ? (
                  <button type="button" onClick={() => goTo((step - 1) as WizardStep)} className="ledger-btn-secondary min-h-10">
                    <ArrowLeft className="size-4" strokeWidth={1.75} aria-hidden="true" />
                    Back
                  </button>
                ) : (
                  <span />
                )}
                {step < 4 ? (
                  <button
                    type="submit"
                    form={FORM_ID}
                    id={`btn-onboarding-save-step${step}`}
                    data-testid={`btn-onboarding-save-step${step}`}
                    disabled={saving}
                    aria-busy={saving}
                    className="ledger-btn-primary min-h-10 px-5"
                  >
                    {saving ? 'Saving…' : 'Save and continue'}
                    {saving ? null : <ArrowRight className="size-4" strokeWidth={1.75} aria-hidden="true" />}
                  </button>
                ) : (
                  <button
                    type="button"
                    id="btn-onboarding-complete"
                    data-testid="btn-onboarding-complete"
                    disabled={saving}
                    aria-busy={saving}
                    onClick={() => void finish()}
                    className="ledger-btn-primary min-h-10 px-5"
                  >
                    {saving ? null : <Check className="size-4" strokeWidth={2} aria-hidden="true" />}
                    {saving ? 'Finishing…' : 'Finish setup'}
                  </button>
                )}
              </div>
            </footer>
          ) : null}
        </main>
      </div>
    </div>
  );
}
