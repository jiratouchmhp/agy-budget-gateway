/**
 * Device approval links (`/?mode=approve-device&enrollmentId=…&userCode=…`) are opened from a laptop's command line.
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

export function readDeviceApproval(): DeviceApprovalRequest | null {
  const params = new URLSearchParams(window.location.search);
  if (getParamCI(params, 'mode')?.trim().toLowerCase() === 'approve-device') {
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
  // Only resume on the plain address someone lands on after signing in, not on a page they chose.
  if (
    window.location.pathname !== '/' ||
    getParamCI(params, 'tab') !== null ||
    getParamCI(params, 'mode') !== null ||
    getParamCI(params, 'auth_error') !== null
  ) {
    return null;
  }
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

export function clearDeviceApproval(): void {
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    // See above.
  }
}
