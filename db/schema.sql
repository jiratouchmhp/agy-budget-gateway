-- AI Enterprise Gateway Hierarchical Budget & IdP Control Plane Schema (PostgreSQL 16)
-- Database: agy_control_plane
-- Kept strictly synchronized with `apps/api/src/db/pgRepository.ts` (`PgControlPlaneRepository.init()`).

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Organizational Hierarchy (Org -> Business Unit -> Team -> User)
CREATE TABLE IF NOT EXISTS organizations (
    org_id          TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    cost_center     TEXT,
    active          BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS business_units (
    bu_id           TEXT PRIMARY KEY,
    org_id          TEXT NOT NULL REFERENCES organizations(org_id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    cost_center     TEXT,
    bu_admin_email  TEXT,
    active          BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS teams (
    team_id           TEXT PRIMARY KEY,
    bu_id             TEXT NOT NULL REFERENCES business_units(bu_id) ON DELETE CASCADE,
    org_id            TEXT NOT NULL REFERENCES organizations(org_id) ON DELETE CASCADE,
    name              TEXT NOT NULL,
    manager_email     TEXT NOT NULL,
    litellm_team_id   TEXT UNIQUE,
    active            BOOLEAN NOT NULL DEFAULT TRUE,
    expires_at        TIMESTAMPTZ,
    moved_from_bu_id  TEXT,
    moved_from_bu_name TEXT,
    moved_at          TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
    user_id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    idp_provider             TEXT NOT NULL CHECK (idp_provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')),
    idp_subject              TEXT NOT NULL, -- Immutable Entra oid, Google sub, OIDC sub, or local subject
    email                    TEXT NOT NULL UNIQUE,
    display_name             TEXT,
    password_hash            TEXT,          -- Optional scrypt password hash for Day-0 bootstrap or local_pilot (never returned in DTOs)
    mfa_secret_enc           TEXT,          -- Optional AES-GCM encrypted TOTP secret for standalone_local MFA (never returned in DTOs)
    mfa_enabled              BOOLEAN NOT NULL DEFAULT FALSE,
    mfa_last_used_step       BIGINT,
    mfa_recovery_codes_json  TEXT,
    must_change_password     BOOLEAN NOT NULL DEFAULT FALSE,
    citizen_id_hash          TEXT,          -- Optional HMAC-SHA256 hashed national/citizen ID for government cohort dedup
    authoritative_source_id  TEXT,
    identity_conflict        BOOLEAN NOT NULL DEFAULT FALSE,
    identity_conflict_detail TEXT,
    session_version          INTEGER NOT NULL DEFAULT 1,
    org_id                   TEXT NOT NULL REFERENCES organizations(org_id),
    bu_id                    TEXT NOT NULL REFERENCES business_units(bu_id),
    team_id                  TEXT NOT NULL REFERENCES teams(team_id),
    role                     TEXT NOT NULL DEFAULT 'developer'
                             CHECK (role IN ('developer', 'team_manager', 'bu_admin', 'org_admin', 'finops_viewer', 'security_auditor')),
    status                   TEXT NOT NULL DEFAULT 'active'
                             CHECK (status IN ('active', 'suspended', 'offboarded')),
    status_source            TEXT NOT NULL DEFAULT 'idp'
                             CHECK (status_source IN ('idp', 'admin')),
    offboarded_at            TIMESTAMPTZ,
    offboarded_reason        TEXT,
    last_idp_sync_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (idp_provider, idp_subject)
);

CREATE TABLE IF NOT EXISTS user_team_memberships (
    membership_id   TEXT PRIMARY KEY,
    user_id         UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    org_id          TEXT NOT NULL,
    bu_id           TEXT NOT NULL,
    team_id         TEXT NOT NULL,
    membership_type TEXT NOT NULL CHECK (membership_type IN ('primary', 'secondary')),
    scope_role      TEXT,
    source          TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'idp_group')),
    idp_mapping_id  TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, team_id)
);

CREATE TABLE IF NOT EXISTS deleted_bu_labels (
    bu_id       TEXT PRIMARY KEY,
    org_id      TEXT NOT NULL,
    name        TEXT NOT NULL,
    cost_center TEXT NOT NULL,
    deleted_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Enterprise IdP Configuration & Group -> Hierarchy Auto-Mapping Rules
CREATE TABLE IF NOT EXISTS idp_config (
    id                             TEXT PRIMARY KEY,
    active_provider                TEXT NOT NULL CHECK (active_provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')),
    entra_tenant_id                TEXT NOT NULL,
    entra_client_id                TEXT NOT NULL,
    entra_issuer_url               TEXT NOT NULL,
    gcp_client_id                  TEXT NOT NULL,
    gcp_domain                     TEXT NOT NULL,
    gcp_customer_id                TEXT NOT NULL DEFAULT '',
    oidc_issuer_url                TEXT NOT NULL DEFAULT '',
    oidc_client_id                 TEXT NOT NULL DEFAULT '',
    oidc_groups_claim              TEXT NOT NULL DEFAULT 'groups',
    oidc_scopes                    TEXT NOT NULL DEFAULT '',
    oidc_acr_values                TEXT NOT NULL DEFAULT '',
    oidc_citizen_id_claim          TEXT NOT NULL DEFAULT '',
    saml_entity_id                 TEXT,
    saml_sso_url                   TEXT,
    saml_cert_pem                  TEXT,
    saml_metadata_url              TEXT,
    saml_allow_idp_initiated       BOOLEAN NOT NULL DEFAULT FALSE,
    unmapped_user_policy           TEXT NOT NULL DEFAULT 'deny' CHECK (unmapped_user_policy IN ('deny', 'jit_default_team')),
    role_management_mode           TEXT NOT NULL DEFAULT 'platform_managed' CHECK (role_management_mode IN ('platform_managed', 'idp_group_mapped')),
    explicit_role_management_mode  BOOLEAN NOT NULL DEFAULT FALSE,
    default_team_id                TEXT,
    allow_local_self_registration  BOOLEAN NOT NULL DEFAULT FALSE,
    bootstrap_admin_retired        BOOLEAN NOT NULL DEFAULT FALSE,
    auto_redirect_sso              BOOLEAN NOT NULL DEFAULT FALSE,
    require_admin_mfa              BOOLEAN NOT NULL DEFAULT FALSE,
    sync_interval_minutes          INT NOT NULL DEFAULT 15,
    last_sync_at                   TIMESTAMPTZ,
    last_verified_sso_at           TIMESTAMPTZ,
    last_verified_admin_sso_at     TIMESTAMPTZ,
    last_verified_admin_sso_email  TEXT,
    last_sync_mode                 TEXT,
    last_sync_groups_discovered    INT,
    last_offboard_skipped_reason   TEXT,
    last_sync_failed_at            TIMESTAMPTZ,
    last_sync_error                TEXT,
    last_live_test_at              TIMESTAMPTZ,
    last_live_test_status          TEXT CHECK (last_live_test_status IS NULL OR last_live_test_status IN ('passed', 'warning', 'failed')),
    last_live_test_summary         TEXT,
    account_linking_policy         TEXT NOT NULL DEFAULT 'verified_email' CHECK (account_linking_policy IN ('verified_email', 'strict_per_source')),
    multi_idp_conflict_policy      TEXT NOT NULL DEFAULT 'source_priority' CHECK (multi_idp_conflict_policy IN ('source_priority', 'highest_privilege', 'manual_review')),
    cross_source_offboard_policy   TEXT NOT NULL DEFAULT 'primary_authoritative' CHECK (cross_source_offboard_policy IN ('primary_authoritative', 'all_sources_absent')),
    auto_offboard_enabled          BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at                     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS idp_sources (
    source_id                     TEXT PRIMARY KEY,
    name                          TEXT NOT NULL,
    provider                      TEXT NOT NULL CHECK (provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')),
    enabled                       BOOLEAN NOT NULL DEFAULT TRUE,
    is_primary                    BOOLEAN NOT NULL DEFAULT FALSE,
    priority                      INT NOT NULL DEFAULT 100,
    allowed_domains_json          JSONB NOT NULL DEFAULT '[]'::jsonb,
    entra_tenant_id               TEXT NOT NULL DEFAULT '',
    entra_client_id               TEXT NOT NULL DEFAULT '',
    entra_issuer_url              TEXT NOT NULL DEFAULT '',
    gcp_client_id                 TEXT NOT NULL DEFAULT '',
    gcp_domain                    TEXT NOT NULL DEFAULT '',
    gcp_customer_id               TEXT NOT NULL DEFAULT '',
    oidc_issuer_url               TEXT NOT NULL DEFAULT '',
    oidc_client_id                TEXT NOT NULL DEFAULT '',
    oidc_groups_claim             TEXT NOT NULL DEFAULT 'groups',
    oidc_scopes                   TEXT NOT NULL DEFAULT '',
    oidc_acr_values               TEXT NOT NULL DEFAULT '',
    oidc_citizen_id_claim         TEXT NOT NULL DEFAULT '',
    saml_entity_id                TEXT,
    saml_sso_url                  TEXT,
    saml_certificate_pem          TEXT,
    saml_metadata_url             TEXT,
    saml_allow_idp_initiated      BOOLEAN NOT NULL DEFAULT FALSE,
    client_secret_ref             TEXT,
    scim_enabled                  BOOLEAN NOT NULL DEFAULT FALSE,
    scim_token_hash               TEXT,
    allow_local_self_registration BOOLEAN NOT NULL DEFAULT FALSE,
    unmapped_user_policy          TEXT NOT NULL DEFAULT 'deny' CHECK (unmapped_user_policy IN ('deny', 'jit_default_team')),
    role_management_mode          TEXT NOT NULL DEFAULT 'platform_managed' CHECK (role_management_mode IN ('platform_managed', 'idp_group_mapped')),
    explicit_role_management_mode BOOLEAN NOT NULL DEFAULT FALSE,
    default_team_id               TEXT,
    sync_interval_minutes         INT NOT NULL DEFAULT 15,
    auto_offboard_enabled         BOOLEAN NOT NULL DEFAULT FALSE,
    last_verified_sso_at          TIMESTAMPTZ,
    last_verified_admin_sso_at    TIMESTAMPTZ,
    last_verified_admin_sso_email TEXT,
    last_live_test_at             TIMESTAMPTZ,
    last_live_test_status         TEXT CHECK (last_live_test_status IS NULL OR last_live_test_status IN ('passed', 'warning', 'failed')),
    last_live_test_summary        TEXT,
    last_sync_at                  TIMESTAMPTZ,
    last_sync_mode                TEXT,
    last_sync_groups_discovered   INT,
    last_offboard_skipped_reason  TEXT,
    last_sync_failed_at           TIMESTAMPTZ,
    last_sync_error               TEXT,
    created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS idp_group_mappings (
    mapping_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_id         TEXT,
    idp_provider      TEXT NOT NULL CHECK (idp_provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')),
    idp_group_id      TEXT NOT NULL, -- Entra Group GUID, Google Group email, or OIDC group claim
    idp_group_name    TEXT,
    org_id            TEXT NOT NULL REFERENCES organizations(org_id),
    bu_id             TEXT NOT NULL REFERENCES business_units(bu_id),
    team_id           TEXT NOT NULL REFERENCES teams(team_id),
    assigned_role     TEXT NOT NULL DEFAULT 'developer',
    priority          INT NOT NULL DEFAULT 100, -- Lower number wins if user is in multiple mapped groups
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (idp_provider, idp_group_id)
);

CREATE TABLE IF NOT EXISTS user_identities (
    identity_id      TEXT PRIMARY KEY,
    user_id          UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    source_id        TEXT,
    idp_provider     TEXT NOT NULL CHECK (idp_provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')),
    idp_subject      TEXT NOT NULL,
    external_email   TEXT NOT NULL,
    email_verified   BOOLEAN NOT NULL DEFAULT TRUE,
    is_authoritative BOOLEAN NOT NULL DEFAULT FALSE,
    status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unlinked', 'disabled_in_idp')),
    last_groups_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (idp_provider, idp_subject)
);

-- 3. Hierarchical Budget Policies (Org / BU / Team / User)
CREATE TABLE IF NOT EXISTS budget_policies (
    policy_id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    scope_type              TEXT NOT NULL CHECK (scope_type IN ('org', 'bu', 'team', 'user')),
    scope_id                TEXT NOT NULL, -- org_id, bu_id, team_id, or user_id::text
    monthly_usd_limit       NUMERIC(12, 4) NOT NULL CHECK (monthly_usd_limit >= 0),
    monthly_uncapped        BOOLEAN NOT NULL DEFAULT FALSE,
    daily_usd_limit         NUMERIC(12, 4), -- Primarily used as per-user runaway agent loop guardrail
    alert_pct_1             INT NOT NULL DEFAULT 70 CHECK (alert_pct_1 BETWEEN 1 AND 100),
    alert_pct_2             INT NOT NULL DEFAULT 85 CHECK (alert_pct_2 BETWEEN 1 AND 100),
    downgrade_pct           INT NOT NULL DEFAULT 90 CHECK (downgrade_pct BETWEEN 1 AND 100),
    hard_stop_pct           INT NOT NULL DEFAULT 100 CHECK (hard_stop_pct BETWEEN 1 AND 100),
    downgrade_map_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
    temp_topup_usd            NUMERIC(12, 4) NOT NULL DEFAULT 0,
    temp_topup_expires_at     TIMESTAMPTZ,
    active_topup_grants_json  JSONB NOT NULL DEFAULT '[]'::jsonb,
    reset_timezone            TEXT NOT NULL DEFAULT 'UTC',
    tpm_limit                     INT,          -- Optional LiteLLM OSS native tokens-per-minute limit (team/user)
    rpm_limit                     INT,          -- Optional LiteLLM OSS native requests-per-minute limit (team/user)
    max_parallel_requests         INT,          -- Optional LiteLLM OSS native max concurrent requests (team/user)
    allowed_models_json           JSONB,        -- Optional explicit model allowlist (NULL = inherit all enabled models)
    allowed_mcp_servers_json      JSONB,        -- Optional explicit MCP server allowlist (NULL = inherit all)
    blocked_mcp_servers_json      JSONB,        -- Optional explicit MCP server blocklist
    blocked_tools_json            JSONB,        -- Optional explicit blocked tool names
    max_tool_schema_est_tokens    INT,          -- Optional max estimated tool-schema tokens per request
    max_input_tokens_per_request  INT,          -- Optional max input tokens per single request
    max_cost_usd_per_request      NUMERIC(12, 4), -- Optional max estimated USD cost per single request
    enforcement_mode              TEXT NOT NULL DEFAULT 'enforce' CHECK (enforcement_mode IN ('enforce', 'shadow')),
    default_member_daily_usd_limit    NUMERIC(12, 4),
    default_member_monthly_usd_limit  NUMERIC(12, 4),
    default_member_monthly_uncapped   BOOLEAN,
    allowance_source                  TEXT NOT NULL DEFAULT 'inherited',
    updated_by                    TEXT,
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (scope_type, scope_id)
);

-- 4. External Provider Credential Vault (Metadata Only — Never Stores Plaintext API Keys)
CREATE TABLE IF NOT EXISTS provider_credentials (
    credential_id           TEXT PRIMARY KEY,
    name                    TEXT NOT NULL,
    provider                TEXT NOT NULL,
    storage_mode            TEXT NOT NULL CHECK (storage_mode IN ('gcp_adc_keyless', 'gcp_secret_manager', 'litellm_encrypted_vault')),
    secret_manager_ref      TEXT,
    masked_key_preview      TEXT,
    key_fingerprint_sha256  TEXT,
    litellm_credential_name TEXT,
    api_base                TEXT,
    api_version             TEXT,
    status                  TEXT NOT NULL DEFAULT 'unverified' CHECK (status IN ('verified', 'unverified', 'error', 'disabled')),
    last_tested_at          TIMESTAMPTZ,
    last_test_status        TEXT CHECK (last_test_status IS NULL OR last_test_status IN ('passed', 'failed')),
    last_test_message       TEXT,
    rotated_at              TIMESTAMPTZ,
    expires_at              TIMESTAMPTZ,
    created_by              TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4b. Model Garden Catalog & Pricing Table
CREATE TABLE IF NOT EXISTS model_catalog (
    model_id                   TEXT PRIMARY KEY,
    display_name               TEXT NOT NULL,
    provider                   TEXT NOT NULL,
    publisher_id               TEXT,
    tier                       TEXT NOT NULL,
    enabled                    BOOLEAN NOT NULL DEFAULT TRUE,
    input_usd_per_1m           NUMERIC(12, 6) NOT NULL,
    output_usd_per_1m          NUMERIC(12, 6) NOT NULL,
    cached_input_usd_per_1m    NUMERIC(12, 6) NOT NULL DEFAULT 0,
    thinking_output_usd_per_1m NUMERIC(12, 6) NOT NULL DEFAULT 0,
    long_context_threshold     INT NOT NULL DEFAULT 200000,
    long_context_multiplier    NUMERIC(6, 3) NOT NULL DEFAULT 1.0,
    downgrade_target_model_id  TEXT,
    fallback_model_ids_json    JSONB,
    effort_levels_json         TEXT,
    context_window_tokens      INTEGER,
    max_output_tokens          INTEGER,
    supports_images            BOOLEAN,
    cache_write_usd_per_1m     NUMERIC(12, 6),
    cache_write_effective_at   TIMESTAMPTZ,
    deployment_backend         TEXT NOT NULL DEFAULT 'vertex_model_garden_maas',
    wire_protocol              TEXT NOT NULL DEFAULT 'genai',
    upstream_model_id          TEXT,
    vertex_project             TEXT,
    vertex_location            TEXT,
    vertex_endpoint_id         TEXT,
    api_base                   TEXT,
    api_version                TEXT,
    aws_region                 TEXT,
    extra_headers_json         JSONB,
    auth_header_name           TEXT,
    auth_header_prefix         TEXT,
    allow_keyless_auth         BOOLEAN NOT NULL DEFAULT FALSE,
    credential_id              TEXT,
    litellm_model_id           TEXT,
    lifecycle_status           TEXT NOT NULL DEFAULT 'active',
    egress_boundary            TEXT NOT NULL DEFAULT 'in_perimeter_gcp',
    billing_reconciliation     TEXT NOT NULL DEFAULT 'gcp_billing_export',
    pilot_team_ids_json        JSONB NOT NULL DEFAULT '[]'::jsonb,
    deprecation_notice         TEXT,
    replacement_model_id       TEXT,
    compliance_approved_by     TEXT,
    compliance_approved_at     TIMESTAMPTZ,
    last_live_test_at          TIMESTAMPTZ,
    last_live_test_status      TEXT,
    last_live_test_latency_ms  INT,
    last_live_test_error       TEXT,
    last_live_test_remediation TEXT,
    updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Operations & Guardrail Settings
CREATE TABLE IF NOT EXISTS ops_settings (
    id                           TEXT PRIMARY KEY,
    model_armor_mode             TEXT NOT NULL,
    model_armor_template_id      TEXT NOT NULL,
    model_armor_tool_result_pi_action TEXT NOT NULL DEFAULT 'leave_out',
    fail_closed_on_redis_error   BOOLEAN NOT NULL DEFAULT TRUE,
    slack_webhook_url            TEXT,
    teams_webhook_url            TEXT,
    alert_email_recipients_json  JSONB NOT NULL DEFAULT '[]'::jsonb,
    default_reset_timezone       TEXT NOT NULL DEFAULT 'UTC',
    gateway_public_host          TEXT NOT NULL,
    control_plane_host           TEXT NOT NULL,
    prompt_audit_retention_days     INT NOT NULL DEFAULT 90,
    auto_downgrade_enabled          BOOLEAN NOT NULL DEFAULT TRUE,
    default_downgrade_model_id      TEXT,
    default_fallback_model_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    allow_phase1_static_keys        BOOLEAN NOT NULL DEFAULT FALSE,
    allow_managed_vault_api_keys    BOOLEAN NOT NULL DEFAULT TRUE,
    allow_private_vpc_endpoints     BOOLEAN NOT NULL DEFAULT FALSE,
    allowed_private_endpoint_hosts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    default_user_monthly_usd_limit  NUMERIC(12, 4) NOT NULL DEFAULT 100,
    default_user_daily_usd_limit    NUMERIC(12, 4) DEFAULT 25,
    seat_benchmark_usd_per_user     NUMERIC(12, 4) NOT NULL DEFAULT 30,
    seat_price_confirmed            BOOLEAN NOT NULL DEFAULT FALSE,
    cache_target_pct                INT NOT NULL DEFAULT 70,
    runaway_hourly_usd              NUMERIC(10, 2) NOT NULL DEFAULT 15,
    runaway_hourly_req              INT NOT NULL DEFAULT 30,
    bq_billing_export_table         TEXT,
    bq_agy_vertex_direct_table      TEXT,
    bq_agy_vertex_audit_table       TEXT,
    deployment_profile              TEXT NOT NULL DEFAULT 'enterprise',
    zero_exposure_broker_enabled    BOOLEAN NOT NULL DEFAULT TRUE,
    broker_access_token_ttl_seconds INT NOT NULL DEFAULT 900,
    broker_refresh_token_ttl_days   INT NOT NULL DEFAULT 14,
    max_devices_per_user            INT NOT NULL DEFAULT 2,
    enforce_antigravity_client_only BOOLEAN NOT NULL DEFAULT FALSE,
    require_citizen_id_dedup        BOOLEAN NOT NULL DEFAULT FALSE,
    dist_ide_extension_enabled      BOOLEAN NOT NULL DEFAULT TRUE,
    dist_desktop_installer_enabled  BOOLEAN NOT NULL DEFAULT FALSE,
    dist_mdm_kits_enabled           BOOLEAN NOT NULL DEFAULT TRUE,
    dist_browser_workspace_enabled  BOOLEAN NOT NULL DEFAULT FALSE,
    allow_pipe_to_shell_installers  BOOLEAN NOT NULL DEFAULT FALSE,
    primary_distribution_channel    TEXT NOT NULL DEFAULT 'ide_extension',
    extension_publisher_id          TEXT NOT NULL DEFAULT 'antigravity-gateway.agy-connect',
    extension_marketplace_url       TEXT,
    official_download_domain        TEXT,
    hosted_cloud_ide_url            TEXT,
    display_currency                TEXT NOT NULL DEFAULT 'USD',
    exchange_rate_to_usd            DOUBLE PRECISION NOT NULL DEFAULT 1,
    topup_auto_approve_max_usd      NUMERIC(12, 4),
    topup_bu_admin_threshold_usd    NUMERIC(12, 4),
    topup_org_admin_threshold_usd   NUMERIC(12, 4),
    allow_org_admin_self_approval   BOOLEAN NOT NULL DEFAULT TRUE,
    eval_default_max_budget_usd     DOUBLE PRECISION NOT NULL DEFAULT 10.0,
    eval_hard_max_budget_usd        DOUBLE PRECISION NOT NULL DEFAULT 25.0,
    min_client_version              TEXT,
    billing_cycle_start_day         INT NOT NULL DEFAULT 1 CHECK (billing_cycle_start_day BETWEEN 1 AND 28),
    pending_billing_cycle_start_day INTEGER,
    pending_billing_cycle_effective_at TIMESTAMPTZ,
    laptop_safety_policy_json       TEXT,
    copilot_enabled                 BOOLEAN NOT NULL DEFAULT TRUE,
    copilot_default_model_id        TEXT,
    copilot_small_task_model_id     TEXT DEFAULT 'gemini-4-hydrogen',
    dist_terminal_agent_enabled     BOOLEAN NOT NULL DEFAULT FALSE,
    claude_code_enabled             BOOLEAN NOT NULL DEFAULT FALSE,
    claude_code_default_model_id    TEXT,
    claude_code_small_task_model_id TEXT,
    claude_code_opus_model_id       TEXT,
    claude_code_sonnet_model_id     TEXT,
    claude_code_disable_nonessential_traffic BOOLEAN NOT NULL DEFAULT FALSE,
    codex_enabled                   BOOLEAN NOT NULL DEFAULT FALSE,
    codex_default_model_id          TEXT,
    codex_reasoning_effort          TEXT,
    pending_default_daily_usd_limit   NUMERIC(14, 4),
    pending_default_monthly_usd_limit NUMERIC(14, 4),
    pending_default_monthly_uncapped  BOOLEAN,
    pending_default_reset_custom      BOOLEAN,
    pending_default_effective_date    TEXT,
    pending_default_updated_by        TEXT,
    pending_default_set_at            TIMESTAMPTZ,
    last_default_change_undo_json     TEXT,
    updated_by                      TEXT,
    updated_at                      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5b. First-Time Admin Onboarding Wizard State
CREATE TABLE IF NOT EXISTS onboarding_state (
    id                    TEXT PRIMARY KEY DEFAULT 'default',
    completed             BOOLEAN NOT NULL DEFAULT FALSE,
    current_step          INT NOT NULL DEFAULT 1,
    steps_completed_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
    completed_by          TEXT,
    completed_at          TIMESTAMPTZ,
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Issued Gateway Virtual Keys Registry (Tracks Phase 1 30d keys, Phase 2 4h ephemeral keys, mTLS & citizen DPoP)
CREATE TABLE IF NOT EXISTS issued_keys (
    key_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    key_prefix          TEXT NOT NULL DEFAULT 'sk-agy-****',
    litellm_key_hash    TEXT NOT NULL UNIQUE,
    key_alias           TEXT NOT NULL,
    auth_phase          TEXT NOT NULL CHECK (auth_phase IN ('phase1_portal', 'phase2_broker', 'mtls_cert', 'citizen_dpop')),
    is_eval_runner      BOOLEAN NOT NULL DEFAULT FALSE,
    expires_at          TIMESTAMPTZ NOT NULL,
    revoked_at          TIMESTAMPTZ,
    revoked_reason      TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6b. Zero-Key-Exposure Broker Enrolled Devices (ES256 DPoP hardware/software bound devices)
CREATE TABLE IF NOT EXISTS enrolled_devices (
    device_id               TEXT PRIMARY KEY,
    user_id                 UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    device_name             TEXT NOT NULL,
    os                      TEXT NOT NULL,
    arch                    TEXT NOT NULL,
    client_version          TEXT NOT NULL DEFAULT '',
    public_jwk_json         TEXT NOT NULL,
    jwk_thumbprint          TEXT NOT NULL,
    refresh_token_hash      TEXT NOT NULL,
    prev_refresh_token_hash TEXT,
    prev_refresh_rotated_at TIMESTAMPTZ,
    consumed_refresh_hashes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    refresh_family_id       TEXT NOT NULL,
    refresh_expires_at      TIMESTAMPTZ NOT NULL,
    status                  TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at              TIMESTAMPTZ,
    revoke_reason           TEXT
);

-- 6c. Zero-Key-Exposure Broker Device Enrollment & Partner Bootstrap Sessions
CREATE TABLE IF NOT EXISTS broker_enrollments (
    enrollment_id       TEXT PRIMARY KEY,
    user_code           TEXT UNIQUE,
    device_name         TEXT NOT NULL DEFAULT '',
    os                  TEXT NOT NULL DEFAULT '',
    arch                TEXT NOT NULL DEFAULT '',
    client_version      TEXT NOT NULL DEFAULT '',
    public_jwk_json     TEXT NOT NULL DEFAULT '{}',
    jwk_thumbprint      TEXT NOT NULL DEFAULT '',
    code_challenge      TEXT NOT NULL DEFAULT '',
    status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'consumed', 'expired')),
    approved_user_id    UUID REFERENCES users(user_id) ON DELETE CASCADE,
    exchange_code       TEXT,
    bootstrap_code_hash TEXT UNIQUE,
    bootstrap_team_id   TEXT,
    request_ip_prefix   TEXT,
    expires_at          TIMESTAMPTZ NOT NULL,
    consumed_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6d. Partner Portal / Government Citizen Identity Federation Configs (e.g. ThaID)
CREATE TABLE IF NOT EXISTS partner_federation_configs (
    partner_id                TEXT PRIMARY KEY,
    name                      TEXT NOT NULL,
    enabled                   BOOLEAN NOT NULL DEFAULT TRUE,
    issuer                    TEXT NOT NULL UNIQUE,
    audience                  TEXT NOT NULL,
    verification_method       TEXT NOT NULL CHECK (verification_method IN ('jwks_url', 'public_key_pem', 'hmac_secret')),
    jwks_url                  TEXT,
    public_key_pem            TEXT,
    secret_env_var            TEXT,
    citizen_id_claim          TEXT NOT NULL DEFAULT 'pid',
    email_domain_fallback     TEXT NOT NULL DEFAULT 'citizen.gov.local',
    default_team_id           TEXT,
    allowed_team_ids_json     TEXT NOT NULL DEFAULT '[]',
    allow_auto_provision      BOOLEAN NOT NULL DEFAULT TRUE,
    default_monthly_usd_limit NUMERIC(12, 4) NOT NULL DEFAULT 10,
    default_daily_usd_limit   NUMERIC(12, 4) NOT NULL DEFAULT 2,
    max_parallel_requests     INT NOT NULL DEFAULT 2,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6e. Partner Signed Assertion JTI Replay Guard
CREATE TABLE IF NOT EXISTS partner_assertion_jtis (
    jti         TEXT NOT NULL,
    partner_id  TEXT NOT NULL,
    expires_at  TIMESTAMPTZ NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (partner_id, jti)
);

CREATE TABLE IF NOT EXISTS saml_assertion_replays (
    assertion_id TEXT PRIMARY KEY,
    expires_at   TIMESTAMPTZ NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS revocation_outbox (
    id            TEXT PRIMARY KEY,
    kind          TEXT NOT NULL,
    target_id     TEXT NOT NULL,
    payload_json  TEXT NOT NULL DEFAULT '{}',
    attempts      INT NOT NULL DEFAULT 0,
    last_error    TEXT,
    next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6f. Single-Use Short-Lived Partner Browser SSO Exchange Codes (replaces raw JWT query params)
CREATE TABLE IF NOT EXISTS partner_sso_codes (
    code_hash       TEXT PRIMARY KEY,
    user_id         UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    enrollment_id   TEXT,
    expires_at      TIMESTAMPTZ NOT NULL,
    consumed_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Self-Service Manager Top-Up Approval Workflow
CREATE TABLE IF NOT EXISTS topup_requests (
    request_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    requester_user_id    UUID REFERENCES users(user_id) ON DELETE SET NULL,
    submitted_by_user_id TEXT,
    scope_type           TEXT NOT NULL CHECK (scope_type IN ('user', 'team', 'bu', 'org')),
    scope_id            TEXT NOT NULL,
    requested_usd       NUMERIC(12, 4) NOT NULL CHECK (requested_usd > 0),
    approved_usd        NUMERIC(14, 4),
    duration_days       INT NOT NULL DEFAULT 7 CHECK (duration_days BETWEEN 1 AND 31),
    target_period       TEXT NOT NULL DEFAULT 'daily',
    justification       TEXT NOT NULL,
    status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
    approver_email      TEXT,
    decision_note       TEXT,
    decided_at          TIMESTAMPTZ,
    expires_at          TIMESTAMPTZ,
    expiry_warning_sent_at TIMESTAMPTZ,
    requester_count     INT NOT NULL DEFAULT 1,
    supporter_user_ids_json TEXT NOT NULL DEFAULT '[]',
    escalation_stage    INT NOT NULL DEFAULT 0,
    last_escalated_at   TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. Plane A: Metadata-only FinOps Usage Events (Zero prompt/response bodies)
CREATE TABLE IF NOT EXISTS finops_events (
    event_id             TEXT PRIMARY KEY,
    request_id           TEXT NOT NULL UNIQUE,
    trace_id             TEXT NOT NULL,
    event_ts             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    org_id               TEXT NOT NULL,
    bu_id                TEXT NOT NULL,
    team_id              TEXT NOT NULL,
    user_id              TEXT NOT NULL,
    user_email           TEXT NOT NULL,
    client_surface       TEXT NOT NULL,
    requested_model      TEXT NOT NULL,
    served_model         TEXT NOT NULL,
    provider             TEXT NOT NULL,
    budget_action        TEXT NOT NULL,
    triggered_scope      TEXT,
    was_downgraded       BOOLEAN NOT NULL DEFAULT FALSE,
    input_tokens         INT NOT NULL DEFAULT 0,
    cached_input_tokens  INT NOT NULL DEFAULT 0,
    output_tokens        INT NOT NULL DEFAULT 0,
    thinking_tokens      INT NOT NULL DEFAULT 0,
    cost_micro_usd       BIGINT NOT NULL DEFAULT 0,
    estimated_usd        NUMERIC(14, 6) NOT NULL DEFAULT 0,
    cache_savings_usd       NUMERIC(14, 6) NOT NULL DEFAULT 0,
    latency_ms              INT NOT NULL DEFAULT 0,
    http_status             INT NOT NULL DEFAULT 200,
    auth_method             TEXT,
    error_code              TEXT,
    ttft_ms                 INTEGER,
    budget_check_ms         INTEGER,
    model_armor_ms          INTEGER,
    tool_call_count         INT NOT NULL DEFAULT 0,
    tool_names_json         TEXT,
    declared_tool_count     INT,
    tool_schema_est_tokens  INT,
    repo_slug               TEXT,
    project_tag             TEXT,
    workflow_type           TEXT,
    conversation_id         TEXT,
    effort                  TEXT
);

-- 8b. Plane A (Tools): Metadata-only Antigravity Tool & Agent Usage Events
CREATE TABLE IF NOT EXISTS tool_usage_events (
    event_id                TEXT PRIMARY KEY,
    event_ts                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    telemetry_source        TEXT NOT NULL, -- gateway_wire, client_otlp
    event_kind              TEXT NOT NULL, -- tool_execution, agent_turn, hook_execution, command_usage
    request_id              TEXT,
    trace_id                TEXT,
    conversation_id         TEXT,
    trajectory_id           TEXT,
    execution_id            TEXT,
    tool_call_id            TEXT,
    org_id                  TEXT NOT NULL,
    bu_id                   TEXT NOT NULL,
    team_id                 TEXT NOT NULL,
    user_id                 TEXT NOT NULL,
    user_email              TEXT NOT NULL,
    client_surface          TEXT NOT NULL DEFAULT 'antigravity',
    client_version          TEXT,
    auth_method             TEXT,
    served_model            TEXT,
    tool_name               TEXT NOT NULL,
    tool_category           TEXT NOT NULL DEFAULT 'other',
    mcp_server              TEXT,
    step_type               TEXT,
    status                  TEXT NOT NULL DEFAULT 'DONE',
    error_code              TEXT,
    duration_ms             INT,
    arg_bytes               INT,
    result_bytes            INT,
    result_est_tokens       INT,
    declared_tool_count     INT,
    tool_schema_est_tokens  INT,
    attributed_usd          NUMERIC(14, 6),
    generator_invocations   INT,
    programming_language    TEXT,
    termination_reason      TEXT,
    repo_slug               TEXT,
    project_tag             TEXT,
    workflow_type           TEXT
);

-- 9. Plane B: SOC Redacted Prompt & Response Audit Events (Model Armor SDP)
CREATE TABLE IF NOT EXISTS soc_audit_events (
    audit_id                TEXT PRIMARY KEY,
    request_id              TEXT NOT NULL,
    trace_id                TEXT NOT NULL,
    event_ts                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    user_email              TEXT NOT NULL,
    bu_id                   TEXT NOT NULL,
    team_id                 TEXT NOT NULL,
    served_model            TEXT NOT NULL,
    model_armor_verdict     TEXT NOT NULL,
    detected_findings_json  JSONB NOT NULL DEFAULT '[]'::jsonb,
    redacted_prompt_json    TEXT NOT NULL,
    redacted_response_text  TEXT NOT NULL,
    client_ip_hash          TEXT,
    is_test                 BOOLEAN NOT NULL DEFAULT FALSE,
    is_eval                 BOOLEAN NOT NULL DEFAULT FALSE,
    test_actor_email        TEXT
);

-- 9b. Plane B: SOC Prompt Audit Case Triage Workflow
CREATE TABLE IF NOT EXISTS soc_case_triage (
    audit_id        TEXT PRIMARY KEY,
    triage_status   TEXT NOT NULL DEFAULT 'open'
                    CHECK (triage_status IN ('open', 'investigating', 'resolved', 'false_positive')),
    assignee_email  TEXT,
    resolution_note TEXT,
    ticket_url      TEXT,
    updated_by      TEXT NOT NULL,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 10. OpenTelemetry Waterfall Trace Spans
CREATE TABLE IF NOT EXISTS trace_spans (
    span_id          TEXT PRIMARY KEY,
    trace_id         TEXT NOT NULL,
    request_id       TEXT NOT NULL,
    parent_span_id   TEXT,
    name             TEXT NOT NULL,
    service          TEXT NOT NULL,
    start_offset_ms  DOUBLE PRECISION NOT NULL,
    duration_ms      DOUBLE PRECISION NOT NULL,
    status           TEXT NOT NULL,
    attributes_json  JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- 11. Deduplicated Budget Threshold Alerts
CREATE TABLE IF NOT EXISTS budget_alerts (
    alert_id             TEXT PRIMARY KEY,
    dedup_key            TEXT NOT NULL UNIQUE,
    event_ts             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    scope_type           TEXT NOT NULL,
    scope_id             TEXT NOT NULL,
    scope_name           TEXT NOT NULL,
    threshold_pct        INT NOT NULL,
    actual_pct           DOUBLE PRECISION NOT NULL,
    spend_usd            NUMERIC(14, 4) NOT NULL,
    effective_limit_usd  NUMERIC(14, 4) NOT NULL,
    requested_model      TEXT NOT NULL,
    action_taken         TEXT NOT NULL,
    user_email           TEXT,
    acknowledged         BOOLEAN NOT NULL DEFAULT FALSE,
    digest_sent_at       TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS alert_channel_deliveries (
    alert_id    TEXT NOT NULL,
    channel     TEXT NOT NULL,
    status      TEXT NOT NULL CHECK (status IN ('sent', 'failed')),
    error       TEXT,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (alert_id, channel)
);

CREATE TABLE IF NOT EXISTS budget_counter_snapshots (
    redis_key        TEXT PRIMARY KEY,
    scope_type       TEXT NOT NULL,
    scope_id         TEXT NOT NULL,
    period_key       TEXT NOT NULL,
    spend_micro_usd  BIGINT NOT NULL,
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 11b. Plane A: Automated FinOps Spend Anomalies (Daily Spikes & Hourly Runaways)
CREATE TABLE IF NOT EXISTS finops_anomalies (
    anomaly_id    TEXT PRIMARY KEY,
    scope_type    TEXT NOT NULL,
    scope_id      TEXT NOT NULL,
    scope_name    TEXT NOT NULL,
    anomaly_type  TEXT NOT NULL CHECK (anomaly_type IN ('daily_spike', 'hourly_runaway')),
    severity      TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
    observed_usd  NUMERIC(14, 4) NOT NULL,
    baseline_usd  NUMERIC(14, 4) NOT NULL,
    z_score       DOUBLE PRECISION NOT NULL,
    status        TEXT NOT NULL DEFAULT 'open'
                  CHECK (status IN ('open', 'acked', 'resolved', 'false_positive')),
    detail_json   TEXT,
    detected_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_by    TEXT,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 11c. Non-Human / Workload Identity Federation (WIF) Service Accounts
CREATE TABLE IF NOT EXISTS service_accounts (
    sa_id                  TEXT PRIMARY KEY,
    name                   TEXT NOT NULL,
    description            TEXT,
    owner_user_id          TEXT,
    org_id                 TEXT NOT NULL REFERENCES organizations(org_id) ON DELETE CASCADE,
    bu_id                  TEXT NOT NULL REFERENCES business_units(bu_id) ON DELETE CASCADE,
    team_id                TEXT NOT NULL REFERENCES teams(team_id) ON DELETE CASCADE,
    wif_issuer             TEXT NOT NULL,
    wif_subject_pattern    TEXT NOT NULL,
    wif_audience           TEXT,
    allowed_cidrs_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
    allowed_model_ids_json JSONB,
    monthly_usd_limit      NUMERIC(12, 4) NOT NULL DEFAULT 0,
    status                 TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    expires_at             TIMESTAMPTZ,
    last_used_at           TIMESTAMPTZ,
    revoked_before         TEXT,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 12. Append-Only Administrative Audit Trail
CREATE TABLE IF NOT EXISTS admin_audit_events (
    audit_id      TEXT PRIMARY KEY,
    event_ts      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    actor_email   TEXT NOT NULL,
    actor_role    TEXT NOT NULL,
    action        TEXT NOT NULL,
    target_type   TEXT NOT NULL,
    target_id     TEXT NOT NULL,
    summary       TEXT NOT NULL,
    before_json   TEXT,
    after_json    TEXT,
    client_ip     TEXT,
    user_agent    TEXT,
    auth_source   TEXT,
    request_id    TEXT,
    bu_id         TEXT
);

CREATE OR REPLACE FUNCTION agy_prevent_admin_audit_mutation()
RETURNS TRIGGER AS $audit_trg$
BEGIN
    IF current_setting('app.allow_audit_purge', true) = 'on' THEN
        IF TG_OP = 'TRUNCATE' THEN
            RETURN NULL;
        END IF;
        IF TG_OP = 'DELETE' THEN
            RETURN OLD;
        END IF;
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'admin_audit_events is append-only; % is not permitted', TG_OP
        USING ERRCODE = '42501';
END;
$audit_trg$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_admin_audit_events_immutable ON admin_audit_events;
CREATE TRIGGER trg_admin_audit_events_immutable
    BEFORE UPDATE OR DELETE ON admin_audit_events
    FOR EACH ROW EXECUTE FUNCTION agy_prevent_admin_audit_mutation();

DROP TRIGGER IF EXISTS trg_admin_audit_events_no_truncate ON admin_audit_events;
CREATE TRIGGER trg_admin_audit_events_no_truncate
    BEFORE TRUNCATE ON admin_audit_events
    FOR EACH STATEMENT EXECUTE FUNCTION agy_prevent_admin_audit_mutation();

-- 13. Wave 3: Enterprise Rate Cards (Model Pricing History) & CUD / GSU Commitment Pools
CREATE TABLE IF NOT EXISTS model_pricing_history (
    pricing_id                 TEXT PRIMARY KEY,
    model_id                   TEXT NOT NULL,
    effective_from             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    input_usd_per_1m           NUMERIC(12, 6) NOT NULL,
    output_usd_per_1m          NUMERIC(12, 6) NOT NULL,
    cached_input_usd_per_1m    NUMERIC(12, 6) NOT NULL DEFAULT 0,
    thinking_output_usd_per_1m NUMERIC(12, 6) NOT NULL DEFAULT 0,
    contracted_discount_pct    DOUBLE PRECISION NOT NULL DEFAULT 0,
    pricing_category           TEXT NOT NULL DEFAULT 'Standard',
    note                       TEXT,
    created_by                 TEXT,
    created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS commitment_pools (
    commitment_id           TEXT PRIMARY KEY,
    name                    TEXT NOT NULL,
    provider                TEXT NOT NULL,
    model_family            TEXT,
    commitment_type         TEXT NOT NULL CHECK (commitment_type IN ('gcp_cud', 'provisioned_throughput_gsu', 'enterprise_commit')),
    monthly_commitment_usd  NUMERIC(14, 4) NOT NULL,
    discount_pct            DOUBLE PRECISION NOT NULL DEFAULT 0,
    effective_from          TIMESTAMPTZ NOT NULL,
    effective_to            TIMESTAMPTZ,
    status                  TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired')),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 14. Wave 3: Month-End Accounting Locks & FX Freeze
CREATE TABLE IF NOT EXISTS billing_period_closures (
    billing_month     TEXT PRIMARY KEY, -- YYYY-MM
    status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'locked')),
    frozen_currency   TEXT NOT NULL DEFAULT 'USD',
    frozen_fx_rate    DOUBLE PRECISION NOT NULL DEFAULT 1,
    total_spend_usd   NUMERIC(14, 4) NOT NULL DEFAULT 0,
    total_budget_usd  NUMERIC(14, 4) NOT NULL DEFAULT 0,
    dispute_notes     TEXT,
    export_sha256     TEXT,
    snapshot_json     TEXT,
    locked_by         TEXT,
    locked_at         TIMESTAMPTZ,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 15. Wave 3: Scoped Programmatic Admin API Tokens
CREATE TABLE IF NOT EXISTS admin_api_tokens (
    token_id       TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    token_prefix   TEXT NOT NULL,
    token_hash     TEXT NOT NULL UNIQUE,
    role           TEXT NOT NULL,
    bu_id          TEXT,
    team_id        TEXT,
    scopes_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
    owner_user_id  TEXT,
    expires_at     TIMESTAMPTZ,
    last_used_at   TIMESTAMPTZ,
    status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 16. Wave 3: Quarterly Access Certification Campaigns
CREATE TABLE IF NOT EXISTS access_reviews (
    review_id      TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    quarter_label  TEXT NOT NULL,
    scope_type     TEXT NOT NULL DEFAULT 'org' CHECK (scope_type IN ('org', 'bu', 'team')),
    scope_id       TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'completed', 'canceled')),
    due_date       TIMESTAMPTZ,
    created_by     TEXT NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at   TIMESTAMPTZ,
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS access_review_items (
    item_id              TEXT PRIMARY KEY,
    review_id            TEXT NOT NULL REFERENCES access_reviews(review_id) ON DELETE CASCADE,
    user_id              TEXT NOT NULL,
    user_email           TEXT NOT NULL,
    display_name         TEXT NOT NULL,
    bu_id                TEXT NOT NULL,
    team_id              TEXT NOT NULL,
    user_role            TEXT NOT NULL,
    current_status       TEXT NOT NULL,
    active_key_count     INT NOT NULL DEFAULT 0,
    active_device_count  INT NOT NULL DEFAULT 0,
    decision             TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending', 'certify', 'revoke', 'downgrade')),
    new_role             TEXT,
    reviewer_email       TEXT,
    decision_note        TEXT,
    decided_at           TIMESTAMPTZ,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Additive columns for existing databases upgrading in place (kept synchronized with pgRepository.ts).
-- Must execute before partial CREATE INDEX statements that reference these columns.
ALTER TABLE teams ADD COLUMN IF NOT EXISTS moved_from_bu_id TEXT;
ALTER TABLE teams ADD COLUMN IF NOT EXISTS moved_from_bu_name TEXT;
ALTER TABLE teams ADD COLUMN IF NOT EXISTS moved_at TIMESTAMPTZ;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_billing_cycle_start_day INTEGER;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_billing_cycle_effective_at TIMESTAMPTZ;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS laptop_safety_policy_json TEXT;
-- Only in the upgrade that adds the switch: where just Antigravity was allowed, Copilot starts off.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'ops_settings' AND column_name = 'copilot_enabled'
    ) THEN
        ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS copilot_enabled BOOLEAN NOT NULL DEFAULT TRUE;
        UPDATE ops_settings SET copilot_enabled = FALSE WHERE enforce_antigravity_client_only;
    END IF;
END $$;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS copilot_default_model_id TEXT;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS copilot_small_task_model_id TEXT DEFAULT 'gemini-4-hydrogen';
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS dist_terminal_agent_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_default_model_id TEXT;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_small_task_model_id TEXT;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_opus_model_id TEXT;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_sonnet_model_id TEXT;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_disable_nonessential_traffic BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS codex_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS codex_default_model_id TEXT;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS codex_reasoning_effort TEXT;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_daily_usd_limit NUMERIC(14, 4);
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_monthly_usd_limit NUMERIC(14, 4);
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_monthly_uncapped BOOLEAN;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_reset_custom BOOLEAN;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_effective_date TEXT;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_updated_by TEXT;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_set_at TIMESTAMPTZ;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS last_default_change_undo_json TEXT;
ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS context_window_tokens INTEGER;
ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS max_output_tokens INTEGER;
ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS supports_images BOOLEAN;
ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS cache_write_usd_per_1m NUMERIC(12, 6);
ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS cache_write_effective_at TIMESTAMPTZ;
ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS expiry_warning_sent_at TIMESTAMPTZ;
ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS requester_count INT NOT NULL DEFAULT 1;
ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS supporter_user_ids_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS escalation_stage INT NOT NULL DEFAULT 0;
ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS last_escalated_at TIMESTAMPTZ;
ALTER TABLE budget_alerts ADD COLUMN IF NOT EXISTS digest_sent_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_last_used_step BIGINT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_recovery_codes_json TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS offboarded_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS offboarded_reason TEXT;
ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS saml_entity_id TEXT;
ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS saml_sso_url TEXT;
ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS saml_cert_pem TEXT;
ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS saml_metadata_url TEXT;
ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS saml_allow_idp_initiated BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS auto_redirect_sso BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS require_admin_mfa BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS last_verified_sso_at TIMESTAMPTZ;
ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS last_sync_failed_at TIMESTAMPTZ;
ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS last_sync_error TEXT;
ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS explicit_role_management_mode BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS saml_metadata_url TEXT;
ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS saml_allow_idp_initiated BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS last_verified_sso_at TIMESTAMPTZ;
ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS last_verified_admin_sso_at TIMESTAMPTZ;
ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS last_verified_admin_sso_email TEXT;
ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS explicit_role_management_mode BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS last_sync_failed_at TIMESTAMPTZ;
ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS last_sync_error TEXT;
ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS publisher_id TEXT;
ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS api_version TEXT;
ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS aws_region TEXT;
ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS extra_headers_json JSONB;
ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS auth_header_name TEXT;
ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS auth_header_prefix TEXT;
ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS allow_keyless_auth BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS last_live_test_error TEXT;
ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS last_live_test_remediation TEXT;
ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS model_armor_tool_result_pi_action TEXT NOT NULL DEFAULT 'leave_out';
ALTER TABLE issued_keys ADD COLUMN IF NOT EXISTS is_eval_runner BOOLEAN NOT NULL DEFAULT FALSE;
DO $$
DECLARE c_name TEXT;
BEGIN
    FOR c_name IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'issued_keys'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%auth_phase%'
    LOOP
        EXECUTE format('ALTER TABLE issued_keys DROP CONSTRAINT IF EXISTS %I', c_name);
    END LOOP;
END $$;
UPDATE issued_keys
    SET is_eval_runner = TRUE, auth_phase = 'phase2_broker'
    WHERE auth_phase = 'eval_runner';
ALTER TABLE issued_keys ADD CONSTRAINT issued_keys_auth_phase_check
    CHECK (auth_phase IN ('phase1_portal', 'phase2_broker', 'mtls_cert', 'citizen_dpop')) NOT VALID;
ALTER TABLE enrolled_devices ADD COLUMN IF NOT EXISTS consumed_refresh_hashes_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS submitted_by_user_id TEXT;
ALTER TABLE topup_requests ALTER COLUMN requester_user_id DROP NOT NULL;
DO $$
DECLARE c_name TEXT;
BEGIN
    FOR c_name IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'topup_requests'::regclass
          AND contype = 'f'
          AND pg_get_constraintdef(oid) LIKE '%requester_user_id%'
          AND pg_get_constraintdef(oid) NOT LIKE '%ON DELETE SET NULL%'
    LOOP
        EXECUTE format('ALTER TABLE topup_requests DROP CONSTRAINT IF EXISTS %I', c_name);
    END LOOP;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'topup_requests'::regclass
          AND contype = 'f'
          AND pg_get_constraintdef(oid) LIKE '%requester_user_id%'
          AND pg_get_constraintdef(oid) LIKE '%ON DELETE SET NULL%'
    ) THEN
        ALTER TABLE topup_requests
            ADD CONSTRAINT topup_requests_requester_user_id_fkey
            FOREIGN KEY (requester_user_id) REFERENCES users(user_id) ON DELETE SET NULL NOT VALID;
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'topup_requests'::regclass
          AND conname = 'topup_requests_scope_type_check'
          AND pg_get_constraintdef(oid) NOT LIKE '%''org''%'
    ) THEN
        ALTER TABLE topup_requests DROP CONSTRAINT topup_requests_scope_type_check;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'topup_requests'::regclass
          AND conname = 'topup_requests_scope_type_check'
    ) THEN
        ALTER TABLE topup_requests
            ADD CONSTRAINT topup_requests_scope_type_check
            CHECK (scope_type IN ('user', 'team', 'bu', 'org')) NOT VALID;
    END IF;
END $$;
ALTER TABLE service_accounts ADD COLUMN IF NOT EXISTS wif_audience TEXT;
ALTER TABLE service_accounts ADD COLUMN IF NOT EXISTS revoked_before TEXT;
ALTER TABLE admin_api_tokens ADD COLUMN IF NOT EXISTS team_id TEXT;

CREATE INDEX IF NOT EXISTS idx_pg_finops_ts ON finops_events (event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_finops_user_ts ON finops_events (user_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_finops_team_ts ON finops_events (team_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_finops_bu_ts ON finops_events (bu_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_finops_org_ts ON finops_events (org_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_tool_usage_ts ON tool_usage_events (event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_tool_usage_scope_ts ON tool_usage_events (org_id, bu_id, team_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_tool_usage_call_id ON tool_usage_events (tool_call_id);
CREATE INDEX IF NOT EXISTS idx_pg_tool_usage_trace ON tool_usage_events (trace_id);
CREATE INDEX IF NOT EXISTS idx_pg_soc_ts ON soc_audit_events (event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_soc_real_ts ON soc_audit_events (event_ts DESC) WHERE is_test = FALSE AND is_eval = FALSE;
CREATE INDEX IF NOT EXISTS idx_pg_topups_requester_created ON topup_requests (requester_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_topups_scope_decided ON topup_requests (scope_type, scope_id, status, decided_at DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_topups_expiry_warning ON topup_requests (status, scope_type, expires_at) WHERE expiry_warning_sent_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_pg_topups_pending_scope ON topup_requests (scope_type, scope_id, created_at ASC) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_pg_spans_trace ON trace_spans (trace_id, start_offset_ms ASC);
CREATE INDEX IF NOT EXISTS idx_pg_alerts_ts ON budget_alerts (event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_alerts_ack_scope_ts ON budget_alerts (acknowledged, scope_type, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_alerts_digest_pending ON budget_alerts (scope_type, event_ts ASC) WHERE digest_sent_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_pg_alert_channel_deliveries_health ON alert_channel_deliveries (updated_at DESC, channel, status);
CREATE INDEX IF NOT EXISTS idx_pg_alert_channel_deliveries_channel_ts ON alert_channel_deliveries (channel, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_admin_audit_ts ON admin_audit_events (event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_issued_keys_active ON issued_keys (user_id) WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_users_citizen_id_hash ON users (citizen_id_hash) WHERE citizen_id_hash IS NOT NULL AND citizen_id_hash <> '';
CREATE INDEX IF NOT EXISTS idx_pg_enrolled_devices_user_status ON enrolled_devices (user_id, status);
CREATE INDEX IF NOT EXISTS idx_pg_enrolled_devices_jkt ON enrolled_devices (jwk_thumbprint);
CREATE INDEX IF NOT EXISTS idx_pg_enrolled_devices_family ON enrolled_devices (refresh_family_id);
DROP INDEX IF EXISTS idx_pg_broker_enrollments_user_code;
DROP INDEX IF EXISTS idx_pg_broker_enrollments_bootstrap;
CREATE INDEX IF NOT EXISTS idx_pg_broker_enrollments_expires ON broker_enrollments (expires_at);
CREATE INDEX IF NOT EXISTS idx_pg_broker_enrollments_upper_user_code ON broker_enrollments (UPPER(user_code)) WHERE user_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_broker_enrollments_approved_user ON broker_enrollments (approved_user_id) WHERE approved_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_partner_assertion_jtis_exp ON partner_assertion_jtis (expires_at);
CREATE INDEX IF NOT EXISTS idx_pg_saml_assertion_replays_exp ON saml_assertion_replays (expires_at);
CREATE INDEX IF NOT EXISTS idx_pg_revocation_outbox_due ON revocation_outbox (next_retry_at ASC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_pg_partner_sso_codes_expires ON partner_sso_codes (expires_at);
CREATE INDEX IF NOT EXISTS idx_pg_partner_sso_codes_user_id ON partner_sso_codes (user_id);
CREATE INDEX IF NOT EXISTS idx_pg_idp_sources_order ON idp_sources (is_primary DESC, priority ASC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_pg_idp_group_mappings_source ON idp_group_mappings (source_id);
CREATE INDEX IF NOT EXISTS idx_pg_user_identities_user ON user_identities (user_id);
CREATE INDEX IF NOT EXISTS idx_pg_user_identities_source ON user_identities (source_id);
CREATE INDEX IF NOT EXISTS idx_pg_user_identities_email ON user_identities (LOWER(external_email));
CREATE INDEX IF NOT EXISTS idx_pg_provider_credentials_provider ON provider_credentials (provider);
CREATE INDEX IF NOT EXISTS idx_pg_provider_credentials_status ON provider_credentials (status);
CREATE INDEX IF NOT EXISTS idx_pg_model_catalog_credential ON model_catalog (credential_id);
CREATE INDEX IF NOT EXISTS idx_pg_model_catalog_lifecycle ON model_catalog (lifecycle_status);
CREATE INDEX IF NOT EXISTS idx_pg_idp_sources_scim_hash ON idp_sources (scim_token_hash) WHERE scim_token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_soc_triage_status ON soc_case_triage (triage_status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_finops_anomalies_status_ts ON finops_anomalies (status, detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_finops_anomalies_scope ON finops_anomalies (scope_type, scope_id, detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_finops_anomalies_scope_status_ts ON finops_anomalies (scope_type, scope_id, status, detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_service_accounts_scope ON service_accounts (org_id, bu_id, team_id, status);
CREATE INDEX IF NOT EXISTS idx_pg_service_accounts_issuer ON service_accounts (wif_issuer, status);
CREATE INDEX IF NOT EXISTS idx_pg_admin_audit_bu_ts ON admin_audit_events (bu_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_finops_repo_ts ON finops_events (repo_slug, event_ts DESC) WHERE repo_slug IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_finops_project_ts ON finops_events (project_tag, event_ts DESC) WHERE project_tag IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_finops_conv_ts ON finops_events (conversation_id, event_ts DESC) WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_model_pricing_history_model_eff ON model_pricing_history (model_id, effective_from DESC);
CREATE INDEX IF NOT EXISTS idx_pg_commitment_pools_status ON commitment_pools (status, provider);
DROP INDEX IF EXISTS idx_pg_admin_api_tokens_hash;
CREATE INDEX IF NOT EXISTS idx_pg_admin_api_tokens_status ON admin_api_tokens (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_access_reviews_status ON access_reviews (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_access_review_items_review ON access_review_items (review_id, decision);
CREATE INDEX IF NOT EXISTS idx_pg_access_review_items_user_id ON access_review_items (user_id);
CREATE INDEX IF NOT EXISTS idx_pg_admin_audit_action_ts ON admin_audit_events (action, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_admin_audit_target ON admin_audit_events (target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_pg_admin_audit_actor_email ON admin_audit_events (actor_email);
CREATE INDEX IF NOT EXISTS idx_pg_budget_counter_snapshots_period ON budget_counter_snapshots (period_key);
CREATE INDEX IF NOT EXISTS idx_pg_budget_counter_snapshots_updated ON budget_counter_snapshots (updated_at);
CREATE INDEX IF NOT EXISTS idx_pg_trace_spans_request_id ON trace_spans (request_id);
CREATE INDEX IF NOT EXISTS idx_pg_issued_keys_user_id ON issued_keys (user_id);
CREATE INDEX IF NOT EXISTS idx_pg_issued_keys_expires_at ON issued_keys (expires_at);
CREATE INDEX IF NOT EXISTS idx_pg_issued_keys_eval_runner ON issued_keys (is_eval_runner) WHERE is_eval_runner = TRUE;
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_team_memberships_primary ON user_team_memberships (user_id) WHERE membership_type = 'primary';
CREATE INDEX IF NOT EXISTS idx_pg_user_team_memberships_team ON user_team_memberships (team_id);
CREATE INDEX IF NOT EXISTS idx_pg_user_team_memberships_bu ON user_team_memberships (bu_id);
CREATE INDEX IF NOT EXISTS idx_pg_users_org_id ON users (org_id);
CREATE INDEX IF NOT EXISTS idx_pg_users_bu_status ON users (bu_id, status);
CREATE INDEX IF NOT EXISTS idx_pg_users_team_status ON users (team_id, status);
CREATE INDEX IF NOT EXISTS idx_pg_users_status ON users (status);
DROP INDEX IF EXISTS idx_pg_users_idp_provider_subject;
CREATE INDEX IF NOT EXISTS idx_pg_users_lower_email ON users (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_users_user_id_text ON users ((user_id::text));
CREATE INDEX IF NOT EXISTS idx_user_identities_user_id_text ON user_identities ((user_id::text));
CREATE INDEX IF NOT EXISTS idx_user_team_memberships_user_id_text ON user_team_memberships ((user_id::text));
CREATE INDEX IF NOT EXISTS idx_pg_teams_bu_id ON teams (bu_id);
CREATE INDEX IF NOT EXISTS idx_pg_teams_org_id ON teams (org_id);
CREATE INDEX IF NOT EXISTS idx_pg_bus_org_id ON business_units (org_id);
CREATE INDEX IF NOT EXISTS idx_pg_topups_status_created ON topup_requests (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_topups_scope ON topup_requests (scope_type, scope_id);
CREATE INDEX IF NOT EXISTS idx_pg_topups_status_expires ON topup_requests (status, expires_at);
CREATE INDEX IF NOT EXISTS idx_pg_alerts_ack_ts ON budget_alerts (acknowledged, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_alerts_scope ON budget_alerts (scope_type, scope_id);
CREATE INDEX IF NOT EXISTS idx_pg_finops_trace_id ON finops_events (trace_id);
CREATE INDEX IF NOT EXISTS idx_pg_soc_bu_ts ON soc_audit_events (bu_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_soc_trace_id ON soc_audit_events (trace_id);
CREATE INDEX IF NOT EXISTS idx_pg_soc_request_id ON soc_audit_events (request_id);
CREATE INDEX IF NOT EXISTS idx_pg_finops_model_ts ON finops_events (served_model, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_finops_provider_ts ON finops_events (provider, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_finops_downgrade_ts ON finops_events (was_downgraded, event_ts DESC) WHERE was_downgraded = TRUE;
CREATE INDEX IF NOT EXISTS idx_pg_finops_action_scope_ts ON finops_events (budget_action, triggered_scope, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_finops_status_ts ON finops_events (http_status, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_finops_workflow_ts ON finops_events (workflow_type, event_ts DESC) WHERE workflow_type IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_finops_surface_ts ON finops_events (client_surface, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_finops_long_context_ts ON finops_events (input_tokens DESC, event_ts DESC) WHERE input_tokens >= 100000;
CREATE INDEX IF NOT EXISTS idx_pg_tools_user_ts ON tool_usage_events (user_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_tools_kind_status_ts ON tool_usage_events (event_kind, status, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_tools_mcp_ts ON tool_usage_events (mcp_server, event_ts DESC) WHERE mcp_server IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_tools_name_ts ON tool_usage_events (tool_name, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_tools_conv_ts ON tool_usage_events (conversation_id, event_ts DESC) WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_tools_lang_ts ON tool_usage_events (programming_language, event_ts DESC) WHERE programming_language IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_soc_team_ts ON soc_audit_events (team_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_pg_soc_verdict_ts ON soc_audit_events (model_armor_verdict, event_ts DESC);

-- 17. Coding Agent Evaluation & Model Comparison
CREATE TABLE IF NOT EXISTS eval_suites (
    suite_id             TEXT PRIMARY KEY,
    name                 TEXT NOT NULL,
    description          TEXT NOT NULL DEFAULT '',
    source_mode          TEXT NOT NULL CHECK (source_mode IN ('logs_soc', 'logs_telemetry', 'scratch')),
    contains_soc_prompt  BOOLEAN NOT NULL DEFAULT FALSE,
    source_bu_id         TEXT,
    expires_at           TIMESTAMPTZ,
    created_by           TEXT NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    archived_at          TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS eval_cases (
    case_id                TEXT PRIMARY KEY,
    suite_id               TEXT NOT NULL REFERENCES eval_suites(suite_id) ON DELETE CASCADE,
    title                  TEXT NOT NULL,
    category               TEXT NOT NULL DEFAULT 'custom',
    language               TEXT NOT NULL DEFAULT 'typescript',
    execution_mode         TEXT NOT NULL DEFAULT 'agent_workspace'
                           CHECK (execution_mode IN ('agent_workspace', 'single_shot')),
    prompt_text            TEXT NOT NULL,
    workspace_files_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
    test_code              TEXT,
    allowed_packages_json  JSONB NOT NULL DEFAULT '[]'::jsonb,
    expected_tools_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
    schema_columns_json    JSONB,
    baseline_json          JSONB,
    sort_order             INT NOT NULL DEFAULT 0,
    hidden_tests_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
    test_runner            TEXT,
    grading_json           JSONB
);

CREATE TABLE IF NOT EXISTS eval_runs (
    run_id             TEXT PRIMARY KEY,
    suite_id           TEXT NOT NULL REFERENCES eval_suites(suite_id) ON DELETE CASCADE,
    status             TEXT NOT NULL DEFAULT 'queued'
                       CHECK (status IN ('queued', 'running', 'judging', 'completed', 'failed', 'canceled')),
    target_models_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    judge_model_id     TEXT,
    judge_mode         TEXT NOT NULL DEFAULT 'expert_blind'
                       CHECK (judge_mode IN ('expert_blind', 'deterministic_only')),
    max_turns          INT NOT NULL DEFAULT 6,
    max_budget_usd     DOUBLE PRECISION NOT NULL DEFAULT 2.0,
    total_trials       INT NOT NULL DEFAULT 0,
    completed_trials   INT NOT NULL DEFAULT 0,
    total_cost_usd     DOUBLE PRECISION NOT NULL DEFAULT 0,
    verdict_json       JSONB,
    created_by         TEXT NOT NULL,
    bu_id              TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at        TIMESTAMPTZ,
    settings_json      JSONB,
    attempts           INT NOT NULL DEFAULT 1,
    harness            TEXT NOT NULL DEFAULT 'builtin',
    harness_version    TEXT,
    runner_state       TEXT,
    runner_token_hash  TEXT,
    runner_token_expires_at TIMESTAMPTZ,
    runner_execution   TEXT,
    runner_seen_at     TIMESTAMPTZ,
    max_cost_per_attempt_usd DOUBLE PRECISION,
    status_reason      TEXT,
    recheck_meta_json  JSONB
);

CREATE TABLE IF NOT EXISTS eval_trials (
    trial_id            TEXT PRIMARY KEY,
    run_id              TEXT NOT NULL REFERENCES eval_runs(run_id) ON DELETE CASCADE,
    case_id             TEXT NOT NULL REFERENCES eval_cases(case_id) ON DELETE CASCADE,
    model_id            TEXT NOT NULL,
    status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'running', 'passed', 'failed', 'error', 'skipped', 'budget_capped')),
    claimed_by          TEXT,
    heartbeat_at        TIMESTAMPTZ,
    served_model        TEXT,
    was_downgraded      BOOLEAN NOT NULL DEFAULT FALSE,
    model_armor_verdict TEXT,
    error_code          TEXT,
    block_category      TEXT,
    turns_count         INT NOT NULL DEFAULT 0,
    tool_calls_count    INT NOT NULL DEFAULT 0,
    tool_errors_count   INT NOT NULL DEFAULT 0,
    input_tokens        INT NOT NULL DEFAULT 0,
    cached_tokens       INT NOT NULL DEFAULT 0,
    output_tokens       INT NOT NULL DEFAULT 0,
    thinking_tokens     INT NOT NULL DEFAULT 0,
    cost_usd            DOUBLE PRECISION NOT NULL DEFAULT 0,
    latency_ms          DOUBLE PRECISION NOT NULL DEFAULT 0,
    ttft_ms             DOUBLE PRECISION,
    compile_passed      BOOLEAN,
    tests_passed        INT NOT NULL DEFAULT 0,
    tests_total         INT NOT NULL DEFAULT 0,
    hallucination_count INT NOT NULL DEFAULT 0,
    hallucinations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    deterministic_score DOUBLE PRECISION,
    judge_score         DOUBLE PRECISION,
    judge_rubric_json   JSONB,
    composite_score     DOUBLE PRECISION,
    final_diff          TEXT,
    final_output_text   TEXT,
    failure_reason      TEXT,
    effort              TEXT NOT NULL DEFAULT 'default',
    attempt             INT NOT NULL DEFAULT 1,
    setting_index       INT NOT NULL DEFAULT 0,
    steps_count         INT NOT NULL DEFAULT 0,
    observed_efforts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    tests_failed_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
    retry_count         INT NOT NULL DEFAULT 0,
    retry_cost_usd      DOUBLE PRECISION NOT NULL DEFAULT 0,
    running_cost_usd    DOUBLE PRECISION,
    explanation         TEXT,
    failure_code        TEXT,
    checks_json         JSONB,
    recheck_state       TEXT,
    recheck_claimed_by  TEXT,
    recheck_heartbeat_at TIMESTAMPTZ,
    recheck_retry_count INT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS eval_trial_turns (
    turn_id             TEXT PRIMARY KEY,
    trial_id            TEXT NOT NULL REFERENCES eval_trials(trial_id) ON DELETE CASCADE,
    turn_index          INT NOT NULL,
    request_id          TEXT,
    trace_id            TEXT,
    tool_calls_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
    tool_results_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
    input_tokens        INT NOT NULL DEFAULT 0,
    cached_tokens       INT NOT NULL DEFAULT 0,
    output_tokens       INT NOT NULL DEFAULT 0,
    thinking_tokens     INT NOT NULL DEFAULT 0,
    cost_usd            DOUBLE PRECISION NOT NULL DEFAULT 0,
    latency_ms          DOUBLE PRECISION NOT NULL DEFAULT 0,
    model_armor_verdict TEXT
);

ALTER TABLE eval_suites ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
DO $$
DECLARE c_name TEXT;
BEGIN
    FOR c_name IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'eval_trials'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%status%'
          AND pg_get_constraintdef(oid) NOT LIKE '%budget_capped%'
    LOOP
        EXECUTE format('ALTER TABLE eval_trials DROP CONSTRAINT IF EXISTS %I', c_name);
    END LOOP;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'eval_trials'::regclass
          AND contype = 'c'
          AND conname = 'eval_trials_status_check'
          AND pg_get_constraintdef(oid) LIKE '%budget_capped%'
    ) THEN
        ALTER TABLE eval_trials ADD CONSTRAINT eval_trials_status_check
            CHECK (status IN ('pending', 'running', 'passed', 'failed', 'error', 'skipped', 'budget_capped'));
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_pg_eval_suites_created ON eval_suites (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_eval_suites_soc_exp ON eval_suites (contains_soc_prompt, expires_at);
CREATE INDEX IF NOT EXISTS idx_pg_eval_suites_bu ON eval_suites (source_bu_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_eval_suites_active ON eval_suites (updated_at DESC, created_at DESC) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_pg_eval_cases_suite_order ON eval_cases (suite_id, sort_order ASC);
CREATE INDEX IF NOT EXISTS idx_pg_eval_runs_created ON eval_runs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_eval_runs_suite ON eval_runs (suite_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_eval_runs_bu_status ON eval_runs (bu_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_eval_trials_run_status ON eval_trials (run_id, status);
ALTER TABLE eval_cases ADD COLUMN IF NOT EXISTS hidden_tests_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE eval_cases ADD COLUMN IF NOT EXISTS test_runner TEXT;
ALTER TABLE eval_cases ADD COLUMN IF NOT EXISTS grading_json JSONB;
ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS settings_json JSONB;
ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 1;
ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS harness TEXT NOT NULL DEFAULT 'builtin';
ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS harness_version TEXT;
ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS runner_state TEXT;
ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS runner_token_hash TEXT;
ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS runner_token_expires_at TIMESTAMPTZ;
ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS runner_execution TEXT;
ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS runner_seen_at TIMESTAMPTZ;
ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS max_cost_per_attempt_usd DOUBLE PRECISION;
ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS status_reason TEXT;
ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS recheck_meta_json JSONB;
ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS effort TEXT NOT NULL DEFAULT 'default';
ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS attempt INT NOT NULL DEFAULT 1;
ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS setting_index INT NOT NULL DEFAULT 0;
ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS steps_count INT NOT NULL DEFAULT 0;
ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS observed_efforts_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS tests_failed_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS retry_count INT NOT NULL DEFAULT 0;
ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS retry_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS running_cost_usd DOUBLE PRECISION;
ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS explanation TEXT;
ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS failure_code TEXT;
ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS checks_json JSONB;
ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS recheck_state TEXT;
ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS recheck_claimed_by TEXT;
ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS recheck_heartbeat_at TIMESTAMPTZ;
ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS recheck_retry_count INT NOT NULL DEFAULT 0;
ALTER TABLE finops_events ADD COLUMN IF NOT EXISTS effort TEXT;
DROP INDEX IF EXISTS idx_pg_eval_trials_run_case_model;
CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_eval_trials_attempt ON eval_trials (run_id, case_id, model_id, effort, attempt);
CREATE INDEX IF NOT EXISTS idx_pg_eval_trials_recheck ON eval_trials (run_id, recheck_state) WHERE recheck_state IS NOT NULL;
UPDATE eval_trials SET status = 'skipped', claimed_by = NULL
WHERE status IN ('pending', 'running')
  AND run_id IN (SELECT run_id FROM eval_runs WHERE harness = 'builtin');
UPDATE eval_runs
SET status = 'failed', status_reason = 'Ended by an upgrade. Start a new run to compare settings.',
    finished_at = COALESCE(finished_at, NOW())
WHERE harness = 'builtin' AND status IN ('queued', 'running', 'judging');
CREATE INDEX IF NOT EXISTS idx_pg_eval_trial_turns_trial_idx ON eval_trial_turns (trial_id, turn_index ASC);
