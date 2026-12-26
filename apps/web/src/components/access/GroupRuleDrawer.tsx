import { useEffect, useMemo, useState } from 'react';
import type { DiscoveredIdpGroup, IdpGroupMapping, IdpProvider, IdpSourceConfig, UserRole } from '@agy/shared';
import { createIdpMapping, updateIdpMapping } from '../../api/client';
import { formatIdpProviderLabel, formatRoleLabel } from '../../utils/format';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { Notice } from './controls';
import { Field, SelectField } from './fields';
import { isLocalProvider, type BusinessUnitOption } from './signInData';

export const MAPPABLE_ROLES: UserRole[] = ['developer', 'team_manager', 'bu_admin', 'finops_viewer', 'org_admin'];

/** What the drawer opens with: a rule to change, a group that was found, or nothing. */
export interface GroupRuleTarget {
  rule?: IdpGroupMapping;
  group?: DiscoveredIdpGroup;
}

const EMPTY = {
  sourceId: '',
  provider: 'gcp_cloud_identity' as IdpProvider,
  groupId: '',
  groupName: '',
  buId: '',
  teamId: '',
  role: 'developer' as UserRole,
  priority: '100',
};

/** The form behind "Add rule" and "Edit rule". */
export function GroupRuleDrawer({
  target,
  sources,
  preferredSource,
  primarySource,
  fallbackProvider,
  discoveredGroups,
  primaryOrgId,
  businessUnits,
  onClose,
  onSaved,
}: {
  target: GroupRuleTarget | null;
  sources: IdpSourceConfig[];
  preferredSource: IdpSourceConfig | null;
  primarySource: IdpSourceConfig | null;
  fallbackProvider: IdpProvider;
  discoveredGroups: DiscoveredIdpGroup[];
  primaryOrgId: string | null;
  businessUnits: BusinessUnitOption[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { pushToast } = useToast();
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rule = target?.rule ?? null;
  const set = (patch: Partial<typeof EMPTY>) => setForm((f) => ({ ...f, ...patch }));

  // Fills the form once, when the drawer opens.
  useEffect(() => {
    if (!target) return;
    setError(null);
    const unit = businessUnits[0];
    if (target.rule) {
      const r = target.rule;
      const ofProvider = sources.filter((s) => s.provider === r.idpProvider);
      setForm({
        sourceId: r.sourceId ?? (ofProvider.find((s) => s.isPrimary) ?? ofProvider[0])?.sourceId ?? '',
        provider: r.idpProvider,
        groupId: r.idpGroupId,
        groupName: r.idpGroupName,
        buId: r.buId,
        teamId: r.teamId,
        role: r.assignedRole,
        priority: String(r.priority),
      });
      return;
    }
    const source =
      preferredSource ?? (target.group ? sources.find((s) => s.provider === target.group?.provider) : null) ?? primarySource;
    setForm({
      ...EMPTY,
      sourceId: source?.sourceId ?? '',
      provider: target.group?.provider ?? source?.provider ?? fallbackProvider,
      groupId: target.group?.groupId ?? '',
      groupName: target.group?.displayName ?? '',
      buId: unit?.buId ?? '',
      teamId: unit?.teams[0]?.teamId ?? '',
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  const teams = useMemo(() => businessUnits.find((b) => b.buId === form.buId)?.teams ?? [], [businessUnits, form.buId]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!primaryOrgId) return;
    setError(null);
    setSaving(true);
    const name = form.groupName.trim();
    const shared = {
      sourceId: form.sourceId || null,
      idpGroupName: name,
      buId: form.buId,
      teamId: form.teamId,
      assignedRole: form.role,
      priority: Math.max(1, Math.min(1000, Math.round(Number(form.priority) || 100))),
    };
    try {
      if (rule) {
        await updateIdpMapping(rule.mappingId, shared);
      } else {
        await createIdpMapping({
          ...shared,
          idpProvider: sources.find((s) => s.sourceId === form.sourceId)?.provider ?? form.provider,
          idpGroupId: form.groupId.trim(),
          orgId: primaryOrgId,
        });
      }
      pushToast({ variant: 'success', title: `${rule ? 'Updated' : 'Added'} rule "${name}"` });
      onClose();
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save the rule.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <SlideOverDrawer
      open={target !== null}
      onClose={() => !saving && onClose()}
      title={rule ? `Edit ${rule.idpGroupName}` : 'Add group rule'}
      subtitle="Assigns team membership and role to users in this group."
      testId="add-mapping-drawer"
      footer={
        <>
          <button type="button" onClick={onClose} className="ledger-btn-secondary" disabled={saving}>
            Cancel
          </button>
          <button type="submit" form="add-mapping-form" data-testid="mapping-submit-btn" className="ledger-btn-primary" disabled={saving}>
            {saving ? 'Saving…' : rule ? 'Save changes' : 'Add rule'}
          </button>
        </>
      }
    >
      <form id="add-mapping-form" onSubmit={(e) => void save(e)} className="space-y-4">
        {error ? (
          <Notice tone="bad" role="alert">
            {error}
          </Notice>
        ) : null}
        <datalist id="identity-discovered-groups-list">
          {discoveredGroups.map((g) => (
            <option key={g.groupId} value={g.groupId}>
              {g.displayName}
            </option>
          ))}
        </datalist>

        {sources.length > 0 ? (
          <SelectField
            id="map-source"
            testId="map-source"
            label="Identity provider"
            value={form.sourceId}
            onChange={(sourceId) => {
              const source = sources.find((s) => s.sourceId === sourceId);
              set({ sourceId, ...(source && !rule ? { provider: source.provider } : {}) });
            }}
            options={[
              { value: '', label: 'Any provider of this type' },
              ...sources
                .filter((s) => !rule || s.provider === rule.idpProvider)
                .map((s) => ({ value: s.sourceId, label: `${s.name} (${formatIdpProviderLabel(s.provider)})` })),
            ]}
          />
        ) : null}
        <SelectField
          id="map-provider"
          label="Provider type"
          disabled={Boolean(rule) || Boolean(form.sourceId)}
          value={isLocalProvider(form.provider) ? 'standalone_local' : form.provider}
          onChange={(provider) => set({ provider: provider as IdpProvider })}
          options={[
            { value: 'gcp_cloud_identity', label: 'Google Cloud Identity' },
            { value: 'entra_id', label: 'Microsoft Entra ID' },
            { value: 'generic_oidc', label: 'OpenID Connect (OIDC)' },
            ...(form.provider === 'saml_sso' ? [{ value: 'saml_sso', label: 'SAML 2.0' }] : []),
            { value: 'standalone_local', label: 'Local accounts' },
          ]}
        />
        <Field
          id="map-group-id"
          testId="map-group-id"
          label="Group ID or email"
          look="code"
          list="identity-discovered-groups-list"
          required
          disabled={Boolean(rule)}
          placeholder="e.g. ai-sre@company.example.com"
          value={form.groupId}
          onChange={(groupId) => {
            const found = discoveredGroups.find((g) => g.groupId.toLowerCase() === groupId.trim().toLowerCase());
            set({ groupId, ...(found && !form.groupName.trim() ? { groupName: found.displayName } : {}) });
          }}
        />
        <Field
          id="map-group-name"
          testId="map-group-name"
          label="Display name"
          required
          placeholder="e.g. Platform SRE"
          value={form.groupName}
          onChange={(groupName) => set({ groupName })}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <SelectField
            id="map-bu"
            label="Business unit"
            required
            value={form.buId}
            onChange={(buId) => set({ buId, teamId: businessUnits.find((b) => b.buId === buId)?.teams[0]?.teamId ?? '' })}
            options={businessUnits.map((b) => ({ value: b.buId, label: b.name }))}
          />
          <SelectField
            id="map-team"
            label="Team"
            required
            value={form.teamId}
            onChange={(teamId) => set({ teamId })}
            options={teams.map((t) => ({ value: t.teamId, label: t.name }))}
          />
          <SelectField
            id="map-role"
            label="Role"
            value={form.role}
            onChange={(role) => set({ role: role as UserRole })}
            options={MAPPABLE_ROLES.map((r) => ({ value: r, label: formatRoleLabel(r) }))}
          />
          <Field
            id="map-priority"
            label="Priority"
            hint="Lower numbers take precedence."
            type="number"
            look="figures"
            min={1}
            max={1000}
            value={form.priority}
            onChange={(priority) => set({ priority })}
          />
        </div>
      </form>
    </SlideOverDrawer>
  );
}
