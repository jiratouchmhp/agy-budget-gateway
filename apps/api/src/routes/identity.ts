import type { FastifyInstance } from 'fastify';
import {
  CreateIdpGroupMappingInputSchema,
  RevokeUserInputSchema,
  UpdateIdpConfigInputSchema,
  UpdateIdpGroupMappingInputSchema,
  type RevokeUserResponse,
} from '@agy/shared';
import {
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  wouldLeaveZeroActiveOrgAdmins,
  type AppServices,
} from './context.js';

export function registerIdentityRoutes(app: FastifyInstance, services: AppServices): void {
  // IdP Configuration (Entra ID / GCP Cloud Identity)
  app.get('/api/v1/identity/config', async () => {
    return services.repo.getIdpConfig();
  });

  app.put('/api/v1/identity/config', async (req, reply) => {
    const input = parseOrReply(UpdateIdpConfigInputSchema, req.body, reply);
    if (!input) return;
    const before = await services.repo.getIdpConfig();
    const updated = await services.repo.upsertIdpConfig(input);
    await recordAdminAudit(services, req, {
      action: 'idp.config_update',
      targetType: 'idp_config',
      targetId: updated.activeProvider,
      summary: `Updated IdP configuration (provider=${updated.activeProvider}, autoOffboard=${updated.autoOffboardEnabled})`,
      before: {
        activeProvider: before.activeProvider,
        gcpDomain: before.gcpDomain,
        gcpCustomerId: before.gcpCustomerId,
        autoOffboardEnabled: before.autoOffboardEnabled,
        unmappedUserPolicy: before.unmappedUserPolicy,
      },
      after: {
        activeProvider: updated.activeProvider,
        gcpDomain: updated.gcpDomain,
        gcpCustomerId: updated.gcpCustomerId,
        autoOffboardEnabled: updated.autoOffboardEnabled,
        unmappedUserPolicy: updated.unmappedUserPolicy,
      },
    });
    return updated;
  });

  // Group -> BU / Team / Role Mapping CRUD
  app.get('/api/v1/identity/mappings', async () => {
    const mappings = await services.repo.listIdpGroupMappings();
    return { mappings };
  });

  app.post('/api/v1/identity/mappings', async (req, reply) => {
    const input = parseOrReply(CreateIdpGroupMappingInputSchema, req.body, reply);
    if (!input) return;

    const team = await services.repo.getTeam(input.teamId);
    if (!team) {
      return reply.code(404).send({ error: `Team '${input.teamId}' not found`, code: 'TEAM_NOT_FOUND' });
    }
    const created = await services.repo.createIdpGroupMapping({
      ...input,
      orgId: team.orgId,
      buId: team.buId,
    });
    await recordAdminAudit(services, req, {
      action: 'idp.mapping_create',
      targetType: 'idp_mapping',
      targetId: created.mappingId,
      summary: `Mapped IdP group '${created.idpGroupName}' -> team '${team.name}' (${created.assignedRole})`,
      after: created,
    });
    return reply.code(201).send(created);
  });

  app.patch<{ Params: { id: string } }>('/api/v1/identity/mappings/:id', async (req, reply) => {
    const input = parseOrReply(UpdateIdpGroupMappingInputSchema, req.body, reply);
    if (!input) return;

    const existing = await services.repo.getIdpGroupMapping(req.params.id);
    if (!existing) {
      return reply.code(404).send({ error: 'Group mapping not found', code: 'NOT_FOUND' });
    }

    const patch = { ...input };
    if (patch.teamId) {
      const targetTeam = await services.repo.getTeam(patch.teamId);
      if (!targetTeam) {
        return reply.code(404).send({ error: `Team '${patch.teamId}' not found`, code: 'TEAM_NOT_FOUND' });
      }
      patch.buId = targetTeam.buId;
    } else if (patch.buId) {
      const targetBu = await services.repo.getBusinessUnit(patch.buId);
      if (!targetBu) {
        return reply.code(404).send({ error: `Business unit '${patch.buId}' not found`, code: 'BU_NOT_FOUND' });
      }
      const currentTeam = await services.repo.getTeam(existing.teamId);
      if (currentTeam && currentTeam.buId !== targetBu.buId) {
        return reply.code(400).send({
          error: `Cannot assign buId '${targetBu.buId}' while mapping targets team '${currentTeam.teamId}' (belongs to '${currentTeam.buId}'). Reassign teamId as well.`,
          code: 'BU_TEAM_MISMATCH',
        });
      }
    }

    const updated = await services.repo.updateIdpGroupMapping(req.params.id, patch);
    if (!updated) {
      return reply.code(404).send({ error: 'Group mapping not found', code: 'NOT_FOUND' });
    }
    await recordAdminAudit(services, req, {
      action: 'idp.mapping_update',
      targetType: 'idp_mapping',
      targetId: updated.mappingId,
      summary: `Updated IdP mapping '${updated.idpGroupName}' (${updated.assignedRole})`,
      before: existing,
      after: updated,
    });
    return updated;
  });

  app.delete<{ Params: { id: string } }>('/api/v1/identity/mappings/:id', async (req, reply) => {
    const existing = await services.repo.getIdpGroupMapping(req.params.id);
    const deleted = await services.repo.deleteIdpGroupMapping(req.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'Group mapping not found', code: 'NOT_FOUND' });
    }
    await recordAdminAudit(services, req, {
      action: 'idp.mapping_delete',
      targetType: 'idp_mapping',
      targetId: req.params.id,
      summary: `Deleted IdP mapping '${existing?.idpGroupName ?? req.params.id}'`,
      before: existing,
    });
    return { deleted: true, mappingId: req.params.id };
  });

  // Discover live IdP groups (Google Cloud Identity Groups API / Microsoft Entra Graph API)
  app.get('/api/v1/identity/discover-groups', async () => {
    const idpConfig = await services.repo.getIdpConfig();
    const result = await services.idpDirectorySync.discoverGroups(idpConfig);
    return {
      provider: idpConfig.activeProvider,
      syncMode: result.syncMode,
      groups: result.groups,
      warning: result.warning,
      actionRequired: result.actionRequired,
      controlPlaneServiceAccountEmail: result.serviceAccountEmail,
    };
  });

  // Directory Sync (runs live IdP reconciliation & offboarding revocation; supports ?dryRun=true)
  app.post('/api/v1/identity/sync', async (req) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const dryRun =
      String(q.dryRun ?? body.dryRun ?? 'false').toLowerCase() === 'true';
    const forceOffboard =
      String(q.forceOffboard ?? body.forceOffboard ?? 'false').toLowerCase() === 'true';

    const result = await services.idpAdapter.runDirectorySync(
      services.repo,
      services.litellmClient,
      services.budgetEngine,
      services.config,
      services.idpDirectorySync,
      { dryRun, forceOffboard },
    );

    if (!dryRun) {
      await recordAdminAudit(services, req, {
        action: 'idp.sync',
        targetType: 'idp',
        targetId: result.provider,
        summary: `Directory sync (${result.syncMode}): created=${result.usersCreated}, updated=${result.usersUpdated}, offboarded=${result.usersOffboarded}, keysRevoked=${result.keysRevoked}`,
        after: {
          groupsDiscovered: result.groupsDiscovered,
          usersCreated: result.usersCreated,
          usersUpdated: result.usersUpdated,
          usersOffboarded: result.usersOffboarded,
          keysRevoked: result.keysRevoked,
          truncated: result.truncated ?? false,
          offboardSkippedReason: result.offboardSkippedReason ?? null,
        },
      });
    }
    return result;
  });

  // Instant User Offboard & Revoke All Virtual Keys
  app.post<{ Params: { userId: string } }>(
    '/api/v1/identity/users/:userId/revoke',
    async (req, reply) => {
      const input = parseOrReply(RevokeUserInputSchema, req.body ?? {}, reply);
      if (!input) return;

      const user = await services.repo.getUser(req.params.userId);
      if (!user) {
        return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
      }

      const authUser = getAuthenticatedUser(req);
      if (authUser?.role === 'bu_admin') {
        if (user.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only offboard or revoke users in their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (user.role === 'org_admin') {
          return reply.code(403).send({
            error: 'BU admins cannot offboard or suspend an organization administrator',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
      }

      if (authUser && authUser.userId === user.userId) {
        return reply.code(409).send({
          error: 'Administrators cannot revoke or offboard their own account.',
          code: 'SELF_OFFBOARD_FORBIDDEN',
        });
      }

      const nextStatus = input.offboard ? 'offboarded' : 'suspended';
      if (
        await wouldLeaveZeroActiveOrgAdmins(services, user.userId, user.role, nextStatus)
      ) {
        return reply.code(409).send({
          error:
            'Cannot suspend or offboard the last active organization administrator.',
          code: 'LAST_ORG_ADMIN_PROTECTED',
        });
      }

      const revokedAt = new Date().toISOString();
      const revokedKeys = await services.repo.revokeAllUserKeys(
        user.userId,
        input.reason,
        revokedAt,
      );

      const updatedUser = await services.repo.updateUser(user.userId, {
        status: nextStatus,
      });
      if (updatedUser) {
        await services.budgetEngine.syncUserIdentityToRedis(updatedUser);
      }

      let firstDeleteError: unknown = null;
      for (const key of revokedKeys) {
        try {
          await services.litellmClient.deleteKey(key.litellmKeyHash);
        } catch (err) {
          if (!firstDeleteError) firstDeleteError = err;
        }
      }
      if (firstDeleteError) {
        throw firstDeleteError;
      }

      await recordAdminAudit(services, req, {
        action: input.offboard ? 'user.offboard' : 'user.suspend',
        targetType: 'user',
        targetId: user.userId,
        summary: `${input.offboard ? 'Offboarded' : 'Suspended'} '${user.email}' and revoked ${revokedKeys.length} key(s) (${input.reason})`,
        before: { status: user.status },
        after: { status: updatedUser?.status ?? nextStatus, revokedKeysCount: revokedKeys.length, reason: input.reason },
      });

      const response: RevokeUserResponse = {
        userId: user.userId,
        email: user.email,
        status: updatedUser?.status ?? nextStatus,
        revokedKeysCount: revokedKeys.length,
        revokedAt,
        reason: input.reason,
      };
      return response;
    },
  );
}
