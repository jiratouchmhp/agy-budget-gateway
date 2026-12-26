import { CircleAlert, CircleCheck, KeyRound, Link2, ListOrdered, RefreshCw, Split, TriangleAlert, Users, type LucideIcon } from 'lucide-react';
import { pluralize } from '../../../utils/format';
import { sourceTypeLabel } from '../../access/signInData';
import { Notice } from '../../access/controls';
import { CheckField } from '../../access/fields';
import { IconTile } from '../../ui/Chip';
import type { IdpWizard } from './useIdpWizard';

export function StepReview({ wizard }: { wizard: IdpWizard }) {
  const { form, local, isSaml, testResult, stale, ruleChanges, domains, foundGroups } = wizard;
  const checks = testResult?.checks ?? [];
  const passed = checks.filter((c) => c.status === 'pass').length;
  const clean = testResult?.overallStatus === 'passed';
  const target =
    form.provider === 'gcp_cloud_identity'
      ? form.gcpDomain.trim() || form.gcpCustomerId.trim() || 'Google Workspace'
      : form.provider === 'entra_id'
        ? form.entraTenantId.trim() || form.entraIssuerUrl.trim()
        : form.provider === 'generic_oidc'
          ? form.oidcIssuerUrl.trim()
          : form.provider === 'saml_sso'
            ? form.samlEntityId.trim() || form.samlSsoUrl.trim()
            : '';
  const changes = [
    ruleChanges.added > 0 ? `${ruleChanges.added} new` : '',
    ruleChanges.updated > 0 ? `${ruleChanges.updated} changed` : '',
    ruleChanges.removed > 0 ? `${ruleChanges.removed} removed` : '',
  ].filter(Boolean);
  const byGroups = !local && form.roleManagementMode === 'idp_group_mapped';
  const facts: Array<{ icon: LucideIcon; label: string; value: string; note?: string }> = [
    { icon: KeyRound, label: 'Provider', value: form.name, note: wizard.oktaPreset ? 'Okta (OIDC)' : sourceTypeLabel(form.provider) },
    { icon: ListOrdered, label: 'Precedence', value: form.isPrimary ? 'Primary source' : 'Secondary source', note: `Priority ${form.priority}` },
    {
      icon: Link2,
      label: 'Target',
      value: local ? 'Console-managed' : target || 'Not configured',
      note: [
        domains.domains.length > 0 ? domains.domains.map((d) => `@${d}`).join(', ') : '',
        !local && !isSaml && form.clientSecretRef.trim() ? 'Secret Manager reference configured' : '',
      ]
        .filter(Boolean)
        .join(' · ') || undefined,
    },
    {
      icon: Users,
      label: 'New SSO users',
      value: byGroups
        ? form.unmappedUserPolicy === 'deny'
          ? 'Must match a group rule'
          : 'Assign to default team'
        : 'Assign to default team',
      note:
        byGroups && form.unmappedUserPolicy === 'deny'
          ? undefined
          : form.defaultTeamId
            ? wizard.teamName(form.defaultTeamId)
            : 'First active team',
    },
    {
      icon: RefreshCw,
      label: 'Sync',
      value: isSaml ? 'On sign-in (or SCIM)' : `Every ${form.syncInterval} minutes`,
      note: form.autoOffboard ? 'Automatic offboarding enabled' : 'Manual offboarding',
    },
    {
      icon: Split,
      label: 'Roles',
      value: local
        ? 'Managed in console'
        : byGroups
          ? `From groups (${pluralize(wizard.rules.length, 'rule')})`
          : 'Managed in console',
      note: byGroups ? changes.join(', ') || 'No changes' : 'Assigned on the People page',
    },
  ];
  return (
    <div className="space-y-5">
      {wizard.applyError ? (
        <Notice tone="bad" icon={CircleAlert} role="alert" testId="wizard-apply-error">
          {wizard.applyError}
        </Notice>
      ) : null}
      {testResult && !stale ? (
        <Notice tone={clean ? 'good' : 'warn'} icon={clean ? CircleCheck : TriangleAlert} testId="wizard-review-verification-stamp">
          <strong className="font-semibold">{clean ? 'The preflight test passed.' : 'The preflight test passed with warnings.'}</strong>{' '}
          {passed} of {checks.length} checks{foundGroups.length > 0 ? `, ${pluralize(foundGroups.length, 'group')} found` : ''}.
        </Notice>
      ) : null}

      <dl className="grid gap-x-6 gap-y-5 sm:grid-cols-2 lg:grid-cols-3">
        {facts.map((f) => (
          <div key={f.label} className="flex min-w-0 gap-3">
            <IconTile icon={f.icon} />
            <div className="min-w-0">
              <dt className="text-caption text-muted">{f.label}</dt>
              <dd className="text-body font-semibold break-words text-ink">{f.value}</dd>
              {f.note ? <dd className="text-small text-mid">{f.note}</dd> : null}
            </div>
          </div>
        ))}
      </dl>

      {local || isSaml ? null : (
        <div className="border-t border-line pt-4">
          <CheckField
            id="wizard-run-initial-sync"
            testId="wizard-run-initial-sync"
            checked={wizard.syncAfter}
            onChange={wizard.setSyncAfter}
            hint={testResult?.directorySyncMode === 'directory_api_live' ? 'Directory read access verified.' : undefined}
          >
            Run initial directory sync after saving
          </CheckField>
        </div>
      )}
    </div>
  );
}
