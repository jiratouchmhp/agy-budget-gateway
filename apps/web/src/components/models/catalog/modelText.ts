import type {
  ModelCatalogEntry,
  ModelDeploymentBackend,
  ModelEgressBoundary,
  ModelLifecycleStatus,
  ModelWireProtocol,
} from '@agy/shared';
import { formatModelRate, pluralize } from '../../../utils/format';
import { sanitizePlainText } from '../../finops/finopsFormat';

export const DEFAULT_TEST_PROMPT = 'Reply with OK and your model name in one short sentence.';

export const STATUS_FILTERS = [
  { id: 'all', label: 'All statuses' },
  { id: 'on', label: 'On' },
  { id: 'off', label: 'Off' },
  { id: 'pilot', label: 'Pilot' },
  { id: 'draft', label: 'Draft' },
  { id: 'deprecated', label: 'Deprecated' },
] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number]['id'];

export const lifecycleOf = (m: ModelCatalogEntry): ModelLifecycleStatus => m.lifecycleStatus ?? 'active';
export const backendOf = (m: ModelCatalogEntry): ModelDeploymentBackend => m.deploymentBackend ?? 'vertex_model_garden_maas';

export function egressOf(m: ModelCatalogEntry): ModelEgressBoundary {
  if (m.egressBoundary) return m.egressBoundary;
  const outside = m.deploymentBackend === 'external_provider_key' || m.deploymentBackend === 'openai_compatible_custom';
  return outside ? 'external_egress' : 'in_perimeter_gcp';
}

export function wireProtocolOf(m: ModelCatalogEntry): ModelWireProtocol {
  if (m.wireProtocol) return m.wireProtocol;
  if (m.provider === 'google') return 'genai';
  return m.provider === 'anthropic' ? 'anthropic' : 'openai';
}

const BACKEND_NAMES: Record<ModelDeploymentBackend, string> = {
  vertex_model_garden_maas: 'Vertex AI',
  vertex_dedicated_endpoint: 'Vertex AI dedicated',
  external_provider_key: 'External key',
  openai_compatible_custom: 'Custom endpoint',
};
export const backendName = (m: ModelCatalogEntry): string => BACKEND_NAMES[backendOf(m)];

/** The router has no way to this model yet, although it is on. */
export const needsSync = (m: ModelCatalogEntry): boolean =>
  m.enabled && lifecycleOf(m) !== 'draft' && m.routeSyncStatus === 'drift_missing_in_gateway';

export function matchesStatus(m: ModelCatalogEntry, filter: StatusFilter): boolean {
  const lifecycle = lifecycleOf(m);
  if (filter === 'all') return true;
  if (filter === 'on') return m.enabled && lifecycle === 'active';
  if (filter === 'off') return !m.enabled && lifecycle !== 'draft';
  return lifecycle === filter;
}

/** "$1.50", "$4", "$0.075": as short as it can be without rounding. */
export const shortRate = (usd: number): string => formatModelRate(usd).replace(/\.00$/, '');

export function whoCanUse(m: ModelCatalogEntry, teamNames: ReadonlyMap<string, string>): string {
  const lifecycle = lifecycleOf(m);
  if (lifecycle === 'draft') return 'Nobody yet';
  if (!m.enabled) return 'Nobody';
  if (lifecycle !== 'pilot') return 'Everyone';
  const ids = m.pilotTeamIds ?? [];
  if (ids.length === 1) return teamNames.get(ids[0]) ?? '1 team';
  return ids.length > 1 ? pluralize(ids.length, 'team') : 'Pilot teams';
}

/** Which model takes over close to a cap, and which one after an error. */
export function fallbacksOf(m: ModelCatalogEntry, names: ReadonlyMap<string, string>) {
  const nameOf = (id: string) => names.get(id) ?? id;
  return {
    lowBudget: m.downgradeTargetModelId ? nameOf(m.downgradeTargetModelId) : null,
    onError: (m.fallbackModelIds ?? []).filter((id) => id !== m.modelId).map(nameOf),
  };
}

const CHECK_NAMES: Record<string, string> = {
  gateway_router: 'Gateway',
  redis_policy_sync: 'Budget cache',
  vertex_ai_adc: 'Google Cloud access',
  model_armor_guardrail: 'Model Armor',
  credential_vault: 'Provider keys',
};
export const readinessName = (id: string, fallback: string): string => CHECK_NAMES[id] ?? sanitizePlainText(fallback);

export function readinessText(id: string, detail: string, status: string): string {
  if (id === 'gateway_router' && status === 'warn') {
    return 'No live gateway is connected. Changes stay on this machine.';
  }
  if (id === 'vertex_ai_adc' && status === 'warn') {
    return 'No default project is set. Enter one when you add a Vertex AI model.';
  }
  if (id === 'model_armor_guardrail' && /observe_only/.test(detail)) return 'Findings are recorded, but nothing is hidden.';
  if (id === 'credential_vault' && /expir/i.test(detail)) return 'A key has expired or expires within 30 days.';
  return sanitizePlainText(
    detail
      .replace(/\b(LITELLM_INTERNAL_URL|LITELLM_MASTER_KEY|GCP_PROJECT_ID|LITELLM_SALT_KEY)\b/g, 'deployment setting')
      .replace(/\bControl Plane\b/gi, 'console'),
  );
}
