import type { FastifyInstance } from 'fastify';
import {
  CreateIdpGroupMappingInputSchema,
  RevokeUserInputSchema,
  UpdateIdpConfigInputSchema,
  UpdateIdpGroupMappingInputSchema,
  type RevokeUserResponse,
} from '@agy/shared';
import { parseOrReply, type AppServices } from './context.js';

export function registerIdentityRoutes(app: FastifyInstance, services: AppServices): void {
  // IdP Configuration (Entra ID / GCP Cloud Identity)
  app.get('/api/v1/identity/config', async () => {
    return services.repo.getIdpConfig();
  });

  app.put('/api/v1/identity/config', async (req, reply) => {
    const input = parseOrReply(UpdateIdpConfigInputSchema, req.body, reply);
    if (!input) return;
    return services.repo.upsertIdpConfig(input);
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
    return updated;
  });

  app.delete<{ Params: { id: string } }>('/api/v1/identity/mappings/:id', async (req, reply) => {
    const deleted = await services.repo.deleteIdpGroupMapping(req.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'Group mapping not found', code: 'NOT_FOUND' });
    }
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

  // Directory Sync (runs live IdP reconciliation & offboarding revocation)
  app.post('/api/v1/identity/sync', async () => {
    return services.idpAdapter.runDirectorySync(
      services.repo,
      services.litellmClient,
      services.budgetEngine,
      services.config,
      services.idpDirectorySync,
    );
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

      const revokedAt = new Date().toISOString();
      const revokedKeys = await services.repo.revokeAllUserKeys(
        user.userId,
        input.reason,
        revokedAt,
      );

      const nextStatus = input.offboard ? 'offboarded' : 'suspended';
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
