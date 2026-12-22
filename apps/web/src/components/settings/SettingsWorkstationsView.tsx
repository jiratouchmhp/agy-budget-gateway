import { useEffect, useState } from 'react';
import type { DeploymentProfile, OpsSettings } from '@agy/shared';
import { ApiError, revokePhase1Keys, updateOpsSettings } from '../../api/client';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { pluralize } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import {
  ReadOnlySettingRows,
  SettingsSection,
  ToggleSwitch,
  useUnsavedChangesGuard,
} from './SettingsShared';

interface PendingConfirm {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
}

export function SettingsWorkstationsView({
  settings,
  canEdit,
  onSaved,
  onReload,
}: {
  settings: OpsSettings;
  canEdit: boolean;
  onSaved: (updated: OpsSettings) => Promise<void>;
  onReload: () => Promise<void>;
}) {
  const { capabilities, refresh } = useSession();
  const { pushToast } = useToast();

  // Section 1: Deployment profile & secure connection broker
  const [deploymentProfile, setDeploymentProfile] = useState<DeploymentProfile>(
    settings.deploymentProfile ?? 'enterprise',
  );
  const [brokerEnabled, setBrokerEnabled] = useState<boolean>(
    settings.zeroExposureBrokerEnabled ?? true,
  );
  const [brokerTtl, setBrokerTtl] = useState<string>(
    String(settings.brokerAccessTokenTtlSeconds ?? 900),
  );
  const [maxDevices, setMaxDevices] = useState<string>(String(settings.maxDevicesPerUser ?? 2));
  const [enforceAntigravityOnly, setEnforceAntigravityOnly] = useState<boolean>(
    Boolean(settings.enforceAntigravityClientOnly),
  );
  const [requireCitizenDedup, setRequireCitizenDedup] = useState<boolean>(
    Boolean(settings.requireCitizenIdDedup),
  );
  const [savingBroker, setSavingBroker] = useState(false);

  // Section 2: Minimum client version
  const [minClientVersion, setMinClientVersion] = useState<string>(settings.minClientVersion ?? '');
  const [savingVersion, setSavingVersion] = useState(false);

  // Section 3: Legacy static keys & mTLS gate
  const [allowStaticKeys, setAllowStaticKeys] = useState<boolean>(
    settings.allowPhase1StaticKeys ?? true,
  );
  const [closeConfirmText, setCloseConfirmText] = useState('');
  const [savingStaticKeys, setSavingStaticKeys] = useState(false);

  // Bulk revoke dialog
  const [revokeDialogOpen, setRevokeDialogOpen] = useState(false);
  const [revokeConfirmText, setRevokeConfirmText] = useState('');
  const [revokingKeys, setRevokingKeys] = useState(false);

  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);

  useEffect(() => {
    setDeploymentProfile(settings.deploymentProfile ?? 'enterprise');
    setBrokerEnabled(settings.zeroExposureBrokerEnabled ?? true);
    setBrokerTtl(String(settings.brokerAccessTokenTtlSeconds ?? 900));
    setMaxDevices(String(settings.maxDevicesPerUser ?? 2));
    setEnforceAntigravityOnly(Boolean(settings.enforceAntigravityClientOnly));
    setRequireCitizenDedup(Boolean(settings.requireCitizenIdDedup));
    setMinClientVersion(settings.minClientVersion ?? '');
    setAllowStaticKeys(settings.allowPhase1StaticKeys ?? true);
    setCloseConfirmText('');
  }, [settings]);

  const brokerDirty =
    deploymentProfile !== (settings.deploymentProfile ?? 'enterprise') ||
    brokerEnabled !== (settings.zeroExposureBrokerEnabled ?? true) ||
    brokerTtl !== String(settings.brokerAccessTokenTtlSeconds ?? 900) ||
    maxDevices !== String(settings.maxDevicesPerUser ?? 2) ||
    enforceAntigravityOnly !== Boolean(settings.enforceAntigravityClientOnly) ||
    requireCitizenDedup !== Boolean(settings.requireCitizenIdDedup);
  const versionDirty = minClientVersion.trim() !== (settings.minClientVersion ?? '');
  const staticKeysDirty = allowStaticKeys !== (settings.allowPhase1StaticKeys ?? true);

  useUnsavedChangesGuard(canEdit && (brokerDirty || versionDirty || staticKeysDirty));

  const needsMtlsCloseGate = capabilities.mtlsEnabled === false;
  const activeStaticKeyCount = capabilities.activePhase1KeyCount ?? 0;

  async function savePatch(
    patch: Parameters<typeof updateOpsSettings>[0],
    successTitle: string,
    setBusy: (b: boolean) => void,
  ) {
    if (!canEdit) return;
    setBusy(true);
    try {
      const updated = await updateOpsSettings({
        ...patch,
        expectedUpdatedAt: settings.updatedAt,
      });
      await onSaved(updated);
      pushToast({ variant: 'success', title: successTitle });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'STALE_SETTINGS')) {
        pushToast({
          variant: 'warning',
          title: 'Settings changed elsewhere',
          description: 'Reloaded the latest saved values. Review and save again.',
        });
        await onReload();
      } else {
        pushToast({
          variant: 'error',
          title: 'Could not save workstation settings',
          description: err instanceof Error ? err.message : 'Save failed.',
        });
      }
    } finally {
      setBusy(false);
    }
  }

  function handleSaveBroker() {
    const parsedMax = Math.max(1, Math.min(10, Math.round(Number(maxDevices) || 2)));
    const parsedTtl = Math.max(300, Math.min(3600, Math.round(Number(brokerTtl) || 900)));
    void savePatch(
      {
        deploymentProfile,
        zeroExposureBrokerEnabled: brokerEnabled,
        maxDevicesPerUser: parsedMax,
        brokerAccessTokenTtlSeconds: parsedTtl,
        enforceAntigravityClientOnly: enforceAntigravityOnly,
        requireCitizenIdDedup: requireCitizenDedup,
      },
      'Workstation connection settings saved',
      setSavingBroker,
    );
  }

  function handleSaveStaticKeys() {
    const turningOffWithoutMtls =
      (settings.allowPhase1StaticKeys ?? true) && !allowStaticKeys && needsMtlsCloseGate;
    if (turningOffWithoutMtls && closeConfirmText.trim().toUpperCase() !== 'CLOSE') {
      pushToast({
        variant: 'warning',
        title: 'Type CLOSE to confirm',
        description:
          'Device certificates (mTLS) are not enabled yet. Type CLOSE below to confirm turning off legacy static keys.',
      });
      return;
    }
    void savePatch(
      { allowPhase1StaticKeys: allowStaticKeys },
      allowStaticKeys ? 'Legacy static keys enabled' : 'Legacy static keys turned off',
      setSavingStaticKeys,
    );
  }

  async function handleConfirmRevokeAll() {
    if (!canEdit) return;
    setRevokingKeys(true);
    try {
      const res = await revokePhase1Keys({ disablePhase1: true });
      setRevokeDialogOpen(false);
      setRevokeConfirmText('');
      await Promise.all([onReload(), refresh()]);
      pushToast({
        variant: 'success',
        title: 'Legacy static keys turned off and revoked',
        description: `Revoked ${pluralize(res.revokedCount, 'active static key')}.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not revoke static keys',
        description: err instanceof Error ? err.message : 'Revocation failed.',
      });
    } finally {
      setRevokingKeys(false);
    }
  }

  return (
    <div className="space-y-8" data-testid="workstation-access-unified-form">
      {/* 1. Deployment profile & secure connection broker */}
      <SettingsSection
        title="Deployment profile and secure connection broker"
        hint="Controls how developer laptops sign in, how long short-lived workstation tokens last, and how many devices each person may enroll."
        canEdit={canEdit}
        dirty={brokerDirty}
        saving={savingBroker}
        saveLabel="Save connection policy"
        onSave={handleSaveBroker}
        onReset={() => {
          setDeploymentProfile(settings.deploymentProfile ?? 'enterprise');
          setBrokerEnabled(settings.zeroExposureBrokerEnabled ?? true);
          setBrokerTtl(String(settings.brokerAccessTokenTtlSeconds ?? 900));
          setMaxDevices(String(settings.maxDevicesPerUser ?? 2));
          setEnforceAntigravityOnly(Boolean(settings.enforceAntigravityClientOnly));
          setRequireCitizenDedup(Boolean(settings.requireCitizenIdDedup));
        }}
        testId="gateway-zero-exposure-broker-card"
      >
        {!canEdit ? (
          <ReadOnlySettingRows
            rows={[
              {
                label: 'Deployment profile',
                value:
                  (settings.deploymentProfile ?? 'enterprise') === 'government_citizen'
                    ? 'Citizen-safe'
                    : 'Enterprise',
              },
              {
                label: 'Secure connection broker',
                hint: 'Issues short-lived device-bound tokens instead of long-lived keys.',
                value: settings.zeroExposureBrokerEnabled ?? true ? 'On' : 'Off',
              },
              {
                label: 'Token lifetime',
                value: `${settings.brokerAccessTokenTtlSeconds ?? 900} seconds`,
              },
              {
                label: 'Max devices per person',
                value: String(settings.maxDevicesPerUser ?? 2),
              },
              {
                label: 'Require Antigravity client',
                value: settings.enforceAntigravityClientOnly ? 'On' : 'Off',
              },
              {
                label: 'Citizen deduplication',
                value: settings.requireCitizenIdDedup ? 'On' : 'Off',
              },
            ]}
          />
        ) : (
          <div className="space-y-5">
            <div>
              <span className="ledger-label whitespace-normal">Deployment profile</span>
              <div
                role="radiogroup"
                aria-label="Deployment profile"
                data-testid="deployment-profile-selector"
                className="grid max-w-2xl grid-cols-1 gap-3 sm:grid-cols-2"
              >
                {(
                  [
                    {
                      id: 'enterprise' as DeploymentProfile,
                      label: 'Enterprise',
                      hint: 'Company sign-in, managed device installers, secure connections, and optional pilot keys.',
                    },
                    {
                      id: 'government_citizen' as DeploymentProfile,
                      label: 'Citizen-safe',
                      hint: 'One-click secure connection setup, hides legacy static keys, and supports national ID sign-in.',
                    },
                  ] as const
                ).map((opt) => {
                  const selected = deploymentProfile === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      id={`profile-mode-${opt.id}`}
                      data-testid={`profile-mode-${opt.id}`}
                      role="radio"
                      aria-checked={selected}
                      onClick={() => setDeploymentProfile(opt.id)}
                      className={cn(
                        'rounded-xl border p-3.5 text-left transition-colors',
                        selected
                          ? 'border-plot bg-accent-subtle/50'
                          : 'border-line bg-card hover:bg-surface-hover',
                      )}
                    >
                      <p className="text-body font-semibold text-ink">{opt.label}</p>
                      <p className="mt-1 text-small text-mid">{opt.hint}</p>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="divide-y divide-line border-y border-line">
              <div className="flex items-start justify-between gap-6 py-4">
                <div>
                  <p className="text-body font-medium text-ink">Enable secure connection broker</p>
                  <p className="mt-0.5 text-small text-muted">
                    Lets workstations enroll and rotate short-lived device-bound tokens automatically
                    without storing permanent API keys.
                  </p>
                </div>
                <ToggleSwitch
                  id="toggle-zero-exposure-broker"
                  testId="toggle-zero-exposure-broker"
                  label="Enable secure connection broker"
                  checked={brokerEnabled}
                  onChange={(next) => {
                    if (!next && brokerEnabled) {
                      setPendingConfirm({
                        title: 'Turn off secure connection broker?',
                        body: 'New device enrollments and token renewals will stop. Connected laptops will lose access when their current short-lived token expires.',
                        confirmLabel: 'Turn off broker',
                        danger: true,
                        onConfirm: () => setBrokerEnabled(false),
                      });
                    } else {
                      setBrokerEnabled(next);
                    }
                  }}
                />
              </div>

              <div className="flex items-start justify-between gap-6 py-4">
                <div>
                  <p className="text-body font-medium text-ink">Require Antigravity client</p>
                  <p className="mt-0.5 text-small text-muted">
                    Blocks arbitrary scripts or third-party tools from reusing workstation broker
                    tokens outside Antigravity.
                  </p>
                </div>
                <ToggleSwitch
                  id="toggle-enforce-antigravity-client"
                  testId="toggle-enforce-antigravity-client"
                  label="Require Antigravity client"
                  checked={enforceAntigravityOnly}
                  onChange={setEnforceAntigravityOnly}
                />
              </div>

              <div className="flex items-start justify-between gap-6 py-4">
                <div>
                  <p className="text-body font-medium text-ink">
                    Prevent duplicate grants per verified person
                  </p>
                  <p className="mt-0.5 text-small text-muted">
                    Matches hashed national ID claims during sign-in so one person cannot receive
                    multiple grants using different email addresses.
                  </p>
                </div>
                <ToggleSwitch
                  id="toggle-require-citizen-dedup"
                  testId="toggle-require-citizen-dedup"
                  label="Prevent duplicate grants per verified person"
                  checked={requireCitizenDedup}
                  onChange={setRequireCitizenDedup}
                />
              </div>
            </div>

            <div className="grid max-w-2xl grid-cols-1 gap-5 sm:grid-cols-2">
              <div>
                <label htmlFor="ops-broker-ttl-seconds" className="ledger-label whitespace-normal">
                  Access token lifetime (seconds)
                </label>
                <input
                  id="ops-broker-ttl-seconds"
                  data-testid="ops-broker-ttl-seconds"
                  type="number"
                  min="300"
                  max="3600"
                  step="60"
                  value={brokerTtl}
                  onChange={(e) => setBrokerTtl(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">300 to 3,600 seconds (default 900 seconds / 15 minutes).</p>
              </div>
              <div>
                <label htmlFor="ops-max-devices-per-user" className="ledger-label whitespace-normal">
                  Maximum enrolled devices per person
                </label>
                <input
                  id="ops-max-devices-per-user"
                  data-testid="ops-max-devices-per-user"
                  type="number"
                  min="1"
                  max="10"
                  value={maxDevices}
                  onChange={(e) => setMaxDevices(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">
                  Enrolling another device automatically signs out the oldest one.
                </p>
              </div>
            </div>
          </div>
        )}
      </SettingsSection>

      {/* 2. Minimum client version */}
      <SettingsSection
        title="Minimum client version"
        hint="Older workstation clients receive an upgrade prompt before renewing their connection. Leave blank to allow any version."
        canEdit={canEdit}
        dirty={versionDirty}
        saving={savingVersion}
        saveLabel="Save version rule"
        onSave={() =>
          void savePatch(
            { minClientVersion: minClientVersion.trim() || null },
            minClientVersion.trim()
              ? `Minimum client version set to ${minClientVersion.trim()}`
              : 'Minimum client version cleared',
            setSavingVersion,
          )
        }
        onReset={() => setMinClientVersion(settings.minClientVersion ?? '')}
        testId="ops-min-client-version-card"
      >
        {!canEdit ? (
          <ReadOnlySettingRows
            rows={[
              {
                label: 'Minimum client version',
                value: settings.minClientVersion ? (
                  <span className="font-code">{settings.minClientVersion}</span>
                ) : (
                  'Any version allowed'
                ),
              },
            ]}
          />
        ) : (
          <div className="max-w-sm">
            <label htmlFor="ops-min-client-version" className="ledger-label whitespace-normal">
              Required version
            </label>
            <input
              id="ops-min-client-version"
              data-testid="ops-min-client-version"
              type="text"
              maxLength={64}
              placeholder="e.g. 1.2.0"
              value={minClientVersion}
              onChange={(e) => setMinClientVersion(e.target.value)}
              className="ledger-input font-code"
            />
          </div>
        )}
      </SettingsSection>

      {/* 3. Legacy static keys & mTLS gate */}
      <SettingsSection
        title="Legacy static keys"
        hint="Static personal keys are meant for early trials. Turn them off once people connect with the secure connection broker or device certificates."
        canEdit={canEdit}
        dirty={staticKeysDirty}
        saving={savingStaticKeys}
        saveLabel="Save static key policy"
        onSave={handleSaveStaticKeys}
        onReset={() => {
          setAllowStaticKeys(settings.allowPhase1StaticKeys ?? true);
          setCloseConfirmText('');
        }}
        testId="ops-workstation-auth-policy"
      >
        {!canEdit ? (
          <ReadOnlySettingRows
            rows={[
              {
                label: 'Allow legacy static keys',
                value: settings.allowPhase1StaticKeys ?? true ? 'Allowed' : 'Turned off',
              },
              {
                label: 'Device certificates (mTLS)',
                value: capabilities.mtlsEnabled ? 'Enabled' : 'Not enabled',
              },
              {
                label: 'Active legacy static keys',
                value: activeStaticKeyCount.toLocaleString('en-US'),
              },
            ]}
          />
        ) : (
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-6 border-y border-line py-4">
              <div>
                <p className="text-body font-medium text-ink">Allow legacy static keys</p>
                <p className="mt-0.5 text-small text-muted">
                  When off, people cannot create static keys in My usage and existing static keys
                  are rejected by the gateway. Secure connections and device certificates stay on.
                </p>
              </div>
              <ToggleSwitch
                id="ops-allow-phase1-toggle"
                testId="ops-allow-phase1-toggle"
                label="Allow legacy static keys"
                checked={allowStaticKeys}
                onChange={(next) => {
                  if (next && !allowStaticKeys) {
                    setPendingConfirm({
                      title: 'Allow legacy static keys?',
                      body: 'People will be able to create long-lived static keys from My usage. Keep this off in production when secure connections or device certificates are active.',
                      confirmLabel: 'Allow static keys',
                      onConfirm: () => setAllowStaticKeys(true),
                    });
                  } else {
                    setAllowStaticKeys(next);
                  }
                }}
              />
            </div>

            {needsMtlsCloseGate && !allowStaticKeys && (settings.allowPhase1StaticKeys ?? true) ? (
              <div
                role="alert"
                data-testid="ops-phase1-mtls-gate"
                className="space-y-2 border-l-2 border-status-alert pl-3.5 text-small"
              >
                <p className="font-semibold text-status-alert">
                  Device certificates (mTLS) are not enabled yet
                </p>
                <p className="text-mid">
                  Confirm that people can connect with the secure connection broker before turning
                  off static keys. Type <code className="font-code text-ink">CLOSE</code> below,
                  then select Save static key policy.
                </p>
                <input
                  id="ops-phase1-close-confirm"
                  type="text"
                  aria-label="Type CLOSE to confirm turning off legacy static keys"
                  placeholder="Type CLOSE"
                  value={closeConfirmText}
                  onChange={(e) => setCloseConfirmText(e.target.value)}
                  className="ledger-input max-w-[200px] font-code"
                />
              </div>
            ) : null}

            <div
              data-testid="ops-phase1-danger-zone"
              className="flex flex-wrap items-center justify-between gap-4 border-t border-line pt-4"
            >
              <div className="space-y-0.5">
                <p className="text-body font-medium text-ink">
                  Turn off and revoke all legacy static keys
                </p>
                <p className="text-small text-muted">
                  Active static keys: <span className="font-mono-tabular font-medium text-ink">{activeStaticKeyCount}</span> ·
                  Device certificates (mTLS): {capabilities.mtlsEnabled ? 'Enabled' : 'Not enabled'}
                </p>
              </div>
              <button
                type="button"
                id="btn-revoke-phase1-keys"
                data-testid="btn-revoke-phase1-keys"
                disabled={revokingKeys || (!allowStaticKeys && activeStaticKeyCount === 0)}
                onClick={() => {
                  setRevokeConfirmText('');
                  setRevokeDialogOpen(true);
                }}
                className="ledger-btn-danger"
              >
                Revoke all static keys
              </button>
            </div>
          </div>
        )}
      </SettingsSection>

      {/* Bulk revoke confirmation dialog */}
      {revokeDialogOpen ? (
        <Dialog
          title="Turn off and revoke all legacy static keys?"
          busy={revokingKeys}
          onClose={() => setRevokeDialogOpen(false)}
          footer={
            <>
              <button
                type="button"
                disabled={revokingKeys}
                onClick={() => setRevokeDialogOpen(false)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                id="btn-confirm-revoke-phase1"
                data-testid="btn-confirm-revoke-phase1"
                disabled={
                  revokingKeys ||
                  (needsMtlsCloseGate && revokeConfirmText.trim().toUpperCase() !== 'CLOSE')
                }
                onClick={() => void handleConfirmRevokeAll()}
                className="ledger-btn-danger"
              >
                {revokingKeys ? 'Revoking…' : 'Revoke all static keys'}
              </button>
            </>
          }
        >
          <div className="space-y-3 text-body text-mid">
            <p>
              This immediately revokes {pluralize(activeStaticKeyCount, 'active static key')} and
              stops anyone from minting new ones. People using secure connections or device
              certificates are unaffected.
            </p>
            {needsMtlsCloseGate ? (
              <div className="space-y-1.5">
                <label
                  htmlFor="revoke-dialog-close-input"
                  className="ledger-label whitespace-normal"
                >
                  Device certificates are not enabled yet. Type CLOSE to continue.
                </label>
                <input
                  id="revoke-dialog-close-input"
                  type="text"
                  placeholder="Type CLOSE"
                  value={revokeConfirmText}
                  onChange={(e) => setRevokeConfirmText(e.target.value)}
                  className="ledger-input font-code"
                />
              </div>
            ) : null}
          </div>
        </Dialog>
      ) : null}

      {pendingConfirm ? (
        <Dialog
          title={pendingConfirm.title}
          onClose={() => setPendingConfirm(null)}
          testId="impact-confirmation-dialog"
          footer={
            <>
              <button
                type="button"
                onClick={() => setPendingConfirm(null)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="btn-impact-confirm-proceed"
                onClick={() => {
                  const fn = pendingConfirm.onConfirm;
                  setPendingConfirm(null);
                  fn();
                }}
                className={pendingConfirm.danger ? 'ledger-btn-danger' : 'ledger-btn-secondary'}
              >
                {pendingConfirm.confirmLabel}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">{pendingConfirm.body}</p>
        </Dialog>
      ) : null}
    </div>
  );
}
