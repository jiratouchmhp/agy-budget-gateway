import type { PortalCopy } from '../../i18n/portalCopy';

export interface UrlAuthErrorNotice {
  code: string;
  title: string;
  detail: string;
  action: string;
  tone: 'bad' | 'warn';
}

/** Which text and tone belong to the `auth_error` codes the server puts in the address. */
const KNOWN: Record<string, { text: Exclude<keyof PortalCopy['authGate']['urlErrors'], 'unmapped_group' | 'default'>; tone: 'bad' | 'warn' }> = {
  domain_mismatch: { text: 'domain_mismatch', tone: 'bad' },
  idp_error: { text: 'idp_error', tone: 'bad' },
  invalid_state: { text: 'invalid_state', tone: 'warn' },
  invalid_nonce: { text: 'invalid_state', tone: 'warn' },
  discovery_failed: { text: 'token_error', tone: 'bad' },
  token_exchange_failed: { text: 'token_error', tone: 'bad' },
  jwks_failed: { text: 'token_error', tone: 'bad' },
  invalid_id_token: { text: 'token_error', tone: 'bad' },
  email_unverified: { text: 'email_missing', tone: 'bad' },
  missing_email: { text: 'email_missing', tone: 'bad' },
  account_inactive: { text: 'account_inactive', tone: 'bad' },
  team_unavailable: { text: 'provisioning_failed', tone: 'bad' },
  provisioning_failed: { text: 'provisioning_failed', tone: 'bad' },
};

export function urlAuthErrorNotice(code: string, email: string | null, copy: PortalCopy['authGate']): UrlAuthErrorNotice {
  const texts = copy.urlErrors;
  if (code === 'unmapped_group') {
    const { title, detailWithEmail, detailNoEmail, action } = texts.unmapped_group;
    return { code, title, detail: email ? detailWithEmail.replace('{email}', () => email) : detailNoEmail, action, tone: 'warn' };
  }
  const known = Object.hasOwn(KNOWN, code) ? KNOWN[code] : null;
  if (known) return { code, ...texts[known.text], tone: known.tone };
  return { code, ...texts.default, detail: texts.default.detail.replace('{code}', () => code), tone: 'bad' };
}
