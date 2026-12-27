import { useMemo, useState } from 'react';
import type { DiscoveredIdpGroup, IdpConfig, IdpGroupMapping, IdpRoleManagementMode, IdpSourceConfig } from '@agy/shared';
import { Plus, Search, Split, Trash2, TriangleAlert } from 'lucide-react';
import {
  deleteIdpMapping,
  discoverIdentityGroups,
  discoverSourceGroups,
  updateIdpConfig,
  updateIdpSource,
  type DiscoverIdentityGroupsResponse,
} from '../../api/client';
import { formatIdpProviderLabel, formatRoleLabel, formatSyncModeLabel, pluralize } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { BarList } from '../ui/Bars';
import { Chip } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { EmptyNote } from '../ui/Page';
import { Segmented } from '../ui/KpiTabs';
import { MenuButton } from '../ui/Menu';
import { Table, Th } from '../ui/Table';
import { GroupRuleDrawer, type GroupRuleTarget } from './GroupRuleDrawer';
import { FilterSelect, FoldCard, Notice } from './controls';
import type { BusinessUnitOption, DetailedIdpSyncResult } from './signInData';
import { useWhen } from './useWhen';

/**
 * Finds group mapping IDs that share an identical priority within the same identity provider
 * while targeting different teams, which causes ambiguous tie-breaking when a user belongs to both.
 */
export function findPriorityTieMappingIds(
  mappings: readonly IdpGroupMapping[],
): ReadonlySet<string> {
  const buckets = new Map<string, IdpGroupMapping[]>();
  for (const m of mappings) {
    const key = `${m.sourceId ?? m.idpProvider}::${m.priority}`;
    const list = buckets.get(key) ?? [];
    list.push(m);
    buckets.set(key, list);
  }
  const tied = new Set<string>();
  for (const bucket of buckets.values()) {
    const distinctTeams = new Set(bucket.map((m) => m.teamId));
    if (distinctTeams.size > 1) {
      for (const m of bucket) tied.add(m.mappingId);
    }
  }
  return tied;
}

export interface GroupRulesProps {
  sources: IdpSourceConfig[];
  primarySource: IdpSourceConfig | null;
  config: IdpConfig | null;
  mappings: IdpGroupMapping[];
  activeRoleMode: IdpRoleManagementMode;
  primaryOrgId: string | null;
  businessUnits: BusinessUnitOption[];
  canManageIdentity: boolean;
  syncing: boolean;
  lastSyncResult: DetailedIdpSyncResult | null;
  onOpenPreview: () => void;
  onRunSync: (dryRun: boolean, sourceId?: string) => Promise<void>;
  onRefreshAll: () => Promise<void>;
  /** Optional initial open state (helpful for tests). */
  defaultOpen?: boolean;
}

/** Which sign-in group gives which team and role. */
export function GroupRulesCard({
  sources,
  primarySource,
  config,
  mappings,
  activeRoleMode,
  primaryOrgId,
  businessUnits,
  canManageIdentity,
  syncing,
  lastSyncResult,
  onOpenPreview,
  onRunSync,
  onRefreshAll,
  defaultOpen = false,
}: GroupRulesProps) {
  const { pushToast } = useToast();
  const when = useWhen();
  const fromGroups = activeRoleMode === 'idp_group_mapped';
  const [open, setOpen] = useState(defaultOpen);
  const sourceById = useMemo(() => new Map(sources.map((s) => [s.sourceId, s])), [sources]);
  const [savingRoleMode, setSavingRoleMode] = useState(false);
  const [mappingSourceFilter, setMappingSourceFilter] = useState<string>('all');
  const [discovering, setDiscovering] = useState(false);
  const [discoverResult, setDiscoverResult] = useState<DiscoverIdentityGroupsResponse | null>(null);
  const [editing, setEditing] = useState<GroupRuleTarget | null>(null);
  const [mappingToDelete, setMappingToDelete] = useState<IdpGroupMapping | null>(null);
  const [deletingMapping, setDeletingMapping] = useState(false);

  const filteredMappings = useMemo(() => {
    if (mappingSourceFilter === 'all') return mappings;
    const selectedSrc = sourceById.get(mappingSourceFilter);
    return mappings.filter((m) => {
      if (m.sourceId) return m.sourceId === mappingSourceFilter;
      return Boolean(selectedSrc && selectedSrc.isPrimary && m.idpProvider === selectedSrc.provider);
    });
  }, [mappings, mappingSourceFilter, sourceById]);

  const discoveredGroups: DiscoveredIdpGroup[] = discoverResult?.groups ?? [];

  async function handleChangeRoleMode(nextMode: IdpRoleManagementMode) {
    if (!canManageIdentity || savingRoleMode || nextMode === activeRoleMode) return;
    setSavingRoleMode(true);
    try {
      await updateIdpConfig({ roleManagementMode: nextMode });
      if (primarySource) {
        await updateIdpSource(primarySource.sourceId, { roleManagementMode: nextMode }).catch(
          () => {},
        );
      }
      pushToast({
        variant: 'success',
        title:
          nextMode === 'platform_managed'
            ? 'Roles are now managed in this console'
            : 'Roles are now assigned from identity provider groups',
      });
      await onRefreshAll();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not update role assignment mode',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setSavingRoleMode(false);
    }
  }

  async function handleDiscoverGroups() {
    if (!canManageIdentity) return;
    setDiscovering(true);
    try {
      const res =
        mappingSourceFilter !== 'all'
          ? await discoverSourceGroups(mappingSourceFilter)
          : await discoverIdentityGroups();
      setDiscoverResult(res);
      pushToast({
        variant: res.warning || res.actionRequired ? 'warning' : 'success',
        title:
          res.groups.length > 0
            ? `Found ${pluralize(res.groups.length, 'group')}`
            : `Group discovery finished (${formatSyncModeLabel(res.syncMode)})`,
        description: res.warning ?? 'Select a group to create a mapping rule.',
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Group discovery failed',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setDiscovering(false);
    }
  }

  async function handleConfirmDeleteMapping() {
    if (!mappingToDelete || !canManageIdentity) return;
    const m = mappingToDelete;
    setDeletingMapping(true);
    try {
      await deleteIdpMapping(m.mappingId);
      setMappingToDelete(null);
      pushToast({ variant: 'info', title: `Removed rule "${m.idpGroupName}"` });
      await onRefreshAll();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not delete rule',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setDeletingMapping(false);
    }
  }

  const roleCounts = [...new Map(filteredMappings.map((m) => [m.assignedRole, 0])).keys()]
    .map((role) => ({ role, count: filteredMappings.filter((m) => m.assignedRole === role).length }))
    .sort((a, b) => b.count - a.count);
  const tiedMappingIds = useMemo(
    () => findPriorityTieMappingIds(filteredMappings),
    [filteredMappings],
  );
  const syncTieCount = lastSyncResult?.priorityTieWarnings ?? 0;
  const syncMultiGroupCount = lastSyncResult?.multiGroupMatches ?? 0;

  return (
    <>
      <FoldCard
        testId="disclosure-group-mappings"
        icon={Split}
        tone={tiedMappingIds.size > 0 || syncTieCount > 0 ? 'warn' : 'blue'}
        title="Group rules"
        badge={
          tiedMappingIds.size > 0 || syncTieCount > 0 ? (
            <Chip tone="warn" icon={TriangleAlert}>
              Priority tie
            </Chip>
          ) : null
        }
        finding={
          fromGroups
            ? `**${pluralize(mappings.length, 'group')}** mapped${tiedMappingIds.size > 0 ? ' · priority tie detected' : ''}.`
            : `Off.${mappings.length > 0 ? ` ${pluralize(mappings.length, 'rule')} saved.` : ''}`
        }
        open={open}
        onToggle={setOpen}
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Segmented<IdpRoleManagementMode>
              label="Role assignment"
              value={activeRoleMode}
              onChange={(mode) => canManageIdentity && void handleChangeRoleMode(mode)}
              options={[
                { id: 'platform_managed', label: 'Manage in console', testId: 'role-mode-platform-managed' },
                { id: 'idp_group_mapped', label: 'Identity provider groups', testId: 'role-mode-idp-group-mapped' },
              ]}
            />
            <div className="flex flex-wrap items-center gap-2">
              {sources.length > 1 ? (
                <FilterSelect
                  testId="mappings-source-filter"
                  label="Filter rules by identity provider"
                  value={mappingSourceFilter}
                  onChange={setMappingSourceFilter}
                  options={[{ value: 'all', label: 'All identity providers' }, ...sources.map((s) => ({ value: s.sourceId, label: s.name }))]}
                />
              ) : null}
              {canManageIdentity ? (
                <>
                  <button
                    type="button"
                    data-testid="btn-discover-idp-groups"
                    disabled={discovering}
                    onClick={() => void handleDiscoverGroups()}
                    className="ledger-btn-secondary"
                  >
                    <Search className="size-3.5 text-muted" strokeWidth={1.75} aria-hidden="true" />
                    {discovering ? 'Discovering…' : 'Discover groups'}
                  </button>
                  <button
                    type="button"
                    data-testid="btn-dryrun-idp-sync"
                    disabled={syncing}
                    onClick={() => void onRunSync(true, mappingSourceFilter !== 'all' ? mappingSourceFilter : undefined)}
                    className="ledger-btn-secondary"
                  >
                    Preview sync
                  </button>
                  <button type="button" data-testid="btn-add-mapping" onClick={() => setEditing({})} className="ledger-btn-secondary">
                    <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
                    Add rule
                  </button>
                </>
              ) : null}
            </div>
          </div>

          {discoverResult ? (
            <Notice testId="idp-discover-banner" tone={discoverResult.warning || discoverResult.actionRequired ? 'warn' : 'info'}>
              <p>
                <strong className="font-semibold">Found {pluralize(discoverResult.groups.length, 'group')}</strong>{' '}
                <span className="text-mid">({formatSyncModeLabel(discoverResult.syncMode)})</span>
              </p>
              {discoverResult.warning ? <p className="text-mid">{discoverResult.warning}</p> : null}
              {discoverResult.actionRequired ? <p className="text-warn">{discoverResult.actionRequired}</p> : null}
              {discoverResult.controlPlaneServiceAccountEmail ? (
                <p className="font-code text-caption break-all text-muted">{discoverResult.controlPlaneServiceAccountEmail}</p>
              ) : null}
              {discoverResult.groups.length > 0 ? (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {discoverResult.groups.map((g) => (
                    <button
                      key={`${g.provider}-${g.groupId}`}
                      type="button"
                      onClick={() => setEditing({ group: g })}
                      className="inline-flex min-h-10 items-center gap-1 rounded-lg border border-line bg-card px-2.5 text-caption font-medium text-ink transition-colors hover:border-plot hover:text-plot sm:min-h-7"
                    >
                      <Plus className="size-3" strokeWidth={2} aria-hidden="true" />
                      {g.displayName}
                    </button>
                  ))}
                </div>
              ) : null}
            </Notice>
          ) : null}

          {lastSyncResult?.dryRun ? (
            <Notice
              testId="idp-sync-banner"
              action={
                <button type="button" data-testid="btn-open-dryrun-diff" onClick={onOpenPreview} className="ledger-btn-secondary ledger-btn-sm">
                  Review {pluralize(lastSyncResult.plannedActions?.length ?? 0, 'change')}
                </button>
              }
            >
              Preview from {when.time(lastSyncResult.syncedAt)}: {lastSyncResult.plannedCreates ?? 0} to add,{' '}
              {lastSyncResult.plannedUpdates ?? 0} to update, {lastSyncResult.plannedOffboards ?? 0} to offboard
              {syncMultiGroupCount > 0 ? ` · ${pluralize(syncMultiGroupCount, 'multi-group match', 'multi-group matches')}` : ''}
              {syncTieCount > 0 ? ` · ${pluralize(syncTieCount, 'priority tie')}` : ''}
            </Notice>
          ) : null}

          {tiedMappingIds.size > 0 || syncTieCount > 0 ? (
            <Notice tone="warn" icon={TriangleAlert} testId="group-rules-priority-tie-warning">
              <strong className="font-semibold">Priority tie across group rules.</strong> When a
              person belongs to multiple groups with the same priority, the higher role wins as their
              primary home team and other matched teams are added as secondary memberships. Set
              distinct priorities to choose the primary team explicitly.
            </Notice>
          ) : null}

          {filteredMappings.length === 0 ? (
            <EmptyNote title="No group rules yet" body="Discover groups from your identity provider, or add a rule manually." />
          ) : (
            <div className="grid items-start gap-5 lg:grid-cols-[220px_minmax(0,1fr)]">
              <div className="pt-1">
                <p className="mb-3 text-small font-semibold text-secondary-ink">Rules by role</p>
                <BarList
                  label="Group rules by role"
                  items={roleCounts.map((r) => ({ id: r.role, label: formatRoleLabel(r.role), value: r.count, display: String(r.count) }))}
                />
              </div>
              <div className="min-w-0">
                <Table label="Group rules" minWidth={680}>
                  <thead>
                    <tr>
                      <Th>Group</Th>
                      <Th>Team</Th>
                      <Th>Role</Th>
                      <Th align="right">Priority</Th>
                      {canManageIdentity ? <Th align="right">Action</Th> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {filteredMappings.map((m) => (
                      <tr key={m.mappingId} data-testid={`mapping-row-${m.mappingId}`}>
                        <td className="max-w-[260px]">
                          <p className="font-medium text-ink">{m.idpGroupName}</p>
                          <p className="truncate font-code text-caption text-muted" title={`${formatIdpProviderLabel(m.idpProvider)}: ${m.idpGroupId}`}>
                            {m.idpGroupId}
                          </p>
                        </td>
                        <td>
                          <p className="text-ink">{m.teamName ?? m.teamId}</p>
                          <p className="text-caption text-muted">{m.buName ?? m.buId}</p>
                        </td>
                        <td className="whitespace-nowrap">
                          <Chip tone={m.assignedRole === 'developer' ? 'plain' : 'blue'}>{formatRoleLabel(m.assignedRole)}</Chip>
                        </td>
                        <td className="text-right font-mono-tabular text-mid">
                          <span className="inline-flex items-center justify-end gap-1.5">
                            {tiedMappingIds.has(m.mappingId) ? (
                              <Chip
                                tone="warn"
                                icon={TriangleAlert}
                                title="Another rule targets a different team with this same priority"
                              >
                                Priority tie
                              </Chip>
                            ) : null}
                            <span>{m.priority}</span>
                          </span>
                        </td>
                        {canManageIdentity ? (
                          <td className="text-right whitespace-nowrap">
                            <MenuButton
                              label={`Actions for ${m.idpGroupName}`}
                              icon
                              items={[
                                { id: 'edit', label: 'Edit rule', onSelect: () => setEditing({ rule: m }) },
                                { id: 'delete', label: 'Delete rule', icon: Trash2, danger: true, onSelect: () => setMappingToDelete(m) },
                              ]}
                            />
                          </td>
                        ) : null}
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </div>
            </div>
          )}
        </div>
      </FoldCard>

      <GroupRuleDrawer
        target={editing}
        sources={sources}
        preferredSource={(mappingSourceFilter !== 'all' ? sourceById.get(mappingSourceFilter) : null) ?? null}
        primarySource={primarySource}
        fallbackProvider={config?.activeProvider ?? 'gcp_cloud_identity'}
        discoveredGroups={discoveredGroups}
        primaryOrgId={primaryOrgId}
        businessUnits={businessUnits}
        onClose={() => setEditing(null)}
        onSaved={onRefreshAll}
      />

      {mappingToDelete ? (
        <Dialog
          title={`Delete "${mappingToDelete.idpGroupName}"?`}
          busy={deletingMapping}
          onClose={() => setMappingToDelete(null)}
          testId="delete-mapping-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={deletingMapping}
                onClick={() => setMappingToDelete(null)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid={`confirm-delete-mapping-${mappingToDelete.mappingId}`}
                disabled={deletingMapping}
                onClick={() => void handleConfirmDeleteMapping()}
                className="ledger-btn-danger"
              >
                {deletingMapping ? 'Deleting…' : 'Delete rule'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            Users in{' '}
            <strong className="font-semibold text-ink">{mappingToDelete.idpGroupName}</strong> will
            no longer be assigned automatically by this rule on future sign-ins or syncs.
          </p>
        </Dialog>
      ) : null}
    </>
  );
}
