import type {
  BudgetPolicy,
  CreateTopUpInput,
  DecideTopUpInput,
  EmergencyTopUpInput,
  TopUpRequest,
} from '@agy/shared';
import {
  cancelOrRevokeTopUp,
  requestJson,
  type CancelOrRevokeTopUpResponse,
} from './client';

export type { CancelOrRevokeTopUpResponse };

export function createTopUpRequest(input: CreateTopUpInput): Promise<TopUpRequest> {
  return requestJson<TopUpRequest>('/api/v1/topups', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function decideTopUpRequest(
  requestId: string,
  input: DecideTopUpInput,
): Promise<TopUpRequest> {
  const res = await requestJson<{ topup?: TopUpRequest } & TopUpRequest>(
    `/api/v1/topups/${encodeURIComponent(requestId)}/decide`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  return res.topup ?? res;
}

export function applyInstantTopUp(input: EmergencyTopUpInput): Promise<{
  policy?: BudgetPolicy;
  topup?: TopUpRequest;
  message?: string;
}> {
  return requestJson('/api/v1/topups/emergency', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** Withdraws a pending request (for the requester or an admin) or revokes an active grant. */
export function withdrawTopUpRequest(
  requestId: string,
  reason?: string,
): Promise<CancelOrRevokeTopUpResponse> {
  return cancelOrRevokeTopUp(requestId, reason);
}
