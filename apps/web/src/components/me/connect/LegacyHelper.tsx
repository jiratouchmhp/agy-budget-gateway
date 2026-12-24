import { useState } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import type { TokenExchangeResponse, UserNode } from '@agy/shared';
import { exchangeOidcToken } from '../../../api/client';
import type { PortalCopy } from '../../../i18n/portalCopy';
import { cn } from '../../../utils/cn';
import { useToast } from '../../ToastProvider';
import type { LaptopConnection } from './connection';
import { useMdmDownload } from './LegacyKeysCard';
import { Command, CopyButton } from './parts';

/** The old Python helper. The exchange can only be tried with the demo data. */
export function LegacyHelper({
  user,
  onKeysChanged,
  connection,
  isDemo,
  copy,
}: {
  user: UserNode;
  onKeysChanged: () => Promise<void>;
  connection: LaptopConnection;
  isDemo: boolean;
  copy: PortalCopy;
}) {
  const tp = copy.portal;
  const { pushToast } = useToast();
  const mdm = useMdmDownload(copy);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<TokenExchangeResponse | null>(null);

  async function exchange() {
    setBusy(true);
    try {
      const prefix = user.idpProvider === 'gcp_cloud_identity' ? 'gcp-demo' : 'entra-demo';
      setMade(await exchangeOidcToken({ userId: user.userId, email: user.email, idpProvider: user.idpProvider, oidcToken: `${prefix}:${user.email}` }));
      pushToast({ variant: 'success', title: tp.toastExchangeTitle, description: tp.toastExchangeDesc });
      await onKeysChanged();
    } catch (err) {
      pushToast({ variant: 'error', title: tp.toastExchangeFailed, description: err instanceof Error ? err.message : tp.toastTryAgain });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 border-t border-line pt-5" data-testid="portal-phase2">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-72">
          <h3 className="text-body font-semibold text-ink">{tp.legacyPythonTitle}</h3>
          <p className="mt-0.5 text-small text-mid">{isDemo ? tp.legacyPythonHint : `${tp.legacyPythonHint} ${tp.legacyPythonMdmNote}`}</p>
        </div>
        {isDemo ? (
          <button
            type="button"
            id="btn-test-phase2-broker"
            data-testid="btn-test-phase2-broker"
            disabled={busy || user.userStatus !== 'active'}
            onClick={() => void exchange()}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            <RefreshCw className={cn('size-3.5', busy && 'animate-spin')} aria-hidden="true" />
            {busy ? tp.legacyPythonTestingBtn : tp.legacyPythonTestBtn}
          </button>
        ) : (
          <button type="button" id="btn-download-phase2-mdm" disabled={mdm.busy} onClick={() => void mdm.download('phase2')} className="ledger-btn-secondary ledger-btn-sm">
            <Download className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            {mdm.busy ? tp.legacyDownloadingBtn : tp.legacyPythonDownloadMdmBtn}
          </button>
        )}
      </div>
      {made ? (
        <div data-testid="portal-broker-result" className="anim-fade space-y-2 rounded-xl border border-accent-border bg-accent-subtle p-3.5 text-small [--d:0ms]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-plot">{tp.legacyPythonActiveHeading}</span>
            <span className="font-mono-tabular text-caption text-mid">
              {Math.round(made.ttlSeconds / 60)} {tp.minutesShort}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-lg border border-line bg-card px-2.5 py-1.5 text-small text-ink">{made.ephemeralKey}</code>
            <CopyButton value={made.ephemeralKey} copy={copy} id="btn-copy-broker-key" />
          </div>
        </div>
      ) : null}
      <Command
        title={tp.legacyPythonRunLabel}
        copy={copy}
        copyId="btn-copy-phase2-helper"
        value={[
          `AGY_CONTROL_PLANE_URL="${connection.controlPlaneUrl}" \\`,
          `AGY_REMOTE_GATEWAY_URL="${connection.gatewayUrl}" \\`,
          'python3 client/loopback_helper/agy_auth_helper.py',
        ].join('\n')}
      />
    </div>
  );
}
