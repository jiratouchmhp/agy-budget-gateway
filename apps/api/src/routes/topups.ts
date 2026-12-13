import type { FastifyInstance } from 'fastify';
import {
  CreateTopUpInputSchema,
  DecideTopUpInputSchema,
  EmergencyTopUpInputSchema,
  TopUpsQuerySchema,
} from '@agy/shared';
import { parseOrReply, type AppServices } from './context.js';

export function registerTopUpRoutes(app: FastifyInstance, services: AppServices): void {
  // List Top-Up requests
  app.get('/api/v1/topups', async (req, reply) => {
    const query = parseOrReply(TopUpsQuerySchema, req.query, reply);
    if (!query) return;
    const topups = await services.repo.listTopUpRequests(query);
    return { topups };
  });

  // Submit a new Top-Up request
  app.post('/api/v1/topups', async (req, reply) => {
    const input = parseOrReply(CreateTopUpInputSchema, req.body, reply);
    if (!input) return;

    let requesterUserId = input.requesterUserId;
    if (!requesterUserId) {
      if (input.scopeType === 'user') {
        requesterUserId = input.scopeId;
      } else {
        const allUsers = await services.repo.listUsers();
        const fallback = allUsers[0];
        if (!fallback) {
          return reply.code(400).send({ error: 'requesterUserId is required', code: 'MISSING_REQUESTER' });
        }
        requesterUserId = fallback.userId;
      }
    }

    const requester = await services.repo.getUser(requesterUserId);
    if (!requester) {
      return reply.code(404).send({ error: 'Requester user not found', code: 'USER_NOT_FOUND' });
    }

    const policy = await services.repo.getBudgetPolicy(input.scopeType, input.scopeId);
    if (!policy) {
      return reply.code(404).send({
        error: `Budget policy for ${input.scopeType}:${input.scopeId} not found`,
        code: 'SCOPE_NOT_FOUND',
      });
    }

    const created = await services.repo.createTopUpRequest({
      requesterUserId,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      requestedUsd: input.requestedUsd,
      durationDays: input.durationDays,
      justification: input.justification,
      status: 'pending',
    });

    return reply.code(201).send(created);
  });

  // Approve or Reject a pending Top-Up request (immediately unlocks blocked scopes!)
  app.post<{ Params: { id: string } }>('/api/v1/topups/:id/decide', async (req, reply) => {
    const input = parseOrReply(DecideTopUpInputSchema, req.body, reply);
    if (!input) return;

    const existing = await services.repo.getTopUpRequest(req.params.id);
    if (!existing) {
      return reply.code(404).send({ error: 'Top-up request not found', code: 'NOT_FOUND' });
    }
    if (existing.status !== 'pending') {
      return reply.code(409).send({
        error: `Top-up request is already '${existing.status}'`,
        code: 'ALREADY_DECIDED',
      });
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const approverEmail = input.approverEmail ?? 'priya.nair@acme-fin.internal';
    let expiresAt: string | null = null;
    let updatedPolicy = null;

    if (input.decision === 'approved') {
      expiresAt = new Date(now.getTime() + existing.durationDays * 86_400_000).toISOString();
      updatedPolicy = await services.repo.applyTopUpToPolicy(
        existing.scopeType,
        existing.scopeId,
        existing.requestedUsd,
        expiresAt,
        approverEmail,
      );
      if (updatedPolicy) {
        await services.budgetEngine.syncPolicyToRedis(updatedPolicy);
      }
    }

    const updatedTopup = await services.repo.updateTopUpDecision(existing.requestId, {
      status: input.decision,
      approverEmail,
      decisionNote: input.decisionNote ?? null,
      decidedAt: nowIso,
      expiresAt,
    });

    return {
      topup: updatedTopup,
      policy: updatedPolicy,
    };
  });

  // 1-Click Ops Emergency Ad-Hoc Top-Up (bypasses approval queue, logs audit record)
  app.post('/api/v1/topups/emergency', async (req, reply) => {
    const input = parseOrReply(EmergencyTopUpInputSchema, req.body, reply);
    if (!input) return;

    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + input.durationDays * 86_400_000).toISOString();
    const operatorEmail = input.operatorEmail ?? 'ops-oncall@acme-fin.internal';

    const updatedPolicy = await services.repo.applyTopUpToPolicy(
      input.scopeType,
      input.scopeId,
      input.amountUsd,
      expiresAt,
      operatorEmail,
    );
    if (!updatedPolicy) {
      return reply.code(404).send({
        error: `Budget policy for ${input.scopeType}:${input.scopeId} not found`,
        code: 'SCOPE_NOT_FOUND',
      });
    }
    await services.budgetEngine.syncPolicyToRedis(updatedPolicy);

    // Record an auto-approved audit entry for user/team/bu scopes
    let auditRecord = null;
    if (input.scopeType !== 'org') {
      let requesterUserId: string | undefined;
      if (input.scopeType === 'user') {
        requesterUserId = input.scopeId;
      } else {
        const opUser = await services.repo.getUserByEmail(operatorEmail);
        const users = opUser ? [opUser] : await services.repo.listUsers();
        requesterUserId = users[0]?.userId;
      }
      if (requesterUserId) {
        auditRecord = await services.repo.createTopUpRequest({
          requesterUserId,
          scopeType: input.scopeType,
          scopeId: input.scopeId,
          requestedUsd: input.amountUsd,
          durationDays: input.durationDays,
          justification: `[OPS EMERGENCY TOP-UP] ${input.reason}`,
          status: 'approved',
          approverEmail: operatorEmail,
          decisionNote: 'Granted immediately via Ops emergency top-up.',
          decidedAt: nowIso,
          expiresAt,
          createdAt: nowIso,
        });
      }
    }

    return reply.code(201).send({
      policy: updatedPolicy,
      topup: auditRecord,
    });
  });
}
