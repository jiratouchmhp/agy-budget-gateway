import type { IdpProvider } from '@agy/shared';
import { Building2, Cloud, Globe, KeyRound, ShieldCheck, type LucideIcon } from 'lucide-react';
import { isLocalProvider } from '../../access/signInData';
import { ChoiceTile, Field, SelectField } from '../../access/fields';
import { IconTile } from '../../ui/Chip';
import type { IdpWizard } from './useIdpWizard';
import { getProviderCompatibility, type WizardProviderChoice } from './wizardData';

const PROVIDERS: ReadonlyArray<{
  id: WizardProviderChoice;
  provider: IdpProvider;
  title: string;
  text: string;
  icon: LucideIcon;
}> = [
  {
    id: 'gcp_cloud_identity',
    provider: 'gcp_cloud_identity',
    title: 'Google Workspace',
    text: 'Google Workspace accounts and Google Groups.',
    icon: Cloud,
  },
  {
    id: 'entra_id',
    provider: 'entra_id',
    title: 'Microsoft Entra ID',
    text: 'Microsoft accounts and security groups.',
    icon: Building2,
  },
  {
    id: 'okta',
    provider: 'generic_oidc',
    title: 'Okta',
    text: 'Okta OpenID Connect with PKCE and groups claim.',
    icon: Globe,
  },
  {
    id: 'saml_sso',
    provider: 'saml_sso',
    title: 'SAML 2.0',
    text: 'Enterprise SAML 2.0 for Okta, Entra ID, Ping, or ADFS.',
    icon: ShieldCheck,
  },
  {
    id: 'generic_oidc',
    provider: 'generic_oidc',
    title: 'Custom OIDC',
    text: 'Ping, Keycloak, ThaID, or any OpenID Connect provider.',
    icon: Globe,
  },
  {
    id: 'standalone_local',
    provider: 'standalone_local',
    title: 'Local accounts',
    text: 'Email and password, managed in this console.',
    icon: KeyRound,
  },
];

export function StepProvider({ wizard }: { wizard: IdpWizard }) {
  const { form, set, showRank, providerChoice, iapProtected, localAuthEnabled } = wizard;
  return (
    <div className="space-y-5">
      <div role="group" aria-label="Identity provider" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {PROVIDERS.map((p) => {
          const selected =
            p.id === providerChoice ||
            (isLocalProvider(p.provider) && isLocalProvider(form.provider));
          const compatible = getProviderCompatibility(wizard.authMode, p.provider, form.isPrimary, {
            iapProtected,
            localAuthEnabled,
          });
          return (
            <ChoiceTile
              key={p.id}
              testId={`wizard-provider-card-${p.id}`}
              selected={selected}
              disabled={compatible.blocked}
              onClick={() => wizard.chooseProvider(p.id)}
              icon={<IconTile icon={p.icon} tone={compatible.blocked ? 'plain' : 'blue'} />}
              title={p.title}
              text={p.text}
              note={
                compatible.warning && (selected || compatible.blocked) ? (
                  <span className="mt-2 block text-caption text-warn">{compatible.warning}</span>
                ) : null
              }
            />
          );
        })}
      </div>

      <div className="grid gap-4 sm:grid-cols-12">
        <Field
          id="wizard-source-name"
          testId="wizard-source-name"
          className={showRank ? 'sm:col-span-6' : 'sm:col-span-12'}
          label="Display name"
          hint="Shown to users on the sign-in screen."
          required
          minLength={2}
          maxLength={120}
          placeholder="e.g. Corporate Okta"
          value={form.name}
          onChange={wizard.setName}
        />
        {showRank ? (
          <>
            <SelectField
              id="wizard-source-role"
              testId="wizard-source-role"
              className="sm:col-span-4"
              label="Precedence"
              hint="The primary provider wins when two disagree."
              value={form.isPrimary ? 'primary' : 'secondary'}
              onChange={(next) => wizard.setPrimary(next === 'primary')}
              options={[
                { value: 'primary', label: 'Primary source' },
                { value: 'secondary', label: 'Secondary source' },
              ]}
            />
            <Field
              id="wizard-source-priority"
              testId="wizard-source-priority"
              className="sm:col-span-2"
              label="Priority"
              hint="Lower numbers take precedence."
              type="number"
              look="figures"
              min={1}
              max={1000}
              value={form.priority}
              onChange={(priority) => set({ priority })}
            />
          </>
        ) : null}
      </div>
    </div>
  );
}
