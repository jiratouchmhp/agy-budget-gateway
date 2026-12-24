import type { PartnerFederationConfig } from '@agy/shared';

/** Code for the partner's developers. */
  export function partnerSnippets(partner: PartnerFederationConfig, cpBase: string): {
    handoffSnippet: string;
    ssoRedirectSnippet: string;
  } {
    const handoffSnippet = `// 1. Agency backend signs a short-lived JWT (exp - iat <= 300s, unique jti)
//    after verifying the citizen via ThaID (zero second ThaID login):
// Payload: {
//   "iss": "${partner.issuer}",
//   "aud": "${partner.audience}",
//   "iat": <unix_now>, "exp": <unix_now + 120>, "jti": "<uuid-v4>",
//   "${partner.citizenIdClaim}": "<citizen-pid>", "name": "<citizen-name>", "email": "<optional-email>"
// }

// 2. Agency backend calls Control Plane backchannel handoff (server-to-server):
const res = await fetch("${cpBase}/api/v1/auth/partner/handoff", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    partnerId: "${partner.partnerId}",
    assertion: signedPartnerAssertionJwt,
  }),
});
const handoff = await res.json();
// Returns: {
//   bootstrapCode, expiresAt, primaryDistributionChannel, pipeToShellAllowed,
//   deepLinks: { antigravityIde, desktopApp },
//   downloads: { vsixUrl, macosPkgUrl, windowsMsiUrl, linuxDebUrl, linuxRpmUrl, checksumsUrl, manifestUrl },
//   ssoLaunchUrl, // Safe 60s single-use opaque ?code=sso_... redirect URL (zero JWT in URL)
//   ssoCode
// }

// 3. Render 1-click zero-terminal buttons in your citizen portal:
//    Primary: <a href={handoff.deepLinks.antigravityIde}>Open in Antigravity</a>
//    Desktop: <a href={handoff.deepLinks.desktopApp}>Connect Desktop App</a>
//    Open My Workspace: <a href={handoff.ssoLaunchUrl}>Open AI Quota Portal</a>
//    First-time install (.vsix): <a href={handoff.downloads.vsixUrl}>Download Extension (.vsix)</a>`;

    const ssoRedirectSnippet = `// Safe 2-Step Seamless Browser SSO (ACC-08 — zero JWT / pid in URLs or logs):
// Step 1 (Server-to-server): Call POST /api/v1/auth/partner/handoff with your signed assertion JWT.
const handoffRes = await fetch("${cpBase}/api/v1/auth/partner/handoff", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    partnerId: "${partner.partnerId}",
    assertion: signedPartnerAssertionJwt,
  }),
});
const handoff = await handoffRes.json();

// Step 2 (Browser redirect): Redirect the citizen to handoff.ssoLaunchUrl
// (uses an atomic 60-second single-use opaque ?code=sso_... token — NEVER puts the JWT in a query string):
// Example: ${cpBase}/api/v1/auth/partner/sso?code=<handoff.ssoCode>
return response.redirect(302, handoff.ssoLaunchUrl);

// Optional: append &enrollmentId=<id> to handoff.ssoLaunchUrl to land directly on Device Approval.`;

    return { handoffSnippet, ssoRedirectSnippet };
  }
