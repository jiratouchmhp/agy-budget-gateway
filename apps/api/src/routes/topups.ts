import type { FastifyInstance } from 'fastify';
import {
  CreateTopUpInputSchema,
  DecideTopUpInputSchema,
  EmergencyTopUpInputSchema,
  TopUpsQuerySchema,
  type BudgetPolicy,
} from '@agy/shared';
import { getAuthenticatedUser, parseOrReply, type AppServices } from './context.js';

export function registerTopUpRoutes(app: FastifyInstance, services: AppServices): void {
  // List Top-Up requests (developers only see their own requests)
  app.get('/api/v1/topups', async (req, reply) => {
    const query = parseOrReply(TopUpsQuerySchema, req.query, reply);
    if (!query) return;
    const authUser = getAuthenticatedUser(req);
    const effectiveQuery =
      authUser && authUser.role === 'developer'
        ? { ...query, requesterUserId: authUser.userId }
        : query;
    const topups = await services.repo.listTopUpRequests(effectiveQuery);
    return { topups };
  });

  // Submit a new Top-Up request
  app.post('/api/v1/topups', async (req, reply) => {
    const input = parseOrReply(CreateTopUpInputSchema, req.body, reply);
    if (!input) return;

    const authUser = getAuthenticatedUser(req);
    const isSelfScopedRole =
      authUser !== undefined &&
      (authUser.role === 'developer' || authUser.role === 'finops_viewer');
    if (isSelfScopedRole && authUser) {
      if (input.scopeType === 'user' && input.scopeId !== authUser.userId) {
        return reply.code(403).send({
          error: 'Non-manager users can only request personal top-ups for their own account',
          code: 'FORBIDDEN_USER_SCOPE',
        });
      }
      if (input.scopeType === 'team' && input.scopeId !== authUser.teamId) {
        return reply.code(403).send({
          error: 'Non-manager users can only request team top-ups for their own team',
          code: 'FORBIDDEN_USER_SCOPE',
        });
      }
      if (input.scopeType === 'bu' && input.scopeId !== authUser.buId) {
        return reply.code(403).send({
          error: 'Non-manager users can only request BU top-ups for their own business unit',
          code: 'FORBIDDEN_USER_SCOPE',
        });
      }
    }

    let requesterUserId = isSelfScopedRole && authUser ? authUser.userId : input.requesterUserId;
    if (!requesterUserId) {
      if (authUser) {
        requesterUserId = authUser.userId;
      } else if (input.scopeType === 'user') {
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

  // Approve or Reject a pending Top-Up request (atomic transition prevents double-credit race)
  app.post<{ Params: { id: string } }>('/api/v1/topups/:id/decide', async (req, reply) => {
    const input = parseOrReply(DecideTopUpInputSchema, req.body, reply);
    if (!input) return;

    const authUser = getAuthenticatedUser(req);
    if (authUser && authUser.role === 'team_manager') {
      const targetReq = await services.repo.getTopUpRequest(req.params.id);
      if (!targetReq) {
        return reply.code(404).send({ error: 'Top-up request not found', code: 'NOT_FOUND' });
      }
      if (targetReq.scopeType === 'bu') {
        return reply.code(403).send({
          error: 'Team managers cannot decide business unit top-up requests',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      if (targetReq.scopeType === 'team' && targetReq.scopeId !== authUser.teamId) {
        return reply.code(403).send({
          error: 'Team managers can only decide top-up requests for their own team',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      if (targetReq.scopeType === 'user') {
        const targetUser = await services.repo.getUser(targetReq.scopeId);
        if (!targetUser || targetUser.teamId !== authUser.teamId) {
          return reply.code(403).send({
            error: 'Team managers can only decide personal top-up requests for their own team members',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
      }
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const approverEmail = input.approverEmail ?? authUser?.email ?? 'org-admin@enterprise.local';

    const txResult = await services.repo.withTransaction(async () => {
      const existing = await services.repo.getTopUpRequest(req.params.id);
      if (!existing) {
        return { kind: 'not_found' as const };
      }
      if (existing.status !== 'pending') {
        return { kind: 'already_decided' as const, status: existing.status };
      }

      const expiresAt =
        input.decision === 'approved'
          ? new Date(now.getTime() + existing.durationDays * 86_400_000).toISOString()
          : null;

      // Atomically claim the pending request FIRST (`WHERE request_id = $6 AND status = 'pending'`)
      const updatedTopup = await services.repo.updateTopUpDecision(existing.requestId, {
        status: input.decision,
        approverEmail,
        decisionNote: input.decisionNote ?? null,
        decidedAt: nowIso,
        expiresAt,
      });
      if (!updatedTopup) {
        return { kind: 'already_decided' as const, status: 'decided' };
      }

      let updatedPolicy: BudgetPolicy | null = null;
      if (input.decision === 'approved' && expiresAt) {
        updatedPolicy = await services.repo.applyTopUpToPolicy(
          existing.scopeType,
          existing.scopeId,
          existing.requestedUsd,
          expiresAt,
          approverEmail,
        );
      }

      return { kind: 'ok' as const, topup: updatedTopup, policy: updatedPolicy };
    });

    if (txResult.kind === 'not_found') {
      return reply.code(404).send({ error: 'Top-up request not found', code: 'NOT_FOUND' });
    }
    if (txResult.kind === 'already_decided') {
      return reply.code(409).send({
        error: `Top-up request is already '${txResult.status}'`,
        code: 'ALREADY_DECIDED',
      });
    }

    if (txResult.policy) {
      await services.budgetEngine.syncPolicyToRedis(txResult.policy);
    }

    return {
      topup: txResult.topup,
      policy: txResult.policy,
    };
  });

  // 1-Click Ops Emergency Ad-Hoc Top-Up (bypasses approval queue, logs audit record)
  app.post('/api/v1/topups/emergency', async (req, reply) => {
    const input = parseOrReply(EmergencyTopUpInputSchema, req.body, reply);
    if (!input) return;

    const authUser = getAuthenticatedUser(req);
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + input.durationDays * 86_400_000).toISOString();
    const operatorEmail = input.operatorEmail ?? authUser?.email ?? 'ops-oncall@enterprise.local';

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
