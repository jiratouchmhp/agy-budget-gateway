import { useEffect, useState } from 'react';
import { describeConnections, describeDuration, type DeploymentProfile } from '@agy/shared';
import { Building2, Laptop, Network, PlugZap, IdCard, Timer, UserCheck } from 'lucide-react';
import { getSetupManifest } from '../../api/client';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { Grid } from '../ui/Card';
import { ConnectionPicture } from './ConnectionPicture';
import { ChoiceTiles, Code, ConfirmDialog, Field, OnOff, SettingsCard, SwitchRow } from './SettingsCard';
import { StaticKeysCard } from './StaticKeysCard';
import { Invalid, useSettings, useSettingsCard } from './settingsStore';

const PROFILE_NAME: Record<DeploymentProfile, string> = { enterprise: 'Enterprise', government_citizen: 'Citizen-safe' };
const TTL = { min: 300, max: 3600, usual: 900 };
const MAX_LAPTOPS = 10;

function ConnectionCard() {
  const { settings } = useSettings();
  const { capabilities } = useSession();
  const card = useSettingsCard('connection', {
    profile: (settings.deploymentProfile ?? 'enterprise') as string,
    broker: settings.zeroExposureBrokerEnabled ?? true,
  });
  const [asking, setAsking] = useState(false);
  const profile = card.value.profile as DeploymentProfile;
  const certificate = capabilities.mtlsEnabled ?? false;
  const staticKey = settings.allowPhase1StaticKeys ?? true;
  return (
    <SettingsCard
      state={card}
      span={8}
      wide
      icon={Network}
      testId="gateway-zero-exposure-broker-card"
      title="Connection"
      finding={describeConnections({ token: card.value.broker, certificate, staticKey })}
      info="With short-lived tokens a laptop signs in once and renews a token that is tied to it, so no permanent key is stored. Device certificates are set up with your deployment."
      onSave={() =>
        void card.submit(() => ({ deploymentProfile: profile, zeroExposureBrokerEnabled: card.value.broker }), 'Connection saved')
      }
      form={
        <>
          <ChoiceTiles
            label="Deployment profile"
            testId="deployment-profile-selector"
            className="sm:grid-cols-2"
            value={profile}
            onChange={(id) => card.set({ profile: id })}
            options={[
              {
                id: 'enterprise',
                testId: 'profile-mode-enterprise',
                icon: Building2,
                label: 'Enterprise',
                hint: 'Company sign-in and managed installers. Static keys are possible.',
              },
              {
                id: 'government_citizen',
                testId: 'profile-mode-government_citizen',
                icon: IdCard,
                label: 'Citizen-safe',
                hint: 'One-click set-up and national ID sign-in. Static keys are hidden.',
              },
            ]}
          />
          <SwitchRow
            id="toggle-zero-exposure-broker"
            label="Short-lived tokens"
            name="Enable secure connection broker"
            checked={card.value.broker}
            onChange={(next) => (next ? card.set({ broker: true }) : setAsking(true))}
          />
        </>
      }
    >
      <ConnectionPicture
        token={card.value.broker}
        tokenLife={describeDuration(settings.brokerAccessTokenTtlSeconds ?? TTL.usual)}
        certificate={certificate}
        staticKey={staticKey}
        devices={settings.maxDevicesPerUser ?? 2}
        profile={PROFILE_NAME[profile]}
      />
      {asking ? (
        <ConfirmDialog
          title="Turn off short-lived tokens?"
          icon={PlugZap}
          danger
          testId="impact-confirmation-dialog"
          confirmId="btn-impact-confirm-proceed"
          confirm="Turn off"
          onConfirm={() => {
            card.set({ broker: false });
            setAsking(false);
          }}
          onClose={() => setAsking(false)}
        >
          <p>Laptops can no longer be added or renew their token. Connected ones lose access when their current token ends.</p>
        </ConfirmDialog>
      ) : null}
    </SettingsCard>
  );
}

const share = (seconds: number) => (100 * (Math.min(TTL.max, Math.max(TTL.min, seconds)) - TTL.min)) / (TTL.max - TTL.min);

function TokenLifeCard() {
  const { settings } = useSettings();
  const saved = settings.brokerAccessTokenTtlSeconds ?? TTL.usual;
  const card = useSettingsCard('token-life', { seconds: String(saved) });
  const typed = Number(card.value.seconds);
  const valid = card.value.seconds.trim() !== '' && typed >= TTL.min && typed <= TTL.max;
  const shown = valid ? typed : saved;
  const ticks = [TTL.min, 900, 1800, TTL.max];
  return (
    <SettingsCard
      state={card}
      icon={Timer}
      title="Token life"
      info="Laptops renew short-lived tokens automatically. A shorter life means a copied token is useful for less time."
      onSave={() =>
        void card.submit(() => {
          if (!valid) throw new Invalid('Enter 300 to 3,600 seconds.');
          return { brokerAccessTokenTtlSeconds: Math.round(typed) };
        }, 'Token life saved')
      }
      form={
        <Field label="Seconds" htmlFor="ops-broker-ttl-seconds" hint="From 300 to 3,600. The usual value is 900.">
          <input
            id="ops-broker-ttl-seconds"
            data-testid="ops-broker-ttl-seconds"
            type="number"
            min={TTL.min}
            max={TTL.max}
            step="60"
            value={card.value.seconds}
            onChange={(e) => card.set({ seconds: e.target.value })}
            className="ledger-input font-mono-tabular"
          />
        </Field>
      }
    >
      <div>
        <p className="font-mono-tabular text-display font-semibold text-secondary-ink">{describeDuration(shown)}</p>
        <div className="mt-3">
          {card.editing ? (
            <input
              type="range"
              aria-label="Token life"
              aria-valuetext={describeDuration(shown)}
              min={TTL.min}
              max={TTL.max}
              step="60"
              value={shown}
              onChange={(e) => card.set({ seconds: e.target.value })}
              className="block h-6 w-full cursor-pointer"
            />
          ) : (
            <div className="flex h-6 items-center">
              <div className="relative h-2 w-full rounded-full bg-well">
                <span
                  style={{ width: `${Math.max(2, share(shown))}%` }}
                  className="anim-grow-x absolute inset-y-0 left-0 rounded-full bg-[var(--viz-1)] transition-[width] duration-300"
                />
              </div>
            </div>
          )}
          <div aria-hidden="true" className="relative mt-1 h-4 text-caption text-muted">
            {ticks.map((t) => (
              <span
                key={t}
                style={{ left: `${share(t)}%` }}
                className={cn('absolute whitespace-nowrap', t === TTL.max ? '-translate-x-full' : t !== TTL.min && '-translate-x-1/2')}
              >
                {t === TTL.max ? '60 min' : t / 60}
              </span>
            ))}
          </div>
        </div>
      </div>
    </SettingsCard>
  );
}

function LaptopRulesCard() {
  const { settings } = useSettings();
  const saved = {
    max: String(settings.maxDevicesPerUser ?? 2),
    antigravityOnly: settings.enforceAntigravityClientOnly ?? false,
    onePerson: settings.requireCitizenIdDedup ?? false,
  };
  const card = useSettingsCard('laptop-rules', saved);
  const typed = Number(card.value.max);
  const valid = Number.isInteger(typed) && typed >= 1 && typed <= MAX_LAPTOPS;
  const count = valid ? typed : Number(saved.max);
  return (
    <SettingsCard
      state={card}
      icon={UserCheck}
      title="Per person"
      finding={`Max **${saved.max}** each`}
      info="Adding one more laptop signs out the oldest. Antigravity only stops other tools from using a laptop's token. One grant per person compares the protected national ID at sign-in, so nobody gets two budgets with two email addresses."
      facts={[
        { label: 'Antigravity only', value: <OnOff on={saved.antigravityOnly} /> },
        { label: 'One grant per person', value: <OnOff on={saved.onePerson} /> },
      ]}
      onSave={() =>
        void card.submit(() => {
          if (!valid) throw new Invalid('Enter 1 to 10 laptops.');
          return {
            maxDevicesPerUser: typed,
            enforceAntigravityClientOnly: card.value.antigravityOnly,
            requireCitizenIdDedup: card.value.onePerson,
          };
        }, 'Rules per person saved')
      }
      form={
        <>
          <Field label="Laptops per person" htmlFor="ops-max-devices-per-user" hint="From 1 to 10">
            <input
              id="ops-max-devices-per-user"
              data-testid="ops-max-devices-per-user"
              type="number"
              min="1"
              max={MAX_LAPTOPS}
              value={card.value.max}
              onChange={(e) => card.set({ max: e.target.value })}
              className="ledger-input font-mono-tabular"
            />
          </Field>
          <div className="space-y-2">
            <SwitchRow
              id="toggle-enforce-antigravity-client"
              label="Antigravity only"
              name="Require Antigravity client"
              checked={card.value.antigravityOnly}
              onChange={(antigravityOnly) => card.set({ antigravityOnly })}
            />
            <SwitchRow
              id="toggle-require-citizen-dedup"
              label="One grant per person"
              name="Prevent duplicate grants per verified person"
              checked={card.value.onePerson}
              onChange={(onePerson) => card.set({ onePerson })}
            />
          </div>
        </>
      }
    >
      <div aria-hidden="true" className="flex justify-between gap-1">
        {Array.from({ length: MAX_LAPTOPS }, (_, i) => (
          <Laptop
            key={i}
            strokeWidth={1.75}
            className={cn('size-5 shrink-0 transition-colors duration-300', i < count ? 'text-plot' : 'text-line-strong')}
          />
        ))}
      </div>
    </SettingsCard>
  );
}

function ClientVersionCard() {
  const { settings } = useSettings();
  const saved = settings.minClientVersion ?? '';
  const card = useSettingsCard('client-version', { version: saved });
  const version = card.value.version.trim();
  const [latest, setLatest] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    getSetupManifest()
      .then((m) => active && setLatest((m as { latestVersion?: string }).latestVersion ?? null))
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  return (
    <SettingsCard
      state={card}
      icon={PlugZap}
      testId="ops-min-client-version-card"
      title="Client version"
      finding={saved ? 'Minimum set' : 'Any version'}
      info="Someone with an older version is asked to update before their laptop connects again."
      facts={[
        { label: 'Oldest allowed', value: saved ? <Code>{saved}</Code> : 'Any' },
        { label: 'Latest', value: latest ? <Code>{latest}</Code> : 'Unknown' },
      ]}
      onSave={() =>
        void card.submit(() => ({ minClientVersion: version || null }), version ? `Oldest version set to ${version}` : 'Every version may connect')
      }
      form={
        <Field label="Oldest version allowed" htmlFor="ops-min-client-version" hint="Leave empty to allow any version.">
          <input
            id="ops-min-client-version"
            data-testid="ops-min-client-version"
            type="text"
            maxLength={64}
            placeholder={latest ? `For example ${latest}` : 'For example 1.2.0'}
            value={card.value.version}
            onChange={(e) => card.set({ version: e.target.value })}
            className="ledger-input font-code"
          />
        </Field>
      }
    />
  );
}

export function SettingsWorkstationsView() {
  return (
    <div data-testid="workstation-access-unified-form">
      <Grid>
        <ConnectionCard />
        <TokenLifeCard />
        <LaptopRulesCard />
        <ClientVersionCard />
        <StaticKeysCard />
      </Grid>
    </div>
  );
}
