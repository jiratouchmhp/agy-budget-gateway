import { useEffect, useState } from 'react';
import { AppWindow, ChevronRight, CodeXml, Globe, LaptopMinimal, MonitorDown, Terminal, Undo2, type LucideIcon } from 'lucide-react';
import type { EnrolledDevice, PrimaryDistributionChannel } from '@agy/shared';
import type { PortalCopy } from '../../../i18n/portalCopy';
import { cn } from '../../../utils/cn';
import { Card } from '../../ui/Card';
import { Chip, IconTile } from '../../ui/Chip';
import type { MyFormat } from '../format';
import type { IdeEditorChoice, LaptopConnection } from './connection';
import { DesktopPanel } from './DesktopPanel';
import { IdePanel } from './IdePanel';
import { BrowserPanel, ShellPanel } from './OtherPanels';
import { Command, Disclosure } from './parts';
import { useLaptopLink } from './useLaptopLink';

const ICONS: Record<PrimaryDistributionChannel, LucideIcon> = {
  ide_extension: CodeXml,
  desktop_installer: MonitorDown,
  browser_workspace: Globe,
  pipe_to_shell: Terminal,
};

/** How to connect a laptop. Folded away once one is connected. */
export function ConnectLaptopCard({
  connection,
  activeDevices,
  devices = [],
  allowed,
  onRefreshDevices,
  requestedChannel = null,
  requestedEditor = null,
  expandNonce = 0,
  fromExtension = false,
  copy,
  format,
}: {
  connection: LaptopConnection;
  activeDevices: number;
  devices?: readonly EnrolledDevice[];
  allowed: boolean;
  onRefreshDevices?: () => Promise<void> | void;
  requestedChannel?: PrimaryDistributionChannel | null;
  requestedEditor?: IdeEditorChoice | null;
  expandNonce?: number;
  fromExtension?: boolean;
  copy: PortalCopy;
  format: MyFormat;
}) {
  const tp = copy.portal;
  const { channels, primaryChannel } = connection;
  const link = useLaptopLink(copy);
  const connected = activeDevices > 0;
  const [open, setOpen] = useState<boolean | null>(() => (expandNonce > 0 ? true : null));
  const expanded = open ?? !connected;
  const [picked, setPicked] = useState<PrimaryDistributionChannel | null>(() => requestedChannel);

  useEffect(() => {
    if (expandNonce <= 0) return;
    setOpen(true);
    if (requestedChannel && channels.includes(requestedChannel)) {
      setPicked(requestedChannel);
    }
  }, [expandNonce, requestedChannel, channels]);

  const channel = picked && channels.includes(picked) ? picked : channels[0];

  const labels: Record<PrimaryDistributionChannel, string> = {
    ide_extension: tp.channelIdeExtension,
    desktop_installer: tp.channelDesktopInstaller,
    browser_workspace: tp.channelBrowserWorkspace,
    pipe_to_shell: tp.channelShellScript,
  };
  const badge = (c: PrimaryDistributionChannel) =>
    c === primaryChannel
      ? tp.badgeRecommended
      : c === 'browser_workspace'
        ? tp.badgeZeroInstall
        : c === 'pipe_to_shell'
          ? tp.badgeInternalOnly
          : null;

  if (!expanded) {
    return (
      <Card
        span={12}
        flush
        id="portal-zero-exposure-connect"
        label={tp.connectCardTitle}
        testId="portal-zero-exposure-connect"
      >
        <button
          type="button"
          id="portal-connect-summary-toggle"
          data-testid="portal-connect-summary-bar"
          aria-expanded={false}
          onClick={() => setOpen(true)}
          className="flex w-full items-center gap-3 rounded-2xl px-[18px] py-3.5 text-left transition-colors hover:bg-row-hover focus-visible:-outline-offset-2"
        >
          <IconTile icon={LaptopMinimal} />
          <span className="min-w-0 flex-1">
            <span className="block text-body font-semibold text-secondary-ink">{tp.addAnotherDevice}</span>
            <span className="block text-small text-mid">
              {tp.connectedSummaryPrefix} {activeDevices} {activeDevices === 1 ? tp.connectedDeviceSingular : tp.connectedDevicePlural}
            </span>
          </span>
          <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden="true" />
        </button>
      </Card>
    );
  }

  const panel = { connection, copy, format, link, allowed, activeDevices, devices, onRefreshDevices };
  return (
    <Card
      span={12}
      flush
      id="portal-zero-exposure-connect"
      icon={LaptopMinimal}
      title={tp.connectCardTitle}
      info={tp.connectCardSubtitle}
      testId="portal-zero-exposure-connect"
      action={
        connected ? (
          <button type="button" data-testid="portal-connect-collapse-btn" onClick={() => setOpen(false)} className="ledger-btn-secondary ledger-btn-sm">
            {tp.hideSetup}
          </button>
        ) : null
      }
    >
      {channels.length === 0 ? (
        <p data-testid="portal-no-distribution-channels" className="px-[18px] pb-5 text-body text-mid">
          {tp.noChannelsEnabled}
        </p>
      ) : (
        <div className="space-y-5 px-[18px] pb-5">
          <div
            role="tablist"
            aria-label={tp.connectChannelAria}
            data-testid="portal-connect-channel-tabs"
            className="grid grid-cols-1 gap-2.5 sm:grid-cols-[repeat(auto-fit,minmax(220px,1fr))]"
          >
            {channels.map((c) => {
              const on = c === channel;
              const note = badge(c);
              return (
                <button
                  key={c}
                  type="button"
                  role="tab"
                  id={`portal-channel-tab-${c}`}
                  data-testid={`portal-channel-tab-${c}`}
                  aria-selected={on}
                  onClick={() => setPicked(c)}
                  className={cn(
                    'flex items-center gap-3 rounded-xl border px-3.5 py-3 text-left transition-[border-color,background-color,box-shadow] duration-200',
                    on ? 'border-plot bg-accent-subtle shadow-[inset_0_0_0_1px_var(--plot)]' : 'border-line bg-card hover:border-line-strong hover:bg-row-hover',
                  )}
                >
                  <IconTile icon={ICONS[c]} tone={on ? 'blue' : 'plain'} className={on ? 'bg-card' : undefined} />
                  <span className="min-w-0 flex-1 text-body font-medium text-ink">{labels[c]}</span>
                  {note ? <Chip tone={c === primaryChannel ? 'blue' : 'plain'} className={on ? 'bg-card' : undefined}>{note}</Chip> : null}
                </button>
              );
            })}
          </div>

          {link.error ? (
            <p role="alert" className="rounded-xl border border-status-blocked-border bg-bad-soft/40 px-3.5 py-2.5 text-small text-bad">
              {link.error}
            </p>
          ) : null}

          <div key={channel} className="anim-fade [--d:0ms]">
            {channel === 'ide_extension' ? (
              <IdePanel {...panel} requestedEditor={requestedEditor} fromExtension={fromExtension} />
            ) : null}
            {channel === 'desktop_installer' ? <DesktopPanel {...panel} /> : null}
            {channel === 'browser_workspace' ? <BrowserPanel connection={connection} copy={copy} /> : null}
            {channel === 'pipe_to_shell' ? <ShellPanel connection={connection} copy={copy} /> : null}
          </div>
        </div>
      )}

      <div className="divide-y divide-line overflow-hidden rounded-b-[15px] border-t border-line">
        <Disclosure icon={AppWindow} title={tp.monitorUsageTitle} boxTestId="portal-usage-monitor-discovery" testId="portal-usage-monitor-toggle">
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <div className="space-y-1 text-small text-mid">
              <p className="font-semibold text-ink">{tp.monitorIdeTitle}</p>
              <p>{tp.monitorIdeBody}</p>
            </div>
            <div className="space-y-2">
              <p className="text-small font-semibold text-ink">{tp.monitorCliTitle}</p>
              {(
                [
                  ['usage', tp.monitorCmdUsage, 'agy-connect usage'],
                  ['once', tp.monitorCmdOnce, 'agy-connect usage --once'],
                  ['shellInit', tp.monitorCmdShellInit, 'eval "$(agy-connect shell-init zsh)"'],
                ] as const
              ).map(([id, title, value]) => (
                <Command key={id} title={title} value={value} copy={copy} testId={`portal-usage-cmd-${id}`} copyTestId={`btn-copy-usage-cmd-${id}`} />
              ))}
            </div>
          </div>
        </Disclosure>
        <Disclosure icon={Undo2} title={tp.revertToggleTitle} id="portal-revert-toggle" testId="portal-revert-toggle" panelTestId="portal-revert-panel">
          <p className="max-w-[72ch] text-small text-mid">{tp.revertBody}</p>
          <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
            <div className="rounded-xl border border-line bg-paper px-3.5 py-2.5 text-small text-mid">
              <p className="font-medium text-ink">{tp.revertIdeTitle}</p>
              <p className="mt-1">{tp.revertIdeDesc}</p>
            </div>
            <div className="space-y-2">
              <Command
                title={
                  format.locale === 'th'
                    ? `${tp.revertDesktopTitle} — ${tp.revertDesktopDesc}`
                    : `${tp.revertDesktopTitle}. ${tp.revertDesktopDesc}`
                }
                value="agy-connect revert --yes"
                copy={copy}
              />
            </div>
          </div>
        </Disclosure>
      </div>
    </Card>
  );
}
