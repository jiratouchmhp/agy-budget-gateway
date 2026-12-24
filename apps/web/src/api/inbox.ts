import type {
  InboxActionInput,
  InboxActionResponse,
  InboxCloseRoutineInput,
  InboxCloseRoutineResponse,
  InboxItemDetail,
  InboxKind,
  InboxResponse,
} from '@agy/shared';
import { requestJson, toQueryString } from './client';

export interface InboxParams {
  kind?: InboxKind;
  page?: number;
  pageSize?: number;
}

export function getInbox(params: InboxParams = {}, signal?: AbortSignal): Promise<InboxResponse> {
  return requestJson<InboxResponse>(`/api/v1/inbox${toQueryString({ ...params })}`, { signal });
}

export function getInboxItem(id: string, signal?: AbortSignal): Promise<InboxItemDetail> {
  return requestJson<InboxItemDetail>(`/api/v1/inbox/${encodeURIComponent(id)}`, { signal });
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
