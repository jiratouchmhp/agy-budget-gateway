import type {
  ModelCatalogEntry,
  ModelGardenPreset,
  ModelLifecycleStatus,
  ModelProvider,
  ModelTier,
  ModelWireProtocol,
} from '@agy/shared';

export interface ModelWizardTeamOption {
  teamId: string;
  name: string;
  buId?: string;
  buName?: string;
  active?: boolean;
}

export interface ModelOnboardingWizardProps {
  open: boolean;
  onClose: () => void;
  /** Optional Model Garden preset to pre-populate when customizing from the MaaS browser. */
  initialPreset?: ModelGardenPreset | null;
  /** Models already in the catalog: for the cheaper model, the price comparison and the duplicate check. */
  existingModels?: ModelCatalogEntry[];
  /** Teams that can be picked for a pilot. */
  teams?: ModelWizardTeamOption[];
  /** Called after a model is added, so the parent can load its catalog again. */
  onCreated: (model: ModelCatalogEntry) => void | Promise<void>;
}

export type WizardStep = 1 | 2 | 3 | 4 | 5;

export type SourceChoice = 'vertex_model_garden_maas' | 'vertex_dedicated_endpoint' | 'external_provider_key';

export type PresetFamilyKey = string;

export interface HeaderRow {
  key: string;
  value: string;
}

/** Everything typed or picked in steps 1 to 3 and 5. Prices stay text while they are being typed. */
export interface WizardForm {
  sourceChoice: SourceChoice;
  provider: ModelProvider;
  publisherId: string;
  tier: ModelTier;
  modelId: string;
  displayName: string;
  upstreamModelId: string;
  vertexProject: string;
  vertexLocation: string;
  vertexEndpointId: string;
  apiBase: string;
  apiVersion: string;
  awsRegion: string;
  extraHeaders: HeaderRow[];
  authHeaderName: string;
  authHeaderPrefix: string;
  allowKeylessAuth: boolean;
  wireProtocol: ModelWireProtocol;
  credentialId: string;
  /** Write-only. Lives in memory while the wizard is open and is never saved. */
  oneTimeKey: string;
  inputUsd: string;
  outputUsd: string;
  cachedUsd: string;
  thinkingUsd: string;
  longThreshold: string;
  longMultiplier: string;
  downgradeTarget: string;
  lifecycleStatus: ModelLifecycleStatus;
  pilotTeamIds: string[];
  complianceAcknowledged: boolean;
}

export type SetForm = (patch: Partial<WizardForm> | ((form: WizardForm) => Partial<WizardForm>)) => void;
