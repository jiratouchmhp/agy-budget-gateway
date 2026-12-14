# Security Policy

This document summarizes the security boundaries built into the Antigravity Enterprise Budget Gateway and how to report vulnerabilities.

## Security Architecture

- **Zero-trust ingress and identity:** Admin Console access is authenticated via Google Cloud Run IAP (`gcp_identity`), Enterprise OIDC Auth Code + PKCE (`oidc_sso`), or standalone session cookies (`local_pilot`). Public IAM bindings (`allUsers`, `allAuthenticatedUsers`) are rejected by deployment scripts and Terraform guardrails.
- **Strict RBAC isolation:** Every Control Plane API route (`GET`, `POST`, `PUT`, `DELETE`) enforces role-based access control. `developer` identities can only read `/api/v1/portal/me` and manage their own virtual keys and top-up requests; `team_manager` actions are scoped to their own team and team members.
- **Fail-closed guardrails:** Inline Google Cloud Model Armor + Advanced Cloud DLP SDP sanitization runs on prompts and responses before Vertex AI calls. Prompt injection or jailbreak violations return HTTP 400 and record a Plane B SOC audit event. If Model Armor is unreachable or misconfigured, requests fail closed (HTTP 503).
- **Split-Plane BigQuery isolation:**
  - **Plane A (`agy_finops_metadata`):** Metadata-only usage, token counts, costs, and budget actions. Zero prompt or response text is written here.
  - **Plane B (`agy_soc_prompt_audit`):** CMEK-encrypted via Cloud KMS, restricted to the dedicated SOC IAM group, and stores only SDP-redacted text.
- **Keyless cloud workload auth & Secret Manager:** Cloud Run services run as non-root users (`node` / non-root LiteLLM) using dedicated least-privilege service accounts. Database credentials, master keys, session signing keys, and OIDC secrets are stored in Google Cloud Secret Manager and never written to git or `admin_settings.json`.
- **Managed workstation configuration:** Laptop onboarding writes MDM `admin_settings.json` with `0644` permissions and never writes personal virtual API keys into shared MDM files.

## Hardening Recommendations Before Production Go-Live

1. Deploy with `--sizing ha_prod` and `--oidc-enforce true` (or `auth_mode = "gcp_identity"` with Cloud Run IAP restricted to corporate groups).
2. Configure dedicated IAM groups for `FINOPS_VIEWER_GROUP_EMAIL` and `SOC_AUDIT_GROUP_EMAIL`.
3. Set `ENABLE_CONSOLE_SOC_AUDIT_VIEWER="false"` if your InfoSec policy prohibits viewing Plane B SOC audit logs from the web UI (analysts query BigQuery directly instead).
4. Use remote GCS Terraform state with versioning enabled (see [infra/terraform/backend.tf.example](infra/terraform/backend.tf.example)) and run deployments through CI rather than developer laptops.
5. Rotate `agy-litellm-master-key`, `agy-session-secret`, and `agy-oidc-client-secret` in Secret Manager according to your enterprise key rotation schedule.

## Reporting a Vulnerability

Do **not** open a public GitHub issue for security vulnerabilities.

Instead, report security issues privately via **GitHub Security Advisories** (`Security` -> `Advisories` -> `Report a vulnerability` on this repository) or contact the repository maintainers directly. Include:

- Affected component (`gateway`, `apps/api`, `apps/web`, `infra/terraform`, or `client/setup`)
- Reproduction steps or proof-of-concept request/config
- Expected vs. actual security behavior

We aim to acknowledge reports within 2 business days and publish fixes with clear remediation notes.
