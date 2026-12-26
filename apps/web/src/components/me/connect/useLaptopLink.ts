import { useState } from 'react';
import type { SelfBootstrapResponse } from '@agy/shared';
import { createSelfBootstrap } from '../../../api/client';
import type { PortalCopy } from '../../../i18n/portalCopy';
import { useToast } from '../../ToastProvider';
import { deepLinkForEditor, openProgramLink, type IdeEditorChoice } from './connection';

export type { IdeEditorChoice };
export type LinkTarget = 'ide' | 'desktop';

export interface LaptopLink {
  busy: LinkTarget | null;
  /** The single-use code and its links, once there is one. */
  made: { target: LinkTarget; editor?: IdeEditorChoice; data: SelfBootstrapResponse } | null;
  error: string | null;
  /** Makes a single-use code and, unless `open` is false, opens the program with it. */
  connect: (target: LinkTarget, open?: boolean, editor?: IdeEditorChoice) => Promise<void>;
}

/** Resolves the program URI to open for the chosen connect target and editor. */
export function resolveConnectLaunchUri(
  target: LinkTarget,
  data: SelfBootstrapResponse,
  editor: IdeEditorChoice = 'antigravity',
): string {
  return target === 'ide' ? deepLinkForEditor(data.deepLinks, editor) : data.deepLinks.desktopApp;
}

function connectToastTitle(
  copy: PortalCopy,
  target: LinkTarget,
  open: boolean,
  editor: IdeEditorChoice,
): string {
  const tp = copy.portal;
  if (target === 'ide') {
    if (editor === 'vscode') return tp.btnConnectVsCode;
    if (editor === 'vscode-insiders') return tp.btnConnectVsCodeInsiders;
    return tp.btnConnectAntigravity;
  }
  return open ? tp.btnConnectDesktop : tp.btnGenerateCliLogin;
}

export function useLaptopLink(copy: PortalCopy): LaptopLink {
  const { pushToast } = useToast();
  const tp = copy.portal;
  const [busy, setBusy] = useState<LinkTarget | null>(null);
  const [made, setMade] = useState<LaptopLink['made']>(null);
  const [error, setError] = useState<string | null>(null);

  async function connect(target: LinkTarget, open = true, editor: IdeEditorChoice = 'antigravity') {
    setBusy(target);
    setError(null);
    try {
      const data = await createSelfBootstrap();
      setMade({ target, editor: target === 'ide' ? editor : undefined, data });
      if (open) openProgramLink(resolveConnectLaunchUri(target, data, editor));
      const title = connectToastTitle(copy, target, open, editor);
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
