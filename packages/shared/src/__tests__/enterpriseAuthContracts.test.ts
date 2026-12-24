import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AdminSetUserPasswordInputSchema,
  AuthDiscoverInputSchema,
  AuthDiscoverResponseSchema,
  AuthLoginInputSchema,
  AuthLoginMethodProtocolSchema,
  AuthLoginMethodProviderSchema,
  AuthMethodSchema,
  AuthPostureBlockerSchema,
  AuthPostureModeSchema,
  AuthPostureReadinessResponseSchema,
  AuthPostureSchema,
  AuthSessionResponseSchema,
  BootstrapIdpConfigSchema,
  CreateIdpSourceInputSchema,
  EmailTransportSchema,
  EnabledOidcSourceSummarySchema,
  EnabledSsoSourceSummarySchema,
  IdpConfigSchema,
  IdpLiveTestInputSchema,
  IdpSourceConfigSchema,
  IdpSourceSchema,
  IdpSourceStatusItemSchema,
  IdpStatusSummarySchema,
  IdpTestConnectionInputSchema,
  MfaEnrollResponseSchema,
  MfaSetupResponseSchema,
  MfaVerifyResponseSchema,
  OnboardingCompleteInputSchema,
  OnboardingSaveIdpInputSchema,
  OnboardingTestIdpInputSchema,
  OpsCapabilitiesSchema,
  PortalWhoAmIResponseSchema,
  PublicLoginMethodsResponseSchema,
  SetUserPasswordInputSchema,
  UpdateAuthPostureInputSchema,
  UpdateIdpConfigInputSchema,
  UpdateIdpSourceInputSchema,
  UpdateUserInputSchema,
  VerifiedAdminSsoSourceSummarySchema,
  WhoAmIResponseSchema,
  type AuthDiscoverInput,
  type AuthDiscoverResponse,
  type AuthLoginInput,
  type AuthLoginMethodProtocol,
  type AuthLoginMethodProvider,
  type AuthMethod,
  type AuthPostureBlocker,
  type AuthPostureMode,
  type AuthPostureReadinessResponse,
  type CreateIdpSourceInput,
  type EnabledSsoSourceSummary,
  type IdpConfig,
  type IdpLiveTestInput,
  type IdpSource,
  type MfaSetupResponse,
  type MfaVerifyResponse,
  type OnboardingCompleteInput,
  type OpsCapabilities,
  type PublicLoginMethodsResponse,
  type SetUserPasswordInput,
  type UpdateAuthPostureInput,
  type UpdateIdpConfigInput,
  type UpdateIdpSourceInput,
  type UpdateUserInput,
  type VerifiedAdminSsoSourceSummary,
  type WhoAmIResponse,
} from '../index.js';

const SAMPLE_SAML_CERT_PEM = [
  '-----BEGIN CERTIFICATE-----',
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAnSampleTestCertDataOnly',
  '-----END CERTIFICATE-----',
].join('\n');

const SAMPLE_USER = {
  userId: 'usr-admin-1',
  idpProvider: 'standalone_local' as const,
  idpSubject: 'local:admin@corp.example',
  email: 'admin@corp.example',
  displayName: 'Platform Admin',
  orgId: 'org-acme',
  buId: 'bu-eng',
  teamId: 'team-platform',
  role: 'org_admin' as const,
  status: 'active' as const,
  mustChangePassword: true,
  mfaEnabled: true,
  lastIdpSyncAt: '2026-12-24T00:00:00.000Z',
  createdAt: '2026-12-24T00:00:00.000Z',
  updatedAt: '2026-12-24T00:00:00.000Z',
};

describe('Enterprise Auth Posture & Core Enums', () => {
  it('validates AuthPostureModeSchema and preserves legacy AuthPostureSchema', () => {
    const validModes: AuthPostureMode[] = [
      'platform_only',
      'hybrid',
      'idp_only',
      'iap_enforced',
    ];
    for (const mode of validModes) {
      assert.equal(AuthPostureModeSchema.parse(mode), mode);
    }
    assert.equal(AuthPostureModeSchema.safeParse('standalone_local').success, false);
    assert.equal(AuthPostureModeSchema.safeParse('unknown').success, false);

    assert.equal(AuthPostureSchema.parse('standalone_local'), 'standalone_local');
    assert.equal(AuthPostureSchema.parse('hybrid'), 'hybrid');
    assert.equal(AuthPostureSchema.parse('idp_enforced'), 'idp_enforced');
  });

  it('validates AuthMethodSchema and AuthLoginMethodProtocolSchema', () => {
    const methods: AuthMethod[] = [
      'password',
      'oidc',
      'saml',
      'iap',
      'partner_sso',
      'break_glass',
      'pat',
    ];
    for (const method of methods) {
      assert.equal(AuthMethodSchema.parse(method), method);
    }
    assert.equal(AuthMethodSchema.safeParse('basic').success, false);

    const protocols: AuthLoginMethodProtocol[] = ['oidc', 'saml', 'iap'];
    for (const protocol of protocols) {
      assert.equal(AuthLoginMethodProtocolSchema.parse(protocol), protocol);
    }
    assert.equal(AuthLoginMethodProtocolSchema.safeParse('ldap').success, false);
  });
});

describe('AuthLoginInputSchema with TOTP & recoveryCode', () => {
  it('accepts email+password with optional totpCode and recoveryCode', () => {
    const base: AuthLoginInput = AuthLoginInputSchema.parse({
      email: '  Admin@Corp.Example ',
      password: 'CorrectHorseBatteryStaple!2026',
    });
    assert.equal(base.email, 'admin@corp.example');
    assert.equal(base.totpCode, undefined);
    assert.equal(base.recoveryCode, undefined);

    const withTotp = AuthLoginInputSchema.parse({
      email: 'admin@corp.example',
      password: 'secret',
      totpCode: ' 123456 ',
      recoveryCode: '   ',
    });
    assert.equal(withTotp.totpCode, '123456');
    assert.equal(withTotp.recoveryCode, undefined);

    const withRecovery = AuthLoginInputSchema.parse({
      email: 'admin@corp.example',
      password: 'secret',
      totpCode: '',
      recoveryCode: ' ABCD-EFGH-1234 ',
    });
    assert.equal(withRecovery.totpCode, undefined);
    assert.equal(withRecovery.recoveryCode, 'ABCD-EFGH-1234');
  });

  it('rejects oversized totpCode or recoveryCode', () => {
    assert.equal(
      AuthLoginInputSchema.safeParse({
        email: 'admin@corp.example',
        password: 'secret',
        totpCode: '1'.repeat(17),
      }).success,
      false,
    );
    assert.equal(
      AuthLoginInputSchema.safeParse({
        email: 'admin@corp.example',
        password: 'secret',
        recoveryCode: 'A'.repeat(65),
      }).success,
      false,
    );
  });
});

describe('PublicLoginMethodsResponse & AuthDiscover schemas', () => {
  const oidcProvider: AuthLoginMethodProvider = {
    sourceId: 'src-okta',
    name: 'Okta Workforce',
    provider: 'generic_oidc',
    protocol: 'oidc',
    isPrimary: true,
    startUrl: '/api/v1/auth/oidc/start?sourceId=src-okta',
    domainCount: 2,
  };

  const samlProvider: AuthLoginMethodProvider = {
    sourceId: 'src-saml',
    name: 'Corporate SAML 2.0',
    provider: 'saml_sso',
    protocol: 'saml',
    isPrimary: false,
    startUrl: '/api/v1/auth/saml/start?sourceId=src-saml',
    domainCount: 1,
  };

  it('validates PublicLoginMethodsResponseSchema across OIDC and SAML providers', () => {
    const payload: PublicLoginMethodsResponse = PublicLoginMethodsResponseSchema.parse({
      authPosture: 'hybrid',
      localAuthEnabled: true,
      allowSelfRegistration: false,
      onboardingCompleted: true,
      autoRedirectSso: false,
      iapProtected: false,
      breakGlassAvailable: false,
      hrdEnabled: true,
      providers: [oidcProvider, samlProvider],
      deviceFlowSupported: true,
    });
    assert.equal(payload.providers.length, 2);
    assert.equal(payload.providers[1].protocol, 'saml');

    assert.equal(
      AuthLoginMethodProviderSchema.safeParse({ ...oidcProvider, domainCount: -1 }).success,
      false,
    );
    assert.equal(
      AuthLoginMethodProviderSchema.safeParse({ ...oidcProvider, startUrl: '' }).success,
      false,
    );
  });

  it('validates AuthDiscoverInputSchema and AuthDiscoverResponseSchema', () => {
    const input: AuthDiscoverInput = AuthDiscoverInputSchema.parse({
      email: '  Dev@Corp.Example ',
    });
    assert.equal(input.email, 'dev@corp.example');
    assert.equal(AuthDiscoverInputSchema.safeParse({ email: 'not-an-email' }).success, false);

    const ssoResp: AuthDiscoverResponse = AuthDiscoverResponseSchema.parse({
      strategy: 'sso',
      provider: samlProvider,
    });
    assert.equal(ssoResp.strategy, 'sso');
    assert.equal(ssoResp.provider?.sourceId, 'src-saml');

    const localResp = AuthDiscoverResponseSchema.parse({ strategy: 'local' });
    assert.equal(localResp.provider, undefined);

    const chooseResp = AuthDiscoverResponseSchema.parse({ strategy: 'choose' });
    assert.equal(chooseResp.strategy, 'choose');

    assert.equal(AuthDiscoverResponseSchema.safeParse({ strategy: 'redirect' }).success, false);
  });
});

describe('AuthPostureReadinessResponse & UpdateAuthPostureInput schemas', () => {
  it('validates readiness response with blockers, verified sources, and unlinked local users', () => {
    const blocker: AuthPostureBlocker = AuthPostureBlockerSchema.parse({
      code: 'SSO_ADMIN_UNVERIFIED',
      message: 'Complete an interactive SSO login as an active org_admin first.',
      severity: 'error',
    });
    assert.equal(blocker.severity, 'error');

    const verifiedSource: VerifiedAdminSsoSourceSummary = VerifiedAdminSsoSourceSummarySchema.parse({
      sourceId: 'src-entra',
      name: 'Microsoft Entra ID',
      provider: 'entra_id',
      verifiedAt: '2026-12-24T08:00:00.000Z',
      verifiedEmail: 'admin@corp.example',
    });
    assert.equal(verifiedSource.provider, 'entra_id');

    const readiness: AuthPostureReadinessResponse = AuthPostureReadinessResponseSchema.parse({
      currentPosture: 'hybrid',
      localAuthEnabled: true,
      autoRedirectSso: false,
      requireAdminMfa: true,
      canDisableLocalAuth: false,
      blockers: [blocker, { code: 'LOCAL_USERS_IMPACT', message: '2 local users will re-enroll.', severity: 'warning' }],
      verifiedAdminSsoSources: [verifiedSource],
      unlinkedLocalUsersCount: 2,
      unlinkedLocalUsersSample: [
        {
          userId: 'usr-local-1',
          email: 'local1@corp.example',
          displayName: 'Local One',
          role: 'developer',
        },
      ],
      unlinkedLocalDeviceCount: 1,
      breakGlassConfigured: false,
      enabledExternalSourceCount: 1,
    });
    assert.equal(readiness.unlinkedLocalUsersCount, 2);
    assert.equal(readiness.unlinkedLocalUsersSample[0].role, 'developer');

    const patch: UpdateAuthPostureInput = UpdateAuthPostureInputSchema.parse({
      localAuthEnabled: false,
      autoRedirectSso: true,
      requireAdminMfa: true,
    });
    assert.equal(patch.localAuthEnabled, false);
    assert.equal(patch.autoRedirectSso, true);
    assert.equal(patch.requireAdminMfa, true);
  });

  it('rejects negative impact counts in AuthPostureReadinessResponseSchema', () => {
    const res = AuthPostureReadinessResponseSchema.safeParse({
      currentPosture: 'hybrid',
      localAuthEnabled: true,
      autoRedirectSso: false,
      canDisableLocalAuth: false,
      blockers: [],
      verifiedAdminSsoSources: [],
      unlinkedLocalUsersCount: -1,
      unlinkedLocalUsersSample: [],
      unlinkedLocalDeviceCount: 0,
      breakGlassConfigured: false,
      enabledExternalSourceCount: 0,
    });
    assert.equal(res.success, false);
  });
});

describe('IdP Config, IdP Source, SAML 2.0 & Live Test schema parity', () => {
  it('validates posture fields, per-source verification timestamps, and SAML fields across IdP schemas', () => {
    const idpConfig: IdpConfig = IdpConfigSchema.parse({
      activeProvider: 'saml_sso',
      entraTenantId: '',
      entraClientId: '',
      entraIssuerUrl: '',
      gcpClientId: '',
      gcpDomain: '',
      samlEntityId: 'urn:corp:idp:saml2',
      samlSsoUrl: 'https://idp.corp.example/saml2/sso',
      samlCertificatePem: SAMPLE_SAML_CERT_PEM,
      samlCertPem: SAMPLE_SAML_CERT_PEM,
      samlMetadataUrl: 'https://idp.corp.example/saml2/metadata.xml',
      samlAllowIdpInitiated: false,
      localAuthEnabled: true,
      autoRedirectSso: false,
      requireAdminMfa: true,
      syncIntervalMinutes: 15,
      lastSyncAt: null,
      lastVerifiedSsoAt: '2026-12-24T08:00:00.000Z',
      lastVerifiedAdminSsoAt: '2026-12-24T08:00:00.000Z',
      lastVerifiedAdminSsoEmail: 'admin@corp.example',
      autoOffboardEnabled: false,
      updatedAt: '2026-12-24T08:00:00.000Z',
    });
    assert.equal(idpConfig.samlMetadataUrl, 'https://idp.corp.example/saml2/metadata.xml');
    assert.equal(idpConfig.requireAdminMfa, true);

    const cfgPatch: UpdateIdpConfigInput = UpdateIdpConfigInputSchema.parse({
      localAuthEnabled: false,
      autoRedirectSso: true,
      requireAdminMfa: true,
      samlEntityId: 'https://idp.corp.example/entity',
      samlSsoUrl: 'https://idp.corp.example/sso',
      samlCertPem: SAMPLE_SAML_CERT_PEM,
      samlMetadataUrl: 'https://idp.corp.example/metadata.xml',
      samlAllowIdpInitiated: true,
    });
    assert.equal(cfgPatch.samlAllowIdpInitiated, true);
    assert.equal(cfgPatch.localAuthEnabled, false);

    assert.equal(IdpSourceSchema, IdpSourceConfigSchema);
    const source: IdpSource = IdpSourceSchema.parse({
      sourceId: 'src-saml-1',
      name: 'Corp SAML',
      provider: 'saml_sso',
      enabled: true,
      isPrimary: true,
      priority: 10,
      samlEntityId: 'https://idp.corp.example/entity',
      samlSsoUrl: 'https://idp.corp.example/sso',
      samlCertificatePem: SAMPLE_SAML_CERT_PEM,
      samlCertPem: SAMPLE_SAML_CERT_PEM,
      samlMetadataUrl: 'https://idp.corp.example/metadata.xml',
      samlAllowIdpInitiated: false,
      localAuthEnabled: true,
      autoRedirectSso: false,
      requireAdminMfa: true,
      lastVerifiedSsoAt: '2026-12-24T08:00:00.000Z',
      lastVerifiedAdminSsoAt: '2026-12-24T08:01:00.000Z',
      lastVerifiedAdminSsoEmail: 'admin@corp.example',
      createdAt: '2026-12-24T00:00:00.000Z',
      updatedAt: '2026-12-24T08:01:00.000Z',
    });
    assert.equal(source.lastVerifiedAdminSsoEmail, 'admin@corp.example');
    assert.equal(source.samlMetadataUrl, 'https://idp.corp.example/metadata.xml');

    const createInput: CreateIdpSourceInput = CreateIdpSourceInputSchema.parse({
      name: 'Corp SAML',
      provider: 'saml_sso',
      samlEntityId: 'urn:corp:saml',
      samlSsoUrl: 'https://idp.corp.example/sso',
      samlCertPem: SAMPLE_SAML_CERT_PEM,
      samlMetadataUrl: 'https://idp.corp.example/metadata.xml',
      samlAllowIdpInitiated: false,
    });
    assert.equal(createInput.provider, 'saml_sso');
    assert.equal(createInput.samlCertPem, SAMPLE_SAML_CERT_PEM);

    const updateInput: UpdateIdpSourceInput = UpdateIdpSourceInputSchema.parse({
      samlMetadataUrl: '',
      samlAllowIdpInitiated: true,
      lastVerifiedSsoAt: '2026-12-24T08:05:00.000Z',
      lastVerifiedAdminSsoAt: '2026-12-24T08:05:00.000Z',
      lastVerifiedAdminSsoEmail: 'admin@corp.example',
    });
    assert.equal(updateInput.samlMetadataUrl, null);
    assert.equal(updateInput.lastVerifiedAdminSsoEmail, 'admin@corp.example');

    const sourceStatus = IdpSourceStatusItemSchema.parse({
      sourceId: 'src-saml-1',
      name: 'Corp SAML',
      provider: 'saml_sso',
      enabled: true,
      isPrimary: true,
      priority: 10,
      allowedDomains: ['corp.example'],
      tenantOrDomain: 'corp.example',
      overallStatus: 'connected',
      statusHeadline: 'Connected',
      remediation: null,
      mappedGroupsCount: 0,
      linkedUsersCount: 5,
      lastLiveTestAt: null,
      lastLiveTestStatus: null,
      lastLiveTestSummary: null,
      lastVerifiedSsoAt: '2026-12-24T08:00:00.000Z',
      lastVerifiedAdminSsoAt: '2026-12-24T08:00:00.000Z',
      lastVerifiedAdminSsoEmail: 'admin@corp.example',
      lastSyncAt: null,
      lastSyncMode: null,
      lastSyncGroupsDiscovered: null,
      lastOffboardSkippedReason: null,
      autoOffboardEnabled: false,
      syncIntervalMinutes: 15,
      unmappedUserPolicy: 'deny',
    });
    assert.equal(sourceStatus.lastVerifiedAdminSsoEmail, 'admin@corp.example');

    const statusSummary = IdpStatusSummarySchema.parse({
      overallStatus: 'connected',
      statusHeadline: 'Connected',
      statusDetail: 'Ready',
      remediation: null,
      authMode: 'local_pilot',
      authPosture: 'hybrid',
      deploymentProfile: 'enterprise',
      activeProvider: 'saml_sso',
      primarySourceId: 'src-saml-1',
      tenantOrDomain: 'corp.example',
      ssoReady: true,
      adminSsoVerified: true,
      lastVerifiedAdminSsoAt: '2026-12-24T08:00:00.000Z',
      lastVerifiedAdminSsoEmail: 'admin@corp.example',
      bootstrapAdminRetired: false,
      localAuthEnabled: true,
      autoRedirectSso: false,
      requireAdminMfa: false,
      oidcRedirectUri: 'https://portal.corp.example/api/v1/auth/oidc/callback',
      controlPlaneServiceAccountEmail: null,
      sources: [sourceStatus],
      enabledSourceCount: 1,
      multiIdpPolicies: {
        accountLinkingPolicy: 'verified_email',
        multiIdpConflictPolicy: 'source_priority',
        crossSourceOffboardPolicy: 'primary_authoritative',
      },
      directorySync: {
        mode: 'jit_claims_only',
        lastSyncAt: null,
        groupsDiscovered: 0,
        mappedGroupsCount: 0,
        activeUsersCount: 5,
        offboardedUsersCount: 0,
        multiSourceUsersCount: 0,
        identityConflictCount: 0,
        autoOffboardEnabled: false,
        syncIntervalMinutes: 15,
        lastOffboardSkippedReason: null,
      },
      lastLiveTest: { testedAt: null, status: null, summary: null },
      partnerFederation: { totalCount: 0, enabledCount: 0 },
    });
    assert.equal(statusSummary.authPosture, 'hybrid');
  });

  it('validates IdpLiveTestInputSchema, Onboarding, and Bootstrap schemas with SAML + SSRF guards', () => {
    assert.equal(IdpLiveTestInputSchema, IdpTestConnectionInputSchema);

    const liveTestInput: IdpLiveTestInput = IdpLiveTestInputSchema.parse({
      provider: 'saml_sso',
      samlEntityId: 'https://idp.corp.example/entity',
      samlSsoUrl: 'https://idp.corp.example/sso',
      samlCertPem: SAMPLE_SAML_CERT_PEM,
      samlMetadataUrl: 'https://idp.corp.example/metadata.xml',
      samlAllowIdpInitiated: false,
    });
    assert.equal(liveTestInput.provider, 'saml_sso');
    assert.equal(liveTestInput.samlMetadataUrl, 'https://idp.corp.example/metadata.xml');

    // SSRF guard on samlMetadataUrl and samlSsoUrl
    assert.equal(
      IdpLiveTestInputSchema.safeParse({
        provider: 'saml_sso',
        samlMetadataUrl: 'http://169.254.169.254/latest/meta-data',
      }).success,
      false,
    );
    assert.equal(
      IdpLiveTestInputSchema.safeParse({
        provider: 'saml_sso',
        samlSsoUrl: 'https://metadata.google.internal/saml',
      }).success,
      false,
    );
    assert.equal(
      IdpLiveTestInputSchema.safeParse({
        provider: 'saml_sso',
        samlCertPem: 'too-short',
      }).success,
      false,
    );

    const onboardingTest = OnboardingTestIdpInputSchema.parse({
      provider: 'saml_sso',
      samlEntityId: 'urn:corp:idp',
      samlSsoUrl: 'https://idp.corp.example/sso',
      samlCertPem: SAMPLE_SAML_CERT_PEM,
      samlMetadataUrl: 'https://idp.corp.example/metadata.xml',
      samlAllowIdpInitiated: false,
    });
    assert.equal(onboardingTest.samlMetadataUrl, 'https://idp.corp.example/metadata.xml');

    const onboardingSave = OnboardingSaveIdpInputSchema.parse({
      activeProvider: 'saml_sso',
      samlEntityId: 'urn:corp:idp',
      samlSsoUrl: 'https://idp.corp.example/sso',
      samlCertPem: SAMPLE_SAML_CERT_PEM,
      samlMetadataUrl: 'https://idp.corp.example/metadata.xml',
      localAuthEnabled: true,
      autoRedirectSso: false,
      requireAdminMfa: true,
    });
    assert.equal(onboardingSave.requireAdminMfa, true);

    const completeInput: OnboardingCompleteInput = OnboardingCompleteInputSchema.parse({
      retireBootstrapAdmin: false,
      localAuthEnabled: true,
      autoRedirectSso: false,
      requireAdminMfa: true,
      samlEntityId: 'urn:corp:idp',
      samlSsoUrl: 'https://idp.corp.example/sso',
      samlCertPem: SAMPLE_SAML_CERT_PEM,
      samlMetadataUrl: 'https://idp.corp.example/metadata.xml',
      samlAllowIdpInitiated: false,
    });
    assert.equal(completeInput.samlEntityId, 'urn:corp:idp');

    const bootstrapIdp = BootstrapIdpConfigSchema.parse({
      activeProvider: 'saml_sso',
      samlEntityId: 'urn:corp:idp',
      samlSsoUrl: 'https://idp.corp.example/sso',
      samlCertPem: SAMPLE_SAML_CERT_PEM,
      samlMetadataUrl: 'https://idp.corp.example/metadata.xml',
      localAuthEnabled: true,
    });
    assert.equal(bootstrapIdp.localAuthEnabled, true);
  });
});

describe('User linking, password reset, MFA & WhoAmI schemas', () => {
  it('allows idpProvider and idpSubject on UpdateUserInputSchema and mustChangePassword on SetUserPasswordInputSchema', () => {
    const linkPatch: UpdateUserInput = UpdateUserInputSchema.parse({
      idpProvider: 'entra_id',
      idpSubject: 'oid-1234-5678',
      authoritativeSourceId: 'src-entra',
    });
    assert.equal(linkPatch.idpProvider, 'entra_id');
    assert.equal(linkPatch.idpSubject, 'oid-1234-5678');

    assert.equal(
      UpdateUserInputSchema.safeParse({ idpSubject: '   ' }).success,
      false,
    );

    assert.equal(SetUserPasswordInputSchema, AdminSetUserPasswordInputSchema);
    const pwdReset: SetUserPasswordInput = SetUserPasswordInputSchema.parse({
      password: 'TempPassword!2026',
      mustChangePassword: true,
    });
    assert.equal(pwdReset.mustChangePassword, true);
  });

  it('supports recoveryCodes on MFA responses and authMethod + user.mustChangePassword on WhoAmIResponse', () => {
    assert.equal(MfaEnrollResponseSchema, MfaSetupResponseSchema);
    const setup: MfaSetupResponse = MfaSetupResponseSchema.parse({
      secretBase32: 'JBSWY3DPEHPK3PXP',
      otpauthUri: 'otpauth://totp/Antigravity:admin@corp.example?secret=JBSWY3DPEHPK3PXP',
      mfaEnabled: false,
      recoveryCodes: ['ABCD-1234', 'EFGH-5678'],
    });
    assert.equal(setup.recoveryCodes?.length, 2);

    const verify: MfaVerifyResponse = MfaVerifyResponseSchema.parse({
      mfaEnabled: true,
      recoveryCodes: ['ABCD-1234', 'EFGH-5678'],
    });
    assert.equal(verify.mfaEnabled, true);
    assert.equal(verify.recoveryCodes?.length, 2);

    assert.equal(WhoAmIResponseSchema, PortalWhoAmIResponseSchema);
    const whoami: WhoAmIResponse = WhoAmIResponseSchema.parse({
      authenticated: true,
      authSource: 'session',
      authMethod: 'break_glass',
      email: 'admin@corp.example',
      user: SAMPLE_USER,
      defaultTeamId: 'team-platform',
      onboardingCompleted: true,
      canSelfEnroll: false,
    });
    assert.equal(whoami.authMethod, 'break_glass');
    assert.equal(whoami.user?.mustChangePassword, true);

    const sessionResp = AuthSessionResponseSchema.parse({
      authenticated: true,
      user: SAMPLE_USER,
      onboardingCompleted: true,
      authMethod: 'password',
    });
    assert.equal(sessionResp.authMethod, 'password');
  });
});

describe('OpsCapabilitiesSchema public stripping & unified SSO sources', () => {
  const MINIMAL_PUBLIC_CAPS = {
    authMode: 'local_pilot' as const,
    authPosture: 'hybrid' as const,
    seedMode: 'bootstrap' as const,
    enableGatewaySimulator: false,
    liveGatewayConnected: true,
    telemetrySource: 'sql' as const,
    socViewerEnabled: false,
    billingExportConfigured: false,
    selfServeInviteRequired: false,
    onboardingCompleted: true,
    activeIdpProvider: 'saml_sso' as const,
    oidcSsoReady: true,
    oidcProviderLabel: 'Corporate SAML 2.0',
    unmappedUserPolicy: 'deny' as const,
    allowLocalSelfRegistration: false,
    bootstrapAdminRetired: false,
    localAuthEnabled: true,
    autoRedirectSso: false,
    allowBootstrapRecovery: false,
    iapProtected: false,
    enabledOidcSources: [
      {
        sourceId: 'src-oidc',
        name: 'Okta OIDC',
        provider: 'generic_oidc' as const,
        isPrimary: false,
      },
    ],
    enabledSsoSources: [
      {
        sourceId: 'src-saml',
        name: 'Corp SAML',
        provider: 'saml_sso' as const,
        protocol: 'saml' as const,
        isPrimary: true,
        startUrl: '/api/v1/auth/saml/start?sourceId=src-saml',
      },
    ],
  };

  it('parses unauthenticated stripped capabilities when sensitive fields are omitted', () => {
    const parsed: OpsCapabilities = OpsCapabilitiesSchema.parse(MINIMAL_PUBLIC_CAPS);
    assert.equal(parsed.authPosture, 'hybrid');
    assert.equal(parsed.localAuthEnabled, true);
    assert.equal(parsed.autoRedirectSso, false);
    assert.equal(parsed.allowBootstrapRecovery, false);
    assert.equal(parsed.controlPlaneServiceAccountEmail, undefined);
    assert.equal(parsed.gcpProjectId, undefined);
    assert.equal(parsed.allowedPrivateEndpointHosts, undefined);
    assert.equal(parsed.activePhase1KeyCount, undefined);
    assert.equal(parsed.activeEnrolledDeviceCount, undefined);
    assert.equal(parsed.scimBaseUrl, undefined);
    assert.equal(parsed.selfServeAllowedDomains, undefined);
    assert.equal(parsed.emailTransport, undefined);
    assert.equal(parsed.enabledSsoSources?.[0].protocol, 'saml');
    assert.equal(parsed.enabledOidcSources?.[0].allowedDomains, undefined);
  });

  it('parses capabilities when sensitive fields are explicitly null', () => {
    const parsed = OpsCapabilitiesSchema.parse({
      ...MINIMAL_PUBLIC_CAPS,
      controlPlaneServiceAccountEmail: null,
      gcpProjectId: null,
      allowedPrivateEndpointHosts: null,
      activePhase1KeyCount: null,
      activeEnrolledDeviceCount: null,
      scimBaseUrl: null,
      selfServeAllowedDomains: null,
      emailTransport: null,
    });
    assert.equal(parsed.controlPlaneServiceAccountEmail, null);
    assert.equal(parsed.gcpProjectId, null);
    assert.equal(parsed.scimBaseUrl, null);
    assert.equal(parsed.allowedPrivateEndpointHosts, undefined);
    assert.equal(parsed.activePhase1KeyCount, undefined);
    assert.equal(parsed.activeEnrolledDeviceCount, undefined);
    assert.equal(parsed.selfServeAllowedDomains, undefined);
    assert.equal(parsed.emailTransport, undefined);
  });

  it('parses full authenticated capabilities with enabledSsoSources and emailTransport', () => {
    const ssoSource: EnabledSsoSourceSummary = EnabledSsoSourceSummarySchema.parse({
      sourceId: 'src-oidc',
      name: 'Okta',
      provider: 'generic_oidc',
      protocol: 'oidc',
      isPrimary: true,
      startUrl: '/api/v1/auth/oidc/start?sourceId=src-oidc',
      allowedDomains: ['corp.example'],
    });
    assert.equal(ssoSource.protocol, 'oidc');
    assert.equal(EmailTransportSchema.parse('smtp'), 'smtp');
    assert.equal(
      EnabledOidcSourceSummarySchema.parse({
        sourceId: 'src-oidc',
        name: 'Okta',
        provider: 'generic_oidc',
        isPrimary: true,
      }).sourceId,
      'src-oidc',
    );

    const full = OpsCapabilitiesSchema.parse({
      ...MINIMAL_PUBLIC_CAPS,
      controlPlaneServiceAccountEmail: 'agy-cp@example-proj.iam.gserviceaccount.com',
      gcpProjectId: 'example-proj',
      allowedPrivateEndpointHosts: ['*.internal'],
      activePhase1KeyCount: 3,
      activeEnrolledDeviceCount: 12,
      scimBaseUrl: 'https://portal.corp.example/scim/v2',
      selfServeAllowedDomains: ['corp.example'],
      emailTransport: 'smtp',
      enabledSsoSources: [ssoSource],
    });
    assert.equal(full.emailTransport, 'smtp');
    assert.equal(full.activeEnrolledDeviceCount, 12);
    assert.deepEqual(full.selfServeAllowedDomains, ['corp.example']);
  });
});
