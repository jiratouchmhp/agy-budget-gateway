import { ApiError } from '../../api/client';

/** Names of the fields as they are written on screen. The server uses its own. */
const FIELD_NAMES: Record<string, string> = {
  entraTenantId: 'Tenant ID (Microsoft Entra ID)',
  entraClientId: 'Application client ID (Microsoft Entra ID)',
  entraIssuerUrl: 'Issuer URL (Microsoft Entra ID)',
  gcpDomain: 'Workspace domain',
  gcpCustomerId: 'Directory customer ID',
  gcpClientId: 'OAuth client ID',
  oidcIssuerUrl: 'Issuer URL (OIDC provider)',
  oidcClientId: 'Client ID (OIDC provider)',
  oidcGroupsClaim: 'Groups claim',
  oidcScopes: 'Scopes',
  oidcAcrValues: 'Assurance level',
  oidcCitizenIdClaim: 'Citizen ID claim',
  orgName: 'Organization name',
  orgCostCenter: 'Cost center',
  orgMonthlyUsdLimit: 'Organization monthly cap',
  businessUnits: 'Business units',
  teams: 'Teams',
  newTeams: 'New teams',
  bqBillingExportTable: 'Billing export table',
  mappings: 'Group rules',
  users: 'People',
  newAdminPassword: 'New password',
};

/** What to tell the person. When the server refused a field, it says which one and why. */
export function problemText(err: unknown, fallback: string): string {
  if (err instanceof ApiError && err.code === 'VALIDATION_ERROR') {
    const fields = (err.details as { fieldErrors?: Record<string, string[]> } | undefined)?.fieldErrors ?? {};
    const lines = Object.entries(fields).flatMap(([field, messages]) =>
      messages?.length ? [`${FIELD_NAMES[field] ?? field}: ${messages[0]}.`] : [],
    );
    if (lines.length > 0) return lines.join(' ').replace(/\.\./g, '.');
  }
  return err instanceof Error ? err.message : fallback;
}
