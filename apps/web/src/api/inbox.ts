import type {
  InboxActionInput,
  InboxActionResponse,
  InboxCloseRoutineInput,
  InboxCloseRoutineResponse,
  InboxItem,
  InboxItemDetail,
  InboxKind,
  InboxResponse,
  ScopeType,
  UserRole,
} from '@agy/shared';
import { requestJson, toQueryString } from './client';

export type RequestInboxItem = InboxItem & {
  requesterCount?: number;
  targetUserRole?: UserRole | null;
};

export type InboxListResponse = Omit<InboxResponse, 'items'> & {
  items: RequestInboxItem[];
};

export type RequestInboxItemDetail = InboxItemDetail & {
  monthlyCeilingUsd?: number;
  monthlySpentUsd?: number;
  monthlyRemainingAfterApprovalUsd?: number;
  blockedByMonthlyCeiling?: boolean;
  requesterCount?: number;
  decided?: boolean;
  status?: string;
  approverName?: string | null;
  approverEmail?: string | null;
  decidedAt?: string | null;
  decisionNote?: string | null;
  id?: string;
  kind?: InboxKind;
  approvedUsd?: number | null;
  requestedUsd?: number;
  scopeType?: ScopeType | null;
  scopeId?: string | null;
  scopeName?: string | null;
  targetUserRole?: UserRole | null;
};

export interface InboxCloseAllSpendInput {
  buId?: string | null;
  note?: string | null;
}

export interface InboxCloseAllSpendResponse {
  ok: true;
  closed: number;
}

export interface InboxParams {
  kind?: InboxKind;
  page?: number;
  pageSize?: number;
  search?: string;
  modelGardenMaasOnly?: boolean;
}

export function getInbox(
  params: InboxParams = {},
  signal?: AbortSignal,
): Promise<InboxListResponse> {
  const qs = toQueryString({
    kind: params.kind,
    page: params.page,
    pageSize: params.pageSize,
    search: params.search?.trim() || undefined,
    modelGardenMaasOnly:
      params.modelGardenMaasOnly === undefined
        ? undefined
        : params.modelGardenMaasOnly
          ? 'true'
          : 'false',
  });
  return requestJson<InboxListResponse>(`/api/v1/inbox${qs}`, { signal });
}

export function getInboxItem(id: string, signal?: AbortSignal): Promise<RequestInboxItemDetail> {
  return requestJson<RequestInboxItemDetail>(`/api/v1/inbox/${encodeURIComponent(id)}`, { signal });
}

/** Requests are approved and declined with `decideTopUp`, which already enforces who may decide what. */
export function closeInboxItem(id: string, input: InboxActionInput): Promise<InboxActionResponse> {
  return requestJson<InboxActionResponse>(`/api/v1/inbox/${encodeURIComponent(id)}/close`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** Closes the masked-secret findings on the list together. The server decides which ones are routine. */
export function closeRoutineFindings(input: InboxCloseRoutineInput): Promise<InboxCloseRoutineResponse> {
  return requestJson<InboxCloseRoutineResponse>('/api/v1/inbox/close-routine', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** Closes all open spend anomaly items visible to the signed-in administrator. */
export function closeAllSpendItems(
  input: InboxCloseAllSpendInput = {},
): Promise<InboxCloseAllSpendResponse> {
  return requestJson<InboxCloseAllSpendResponse>('/api/v1/inbox/close-all-spend', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}
