import { useState } from 'react';
import { ExternalLink, FlaskConical } from 'lucide-react';
import type { PortalCopy } from '../../../i18n/portalCopy';
import { Chip } from '../../ui/Chip';
import { Segmented } from '../../ui/KpiTabs';
import { detectOs, type LaptopConnection } from './connection';
import { Command } from './parts';

/** Work in the browser, with nothing to install. */
export function BrowserPanel({ connection, copy }: { connection: LaptopConnection; copy: PortalCopy }) {
  const tp = copy.portal;
  return (
    <div data-testid="portal-channel-panel-browser_workspace" className="flex flex-wrap items-center justify-between gap-4">
      <div className="max-w-[60ch] min-w-0 space-y-1">
        <h3 className="text-body font-semibold text-ink">{tp.browserWorkspaceTitle}</h3>
        <p className="text-small text-mid">{tp.browserWorkspaceDesc}</p>
        <p className="text-caption break-all text-muted">
          {tp.browserWorkspaceEndpoint} {connection.cloudIdeUrl}
        </p>
      </div>
      <a
        href={connection.cloudIdeUrl}
        target="_blank"
        rel="noopener noreferrer"
        id="btn-launch-browser-workspace"
        data-testid="btn-launch-browser-workspace"
        className="ledger-btn-secondary"
      >
        <ExternalLink className="size-3.5" aria-hidden="true" />
        {tp.btnLaunchBrowserWorkspace}
      </a>
    </div>
  );
}

/** One-line install scripts. Only there when an admin turned them on. */
export function ShellPanel({ connection, copy }: { connection: LaptopConnection; copy: PortalCopy }) {
  const tp = copy.portal;
  const [os, setOs] = useState<'unix' | 'windows'>(() => (detectOs() === 'windows' ? 'windows' : 'unix'));
  const script = (name: string) =>
    os === 'windows' ? `irm "${connection.setupUrl}/${name}.ps1" | iex` : `curl -fsSL "${connection.setupUrl}/${name}.sh" | bash`;
  return (
    <div data-testid="portal-channel-panel-pipe_to_shell" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="flex min-w-0 flex-wrap items-center gap-2 text-small text-mid">
          <Chip tone="warn" icon={FlaskConical}>
            {tp.shellDevOnlyTag}
          </Chip>
          {tp.shellDevOnlyNote}
        </p>
        <Segmented
          label={tp.connectOsAria}
          value={os}
          onChange={setOs}
          options={[
            { id: 'unix', label: 'macOS / Linux' },
            { id: 'windows', label: 'PowerShell' },
          ]}
        />
      </div>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <Command title={tp.shellInstallLabel} value={script('install')} copy={copy} copyId="btn-copy-connect-cmd" copyTestId="btn-copy-connect-cmd" testId="portal-connect-command" />
        <Command title={tp.revertToggleTitle} value={script('uninstall')} copy={copy} />
      </div>
    </div>
  );
}
