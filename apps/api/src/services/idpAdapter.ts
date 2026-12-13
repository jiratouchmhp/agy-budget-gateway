import { createRemoteJWKSet, jwtVerify } from 'jose';
import type {
  IdpConfig,
  IdpGroupMapping,
  IdpProvider,
  IdpSyncResult,
} from '@agy/shared';
import type { AppConfig } from '../config.js';
import type { ControlPlaneRepository } from '../db/repository.js';
import type { LiteLlmClient } from './litellmClient.js';

export interface VerifiedOidcClaims {
  provider: IdpProvider;
  subject: string;
  email: string | null;
  displayName: string | null;
  groups: string[];
  verifiedByJwks: boolean;
}

/**
 * Pluggable Enterprise Identity Provider Adapter (Microsoft Entra ID & Google Cloud Identity).
 * - When `OIDC_ENFORCE=true`: performs full cryptographic JWKS verification using `jose`.
 * - In local/dev mode (`OIDC_ENFORCE=false`): cleanly validates structured demo tokens and
 *   decodes unsigned/dev JWT payloads for zero-SaaS local testing.
 */
export class IdpAdapter {
  private readonly jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

  constructor(private readonly config: AppConfig) {}

  private async resolveJwksUri(issuerUrl: string): Promise<string> {
    if (this.config.oidcJwksUri) {
      return this.config.oidcJwksUri;
    }
    const cleanIssuer = issuerUrl.replace(/\/+$/, '');
    const discoveryUrl = `${cleanIssuer}/.well-known/openid-configuration`;
    const res = await fetch(discoveryUrl, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) {
      throw new Error(`OIDC discovery failed at ${discoveryUrl} (${res.status})`);
    }
    const doc = (await res.json()) as { jwks_uri?: string };
    if (!doc.jwks_uri) {
      throw new Error(`OIDC discovery document missing jwks_uri at ${discoveryUrl}`);
    }
    return doc.jwks_uri;
  }

  private async getJwks(issuerUrl: string): Promise<ReturnType<typeof createRemoteJWKSet>> {
    const cached = this.jwksCache.get(issuerUrl);
    if (cached) return cached;
    const jwksUri = await this.resolveJwksUri(issuerUrl);
    const jwks = createRemoteJWKSet(new URL(jwksUri));
    this.jwksCache.set(issuerUrl, jwks);
    return jwks;
  }

  public async verifyOidcToken(
    token: string,
    idpConfig: IdpConfig,
    overrideProvider?: IdpProvider,
  ): Promise<VerifiedOidcClaims> {
    const provider = overrideProvider ?? idpConfig.activeProvider;
    const trimmed = token.trim();
    if (!trimmed) {
      throw new Error('Empty OIDC token');
    }

    if (this.config.oidcEnforce) {
      const issuer =
        provider === 'gcp_cloud_identity'
          ? 'https://accounts.google.com'
          : idpConfig.entraIssuerUrl || this.config.oidcIssuerUrl;
      const audience =
        provider === 'gcp_cloud_identity'
          ? idpConfig.gcpClientId
          : idpConfig.entraClientId || this.config.oidcClientId;

      const jwks = await this.getJwks(issuer);
      const { payload } = await jwtVerify(trimmed, jwks, {
        issuer,
        audience,
      });

      const subject = String(payload.oid ?? payload.sub ?? '');
      if (!subject) {
        throw new Error('OIDC token missing subject/oid claim');
      }
      const emailRaw =
        payload.email ?? payload.preferred_username ?? payload.upn ?? null;
      const groups = Array.isArray(payload.groups)
        ? payload.groups.map((g) => String(g))
        : [];
      return {
        provider,
        subject,
        email: emailRaw ? String(emailRaw).toLowerCase() : null,
        displayName: payload.name ? String(payload.name) : null,
        groups,
        verifiedByJwks: true,
      };
    }

    // Local / Dev token validation:
    // 1) Structured demo tokens: "dev-oidc:<email-or-id>", "entra-demo:<email>", "gcp-demo:<email>"
    const demoMatch = /^(dev-oidc|entra-demo|gcp-demo):(.+)$/i.exec(trimmed);
    if (demoMatch) {
      const prefix = demoMatch[1].toLowerCase();
      const target = demoMatch[2].trim();
      const resolvedProvider: IdpProvider =
        prefix === 'gcp-demo'
          ? 'gcp_cloud_identity'
          : prefix === 'entra-demo'
            ? 'entra_id'
            : provider;
      const isEmail = target.includes('@');
      return {
        provider: resolvedProvider,
        subject: isEmail ? `demo-sub:${target.toLowerCase()}` : target,
        email: isEmail ? target.toLowerCase() : null,
        displayName: null,
        groups: [],
        verifiedByJwks: false,
      };
    }

    // 2) Standard 3-part JWT decoded in local mode (checks JSON payload & optional exp)
    const parts = trimmed.split('.');
    if (parts.length === 3) {
      try {
        const json = Buffer.from(parts[1], 'base64url').toString('utf8');
        const payload = JSON.parse(json) as Record<string, unknown>;
        if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) {
          throw new Error('OIDC token is expired');
        }
        const subject = String(payload.oid ?? payload.sub ?? '');
        const emailRaw =
          payload.email ?? payload.preferred_username ?? payload.upn ?? null;
        if (!subject && !emailRaw) {
          throw new Error('JWT payload missing sub/oid/email claim');
        }
        const groups = Array.isArray(payload.groups)
          ? payload.groups.map((g) => String(g))
          : [];
        return {
          provider,
          subject: subject || `jwt:${String(emailRaw)}`,
          email: emailRaw ? String(emailRaw).toLowerCase() : null,
          displayName: payload.name ? String(payload.name) : null,
          groups,
          verifiedByJwks: false,
        };
      } catch (err) {
        if (err instanceof Error && err.message.includes('expired')) {
          throw err;
        }
        throw new Error('Malformed OIDC JWT payload');
      }
    }

    throw new Error(
      'Invalid OIDC token format. Provide a valid JWT or dev token (e.g. dev-oidc:alex.rivera@acme-fin.internal).',
    );
  }

  /**
   * Resolves highest-priority (lowest integer priority) group mapping for a user's IdP groups.
   */
  public resolveMappingForGroups(
    provider: IdpProvider,
    groups: string[],
    mappings: IdpGroupMapping[],
  ): IdpGroupMapping | null {
    if (groups.length === 0) return null;
    const normalized = new Set(groups.map((g) => g.toLowerCase()));
    const matches = mappings
      .filter(
        (m) =>
          m.idpProvider === provider &&
          (normalized.has(m.idpGroupId.toLowerCase()) ||
            normalized.has(m.idpGroupName.toLowerCase())),
      )
      .sort((a, b) => a.priority - b.priority);
    return matches[0] ?? null;
  }

  /**
   * Runs directory sync against `idp_group_mappings` and revokes any lingering keys
   * belonging to offboarded/suspended users when `autoOffboardEnabled` is true.
   */
  public async runDirectorySync(
    repo: ControlPlaneRepository,
    litellmClient: LiteLlmClient,
  ): Promise<IdpSyncResult> {
    const syncedAt = new Date().toISOString();
    const idpConfig = await repo.getIdpConfig();
    const users = await repo.listUsers();
    const mappings = await repo.listIdpGroupMappings();

    let usersUpdated = 0;
    let usersOffboarded = 0;
    let keysRevoked = 0;

    for (const user of users) {
      if (user.status === 'offboarded' || user.status === 'suspended') {
        if (user.status === 'offboarded') {
          usersOffboarded += 1;
        }
        if (idpConfig.autoOffboardEnabled) {
          const revoked = await repo.revokeAllUserKeys(
            user.userId,
            `idp_sync_${user.status}`,
            syncedAt,
          );
          for (const key of revoked) {
            await litellmClient.deleteKey(key.litellmKeyHash);
          }
          keysRevoked += revoked.length;
        }
        await repo.updateUser(user.userId, { lastIdpSyncAt: syncedAt });
        usersUpdated += 1;
        continue;
      }

      // Active user: verify team mapping alignment if an active provider mapping exists
      const teamMapping = mappings.find(
        (m) => m.idpProvider === idpConfig.activeProvider && m.teamId === user.teamId,
      );
      if (teamMapping && teamMapping.buId !== user.buId) {
        await repo.updateUser(user.userId, {
          buId: teamMapping.buId,
          lastIdpSyncAt: syncedAt,
        });
      } else {
        await repo.updateUser(user.userId, { lastIdpSyncAt: syncedAt });
      }
      usersUpdated += 1;
    }

    await repo.upsertIdpConfig({ lastSyncAt: syncedAt });

    return {
      provider: idpConfig.activeProvider,
      syncedAt,
      usersChecked: users.length,
      usersUpdated,
      usersOffboarded,
      keysRevoked,
    };
  }
}
