import type { IdpProvider } from '@agy/shared';
import { Building2, Cloud, Globe, KeyRound, type LucideIcon } from 'lucide-react';
import { isLocalProvider } from '../../access/signInData';
import { ChoiceTile, Field, SelectField } from '../../access/fields';
import { IconTile } from '../../ui/Chip';
import type { IdpWizard } from './useIdpWizard';
import { getProviderCompatibility } from './wizardData';

const PROVIDERS: ReadonlyArray<{ id: IdpProvider; title: string; text: string; icon: LucideIcon }> = [
  { id: 'gcp_cloud_identity', title: 'Google Cloud Identity', text: 'Google Workspace accounts and Google Groups.', icon: Cloud },
  { id: 'entra_id', title: 'Microsoft Entra ID', text: 'Microsoft accounts and security groups.', icon: Building2 },
  { id: 'generic_oidc', title: 'Another provider', text: 'Okta, Ping, Keycloak, ThaID or anything with OpenID Connect.', icon: Globe },
  { id: 'standalone_local', title: 'Local accounts', text: 'Email and password, managed in this console.', icon: KeyRound },
];

export function StepProvider({ wizard }: { wizard: IdpWizard }) {
  const { form, set, showRank } = wizard;
  return (
    <div className="space-y-5">
      <div role="group" aria-label="Where people sign in" className="grid gap-3 sm:grid-cols-2">
        {PROVIDERS.map((p) => {
          const selected = p.id === form.provider || (isLocalProvider(p.id) && isLocalProvider(form.provider));
          const compatible = getProviderCompatibility(wizard.authMode, p.id, form.isPrimary);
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
          label="Name to show"
          hint="People see it when they sign in."
          required
          minLength={2}
          maxLength={120}
          placeholder="e.g. Corporate Workspace"
          value={form.name}
          onChange={wizard.setName}
        />
        {showRank ? (
          <>
            <SelectField
              id="wizard-source-role"
              testId="wizard-source-role"
              className="sm:col-span-4"
              label="Order"
              hint="The primary source wins when two disagree."
              value={form.isPrimary ? 'primary' : 'secondary'}
              onChange={(next) => wizard.setPrimary(next === 'primary')}
              options={[
                { value: 'primary', label: 'Primary source' },
                { value: 'secondary', label: 'Second source' },
              ]}
            />
            <Field
              id="wizard-source-priority"
              testId="wizard-source-priority"
              className="sm:col-span-2"
              label="Priority"
              hint="Lower wins."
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
