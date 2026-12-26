import type { ModelRoutingRulesResponse, UpdateModelRoutingRulesInput } from '@agy/shared';
import { requestJson } from './client';

/** Global budget auto-downgrade target, error failover chain, and per-model routing overrides. */
export function getModelRoutingRules(signal?: AbortSignal): Promise<ModelRoutingRulesResponse> {
  return requestJson<ModelRoutingRulesResponse>('/api/v1/models/routing-rules', { signal });
}

export function updateModelRoutingRules(
  input: UpdateModelRoutingRulesInput,
): Promise<ModelRoutingRulesResponse> {
  return requestJson<ModelRoutingRulesResponse>('/api/v1/models/routing-rules', {
    method: 'PUT',
    body: JSON.stringify(input),
  });
}
