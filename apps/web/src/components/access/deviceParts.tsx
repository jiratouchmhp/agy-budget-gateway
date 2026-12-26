import { useState } from 'react';
import type { EnrolledDevice } from '@agy/shared';
import { Laptop, Monitor, ShieldOff, Terminal, type LucideIcon } from 'lucide-react';
import { revokeBrokerDevice } from '../../api/client';
import { Dialog } from '../ui/Dialog';

/** "macOS (arm64)". */
export function describeSystem(os: string, arch: string): string {
  const name = { darwin: 'macOS', macos: 'macOS', windows: 'Windows', linux: 'Linux' }[os.toLowerCase()] ?? os;
  return arch ? `${name} (${arch})` : name;
}

export function systemIcon(os: string): LucideIcon {
  const name = os.toLowerCase();
  return name === 'windows' ? Monitor : name === 'linux' ? Terminal : Laptop;
}

export const shortFingerprint = (key: string): string => (key.length <= 16 ? key : `${key.slice(0, 12)}…${key.slice(-4)}`);

/** Asks before a device loses access. */
export function RevokeDeviceDialog({
  device,
  reason,
  confirmTestId,
  onClose,
  onRevoked,
  onFailed,
}: {
  device: EnrolledDevice;
  reason: string;
  confirmTestId: string;
  onClose: () => void;
  onRevoked: (device: EnrolledDevice) => void;
  onFailed: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);

  async function revoke() {
    setBusy(true);
    try {
      await revokeBrokerDevice(device.deviceId, reason);
      onClose();
      onRevoked(device);
    } catch (err) {
      onFailed(err instanceof Error ? err.message : 'Try again in a moment.');
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={`Revoke ${device.deviceName}?`}
      icon={ShieldOff}
      tone="bad"
      busy={busy}
      onClose={onClose}
      testId="revoke-device-dialog"
      footer={
        <>
          <button type="button" disabled={busy} onClick={onClose} className="ledger-btn-secondary">
            Cancel
          </button>
          <button type="button" data-testid={confirmTestId} disabled={busy} onClick={() => void revoke()} className="ledger-btn-danger">
            {busy ? 'Revoking…' : 'Revoke device'}
          </button>
        </>
      }
    >
      <p className="text-body text-mid">
        <strong className="font-semibold text-ink">{device.deviceName}</strong> ({device.userEmail}) will lose access immediately.
        The user must sign in again on this device to re-enroll it.
      </p>
    </Dialog>
  );
}
