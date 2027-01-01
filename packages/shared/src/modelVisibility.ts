/**
 * Canonical Connection-Complete Gate & visibility predicates shared across
 * Control Plane API (`@agy/api`) and Admin Console / Developer Portal (`@agy/web`).
 *
 * Guarantees that unverified drafts, disabled models, failed models, gateway-drifted
 * models, and unauthorized pilot models cannot leak into developer-facing or routing
 * surfaces anywhere in the platform.
 */

import { resolveModelAlias } from './pricing.js';
import type { ModelCatalogEntry, UpdateModelCatalogInput } from './types.js';

/**
 * Exhaustive list of connection, routing, and authentication fields whose mutation
 * on a live (`active` / `pilot` / `deprecated` or `enabled`) model requires running
 * and passing a fresh Through-Gateway Connection Check (`verificationToken`).
 */
export const MODEL_ROUTING_FIELDS = [
  'provider',
  'publisherId',
  'deploymentBackend',
  'wireProtocol',
  'upstreamModelId',
  'vertexProject',
  'vertexLocation',
  'vertexEndpointId',
  'apiBase',
  'apiVersion',
  'awsRegion',
  'credentialId',
  'extraHeaders',
  'authHeaderName',
  'authHeaderPrefix',
  'allowKeylessAuth',
  'inlineApiKey',
] as const;

export type ModelRoutingField = (typeof MODEL_ROUTING_FIELDS)[number];

export type ModelConnectionState = Pick<
  ModelCatalogEntry,
  'enabled' | 'lifecycleStatus' | 'lastLiveTestStatus' | 'routeSyncStatus'
>;

export type ModelVisibilityCandidate = Pick<
  ModelCatalogEntry,
  'modelId' | 'enabled' | 'lifecycleStatus' | 'lastLiveTestStatus' | 'routeSyncStatus' | 'pilotTeamIds'
>;

export interface ModelVisibilityOptions {
  /** Caller's primary team ID (required to see `pilot` models whose `pilotTeamIds` includes this team unless `teamIds` is supplied). */
  teamId?: string | null;
  /** All of the caller's team IDs (primary and secondary); unioned with `teamId` when checking `pilotTeamIds`. */
  teamIds?: ReadonlyArray<string>;
  /** Effective scope allowlist (`null` / `undefined` = unrestricted; non-null Set = explicit allowlist). */
  allowedModelIds?: ReadonlySet<string> | null;
  /** Set `false` to exclude `pilot` models even when `teamId` or `teamIds` matches (e.g. org-wide lists). */
  allowPilot?: boolean;
}

/**
 * Returns true iff the model is enabled, non-draft, has not failed its latest live check,
 * and is not missing/unrouted in the live LiteLLM Gateway.
 */
export function isModelConnectionComplete(model: ModelConnectionState): boolean {
  if (!model.enabled) return false;
  if ((model.lifecycleStatus ?? 'active') === 'draft') return false;
  if (model.lastLiveTestStatus === 'failed') return false;
  if (
    model.routeSyncStatus === 'drift_missing_in_gateway' ||
    model.routeSyncStatus === 'draft_not_routed'
  ) {
    return false;
  }
  return true;
}

/**
 * Canonical developer/user visibility predicate:
 * - Requires `isModelConnectionComplete(model)`
 * - For `pilot` models: fails closed when `allowPilot === false`, `pilotTeamIds` is empty,
 *   or none of `opts.teamId` / `opts.teamIds` is in `pilotTeamIds`
 * - Enforces `opts.allowedModelIds` allowlist when provided (matching exact ID or canonical alias)
 */
export function isModelVisibleToUser(
  model: ModelVisibilityCandidate,
  opts: ModelVisibilityOptions = {},
): boolean {
  if (!isModelConnectionComplete(model)) return false;

  if (model.lifecycleStatus === 'pilot') {
    if (opts.allowPilot === false) return false;
    const pilotTeams = Array.isArray(model.pilotTeamIds)
      ? model.pilotTeamIds.map((t) => t.trim()).filter(Boolean)
      : [];
    if (pilotTeams.length === 0) return false; // fail-closed on empty pilotTeamIds
    const callerTeams = new Set<string>();
    if (typeof opts.teamId === 'string' && opts.teamId.trim().length > 0) {
      callerTeams.add(opts.teamId.trim());
    }
    if (Array.isArray(opts.teamIds)) {
      for (const rawTeamId of opts.teamIds) {
        if (typeof rawTeamId === 'string' && rawTeamId.trim().length > 0) {
          callerTeams.add(rawTeamId.trim());
        }
      }
    }
    if (callerTeams.size === 0 || !pilotTeams.some((t) => callerTeams.has(t))) return false;
  }

  if (opts.allowedModelIds !== undefined && opts.allowedModelIds !== null) {
    const canonical = resolveModelAlias(model.modelId);
    if (!opts.allowedModelIds.has(model.modelId) && !opts.allowedModelIds.has(canonical)) {
      return false;
    }
  }

  return true;
}

/**
 * Canonical routing target predicate for org-wide fallbacks, 90% auto-downgrade targets,
 * replacement models, and org-wide MDM kits:
 * must be enabled, `lifecycleStatus === 'active'`, not failed, and not drifted/unrouted.
 */
export function isModelSelectableForRouting(model: ModelConnectionState): boolean {
  if (!isModelConnectionComplete(model)) return false;
  return (model.lifecycleStatus ?? 'active') === 'active';
}

function canonicalizeHeaders(headers: Record<string, string> | null | undefined): string {
  if (!headers) return '';
  const entries = Object.entries(headers).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return '';
  return JSON.stringify(entries);
}

/**
 * Returns true when `patch` modifies any field in `MODEL_ROUTING_FIELDS` relative to `before`.
 */
export function hasModelRoutingChanges(
  before: Partial<ModelCatalogEntry>,
  patch: Partial<UpdateModelCatalogInput>,
): boolean {
  for (const field of MODEL_ROUTING_FIELDS) {
    if (field === 'inlineApiKey') {
      if (typeof patch.inlineApiKey === 'string' && patch.inlineApiKey.trim().length > 0) {
        return true;
      }
      continue;
    }
    const nextVal = patch[field];
    if (nextVal === undefined) continue;

    if (field === 'extraHeaders') {
      if (canonicalizeHeaders(before.extraHeaders) !== canonicalizeHeaders(nextVal as Record<string, string> | null)) {
        return true;
      }
      continue;
    }

    if (field === 'allowKeylessAuth') {
      if (Boolean(before.allowKeylessAuth) !== Boolean(nextVal)) {
        return true;
      }
      continue;
    }

    const prevVal = before[field] ?? null;
    const normNext = nextVal ?? null;
    if (prevVal !== normNext) {
      return true;
    }
  }
  return false;
}
