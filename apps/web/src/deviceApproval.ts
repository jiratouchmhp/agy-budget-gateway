import { DEVICE_APPROVAL_PATH, isDeviceApprovalPath, isLoginPath } from './routes';

/**
 * Device approval links (`/device?enrollmentId=…` or `/?mode=approve-device&enrollmentId=…&userCode=…`)
 * are opened from a laptop's command line (`agy-connect`).
 * Signing in can take the browser away and back, so the request is kept in this tab for a few minutes.
 */
const KEY = 'agy.pendingDeviceApproval';
const KEEP_MS = 15 * 60 * 1000;

export interface DeviceApprovalRequest {
  enrollmentId: string | null;
  userCode: string | null;
}

function getParamCI(params: URLSearchParams, name: string): string | null {
  const target = name.toLowerCase();
  for (const [key, value] of params.entries()) {
    if (key.toLowerCase() === target) return value;
  }
  return null;
}

function readStoredDeviceApproval(): DeviceApprovalRequest | null {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(KEY) ?? 'null') as
      | (DeviceApprovalRequest & { ts?: number })
      | null;
    if (!saved || typeof saved.ts !== 'number') return null;
    if (Date.now() - saved.ts > KEEP_MS) {
      clearDeviceApproval();
      return null;
    }
    return {
      enrollmentId: typeof saved.enrollmentId === 'string' ? saved.enrollmentId : null,
      userCode: typeof saved.userCode === 'string' ? saved.userCode : null,
    };
  } catch {
    return null;
  }
}

export function isDeviceApprovalUrl(
  pathname = window.location.pathname,
  search = window.location.search,
): boolean {
  return isDeviceApprovalPath(pathname, search);
}

/**
 * Reconstructs a clean `/device?...` return path when a device approval flow is active
 * in either the URL or sessionStorage.
 */
export function buildDeviceApprovalReturnTo(
  request: DeviceApprovalRequest | null,
): string | null {
  if (!request) return null;
  const sp = new URLSearchParams();
  if (request.enrollmentId) sp.set('enrollmentId', request.enrollmentId);
  if (request.userCode) sp.set('userCode', request.userCode);
  const qs = sp.toString();
  return qs ? `${DEVICE_APPROVAL_PATH}?${qs}` : DEVICE_APPROVAL_PATH;
}

export function readDeviceApproval(): DeviceApprovalRequest | null {
  const params = new URLSearchParams(window.location.search);
  if (isDeviceApprovalPath(window.location.pathname, window.location.search)) {
    const request = {
      enrollmentId: getParamCI(params, 'enrollmentId')?.trim() || null,
      userCode: getParamCI(params, 'userCode')?.trim() || null,
    };
    try {
      window.sessionStorage.setItem(KEY, JSON.stringify({ ...request, ts: Date.now() }));
    } catch {
      // Some browsers block storage. The request still works in this page load.
    }
    return request;
  }
  // Only resume on plain landing addresses (`/` or `/login`), not on a console page someone explicitly chose.
  const isPlainLanding =
    window.location.pathname === '/' || isLoginPath(window.location.pathname);
  if (
    !isPlainLanding ||
    getParamCI(params, 'tab') !== null ||
    getParamCI(params, 'mode') !== null ||
    getParamCI(params, 'auth_error') !== null
  ) {
    return null;
  }
  return readStoredDeviceApproval();
}

export function clearDeviceApproval(): void {
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    // See above.
  }
}
