import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AccessReviewCampaignStatusSchema,
  AccessReviewScopeTypeSchema,
  CreateAccessReviewCampaignInputSchema,
  UserRoleSchema,
  type AccessReviewItem,
  type AccessReviewItemDecision,
  type AccessReviewScopeType,
  type AccessReviewWithItems,
  type User,
  type UserRole,
} from '@agy/shared';
import type { CreateAccessReviewItemSeed } from '../db/repository.js';
import {
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  wouldLeaveZeroActiveOrgAdmins,
  type AppServices,
} from './context.js';

const ListAccessReviewsQuerySchema = z.object({
  status: AccessReviewCampaignStatusSchema.optional(),
  scopeType: AccessReviewScopeTypeSchema.optional(),
  scopeId: z.string().trim().min(1).max(128).optional(),
});

// Accepts both canonical DB/Zod verbs (`certify` | `downgrade` | `revoke`) and
// past-tense aliases (`certified` | `demoted` | `revoked`) for API ergonomics.
const FlexibleDecideAccessReviewItemSchema = z.object({
  decision: z
    .enum(['certify', 'certified', 'downgrade', 'demoted', 'revoke', 'revoked'])
    .transform((val): Exclude<AccessReviewItemDecision, 'pending'> => {
      if (val === 'certified' || val === 'certify') return 'certify';
      if (val === 'demoted' || val === 'downgrade') return 'downgrade';
      return 'revoke';
    }),
  newRole: UserRoleSchema.nullable().optional(),
  decisionNote: z
    .union([z.literal(''), z.null(), z.string().trim().max(1000)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
});

export interface EnrichedAccessReviewItem extends AccessReviewItem {
  monthlyUsdLimit: number | null;
  monthlyUncapped: boolean;
}

export interface EnrichedAccessReviewWithItems extends Omit<AccessReviewWithItems, 'items'> {
  items: EnrichedAccessReviewItem[];
}

function assertReadAccess(
  req: FastifyRequest,
  reply: FastifyReply,
): { allowed: true; authUser: User | undefined } | { allowed: false } {
  const authUser = getAuthenticatedUser(req);
  if (
    authUser &&
    authUser.role !== 'org_admin' &&
    authUser.role !== 'bu_admin' &&
    authUser.role !== 'security_auditor'
  ) {
    reply.code(403).send({
      error: 'Only org_admin, bu_admin, or security_auditor can view access review campaigns',
      code: 'FORBIDDEN_ROLE',
    });
    return { allowed: false };
  }
  return { allowed: true, authUser };
}

function assertWriteAccess(
  req: FastifyRequest,
  reply: FastifyReply,
): { allowed: true; authUser: User | undefined } | { allowed: false } {
  const authUser = getAuthenticatedUser(req);
  if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
    reply.code(403).send({
      error: 'Only org_admin or bu_admin can manage access review campaigns',
      code: 'FORBIDDEN_ROLE',
    });
    return { allowed: false };
  }
  return { allowed: true, authUser };
}

async function enrichReviewItemsWithCaps(
  services: AppServices,
  review: AccessReviewWithItems,
): Promise<EnrichedAccessReviewWithItems> {
  const policies = await services.repo.listBudgetPolicies();
  const userPolicyById = new Map(
    policies
      .filter((p) => p.scopeType === 'user')
      .map((p) => [p.scopeId, p]),
  );

  return {
    ...review,
    items: review.items.map((item) => {
      const pol = userPolicyById.get(item.userId);
      return {
        ...item,
        monthlyUsdLimit: pol ? pol.monthlyUsdLimit : null,
        monthlyUncapped: pol ? Boolean(pol.monthlyUncapped) : false,
      };
    }),
  };
}

export function registerAccessReviewRoutes(app: FastifyInstance, services: AppServices): void {
  // List access review campaigns (RBAC: org_admin, bu_admin, security_auditor)
  app.get('/api/v1/access-reviews', async (req, reply) => {
    const auth = assertReadAccess(req, reply);
    if (!auth.allowed) return;

    const query = parseOrReply(ListAccessReviewsQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const allReviews = await services.repo.listAccessReviews({
      status: query.status,
      scopeType: query.scopeType,
      scopeId: query.scopeId,
    });

    let scoped = allReviews;
    if (auth.authUser?.role === 'bu_admin') {
      const teams = await services.repo.listTeams();
      const ownTeamIds = new Set(
        teams.filter((t) => t.buId === auth.authUser!.buId).map((t) => t.teamId),
      );
      scoped = allReviews.filter(
        (r) =>
          r.scopeType === 'org' ||
          (r.scopeType === 'bu' && r.scopeId === auth.authUser!.buId) ||
          (r.scopeType === 'team' && ownTeamIds.has(r.scopeId)),
      );
    }

    return {
      reviews: scoped,
      total: scoped.length,
    };
  });

  // Create a new quarterly access review campaign, snapshotting all active users in scope
  app.post('/api/v1/access-reviews', async (req, reply) => {
    const auth = assertWriteAccess(req, reply);
    if (!auth.allowed) return;

    const rawBody =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    const explicitScopeType = typeof rawBody.scopeType === 'string' && rawBody.scopeType.trim().length > 0;

    const input = parseOrReply(CreateAccessReviewCampaignInputSchema, req.body, reply);
    if (!input) return;

    let scopeType: AccessReviewScopeType = input.scopeType ?? 'org';
    let scopeId = input.scopeId?.trim() || '';

    if (auth.authUser?.role === 'bu_admin') {
      if (!explicitScopeType) {
        scopeType = 'bu';
        scopeId = auth.authUser.buId;
      } else if (scopeType === 'org') {
        return reply.code(403).send({
          error: 'BU admins cannot launch organization-wide access review campaigns',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      } else if (scopeType === 'bu') {
        if (scopeId && scopeId !== auth.authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only launch access reviews for their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        scopeId = auth.authUser.buId;
      } else if (scopeType === 'team') {
        if (!scopeId) {
          return reply.code(400).send({
            error: 'scopeId is required when scopeType is team',
            code: 'VALIDATION_ERROR',
          });
        }
        const team = await services.repo.getTeam(scopeId);
        if (!team) {
          return reply.code(404).send({
            error: `Team '${scopeId}' not found`,
            code: 'TEAM_NOT_FOUND',
          });
        }
        if (team.buId !== auth.authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only launch access reviews for teams in their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
      }
    }

    // Validate & resolve target scope
    if (scopeType === 'org') {
      if (scopeId) {
        const org = await services.repo.getOrganization(scopeId);
        if (!org) {
          return reply.code(404).send({
            error: `Organization '${scopeId}' not found`,
            code: 'ORG_NOT_FOUND',
          });
        }
      } else {
        const orgs = await services.repo.listOrganizations();
        scopeId = orgs[0]?.orgId ?? 'org-enterprise';
      }
    } else if (scopeType === 'bu') {
      if (!scopeId) {
        return reply.code(400).send({
          error: 'scopeId is required when scopeType is bu',
          code: 'VALIDATION_ERROR',
        });
      }
      const bu = await services.repo.getBusinessUnit(scopeId);
      if (!bu) {
        return reply.code(404).send({
          error: `Business unit '${scopeId}' not found`,
          code: 'BU_NOT_FOUND',
        });
      }
    } else if (scopeType === 'team') {
      if (!scopeId) {
        return reply.code(400).send({
          error: 'scopeId is required when scopeType is team',
          code: 'VALIDATION_ERROR',
        });
      }
      const team = await services.repo.getTeam(scopeId);
      if (!team) {
        return reply.code(404).send({
          error: `Team '${scopeId}' not found`,
          code: 'TEAM_NOT_FOUND',
        });
      }
    }

    // Snapshot strictly active users in scope along with their active keys & enrolled devices
    const activeUsers = await services.repo.listUsers({
      status: 'active',
      ...(scopeType === 'bu' ? { buId: scopeId } : {}),
      ...(scopeType === 'team' ? { teamId: scopeId } : {}),
    });
    const scopedActiveUsers =
      scopeType === 'org'
        ? activeUsers.filter((u) => u.orgId === scopeId)
        : activeUsers;

    const nowMs = Date.now();
    const allKeys = await services.repo.listIssuedKeys();
    const activeDevices: Array<{ userId: string; status: string }> = [];
    let devPage = 1;
    let devTotalPages = 1;
    while (devPage <= devTotalPages && devPage <= 100) {
      const batch = await services.repo.listEnrolledDevices({
        status: 'active',
        page: devPage,
        pageSize: 200,
      });
      activeDevices.push(...batch.items);
      devTotalPages = batch.totalPages;
      devPage += 1;
    }

    const activeKeyCountByUser = new Map<string, number>();
    for (const k of allKeys) {
      if (!k.revokedAt && Date.parse(k.expiresAt) > nowMs) {
        activeKeyCountByUser.set(k.userId, (activeKeyCountByUser.get(k.userId) ?? 0) + 1);
      }
    }
    const activeDeviceCountByUser = new Map<string, number>();
    for (const d of activeDevices) {
      if (d.status === 'active') {
        activeDeviceCountByUser.set(d.userId, (activeDeviceCountByUser.get(d.userId) ?? 0) + 1);
      }
    }

    const itemSeeds: CreateAccessReviewItemSeed[] = scopedActiveUsers.map((u) => ({
      userId: u.userId,
      userEmail: u.email,
      displayName: u.displayName,
      buId: u.buId,
      teamId: u.teamId,
      currentRole: u.role,
      currentStatus: u.status,
      activeKeyCount: activeKeyCountByUser.get(u.userId) ?? 0,
      activeDeviceCount: activeDeviceCountByUser.get(u.userId) ?? 0,
    }));

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const created = await services.repo.createAccessReviewCampaign({
      reviewId: input.reviewId,
      name: input.name,
      quarterLabel: input.quarterLabel,
      scopeType,
      scopeId,
      dueDate: input.dueDate ?? null,
      createdBy: actorEmail,
      items: itemSeeds,
    });

    const enriched = await enrichReviewItemsWithCaps(services, created);

    await recordAdminAudit(services, req, {
      action: 'access_review.created',
      targetType: 'access_review',
      targetId: created.reviewId,
      buId: scopeType === 'bu' ? scopeId : null,
      summary: `Created access certification campaign '${created.name}' (${created.quarterLabel}) covering ${created.items.length} active user(s)`,
      after: {
        reviewId: created.reviewId,
        name: created.name,
        quarterLabel: created.quarterLabel,
        scopeType: created.scopeType,
        scopeId: created.scopeId,
        totalItems: created.items.length,
      },
    });

    return reply.code(201).send(enriched);
  });

  // Get single campaign with its snapshotted review items
  app.get<{ Params: { reviewId: string } }>(
    '/api/v1/access-reviews/:reviewId',
    async (req, reply) => {
      const auth = assertReadAccess(req, reply);
      if (!auth.allowed) return;

      const review = await services.repo.getAccessReviewWithItems(req.params.reviewId);
      if (!review) {
        return reply.code(404).send({
          error: `Access review campaign '${req.params.reviewId}' not found`,
          code: 'NOT_FOUND',
        });
      }

      if (auth.authUser?.role === 'bu_admin') {
        if (review.scopeType === 'bu' && review.scopeId !== auth.authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins cannot inspect access reviews outside their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (review.scopeType === 'team') {
          const team = await services.repo.getTeam(review.scopeId);
          if (team && team.buId !== auth.authUser.buId) {
            return reply.code(403).send({
              error: 'BU admins cannot inspect access reviews outside their own business unit',
              code: 'FORBIDDEN_BU_SCOPE',
            });
          }
        }
        const filteredReview: AccessReviewWithItems = {
          ...review,
          items: review.items.filter((i) => i.buId === auth.authUser!.buId),
        };
        return enrichReviewItemsWithCaps(services, filteredReview);
      }

      return enrichReviewItemsWithCaps(services, review);
    },
  );

  // Record a certification decision (`certified`/`certify`, `demoted`/`downgrade`, `revoked`/`revoke`)
  app.post<{ Params: { reviewId: string; itemId: string } }>(
    '/api/v1/access-reviews/:reviewId/items/:itemId/decide',
    async (req, reply) => {
      const auth = assertWriteAccess(req, reply);
      if (!auth.allowed) return;

      const input = parseOrReply(FlexibleDecideAccessReviewItemSchema, req.body, reply);
      if (!input) return;

      const review = await services.repo.getAccessReviewWithItems(req.params.reviewId);
      if (!review) {
        return reply.code(404).send({
          error: `Access review campaign '${req.params.reviewId}' not found`,
          code: 'NOT_FOUND',
        });
      }

      if (review.status === 'completed' || review.status === 'canceled') {
        return reply.code(409).send({
          error: `Access review campaign '${review.reviewId}' is already '${review.status}' and cannot be modified`,
          code: 'ACCESS_REVIEW_CLOSED',
        });
      }

      const item = review.items.find((i) => i.itemId === req.params.itemId);
      if (!item) {
        return reply.code(404).send({
          error: `Access review item '${req.params.itemId}' not found in campaign '${review.reviewId}'`,
          code: 'NOT_FOUND',
        });
      }

      if (item.decision !== 'pending') {
        return reply.code(409).send({
          error: `Access review item '${item.itemId}' has already been decided ('${item.decision}')`,
          code: 'ACCESS_REVIEW_ITEM_ALREADY_DECIDED',
        });
      }

      if (auth.authUser?.role === 'bu_admin') {
        if (item.buId !== auth.authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only decide access review items within their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (item.currentRole === 'org_admin' && input.decision !== 'certify') {
          return reply.code(403).send({
            error: 'BU admins cannot demote or revoke organization administrators',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
      }

      const targetUser = await services.repo.getUser(item.userId);
      let appliedNewRole: UserRole | null = null;
      let revokedKeysCount = 0;
      let revokedDevicesCount = 0;

      if (input.decision === 'downgrade') {
        const nextRole: UserRole = input.newRole ?? 'developer';
        if (nextRole === 'org_admin') {
          return reply.code(400).send({
            error: 'Downgrade decision cannot assign the org_admin role',
            code: 'INVALID_ROLE_DOWNGRADE',
          });
        }
        if (targetUser) {
          if (
            await wouldLeaveZeroActiveOrgAdmins(
              services,
              targetUser.userId,
              nextRole,
              targetUser.status,
            )
          ) {
            return reply.code(409).send({
              error:
                'Cannot demote the last active organization administrator during access certification.',
              code: 'LAST_ORG_ADMIN_PROTECTED',
            });
          }
          const updatedUser = await services.repo.updateUser(targetUser.userId, {
            role: nextRole,
          });
          await services.repo.bumpUserSessionVersion(targetUser.userId);
          if (updatedUser) {
            await services.budgetEngine.syncUserIdentityToRedis(updatedUser);
          }
        }
        appliedNewRole = nextRole;
      } else if (input.decision === 'revoke') {
        if (auth.authUser && auth.authUser.userId === item.userId) {
          return reply.code(409).send({
            error: 'Reviewers cannot revoke their own account during access certification.',
            code: 'SELF_OFFBOARD_FORBIDDEN',
          });
        }
        if (targetUser) {
          if (
            await wouldLeaveZeroActiveOrgAdmins(
              services,
              targetUser.userId,
              targetUser.role,
              'suspended',
            )
          ) {
            return reply.code(409).send({
              error:
                'Cannot revoke the last active organization administrator during access certification.',
              code: 'LAST_ORG_ADMIN_PROTECTED',
            });
          }

          const suspended = await services.repo.updateUser(targetUser.userId, {
            status: 'suspended',
            statusSource: 'admin',
          });
          await services.repo.bumpUserSessionVersion(targetUser.userId);

          const revokedDevices = await services.repo.revokeAllDevicesForUser(
            targetUser.userId,
            'access_review_revoked',
          );
          revokedDevicesCount = revokedDevices.length;

          await services.budgetEngine.revokeUserInRedis(
            targetUser.userId,
            revokedDevices.map((d) => d.deviceId),
          );
          if (suspended) {
            await services.budgetEngine.syncUserIdentityToRedis(suspended);
          }

          const revokedKeys = await services.repo.revokeAllUserKeys(
            targetUser.userId,
            'access_review_revoked',
          );
          revokedKeysCount = revokedKeys.length;
          for (const k of revokedKeys) {
            try {
              await services.litellmClient.deleteKey(k.litellmKeyHash);
            } catch (err) {
              req.log.warn(
                {
                  userId: targetUser.userId,
                  keyId: k.keyId,
                  err: err instanceof Error ? err.message : String(err),
                },
                'Non-fatal LiteLLM /key/delete failure during access review revocation',
              );
            }
          }
        }
      }

      const actorEmail = resolveActorEmail(req, 'ops-admin');
      let decidedItem: AccessReviewItem | null = null;
      try {
        decidedItem = await services.repo.decideAccessReviewItem(
          review.reviewId,
          item.itemId,
          {
            decision: input.decision,
            newRole: appliedNewRole,
            reviewerEmail: actorEmail,
            decisionNote: input.decisionNote ?? null,
          },
        );
      } catch (err) {
        const conflictCode = (err as { code?: unknown })?.code;
        if (
          conflictCode === 'ACCESS_REVIEW_CLOSED' ||
          conflictCode === 'ACCESS_REVIEW_ITEM_ALREADY_DECIDED'
        ) {
          return reply.code(409).send({
            error: err instanceof Error ? err.message : 'Access review item cannot be modified',
            code: conflictCode,
          });
        }
        throw err;
      }

      if (!decidedItem) {
        return reply.code(404).send({
          error: `Access review item '${item.itemId}' not found`,
          code: 'NOT_FOUND',
        });
      }

      const updatedReviewRaw = await services.repo.getAccessReviewWithItems(review.reviewId);
      const updatedReview = updatedReviewRaw
        ? await enrichReviewItemsWithCaps(services, updatedReviewRaw)
        : null;

      await recordAdminAudit(services, req, {
        action: 'access_review.item_decided',
        targetType: 'access_review_item',
        targetId: decidedItem.itemId,
        buId: item.buId,
        summary: `Access review '${review.name}': ${input.decision} user '${item.userEmail}'${appliedNewRole ? ` -> ${appliedNewRole}` : ''}`,
        before: {
          decision: item.decision,
          role: item.currentRole,
          status: item.currentStatus,
        },
        after: {
          reviewId: review.reviewId,
          userId: item.userId,
          userEmail: item.userEmail,
          decision: decidedItem.decision,
          newRole: decidedItem.newRole,
          decisionNote: decidedItem.decisionNote,
          revokedKeysCount,
          revokedDevicesCount,
          campaignStatus: updatedReview?.status ?? review.status,
        },
      });

      return reply.code(200).send({
        item: decidedItem,
        review: updatedReview,
        revokedKeysCount,
        revokedDevicesCount,
      });
    },
  );
}
