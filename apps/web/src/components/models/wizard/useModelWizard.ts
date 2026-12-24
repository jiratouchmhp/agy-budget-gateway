import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ModelBillingReconciliation,
  ModelEgressBoundary,
  ModelGardenDedicatedEndpoint,
  ModelGardenPreset,
  ModelProvider,
} from '@agy/shared';
import { createModel } from '../../../api/client';
import { useSession } from '../../../session';
import { useToast } from '../../ToastProvider';
import {
  EXTERNAL_PROVIDERS,
  VERTEX_MAAS_PROVIDERS,
  defaultPricesForTier,
  defaultWireProtocolFor,
  emptyForm,
} from './constants';
import {
  connectionProblem,
  deploymentBackendFor,
  isInCatalog,
  priceProblem,
  slugifyModelAlias,
  suggestUniqueAlias,
} from './logic';
import type {
  ModelOnboardingWizardProps,
  ModelWizardTeamOption,
  SetForm,
  SourceChoice,
  WizardForm,
  WizardStep,
} from './types';
import { useModelCheck } from './useModelCheck';
import { useNewKey } from './useNewKey';
import { useWizardSources } from './useWizardSources';

const NO_MODELS: NonNullable<ModelOnboardingWizardProps['existingModels']> = [];

/** Everything the wizard knows and does. The steps only draw it. */
export function useModelWizard({
  open,
  onClose,
  existingModels = NO_MODELS,
  teams: teamsProp,
  onCreated,
}: ModelOnboardingWizardProps) {
  const { pushToast } = useToast();
  const { capabilities } = useSession();
  const wasOpen = useRef(false);

  const [step, setStep] = useState<WizardStep>(1);
  const [stepError, setStepError] = useState<string | null>(null);
  const [form, setFormState] = useState<WizardForm>(emptyForm);
  const setForm = useCallback<SetForm>((patch) => {
    setFormState((now) => ({ ...now, ...(typeof patch === 'function' ? patch(now) : patch) }));
  }, []);
  /** The model of the list that was picked although the catalog already has it. */
  const [pickedTwice, setPickedTwice] = useState<string | null>(null);
  const [teams, setTeams] = useState<ModelWizardTeamOption[]>(teamsProp ?? []);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);

  const sources = useWizardSources(setForm);
  const newKey = useNewKey(form, setForm, sources);
  const check = useModelCheck({ open, step, form, keysAllowed: sources.keysAllowed });

  const { readiness, credentials, keysAllowed, loadReadiness, loadCredentials, discover } = sources;
  const { reset: resetNewKey, forgetKey } = newKey;
  const { reset: resetCheck } = check;

  const external = form.sourceChoice === 'external_provider_key';
  const egressBoundary: ModelEgressBoundary = external ? 'external_egress' : 'in_perimeter_gcp';
  const billing: ModelBillingReconciliation = external ? 'gateway_estimated_only' : 'gcp_billing_export';
  const credential = useMemo(
    () => credentials.find((c) => c.credentialId === form.credentialId) ?? null,
    [credentials, form.credentialId],
  );
  const duplicate = useMemo(() => isInCatalog(form.modelId, existingModels), [existingModels, form.modelId]);

  useEffect(() => {
    if (teamsProp !== undefined) setTeams(teamsProp);
  }, [teamsProp]);

  // An error goes away as soon as someone starts to fix it.
  useEffect(() => setStepError(null), [form]);

  // Start fresh each time the wizard opens, and take keys out of memory when it closes.
  useEffect(() => {
    if (!open) {
      if (wasOpen.current) {
        setForm({ oneTimeKey: '' });
        forgetKey();
      }
      wasOpen.current = false;
      return;
    }
    if (wasOpen.current) return;
    wasOpen.current = true;

    const cheaper =
      existingModels.find((m) => m.modelId === 'gemini-4-hydrogen' && m.enabled) ??
      existingModels.find((m) => m.enabled && (m.tier === 'flash' || m.tier === 'flash_lite'));
    const firstTeam = teamsProp?.[0];

    setStep(1);
    setStepError(null);
    setForm({
      ...emptyForm(),
      downgradeTarget: cheaper?.modelId ?? '',
      pilotTeamIds: firstTeam ? [firstTeam.teamId] : [],
    });
    setPickedTwice(null);
    setPublishError(null);
    setTeams(teamsProp ?? []);
    resetNewKey();
    resetCheck();

    void loadReadiness();
    void loadCredentials();
    void discover('', 'global');
  }, [
    open,
    existingModels,
    teamsProp,
    setForm,
    forgetKey,
    resetNewKey,
    resetCheck,
    loadReadiness,
    loadCredentials,
    discover,
  ]);

  const keyFor = (provider: ModelProvider) =>
    credentials.find((c) => c.provider === provider && c.status !== 'disabled')?.credentialId ?? '';

  function chooseSource(next: SourceChoice) {
    setStepError(null);
    setPickedTwice(null);
    if (next === 'vertex_dedicated_endpoint') {
      setForm({
        sourceChoice: next,
        provider: 'meta',
        wireProtocol: 'openai',
        vertexLocation: readiness?.defaultGcpRegion || 'us-central1',
        credentialId: '',
        oneTimeKey: '',
      });
      return;
    }
    const vertex = next === 'vertex_model_garden_maas';
    const offered = vertex ? VERTEX_MAAS_PROVIDERS : EXTERNAL_PROVIDERS;
    const provider = offered.includes(form.provider) ? form.provider : vertex ? 'google' : 'anthropic';
    setForm((now) => ({
      sourceChoice: next,
      provider,
      wireProtocol: defaultWireProtocolFor(next, provider),
      vertexLocation: vertex ? now.vertexLocation || 'global' : now.vertexLocation,
      credentialId: vertex ? '' : keyFor(provider),
      oneTimeKey: '',
    }));
  }

  function choosePreset(preset: ModelGardenPreset) {
    const taken = isInCatalog(preset.modelId, existingModels);
    setForm({
      provider: preset.provider,
      tier: preset.tier,
      modelId: taken ? suggestUniqueAlias(preset.modelId, existingModels) : preset.modelId,
      displayName: taken ? `${preset.displayName} (Pilot)` : preset.displayName,
      upstreamModelId: preset.upstreamModelId,
      vertexLocation: preset.defaultLocation || 'global',
      wireProtocol: preset.wireProtocol,
      inputUsd: String(preset.inputUsdPer1m),
      outputUsd: String(preset.outputUsdPer1m),
      cachedUsd: String(preset.cachedInputUsdPer1m),
      thinkingUsd: String(preset.thinkingOutputUsdPer1m),
      longThreshold: String(preset.longContextThreshold),
      longMultiplier: String(preset.longContextMultiplier),
    });
    setPickedTwice(taken ? preset.modelId : null);
    setStepError(null);
  }

  function chooseEndpoint(ep: ModelGardenDedicatedEndpoint) {
    setForm((now) => ({
      vertexEndpointId: ep.endpointId,
      vertexLocation: ep.location || readiness?.defaultGcpRegion || 'us-central1',
      displayName: now.displayName.trim() ? now.displayName : ep.displayName,
      modelId: now.modelId.trim()
        ? now.modelId
        : slugifyModelAlias(ep.displayName || `vertex-ep-${ep.endpointId}`),
    }));
    setStepError(null);
  }

  function chooseExternalProvider(provider: ModelProvider) {
    setForm((now) => ({
      provider,
      wireProtocol: defaultWireProtocolFor('external_provider_key', provider),
      ...defaultPricesForTier(now.tier),
      credentialId: keyFor(provider),
      oneTimeKey: '',
    }));
    setStepError(null);
  }

  function chooseCredential(credentialId: string) {
    const chosen = credentials.find((c) => c.credentialId === credentialId);
    setForm((now) => ({
      credentialId,
      oneTimeKey: '',
      apiBase: now.apiBase.trim() ? now.apiBase : (chosen?.apiBase ?? now.apiBase),
    }));
  }

  function setModelId(modelId: string) {
    setForm({ modelId });
    setPickedTwice(null);
  }

  /** Shows what is wrong with a step, if anything, and tells whether it is fine. */
  function stepIsFine(which: 2 | 3): boolean {
    const problem = which === 2 ? connectionProblem(form, existingModels, credential) : priceProblem(form);
    setStepError(problem);
    return problem === null;
  }

  function goNext() {
    if (step === 1) {
      setStepError(null);
      setStep(2);
    } else if (step === 2) {
      if (stepIsFine(2)) setStep(3);
    } else if (step === 3) {
      if (stepIsFine(3)) setStep(4);
    } else if (step === 4) {
      setStepError(null);
      check.setDraftChosen(false);
      if (form.lifecycleStatus === 'draft') setForm({ lifecycleStatus: 'pilot' });
      setStep(5);
    }
  }

  function goBack() {
    setStepError(null);
    setStep((now) => Math.max(1, now - 1) as WizardStep);
  }

  const canJumpTo = (to: WizardStep) =>
    to < step || (to === 2 && step === 1) || (to === 5 && (check.passed || check.draftChosen));

  function jumpTo(to: WizardStep) {
    if (to === step || !canJumpTo(to)) return;
    setStepError(null);
    setStep(to);
  }

  function saveAsDraft() {
    check.setDraftChosen(true);
    setForm({ lifecycleStatus: 'draft' });
    setStepError(null);
    setStep(5);
  }

  const isDraft = form.lifecycleStatus === 'draft';
  const pilotNeedsTeam = form.lifecycleStatus === 'pilot' && teams.length > 0 && form.pilotTeamIds.length === 0;
  const canPublish =
    !publishing && !(external && !form.complianceAcknowledged) && (isDraft || (check.passed && !pilotNeedsTeam));

  async function publish() {
    setPublishError(null);
    if (!stepIsFine(2) || !stepIsFine(3)) {
      setPublishError('Something in an earlier step needs fixing first.');
      return;
    }
    if (!isDraft && !check.token) {
      setPublishError('Run the checks in step 4 again before you turn the model on.');
      return;
    }
    if (external && !form.complianceAcknowledged) {
      setPublishError('Confirm that requests to this model leave Google Cloud.');
      return;
    }
    if (pilotNeedsTeam) {
      setPublishError('Choose at least one team for the pilot.');
      return;
    }

    setPublishing(true);
    try {
      const created = await createModel({
        modelId: form.modelId.trim(),
        displayName: form.displayName.trim(),
        provider: form.provider,
        tier: form.tier,
        enabled: !isDraft,
        inputUsdPer1m: Number(form.inputUsd),
        outputUsdPer1m: Number(form.outputUsd),
        cachedInputUsdPer1m: Number(form.cachedUsd) || 0,
        thinkingOutputUsdPer1m: Number(form.thinkingUsd) || 0,
        longContextThreshold: Math.round(Number(form.longThreshold) || 1_000_000),
        longContextMultiplier: Math.max(1, Number(form.longMultiplier) || 1),
        downgradeTargetModelId: form.downgradeTarget.trim() || null,
        deploymentBackend: deploymentBackendFor(form.sourceChoice, form.provider),
        wireProtocol: form.wireProtocol,
        upstreamModelId: form.upstreamModelId.trim() || null,
        vertexProject: external ? null : form.vertexProject.trim() || null,
        vertexLocation: external ? null : form.vertexLocation.trim() || null,
        vertexEndpointId:
          form.sourceChoice === 'vertex_dedicated_endpoint' ? form.vertexEndpointId.trim() || null : null,
        apiBase: external ? form.apiBase.trim() || null : null,
        credentialId: external ? form.credentialId.trim() || null : null,
        credentialName: external ? (credential?.name ?? null) : null,
        lifecycleStatus: form.lifecycleStatus,
        egressBoundary,
        billingReconciliation: billing,
        pilotTeamIds: form.lifecycleStatus === 'pilot' ? form.pilotTeamIds : [],
        verificationToken: check.token ?? undefined,
        enforcePreFlightCheck: !isDraft,
        complianceAcknowledged: external ? form.complianceAcknowledged : undefined,
        ...(external && keysAllowed && form.oneTimeKey.trim() ? { inlineApiKey: form.oneTimeKey.trim() } : {}),
      });
      setForm({ oneTimeKey: '' });
      await onCreated(created);
      pushToast({
        variant: 'success',
        title: isDraft ? `Saved "${created.displayName}" as a draft` : `Added "${created.displayName}"`,
        description: isDraft
          ? 'Run the checks before you turn it on.'
          : capabilities.liveGatewayConnected
            ? 'The gateway has it and it is ready to use.'
            : 'Saved to the catalog on this machine.',
      });
      onClose();
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : 'The model could not be added.');
    } finally {
      setPublishing(false);
    }
  }

  return {
    step,
    stepError,
    form,
    setForm,
    existingModels,
    teams,
    sources,
    newKey,
    check,
    external,
    credential,
    duplicate,
    pickedTwice,
    chooseSource,
    choosePreset,
    chooseEndpoint,
    chooseExternalProvider,
    chooseCredential,
    setModelId,
    goNext,
    goBack,
    canJumpTo,
    jumpTo,
    saveAsDraft,
    isDraft,
    canPublish,
    publish,
    publishing,
    publishError,
  };
}

export type ModelWizard = ReturnType<typeof useModelWizard>;
