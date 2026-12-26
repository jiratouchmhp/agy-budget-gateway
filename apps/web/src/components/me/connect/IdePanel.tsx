import { Download, ExternalLink, Link2 } from 'lucide-react';
import type { PortalCopy } from '../../../i18n/portalCopy';
import { linkClass } from '../../ui/Page';
import type { MyFormat } from '../format';
import { fileSize, type LaptopConnection } from './connection';
import { CopyButton, Step } from './parts';
import type { LaptopLink } from './useLaptopLink';

/** Connect through the extension for Antigravity IDE and VS Code. */
export function IdePanel({
  connection,
  link,
  allowed,
  copy,
  format,
}: {
  connection: LaptopConnection;
  link: LaptopLink;
  /** False for a paused account. */
  allowed: boolean;
  copy: PortalCopy;
  format: MyFormat;
}) {
  const tp = copy.portal;
  const { marketplaceUrl, artifacts, setupUrl, checksumsUrl } = connection;
  const vsix = artifacts.find((a) => a.kind === 'vsix' || a.id === 'extension-vsix') ?? null;
  const made = link.made?.target === 'ide' ? link.made.data : null;

  return (
    <div data-testid="portal-channel-panel-ide_extension" className="grid grid-cols-1 gap-x-8 gap-y-6 lg:grid-cols-2">
      <Step number={1} title={tp.step1InstallExtension} note={vsix?.available ? `${tp.vsixReadyTag} · ${fileSize(vsix.sizeBytes)}` : null}>
        <p className="text-small text-mid">{marketplaceUrl ? tp.ideMarketplaceDesc : tp.ideOfflineDesc}</p>
        <div className="flex flex-wrap gap-2">
          {marketplaceUrl ? (
            <a href={marketplaceUrl} target="_blank" rel="noopener noreferrer" data-testid="btn-open-vsx-marketplace" className="ledger-btn-secondary">
              <ExternalLink className="size-3.5" aria-hidden="true" />
              {tp.btnInstallOpenVsx}
            </a>
          ) : null}
          {vsix && !vsix.available ? (
            <button type="button" disabled data-testid="btn-download-vsix" className="ledger-btn-secondary">
              <Download className="size-3.5" aria-hidden="true" />
              {marketplaceUrl ? tp.btnDownloadVsix : tp.btnDownloadFullVsix}
            </button>
          ) : (
            <a href={vsix?.downloadUrl ?? `${setupUrl}/extension.vsix`} download="agy-connect.vsix" data-testid="btn-download-vsix" className="ledger-btn-secondary">
              <Download className="size-3.5" aria-hidden="true" />
              {marketplaceUrl ? tp.btnDownloadVsix : tp.btnDownloadFullVsix}
            </a>
          )}
        </div>
        {vsix && !vsix.available ? <p className="text-small text-warn">{tp.fileMissing}</p> : null}
        {marketplaceUrl ? null : (
          <p className="text-caption text-muted">
            {tp.vsixStep1} → <code>...</code> {tp.vsixStep2Middle} <code>agy-connect.vsix</code>.
          </p>
        )}
        {vsix?.sha256 ? (
          <div className="flex flex-wrap items-center gap-x-3 text-caption text-muted">
            <span title={vsix.sha256} className="font-mono-tabular">
              SHA-256: {vsix.sha256.slice(0, 16)}…
            </span>
            <CopyButton quiet value={vsix.sha256} copy={copy} label={tp.copySha256} />
            <a href={checksumsUrl} target="_blank" rel="noopener noreferrer" className={linkClass}>
              checksums.txt
            </a>
          </div>
        ) : null}
      </Step>

      <Step number={2} title={tp.step2OneClickConnect} note={tp.singleUseCodeTag}>
        <p className="text-small text-mid">{tp.ideConnectDesc}</p>
        <button
          type="button"
          id="btn-connect-ide-1click"
          data-testid="btn-connect-ide-1click"
          aria-busy={link.busy === 'ide' || undefined}
          disabled={link.busy !== null || !allowed}
          onClick={() => void link.connect('ide')}
          className="ledger-btn-secondary"
        >
          {link.busy === 'ide' ? null : <Link2 className="size-3.5" aria-hidden="true" />}
          {link.busy === 'ide' ? tp.btnMintingLink : tp.btnConnectIde}
        </button>
        {made ? (
          <div data-testid="portal-bootstrap-fallback-ide" className="anim-fade space-y-2.5 rounded-xl border border-line bg-paper p-3.5 text-small [--d:0ms]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-ink">{tp.ideFallbackHeading}</span>
              <span className="font-mono-tabular text-caption text-muted">
                {copy.common.expires} {format.time(made.expiresAt)}
              </span>
            </div>
            <p className="text-mid">{tp.ideFallbackDesc}</p>
            <p className="font-code text-caption font-medium text-ink">{tp.ideFallbackCommandName}</p>
            <div className="flex items-center gap-2">
              <code data-testid="portal-ide-fallback-deeplink" title={made.deepLinks.antigravityIde} className="min-w-0 flex-1 truncate rounded-lg border border-line bg-card px-2.5 py-1.5 text-caption text-ink">
                {made.deepLinks.antigravityIde}
              </code>
              <CopyButton value={made.deepLinks.antigravityIde} copy={copy} label={tp.btnCopyDeepLink} copiedLabel={tp.deepLinkCopied} testId="btn-copy-ide-deeplink" />
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <a href={made.deepLinks.antigravityIde} className={linkClass}>
                {tp.btnLaunchAntigravityAgain}
              </a>
              <a
                href={made.deepLinks.vscode || made.deepLinks.antigravityIde.replace(/^antigravity:\/\//i, 'vscode://')}
                data-testid="btn-open-vscode-deeplink"
                className={linkClass}
              >
                {tp.btnLaunchVsCode}
              </a>
              <CopyButton quiet value={made.bootstrapCode} copy={copy} label={tp.btnCopyCode} />
            </div>
          </div>
        ) : null}
      </Step>
    </div>
  );
}
