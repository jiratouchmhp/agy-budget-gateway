import { useEffect, useState } from 'react';
import { AppWindow, ChevronRight, LaptopMinimal, Undo2 } from 'lucide-react';
import type { EnrolledDevice, PrimaryDistributionChannel } from '@agy/shared';
import type { PortalCopy } from '../../../i18n/portalCopy';
import { Card } from '../../ui/Card';
import { IconTile } from '../../ui/Chip';
import type { MyFormat } from '../format';
import type { IdeEditorChoice, LaptopConnection } from './connection';
import { IdePanel } from './IdePanel';
import { Disclosure } from './parts';
import { useLaptopLink } from './useLaptopLink';

/** Single-path AI Enterprise Gateway IDE extension onboarding. Folded away once connected. */
export function ConnectLaptopCard({
  connection,
  activeDevices,
  devices = [],
  allowed,
  onRefreshDevices,
  requestedChannel: _requestedChannel = null,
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
  const extensionEnabled = connection.channels.includes('ide_extension');
  const link = useLaptopLink(copy);
  const connected = activeDevices > 0;
  const [open, setOpen] = useState<boolean | null>(() => (expandNonce > 0 ? true : null));
  const expanded = open ?? !connected;

  useEffect(() => {
    if (expandNonce <= 0) return;
    setOpen(true);
  }, [expandNonce]);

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
      {!extensionEnabled ? (
        <p data-testid="portal-no-distribution-channels" className="px-[18px] pb-5 text-body text-mid">
          {tp.noChannelsEnabled}
        </p>
      ) : (
        <div className="space-y-4 px-[18px] pb-5">
          {link.error ? (
            <p role="alert" className="rounded-xl border border-status-blocked-border bg-bad-soft/40 px-3.5 py-2.5 text-small text-bad">
              {link.error}
            </p>
          ) : null}

          <div className="anim-fade [--d:0ms]">
            <IdePanel {...panel} requestedEditor={requestedEditor} fromExtension={fromExtension} />
          </div>
        </div>
      )}

      <div className="divide-y divide-line overflow-hidden rounded-b-[15px] border-t border-line">
        <Disclosure
          icon={AppWindow}
          title={tp.monitorUsageTitle}
          hint={tp.monitorUsageHint}
          boxTestId="portal-usage-monitor-discovery"
          testId="portal-usage-monitor-toggle"
        >
          <div className="max-w-[72ch] space-y-2 rounded-xl border border-line bg-paper px-3.5 py-3 text-small text-mid">
            <p className="font-semibold text-ink">{tp.monitorIdeTitle}</p>
            <p>{tp.monitorIdeBody}</p>
            <p className="text-caption text-muted">{tp.monitorTerminalNote}</p>
          </div>
        </Disclosure>
        <Disclosure
          icon={Undo2}
          title={tp.revertToggleTitle}
          hint={tp.revertToggleHint}
          id="portal-revert-toggle"
          testId="portal-revert-toggle"
          panelTestId="portal-revert-panel"
        >
          <p className="max-w-[72ch] text-small text-mid">{tp.revertBody}</p>
          <div className="mt-3 max-w-[72ch] rounded-xl border border-line bg-paper px-3.5 py-3 text-small text-mid">
            <p className="font-semibold text-ink">{tp.revertIdeTitle}</p>
            <p className="mt-1">{tp.revertIdeDesc}</p>
          </div>
        </Disclosure>
      </div>
    </Card>
  );
}
