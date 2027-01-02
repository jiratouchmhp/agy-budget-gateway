import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AccessReviewCampaignStatusSchema,
  AccessReviewScopeTypeSchema,
  BulkDecideAccessReviewItemsInputSchema,
  CreateAccessReviewCampaignInputSchema,
  ListAccessReviewItemsQuerySchema,
  UserRoleSchema,
  type AccessReviewItem,
  type AccessReviewItemDecision,
  type AccessReviewScopeType,
  type AccessReviewWithItems,
  type BulkDecideAccessReviewItemsResponse,
  type PaginatedAccessReviewItemsResponse,
  type User,
  type UserRole,
} from '@agy/shared';
import type { CreateAccessReviewItemSeed } from '../db/repository.js';
import { ROLE_PRIVILEGE_RANK } from '../services/multiIdpUserResolver.js';
import {
  getAuthenticatedUser,
  isBuAdminAllowedRole,
  isOrgWideRole,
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

async function enrichItemsWithCaps(
  services: AppServices,
  items: readonly AccessReviewItem[],
): Promise<EnrichedAccessReviewItem[]> {
  if (items.length === 0) return [];
  const policies = await services.repo.listBudgetPoliciesByScopeIds(
    'user',
    items.map((i) => i.userId),
  );
  const userPolicyById = new Map(policies.map((p) => [p.scopeId, p]));

  return items.map((item) => {
    const pol = userPolicyById.get(item.userId);
    return {
      ...item,
      monthlyUsdLimit: pol ? pol.monthlyUsdLimit : null,
      monthlyUncapped: pol ? Boolean(pol.monthlyUncapped) : false,
    };
  });
}

async function enrichReviewItemsWithCaps(
  services: AppServices,
  review: AccessReviewWithItems,
): Promise<EnrichedAccessReviewWithItems> {
  return {
    ...review,
    items: await enrichItemsWithCaps(services, review.items),
  };
}

function normalizeReviewItemStatusFilter(
  raw: string | undefined,
): AccessReviewItemDecision | 'all' | 'decided' | undefined {
  if (!raw || raw === 'all') return undefined;
  if (raw === 'pending' || raw === 'decided') return raw;
  if (raw === 'certify' || raw === 'certified') return 'certify';
  if (raw === 'revoke' || raw === 'revoked') return 'revoke';
  if (raw === 'downgrade' || raw === 'demoted' || raw === 'role_downgraded') return 'downgrade';
  return undefined;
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

    const [activeKeyCountByUser, activeDeviceCountByUser] = await Promise.all([
      services.repo.countActiveKeysByUser(),
      services.repo.countActiveDevicesByUser(),
    ]);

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

  // High-scale server-paginated items endpoint for 1,000-10,000+ user access certification campaigns
  app.get<{ Params: { reviewId: string } }>(
    '/api/v1/access-reviews/:reviewId/items',
    async (req, reply) => {
      const auth = assertReadAccess(req, reply);
      if (!auth.allowed) return;

      const query = parseOrReply(ListAccessReviewItemsQuerySchema, req.query ?? {}, reply);
      if (!query) return;

      const campaign = await services.repo.getAccessReviewCampaign(req.params.reviewId);
      if (!campaign) {
        return reply.code(404).send({
          error: `Access review campaign '${req.params.reviewId}' not found`,
          code: 'NOT_FOUND',
        });
      }

      let buFilter: string | undefined;
      if (auth.authUser?.role === 'bu_admin') {
        if (campaign.scopeType === 'bu' && campaign.scopeId !== auth.authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins cannot inspect access reviews outside their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (campaign.scopeType === 'team') {
          const team = await services.repo.getTeam(campaign.scopeId);
          if (team && team.buId !== auth.authUser.buId) {
            return reply.code(403).send({
              error: 'BU admins cannot inspect access reviews outside their own business unit',
              code: 'FORBIDDEN_BU_SCOPE',
            });
          }
        }
        buFilter = auth.authUser.buId;
      }

      const statusFilter = normalizeReviewItemStatusFilter(query.status ?? query.decision);
      const searchFilter = (query.search || query.q || '').trim() || undefined;

      const pageRes = await services.repo.listAccessReviewItems(campaign.reviewId, {
        buId: buFilter,
        status: statusFilter,
        search: searchFilter,
        page: query.page,
        pageSize: query.pageSize,
      });

      const enrichedItems = await enrichItemsWithCaps(services, pageRes.items);
      const response: PaginatedAccessReviewItemsResponse = {
        review: campaign,
        items: enrichedItems,
        total: pageRes.total,
        page: pageRes.page,
        pageSize: pageRes.pageSize,
        totalPages: pageRes.totalPages,
        ...(!buFilter
          ? {
              counts: {
                pending: campaign.pendingItems,
                certify: campaign.certifiedItems,
                downgrade: campaign.downgradedItems,
                revoke: campaign.revokedItems,
              },
            }
          : {}),
      };
      return response;
    },
  );

  // Bulk certification decision for up to 500 access review items (org_admin / BU-scoped bu_admin)
  app.post<{ Params: { reviewId: string } }>(
    '/api/v1/access-reviews/:reviewId/items/bulk-decide',
    async (req, reply) => {
      const auth = assertWriteAccess(req, reply);
      if (!auth.allowed) return;

      const input = parseOrReply(BulkDecideAccessReviewItemsInputSchema, req.body ?? {}, reply);
      if (!input) return;

      const campaign = await services.repo.getAccessReviewCampaign(req.params.reviewId);
      if (!campaign) {
        return reply.code(404).send({
          error: `Access review campaign '${req.params.reviewId}' not found`,
          code: 'NOT_FOUND',
        });
      }

      if (campaign.status === 'completed' || campaign.status === 'canceled') {
        return reply.code(409).send({
          error: `Access review campaign '${campaign.reviewId}' is already '${campaign.status}' and cannot be modified`,
          code: 'ACCESS_REVIEW_CLOSED',
        });
      }

      const targetRole: UserRole | null =
        input.decision === 'downgrade' ? (input.newRole ?? 'developer') : null;
      if (targetRole === 'org_admin') {
        return reply.code(400).send({
          error: 'Downgrade decision cannot assign the org_admin role',
          code: 'INVALID_ROLE_DOWNGRADE',
        });
      }
      if (
        auth.authUser?.role === 'bu_admin' &&
        targetRole &&
        !isBuAdminAllowedRole(targetRole)
      ) {
        return reply.code(403).send({
          error: 'BU admins can only downgrade users to bu_admin, team_manager, or developer roles',
          code: 'FORBIDDEN_ROLE_ESCALATION',
        });
      }

      const foundItems = await services.repo.getAccessReviewItemsByIds(
        campaign.reviewId,
        input.itemIds,
      );
      const itemById = new Map(foundItems.map((i) => [i.itemId, i]));

      const uniqueUserIds = Array.from(new Set(foundItems.map((i) => i.userId)));
      const liveUsers = await Promise.all(
        uniqueUserIds.map(async (uid) => [uid, await services.repo.getUser(uid)] as const),
      );
      const liveUserById = new Map<string, User | null>(liveUsers);

      // Validate live user scope, self-decision, and downgrade privilege rank before any mutations
      for (const item of foundItems) {
        const targetUser = liveUserById.get(item.userId) ?? null;
        if (!targetUser) {
          if (auth.authUser?.role === 'bu_admin' && item.buId !== auth.authUser.buId) {
            return reply.code(403).send({
              error: 'BU admins can only decide access review items within their own business unit',
              code: 'FORBIDDEN_BU_SCOPE',
            });
          }
          continue;
        }
        if (auth.authUser && targetUser.userId === auth.authUser.userId) {
          return reply.code(403).send({
            error: 'Reviewers cannot decide their own access review item',
            code: 'FORBIDDEN_SELF_DECISION',
          });
        }
        if (auth.authUser?.role === 'bu_admin') {
          if (targetUser.buId !== auth.authUser.buId) {
            return reply.code(403).send({
              error: 'BU admins can only decide access review items within their own business unit',
              code: 'FORBIDDEN_BU_SCOPE',
            });
          }
          if (isOrgWideRole(targetUser.role)) {
            return reply.code(403).send({
              error: 'BU admins cannot decide access review items for organization-wide roles',
              code: 'FORBIDDEN_ROLE_ESCALATION',
            });
          }
        }
        if (
          item.decision === 'pending' &&
          input.decision === 'downgrade' &&
          targetRole &&
          ROLE_PRIVILEGE_RANK[targetRole] >= ROLE_PRIVILEGE_RANK[targetUser.role]
        ) {
          return reply.code(400).send({
            error: `Downgrade decision must assign a role with strictly lower privilege than '${targetUser.role}'`,
            code: 'INVALID_ROLE_DOWNGRADE',
          });
        }
      }

      const actorEmail = resolveActorEmail(req, 'ops-admin');
      const decisionNote = input.rationale ?? input.decisionNote ?? null;

      let updatedCount = 0;
      let revokedKeysCount = 0;
      let revokedDevicesCount = 0;
      const skipped: Array<{ itemId: string; reason: string }> = [];
      const decidedItemIds: string[] = [];

      for (const reqItemId of input.itemIds) {
        const item = itemById.get(reqItemId);
        if (!item) {
          skipped.push({ itemId: reqItemId, reason: 'not_found' });
          continue;
        }
        if (item.decision !== 'pending') {
          skipped.push({ itemId: item.itemId, reason: 'already_decided' });
          continue;
        }

        const targetUser = liveUserById.get(item.userId) ?? null;
        if (!targetUser) {
          skipped.push({ itemId: item.itemId, reason: 'user_not_found' });
          continue;
        }
        if (input.decision === 'downgrade' && targetRole) {
          if (
            await wouldLeaveZeroActiveOrgAdmins(
              services,
              targetUser.userId,
              targetRole,
              targetUser.status,
            )
          ) {
            skipped.push({ itemId: item.itemId, reason: 'last_org_admin_protected' });
            continue;
          }
          const updatedUser = await services.repo.updateUser(targetUser.userId, {
            role: targetRole,
          });
          await services.repo.bumpUserSessionVersion(targetUser.userId);
          if (updatedUser) {
            await services.budgetEngine.syncUserIdentityToRedis(updatedUser);
          }
        } else if (input.decision === 'revoke') {
          if (auth.authUser && auth.authUser.userId === item.userId) {
            skipped.push({ itemId: item.itemId, reason: 'self_offboard_forbidden' });
            continue;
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
              skipped.push({ itemId: item.itemId, reason: 'last_org_admin_protected' });
              continue;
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
            revokedDevicesCount += revokedDevices.length;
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
            revokedKeysCount += revokedKeys.length;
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
                  'Non-fatal LiteLLM /key/delete failure during bulk access review revocation',
                );
              }
            }
          }
        }

        try {
          const saved = await services.repo.decideAccessReviewItem(
            campaign.reviewId,
            item.itemId,
            {
              decision: input.decision,
              newRole: targetRole,
              reviewerEmail: actorEmail,
              decisionNote,
            },
          );
          if (saved) {
            updatedCount += 1;
            decidedItemIds.push(saved.itemId);
          } else {
            skipped.push({ itemId: item.itemId, reason: 'not_found' });
          }
        } catch (err) {
          const conflictCode = (err as { code?: unknown })?.code;
          if (conflictCode === 'ACCESS_REVIEW_CLOSED') {
            return reply.code(409).send({
              error: err instanceof Error ? err.message : 'Access review campaign is closed',
              code: 'ACCESS_REVIEW_CLOSED',
            });
          }
          if (conflictCode === 'ACCESS_REVIEW_ITEM_ALREADY_DECIDED') {
            skipped.push({ itemId: item.itemId, reason: 'already_decided' });
            continue;
          }
          throw err;
        }
      }

      const updatedCampaign = await services.repo.getAccessReviewCampaign(campaign.reviewId);

      await recordAdminAudit(services, req, {
        action: 'access_review.items_bulk_decided',
        targetType: 'access_review',
        targetId: campaign.reviewId,
        buId: auth.authUser?.role === 'bu_admin' ? auth.authUser.buId : null,
        summary: `Access review '${campaign.name}': bulk ${input.decision} ${updatedCount} item(s) (${skipped.length} skipped)${targetRole ? ` -> ${targetRole}` : ''}`,
        after: {
          reviewId: campaign.reviewId,
          decision: input.decision,
          newRole: targetRole,
          rationale: decisionNote,
          updatedCount,
          skippedCount: skipped.length,
          decidedItemIds,
          revokedKeysCount,
          revokedDevicesCount,
          campaignStatus: updatedCampaign?.status ?? campaign.status,
        },
      });

      const response: BulkDecideAccessReviewItemsResponse = {
        reviewId: campaign.reviewId,
        decision: input.decision,
        updatedCount,
        skippedCount: skipped.length,
        revokedKeysCount,
        revokedDevicesCount,
        skipped,
        review: updatedCampaign,
      };
      return reply.code(200).send(response);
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

      const targetUser = await services.repo.getUser(item.userId);
      if (!targetUser) {
        if (auth.authUser?.role === 'bu_admin' && item.buId !== auth.authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only decide access review items within their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        return reply.code(404).send({
          error: `Target user '${item.userId}' for access review item '${item.itemId}' no longer exists`,
          code: 'NOT_FOUND',
        });
      }

      if (auth.authUser && targetUser.userId === auth.authUser.userId) {
        return reply.code(403).send({
          error: 'Reviewers cannot decide their own access review item',
          code: 'FORBIDDEN_SELF_DECISION',
        });
      }

      const nextRole: UserRole | null =
        input.decision === 'downgrade' ? (input.newRole ?? 'developer') : null;

      if (auth.authUser?.role === 'bu_admin') {
        if (targetUser.buId !== auth.authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only decide access review items within their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (isOrgWideRole(targetUser.role)) {
          return reply.code(403).send({
            error: 'BU admins cannot decide access review items for organization-wide roles',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
        if (nextRole && !isBuAdminAllowedRole(nextRole)) {
          return reply.code(403).send({
            error: 'BU admins can only downgrade users to bu_admin, team_manager, or developer roles',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
      }

      let appliedNewRole: UserRole | null = null;
      let revokedKeysCount = 0;
      let revokedDevicesCount = 0;

      if (input.decision === 'downgrade' && nextRole) {
        if (
          nextRole === 'org_admin' ||
          ROLE_PRIVILEGE_RANK[nextRole] >= ROLE_PRIVILEGE_RANK[targetUser.role]
        ) {
          return reply.code(400).send({
            error:
              nextRole === 'org_admin'
                ? 'Downgrade decision cannot assign the org_admin role'
                : `Downgrade decision must assign a role with strictly lower privilege than '${targetUser.role}'`,
            code: 'INVALID_ROLE_DOWNGRADE',
          });
        }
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
        appliedNewRole = nextRole;
      } else if (input.decision === 'revoke') {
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
