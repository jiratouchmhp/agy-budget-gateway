import { useState } from 'react';
import type { SelfBootstrapResponse } from '@agy/shared';
import { createSelfBootstrap } from '../../../api/client';
import type { PortalCopy } from '../../../i18n/portalCopy';
import { useToast } from '../../ToastProvider';
import { openProgramLink } from './connection';

export type LinkTarget = 'ide' | 'desktop';

export interface LaptopLink {
  busy: LinkTarget | null;
  /** The single-use code and its links, once there is one. */
  made: { target: LinkTarget; data: SelfBootstrapResponse } | null;
  error: string | null;
  /** Makes a single-use code and, unless `open` is false, opens the program with it. */
  connect: (target: LinkTarget, open?: boolean) => Promise<void>;
}

export function useLaptopLink(copy: PortalCopy): LaptopLink {
  const { pushToast } = useToast();
  const tp = copy.portal;
  const [busy, setBusy] = useState<LinkTarget | null>(null);
  const [made, setMade] = useState<LaptopLink['made']>(null);
  const [error, setError] = useState<string | null>(null);

  async function connect(target: LinkTarget, open = true) {
    setBusy(target);
    setError(null);
    try {
      const data = await createSelfBootstrap();
      setMade({ target, data });
      if (open) openProgramLink(target === 'ide' ? data.deepLinks.antigravityIde : data.deepLinks.desktopApp);
      const title = target === 'ide' ? tp.btnConnectIde : open ? tp.btnConnectDesktop : tp.btnGenerateCliLogin;
      pushToast({ variant: 'success', title, description: tp.toastBootstrapOk });
    } catch (err) {
      const message = err instanceof Error ? err.message : tp.toastTryAgain;
      setError(message);
      pushToast({ variant: 'error', title: tp.toastBootstrapErrTitle, description: message });
    } finally {
      setBusy(null);
    }
  }

  return { busy, made, error, connect };
}
