import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isModelSelectableForRouting,
  pickCheapestEconomyModel,
  type ModelBillingReconciliation,
  type ModelEgressBoundary,
  type ModelGardenDedicatedEndpoint,
  type ModelGardenPreset,
  type ModelProvider,
} from '@agy/shared';
import { createModel } from '../../../api/client';
import { useSession } from '../../../session';
import { useToast } from '../../ToastProvider';
import {
  DEFAULT_API_VERSION,
  EXTERNAL_PROVIDERS,
  VERTEX_MAAS_PROVIDERS,
  defaultPricesForTier,
  defaultWireProtocolFor,
  emptyForm,
} from './constants';
import {
  connectionProblem,
  deploymentBackendFor,
  isCredentialSelectable,
  isInCatalog,
  normalizeDedicatedEndpointDns,
  parseExtraHeaders,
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
  initialPreset = null,
  existingModels = NO_MODELS,
  teams: teamsProp,
  onCreated,
}: ModelOnboardingWizardProps) {
  const { pushToast } = useToast();
  const { capabilities } = useSession();
  const modelGardenMaasOnly = capabilities.modelGardenMaasOnly !== false;
  const wasOpen = useRef(false);

  const [step, setStep] = useState<WizardStep>(modelGardenMaasOnly ? 2 : 1);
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
  const { reset: resetCheck, setDraftChosen } = check;

  const external = form.sourceChoice === 'external_provider_key';
  const egressBoundary: ModelEgressBoundary = external ? 'external_egress' : 'in_perimeter_gcp';
  const billing: ModelBillingReconciliation = external ? 'gateway_estimated_only' : 'gcp_billing_export';
  const credential = useMemo(
    () => credentials.find((c) => c.credentialId === form.credentialId) ?? null,
    [credentials, form.credentialId],
  );
  const duplicate = useMemo(() => isInCatalog(form.modelId, existingModels), [existingModels, form.modelId]);
  const urlPolicy = useMemo(
    () => ({
      allowPrivateVpcEndpoints: Boolean(
        readiness?.allowPrivateVpcEndpoints ?? capabilities.allowPrivateVpcEndpoints,
      ),
      allowedPrivateEndpointHosts: capabilities.allowedPrivateEndpointHosts,
    }),
    [readiness?.allowPrivateVpcEndpoints, capabilities.allowPrivateVpcEndpoints, capabilities.allowedPrivateEndpointHosts],
  );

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

    const routableModels = existingModels.filter((m) => isModelSelectableForRouting(m));
    const cheaper =
      pickCheapestEconomyModel(routableModels) ??
      routableModels.find((m) => m.tier === 'flash' || m.tier === 'flash_lite') ??
      routableModels[0];
    const firstTeam = teamsProp?.[0];

    const startStep: WizardStep = modelGardenMaasOnly || initialPreset ? 2 : 1;
    setStep(startStep);
    setStepError(null);
    if (initialPreset) {
      const taken = isInCatalog(initialPreset.modelId, existingModels);
      setForm({
        ...emptyForm(),
        sourceChoice: 'vertex_model_garden_maas',
        provider: initialPreset.provider,
        publisherId: initialPreset.publisher ?? '',
        tier: initialPreset.tier,
        modelId: taken
          ? suggestUniqueAlias(initialPreset.modelId, existingModels)
          : initialPreset.modelId,
        displayName: taken ? `${initialPreset.displayName} (Pilot)` : initialPreset.displayName,
        upstreamModelId: initialPreset.upstreamModelId,
        vertexLocation:
          initialPreset.defaultLocation || initialPreset.supportedLocations?.[0] || 'global',
        wireProtocol: initialPreset.wireProtocol,
        inputUsd: String(initialPreset.inputUsdPer1m),
        outputUsd: String(initialPreset.outputUsdPer1m),
        cachedUsd: String(initialPreset.cachedInputUsdPer1m),
        thinkingUsd: String(initialPreset.thinkingOutputUsdPer1m),
        longThreshold: String(initialPreset.longContextThreshold),
        longMultiplier: String(initialPreset.longContextMultiplier),
        downgradeTarget: cheaper?.modelId ?? '',
        pilotTeamIds: firstTeam ? [firstTeam.teamId] : [],
      });
      setPickedTwice(taken ? initialPreset.modelId : null);
    } else {
      setForm({
        ...emptyForm(),
        downgradeTarget: cheaper?.modelId ?? '',
        pilotTeamIds: firstTeam ? [firstTeam.teamId] : [],
      });
      setPickedTwice(null);
    }
    setPublishError(null);
    setTeams(teamsProp ?? []);
    resetNewKey();
    resetCheck();

    void loadReadiness();
    if (!modelGardenMaasOnly) {
      void loadCredentials();
    }
    void discover('', 'global');
  }, [
    open,
    initialPreset,
    modelGardenMaasOnly,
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

  const keyFor = useCallback(
    (provider: ModelProvider) =>
      credentials.find((c) => isCredentialSelectable(c, provider, keysAllowed)) ?? null,
    [credentials, keysAllowed],
  );

  const regionalDefault =
    readiness?.defaultGcpRegion && readiness.defaultGcpRegion !== 'global'
      ? readiness.defaultGcpRegion
      : 'us-central1';

  function chooseSource(next: SourceChoice) {
    setStepError(null);
    setPickedTwice(null);
    resetNewKey();
    if (next === 'vertex_dedicated_endpoint') {
      const targetRegion =
        form.vertexLocation && form.vertexLocation !== 'global' ? form.vertexLocation : regionalDefault;
      setForm({
        sourceChoice: next,
        provider: 'meta',
        wireProtocol: 'openai',
        vertexLocation: targetRegion,
        apiBase: '',
        apiVersion: '',
        awsRegion: '',
        extraHeaders: [],
        authHeaderName: '',
        authHeaderPrefix: '',
        allowKeylessAuth: false,
        credentialId: '',
        oneTimeKey: '',
      });
      void discover(form.vertexProject || readiness?.defaultGcpProjectId || '', targetRegion);
      return;
    }
    const vertex = next === 'vertex_model_garden_maas';
    const offered = vertex ? VERTEX_MAAS_PROVIDERS : EXTERNAL_PROVIDERS;
    const provider = offered.includes(form.provider) ? form.provider : vertex ? 'google' : 'anthropic';
    const nextCred = vertex ? null : keyFor(provider);
    setForm((now) => ({
      sourceChoice: next,
      provider,
      wireProtocol: defaultWireProtocolFor(next, provider),
      vertexLocation: vertex ? now.vertexLocation || 'global' : now.vertexLocation,
      apiBase: vertex ? '' : (nextCred?.apiBase ?? ''),
      apiVersion: !vertex && provider === 'azure_openai' ? (nextCred?.apiVersion ?? DEFAULT_API_VERSION) : '',
      awsRegion: !vertex && provider === 'aws_bedrock' ? 'us-east-1' : '',
      extraHeaders: [],
      authHeaderName: '',
      authHeaderPrefix: '',
      allowKeylessAuth: false,
      credentialId: nextCred?.credentialId ?? '',
      oneTimeKey: '',
    }));
  }

  function choosePreset(preset: ModelGardenPreset) {
    const taken = isInCatalog(preset.modelId, existingModels);
    setForm({
      provider: preset.provider,
      publisherId: preset.publisher ?? '',
      tier: preset.tier,
      modelId: taken ? suggestUniqueAlias(preset.modelId, existingModels) : preset.modelId,
      displayName: taken ? `${preset.displayName} (Pilot)` : preset.displayName,
      upstreamModelId: preset.upstreamModelId,
      vertexLocation: preset.defaultLocation || preset.supportedLocations?.[0] || 'global',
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
    const dedicatedDns = normalizeDedicatedEndpointDns(ep.dedicatedEndpointDns);
    const firstDeployed = ep.deployedModels?.[0];
    setForm((now) => ({
      vertexEndpointId: ep.endpointId,
      vertexLocation: ep.location && ep.location !== 'global' ? ep.location : regionalDefault,
      apiBase: dedicatedDns,
      upstreamModelId: firstDeployed?.model || firstDeployed?.displayName || now.upstreamModelId,
      displayName: now.displayName.trim() ? now.displayName : ep.displayName,
      modelId: now.modelId.trim()
        ? now.modelId
        : slugifyModelAlias(ep.displayName || `vertex-ep-${ep.endpointId}`),
    }));
    setStepError(null);
  }

  function chooseExternalProvider(provider: ModelProvider) {
    resetNewKey();
    const nextCred = keyFor(provider);
    setForm((now) => ({
      provider,
      wireProtocol: defaultWireProtocolFor('external_provider_key', provider),
      ...defaultPricesForTier(now.tier),
      credentialId: nextCred?.credentialId ?? '',
      apiBase: nextCred?.apiBase ?? '',
      apiVersion: provider === 'azure_openai' ? (nextCred?.apiVersion ?? DEFAULT_API_VERSION) : '',
      awsRegion: provider === 'aws_bedrock' ? 'us-east-1' : '',
      allowKeylessAuth: false,
      oneTimeKey: '',
    }));
    setStepError(null);
  }

  function chooseCredential(credentialId: string) {
    const chosen = credentials.find((c) => c.credentialId === credentialId) ?? null;
    setForm((now) => ({
      credentialId,
      oneTimeKey: '',
      apiBase: chosen?.apiBase ?? '',
      apiVersion:
        now.provider === 'azure_openai'
          ? (chosen?.apiVersion ?? DEFAULT_API_VERSION)
          : '',
    }));
  }

  function setModelId(modelId: string) {
    setForm({ modelId });
    setPickedTwice(null);
  }

  /** Shows what is wrong with a step, if anything, and tells whether it is fine. */
  function stepIsFine(which: 2 | 3): boolean {
    const problem =
      which === 2 ? connectionProblem(form, existingModels, credential, urlPolicy) : priceProblem(form);
    setStepError(problem);
    return problem === null;
  }

  function goNext() {
    if (step === 1) {
      setStepError(null);
      setDraftChosen(false);
      setStep(2);
    } else if (step === 2) {
      if (stepIsFine(2)) {
        setDraftChosen(false);
        setStep(3);
      }
    } else if (step === 3) {
      if (stepIsFine(3)) {
        setDraftChosen(false);
        setStep(4);
      }
    } else if (step === 4) {
      setStepError(null);
      setDraftChosen(false);
      if (form.lifecycleStatus === 'draft') setForm({ lifecycleStatus: 'pilot' });
      setStep(5);
    }
  }

  const minStep: WizardStep = modelGardenMaasOnly ? 2 : 1;

  function goBack() {
    setStepError(null);
    setDraftChosen(false);
    setStep((now) => Math.max(minStep, now - 1) as WizardStep);
  }

  const canJumpTo = (to: WizardStep) =>
    to >= minStep &&
    (to < step || (to === 2 && step === 1) || (to === 5 && (check.passed || check.draftChosen)));

  function jumpTo(to: WizardStep) {
    if (to === step || !canJumpTo(to)) return;
    setStepError(null);
    if (to < 5) setDraftChosen(false);
    setStep(to);
  }

  function saveAsDraft() {
    setDraftChosen(true);
    setForm({ lifecycleStatus: 'draft' });
    setStepError(null);
    setStep(5);
  }

  const isDraft = form.lifecycleStatus === 'draft';
  const pilotNeedsTeam = form.lifecycleStatus === 'pilot' && form.pilotTeamIds.length === 0;
  const needsComplianceAck = external && !isDraft;
  const canPublish =
    !publishing &&
    !(needsComplianceAck && !form.complianceAcknowledged) &&
    (isDraft || (check.passed && !pilotNeedsTeam));

  async function publish() {
    setPublishError(null);
    if (!stepIsFine(2) || !stepIsFine(3)) {
      setPublishError('Something in an earlier step needs fixing first.');
      return;
    }
    if (!isDraft && !check.token) {
      setPublishError(
        check.expired
          ? 'Your connection check expired. Run the checks in step 4 again before turning the model on.'
          : 'Run the checks in step 4 again before you turn the model on.',
      );
      return;
    }
    if (needsComplianceAck && !form.complianceAcknowledged) {
      setPublishError('Confirm that requests to this model leave Google Cloud.');
      return;
    }
    if (!isDraft && pilotNeedsTeam) {
      setPublishError('Choose at least one team for the pilot, or select Everyone.');
      return;
    }

    const dedicated = form.sourceChoice === 'vertex_dedicated_endpoint';
    const keyless = external && form.provider === 'custom_openai' && form.allowKeylessAuth;
    const { headers: parsedHeaders } = parseExtraHeaders(form.extraHeaders);

    setPublishing(true);
    try {
      const created = await createModel({
        modelId: form.modelId.trim().toLowerCase(),
        displayName: form.displayName.trim(),
        provider: form.provider,
        publisherId: form.publisherId.trim() || null,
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
        vertexEndpointId: dedicated ? form.vertexEndpointId.trim() || null : null,
        apiBase: external
          ? form.apiBase.trim() || null
          : dedicated
            ? normalizeDedicatedEndpointDns(form.apiBase) || null
            : null,
        apiVersion: external && form.provider === 'azure_openai' ? form.apiVersion.trim() || null : null,
        awsRegion: external && form.provider === 'aws_bedrock' ? form.awsRegion.trim() || null : null,
        extraHeaders: external ? parsedHeaders : null,
        authHeaderName: external ? form.authHeaderName.trim() || null : null,
        authHeaderPrefix: external && form.authHeaderPrefix !== '' ? form.authHeaderPrefix : null,
        allowKeylessAuth: keyless,
        credentialId: external && !keyless ? form.credentialId.trim() || null : null,
        credentialName: external && !keyless ? (credential?.name ?? null) : null,
        lifecycleStatus: form.lifecycleStatus,
        egressBoundary,
        billingReconciliation: billing,
        pilotTeamIds: form.lifecycleStatus === 'pilot' ? form.pilotTeamIds : [],
        verificationToken: check.token ?? undefined,
        enforcePreFlightCheck: !isDraft,
        complianceAcknowledged: needsComplianceAck ? form.complianceAcknowledged : undefined,
        ...(external && !keyless && keysAllowed && form.oneTimeKey.trim()
          ? { inlineApiKey: form.oneTimeKey.trim() }
          : {}),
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
    minStep,
    modelGardenMaasOnly,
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
    urlPolicy,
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
    pilotNeedsTeam,
    canPublish,
    publish,
    publishing,
    publishError,
  };
}

export type ModelWizard = ReturnType<typeof useModelWizard>;
