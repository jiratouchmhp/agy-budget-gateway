import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type {
  InboxItem,
  InboxKind,
  InboxResponse,
  UserRole,
} from '@agy/shared';
import {
  InboxHttpError,
  closeAllSpend,
  closeInboxItem,
  closeRoutineFindings,
  getInboxItemDetail,
  listInbox,
} from '../services/inbox/index.js';
import {
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  type AppServices,
} from './context.js';

const InboxKindEnum = z.enum(['request', 'budget', 'spend', 'security', 'access']);

const OptionalSearchSchema = z.preprocess((val) => {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 128) : undefined;
}, z.string().optional());

const OptionalBooleanQuerySchema = z.preprocess((val) => {
  if (typeof val === 'boolean') return val;
  if (typeof val !== 'string') return undefined;
  const normalized = val.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return undefined;
}, z.boolean().optional());

const InboxListQuerySchema = z.object({
  kind: z
    .preprocess((val) => {
      if (typeof val !== 'string') return undefined;
      const trimmed = val.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }, InboxKindEnum.optional()),
  page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(25),
  search: OptionalSearchSchema,
  q: OptionalSearchSchema,
  modelGardenMaasOnly: OptionalBooleanQuerySchema,
});

function extractTargetUserId(item: Pick<InboxItem, 'id' | 'scopeType' | 'scopeId'>): string | null {
  if (item.scopeType === 'user' && item.scopeId && item.scopeId.trim()) {
    return item.scopeId.trim();
  }
  if (item.id.startsWith('access:conflict:')) {
    const candidate = item.id.slice('access:conflict:'.length).trim();
    return candidate || null;
  }
  return null;
}

async function enrichInboxItemsWithTargetUserRole(
  services: AppServices,
  items: readonly InboxItem[],
): Promise<Array<InboxItem & { targetUserRole: UserRole | null }>> {
  if (items.length === 0) return [];
  const userIds = Array.from(
    new Set(
      items
        .map((item) => extractTargetUserId(item))
        .filter((id): id is string => id !== null),
    ),
  );
  const roleByUserId = new Map<string, UserRole>();
  if (userIds.length > 0) {
    const users = await services.repo.listUsersByIdsOrEmails({ userIds });
    for (const user of users) {
      roleByUserId.set(user.userId, user.role);
    }
  }
  return items.map((item) => {
    const targetUserId = extractTargetUserId(item);
    return {
      ...item,
      targetUserRole: targetUserId ? (roleByUserId.get(targetUserId) ?? null) : null,
    };
  });
}

const InboxCloseBodySchema = z.object({
  action: z.enum(['acknowledge', 'resolve']),
  note: z
    .union([z.literal(''), z.null(), z.string().trim().max(1000)])
    .transform((val) => (typeof val === 'string' && val.length > 0 ? val : undefined))
    .optional(),
});

const InboxCloseRoutineBodySchema = InboxCloseBodySchema.pick({ note: true }).extend({
  seenAt: z.iso.datetime({ offset: true }),
});

const InboxCloseAllSpendBodySchema = InboxCloseBodySchema.pick({ note: true }).extend({
  buId: z
    .union([z.literal(''), z.null(), z.string().trim().max(120)])
    .transform((val) => (typeof val === 'string' && val.length > 0 ? val : undefined))
    .optional(),
});

export function registerInboxRoutes(app: FastifyInstance, services: AppServices): void {
  // Unified role-scoped Inbox list with counts across all 5 kinds
  app.get('/api/v1/inbox', async (req, reply) => {
    const query = parseOrReply(InboxListQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const authUser = getAuthenticatedUser(req);
    if (authUser && authUser.role === 'developer') {
      return reply.code(403).send({
        error: 'Developers do not have access to the console Inbox',
        code: 'FORBIDDEN_ROLE',
      });
    }

    const search = (query.search ?? query.q)?.trim().toLowerCase() ?? '';
    const maasOnly = query.modelGardenMaasOnly === true;

    const result = await listInbox(services, {
      authUser,
      kind: query.kind as InboxKind | undefined,
      page: query.page,
      pageSize: query.pageSize,
      search: search || undefined,
      modelGardenMaasOnly: maasOnly,
      log: req.log,
    });

    const response: Omit<InboxResponse, 'items'> & {
      items: Array<InboxItem & { targetUserRole: UserRole | null }>;
    } = {
      ...result,
      items: await enrichInboxItemsWithTargetUserRole(services, result.items),
    };
    return response;
  });

  // Reading pane detail for a single Inbox item (404 when gone or not visible)
  app.get<{ Params: { id: string } }>('/api/v1/inbox/:id', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (authUser && authUser.role === 'developer') {
      return reply.code(403).send({
        error: 'Developers do not have access to the console Inbox',
        code: 'FORBIDDEN_ROLE',
      });
    }

    const detail = await getInboxItemDetail(services, req.params.id, { authUser });
    if (!detail) {
      return reply.code(404).send({
        error: 'Inbox item not found',
        code: 'NOT_FOUND',
      });
    }
    const [enrichedItem] = await enrichInboxItemsWithTargetUserRole(services, [detail.item]);
    return {
      ...detail,
      item: enrichedItem ?? detail.item,
      targetUserRole: enrichedItem?.targetUserRole ?? null,
    };
  });

  // Close a budget, spend, or security Inbox item (idempotent, records admin audit log)
  app.post<{ Params: { id: string } }>('/api/v1/inbox/:id/close', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (authUser && (authUser.role === 'developer' || authUser.role === 'finops_viewer')) {
      return reply.code(403).send({
        error: `Role '${authUser.role}' cannot close Inbox items`,
        code: 'FORBIDDEN_ROLE',
      });
    }

    const input = parseOrReply(InboxCloseBodySchema, req.body ?? {}, reply);
    if (!input) return;

    const actorEmail = resolveActorEmail(req, 'ops-admin@enterprise.local');

    try {
      const result = await closeInboxItem(services, req.params.id, {
        authUser,
        actorEmail,
        action: input.action,
        note: input.note,
      });

      if (result.audit) {
        await recordAdminAudit(services, req, {
          action: 'inbox.close',
          targetType: result.audit.targetType,
          targetId: result.audit.targetId,
          buId: result.audit.buId ?? null,
          summary: result.audit.summary,
          after: result.audit.after,
        });
      }

      return result.response;
    } catch (err) {
      if (err instanceof InboxHttpError) {
        return reply.code(err.statusCode).send({
          error: err.message,
          code: err.code,
        });
      }
      throw err;
    }
  });

  // Close every masked-secret finding on the person's list together. Never blocked attacks, requests or alerts.
  app.post('/api/v1/inbox/close-routine', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    const input = parseOrReply(InboxCloseRoutineBodySchema, req.body ?? {}, reply);
    if (!input) return;

    try {
      const result = await closeRoutineFindings(services, {
        authUser,
        actorEmail: resolveActorEmail(req, 'ops-admin@enterprise.local'),
        seenAt: input.seenAt,
        note: input.note,
      });
      if (result.audit) {
        await recordAdminAudit(services, req, { action: 'inbox.close_routine', ...result.audit, buId: result.audit.buId ?? null });
      }
      return result.response;
    } catch (err) {
      if (err instanceof InboxHttpError) {
        return reply.code(err.statusCode).send({ error: err.message, code: err.code });
      }
      throw err;
    }
  });

  // Close all open spend anomaly items visible to the admin (org_admin org-wide or by buId; bu_admin own BU only).
  app.post('/api/v1/inbox/close-all-spend', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
      return reply.code(403).send({
        error: 'Only organization or business unit administrators can close all spend items.',
        code: 'FORBIDDEN_ROLE',
      });
    }

    const input = parseOrReply(InboxCloseAllSpendBodySchema, req.body ?? {}, reply);
    if (!input) return;

    try {
      const result = await closeAllSpend(services, {
        authUser,
        actorEmail: resolveActorEmail(req, 'ops-admin@enterprise.local'),
        buId: input.buId,
        note: input.note,
      });
      if (result.audit) {
        await recordAdminAudit(services, req, {
          action: 'inbox.close_all_spend',
          ...result.audit,
          buId: result.audit.buId ?? null,
        });
      }
      return result.response;
    } catch (err) {
      if (err instanceof InboxHttpError) {
        return reply.code(err.statusCode).send({ error: err.message, code: err.code });
      }
      throw err;
    }
  });
}
