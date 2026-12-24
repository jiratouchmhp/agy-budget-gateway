import type { PortalCopy, PortalLocale } from '../../i18n/portalCopy';

export interface UrlAuthErrorNotice {
  code: string;
  title: string;
  detail: string;
  action: string;
  tone: 'bad' | 'warn';
}

type CopyErrorKey = Exclude<keyof PortalCopy['authGate']['urlErrors'], 'unmapped_group' | 'default'>;

interface InlineErrorMessage {
  tone: 'bad' | 'warn';
  en: { title: string; detail: string; action: string };
  th: { title: string; detail: string; action: string };
}

/** Codes that map directly onto existing translated keys in `copy.authGate.urlErrors`. */
const KNOWN_COPY_KEYS: Record<string, { text: CopyErrorKey; tone: 'bad' | 'warn' }> = {
  domain_mismatch: { text: 'domain_mismatch', tone: 'bad' },
  domain_not_allowed: { text: 'domain_mismatch', tone: 'bad' },
  idp_error: { text: 'idp_error', tone: 'bad' },
  access_denied: { text: 'idp_error', tone: 'warn' },
  invalid_state: { text: 'invalid_state', tone: 'warn' },
  invalid_nonce: { text: 'invalid_state', tone: 'warn' },
  state_mismatch: { text: 'invalid_state', tone: 'warn' },
  nonce_mismatch: { text: 'invalid_state', tone: 'warn' },
  pkce_mismatch: { text: 'invalid_state', tone: 'warn' },
  discovery_failed: { text: 'token_error', tone: 'bad' },
  oidc_discovery_failed: { text: 'token_error', tone: 'bad' },
  token_exchange_failed: { text: 'token_error', tone: 'bad' },
  oidc_token_exchange_failed: { text: 'token_error', tone: 'bad' },
  oidc_userinfo_failed: { text: 'token_error', tone: 'bad' },
  jwks_failed: { text: 'token_error', tone: 'bad' },
  oidc_jwks_failed: { text: 'token_error', tone: 'bad' },
  invalid_id_token: { text: 'token_error', tone: 'bad' },
  email_unverified: { text: 'email_missing', tone: 'bad' },
  missing_email: { text: 'email_missing', tone: 'bad' },
  account_inactive: { text: 'account_inactive', tone: 'bad' },
  user_disabled: { text: 'account_inactive', tone: 'bad' },
  user_inactive: { text: 'account_inactive', tone: 'bad' },
  team_unavailable: { text: 'provisioning_failed', tone: 'bad' },
  provisioning_failed: { text: 'provisioning_failed', tone: 'bad' },
};

/** Extended OIDC, SAML 2.0, posture, and provisioning error notices. */
const EXTENDED_ERRORS: Record<string, InlineErrorMessage> = {
  idp_not_configured: {
    tone: 'warn',
    en: {
      title: 'Identity provider not configured',
      detail: 'Single sign-in has not been finished for this organization yet.',
      action: 'Ask your organization administrator to complete setup in Identity and access.',
    },
    th: {
      title: 'ยังไม่ได้ตั้งค่าผู้ให้บริการยืนยันตัวตน',
      detail: 'การตั้งค่าระบบเข้าสู่ระบบกลางของหน่วยงานยังไม่เสร็จสมบูรณ์',
      action: 'แจ้งผู้ดูแลระบบให้ตั้งค่าต่อในเมนูการเข้าถึง',
    },
  },
  idp_source_disabled: {
    tone: 'warn',
    en: {
      title: 'Sign-in provider is disabled',
      detail: 'The identity provider you selected is currently turned off.',
      action: 'Choose another active sign-in method below or contact your administrator.',
    },
    th: {
      title: 'ผู้ให้บริการเข้าสู่ระบบถูกปิดใช้งาน',
      detail: 'ผู้ให้บริการยืนยันตัวตนที่คุณเลือกถูกปิดใช้งานชั่วคราว',
      action: 'เลือกวิธีเข้าสู่ระบบอื่นด้านล่าง หรือติดต่อผู้ดูแลระบบของคุณ',
    },
  },
  idp_source_not_found: {
    tone: 'warn',
    en: {
      title: 'Sign-in provider not found',
      detail: 'The requested sign-in provider no longer exists or has been replaced.',
      action: 'Start a fresh sign-in from the options below.',
    },
    th: {
      title: 'ไม่พบผู้ให้บริการเข้าสู่ระบบ',
      detail: 'ผู้ให้บริการที่ระบุอาจถูกลบหรือเปลี่ยนแปลงแล้ว',
      action: 'เริ่มเข้าสู่ระบบใหม่จากตัวเลือกด้านล่าง',
    },
  },
  user_not_provisioned: {
    tone: 'warn',
    en: {
      title: 'Account not provisioned yet',
      detail: 'Your corporate identity was verified, but you do not have an account in this console yet.',
      action: 'Ask your organization administrator to provision or sync your account, then try again.',
    },
    th: {
      title: 'ยังไม่ได้จัดเตรียมบัญชีผู้ใช้',
      detail: 'ระบบยืนยันตัวตนองค์กรสำเร็จแล้ว แต่ยังไม่มีบัญชีของคุณในระบบนี้',
      action: 'ติดต่อผู้ดูแลระบบเพื่อเพิ่มหรือซิงก์บัญชีของคุณ แล้วลองอีกครั้ง',
    },
  },
  account_link_denied: {
    tone: 'bad',
    en: {
      title: 'Account linking blocked by policy',
      detail: 'An existing account matches this email under a different sign-in provider.',
      action: 'Use your original sign-in provider or ask an administrator to link your account.',
    },
    th: {
      title: 'นโยบายไม่อนุญาตให้เชื่อมบัญชีอัตโนมัติ',
      detail: 'มีบัญชีที่ใช้อีเมลนี้อยู่แล้วภายใต้ผู้ให้บริการเข้าสู่ระบบอื่น',
      action: 'ใช้ผู้ให้บริการเดิมของคุณ หรือแจ้งผู้ดูแลระบบช่วยเชื่อมบัญชี',
    },
  },
  identity_conflict: {
    tone: 'bad',
    en: {
      title: 'Identity conflict detected',
      detail: 'Your account has conflicting identity records across providers.',
      action: 'Ask your organization administrator to resolve the identity conflict in People.',
    },
    th: {
      title: 'พบข้อมูลตัวตนขัดแย้งกัน',
      detail: 'บัญชีของคุณมีข้อมูลจากผู้ให้บริการยืนยันตัวตนที่ขัดแย้งกัน',
      action: 'แจ้งผู้ดูแลระบบตรวจสอบและแก้ไขในหน้าบุคลากร',
    },
  },
  local_auth_disabled: {
    tone: 'warn',
    en: {
      title: 'Password sign-in is turned off',
      detail: 'This organization requires corporate single sign-in.',
      action: 'Sign in using your corporate identity provider below.',
    },
    th: {
      title: 'ปิดการเข้าสู่ระบบด้วยรหัสผ่านแล้ว',
      detail: 'หน่วยงานกำหนดให้ใช้ระบบเข้าสู่ระบบกลางขององค์กรเท่านั้น',
      action: 'เข้าสู่ระบบด้วยผู้ให้บริการยืนยันตัวตนด้านล่าง',
    },
  },
  bootstrap_admin_retired: {
    tone: 'warn',
    en: {
      title: 'Password sign-in has been retired',
      detail: 'Local platform passwords are turned off for this organization.',
      action: 'Use your enterprise identity provider below to sign in.',
    },
    th: {
      title: 'ยกเลิกรหัสผ่านแพลตฟอร์มแล้ว',
      detail: 'หน่วยงานปิดการใช้งานรหัสผ่านภายในแพลตฟอร์มแล้ว',
      action: 'เข้าสู่ระบบด้วยระบบยืนยันตัวตนองค์กรด้านล่าง',
    },
  },
  saml_not_configured: {
    tone: 'warn',
    en: {
      title: 'SAML 2.0 sign-in is not configured',
      detail: 'The SAML 2.0 identity provider is missing required settings or is disabled.',
      action: 'Ask your organization administrator to check the SAML 2.0 setup in Identity and access.',
    },
    th: {
      title: 'ยังไม่ได้ตั้งค่า SAML 2.0',
      detail: 'ข้อมูลผู้ให้บริการ SAML 2.0 ไม่ครบถ้วนหรือถูกปิดใช้งานอยู่',
      action: 'แจ้งผู้ดูแลระบบตรวจสอบการตั้งค่า SAML 2.0 ในเมนูการเข้าถึง',
    },
  },
  saml_signature_invalid: {
    tone: 'bad',
    en: {
      title: 'SAML signature could not be verified',
      detail: 'The signed SAML response did not match the configured IdP X.509 certificate.',
      action: 'Ask your administrator to verify the SAML signing certificate in Identity and access.',
    },
    th: {
      title: 'ตรวจสอบลายเซ็น SAML ไม่ผ่าน',
      detail: 'ลายเซ็นในคำตอบ SAML ไม่ตรงกับใบรับรอง X.509 ที่ตั้งค่าไว้',
      action: 'แจ้งผู้ดูแลระบบตรวจสอบใบรับรอง SAML ในเมนูการเข้าถึง',
    },
  },
  saml_replay_detected: {
    tone: 'warn',
    en: {
      title: 'SAML sign-in response already used',
      detail: 'For security, each SAML assertion can only be redeemed once.',
      action: 'Start a fresh sign-in below.',
    },
    th: {
      title: 'ข้อมูลยืนยัน SAML นี้ถูกใช้งานไปแล้ว',
      detail: 'เพื่อความปลอดภัย ข้อมูลยืนยัน SAML แต่ละชุดใช้ได้เพียงครั้งเดียว',
      action: 'เริ่มเข้าสู่ระบบใหม่อีกครั้งด้านล่าง',
    },
  },
  saml_response_expired: {
    tone: 'warn',
    en: {
      title: 'SAML sign-in response expired',
      detail: 'The SAML assertion expired before verification completed.',
      action: 'Try signing in again, or ask your administrator to check clock synchronization.',
    },
    th: {
      title: 'คำตอบ SAML หมดอายุแล้ว',
      detail: 'ข้อมูลยืนยัน SAML หมดอายุก่อนการตรวจสอบจะเสร็จสิ้น',
      action: 'ลองเข้าสู่ระบบอีกครั้ง หรือแจ้งผู้ดูแลระบบตรวจสอบเวลาของเซิร์ฟเวอร์',
    },
  },
  saml_in_response_to_mismatch: {
    tone: 'warn',
    en: {
      title: 'SAML sign-in session mismatch',
      detail: 'The SAML response did not match an active sign-in request started from this browser.',
      action: 'Start sign-in from this page rather than using a bookmarked IdP link.',
    },
    th: {
      title: 'คำขอเข้าสู่ระบบ SAML ไม่ตรงกัน',
      detail: 'คำตอบ SAML ไม่ตรงกับคำขอที่เริ่มต้นจากเบราว์เซอร์นี้',
      action: 'กดเข้าสู่ระบบจากหน้านี้โดยตรงแล้วลองอีกครั้ง',
    },
  },
  saml_assertion_invalid: {
    tone: 'bad',
    en: {
      title: 'Invalid SAML assertion',
      detail: 'The SAML response was malformed or missing a required email / NameID attribute.',
      action: 'Ask your administrator to verify the SAML NameID and attribute mapping.',
    },
    th: {
      title: 'ข้อมูลยืนยัน SAML ไม่ถูกต้อง',
      detail: 'คำตอบ SAML มีรูปแบบไม่ถูกต้องหรือไม่มีข้อมูลอีเมล / NameID ที่จำเป็น',
      action: 'แจ้งผู้ดูแลระบบตรวจสอบการแมปแอตทริบิวต์ SAML',
    },
  },
  saml_audience_mismatch: {
    tone: 'bad',
    en: {
      title: 'SAML audience mismatch',
      detail: 'The SAML assertion audience did not match this console’s Service Provider Entity ID.',
      action: 'Ask your administrator to copy the SP Entity ID from Identity and access into your IdP.',
    },
    th: {
      title: 'SAML Audience ไม่ตรงกับระบบนี้',
      detail: 'ค่า Audience ในคำตอบ SAML ไม่ตรงกับ Entity ID ของระบบนี้',
      action: 'แจ้งผู้ดูแลระบบตรวจสอบค่า SP Entity ID ในผู้ให้บริการยืนยันตัวตน',
    },
  },
  saml_destination_mismatch: {
    tone: 'bad',
    en: {
      title: 'SAML ACS URL mismatch',
      detail: 'The SAML response destination did not match this console’s Assertion Consumer Service URL.',
      action: 'Ask your administrator to verify the ACS callback URL in your IdP.',
    },
    th: {
      title: 'SAML ACS URL ไม่ตรงกัน',
      detail: 'ปลายทางของคำตอบ SAML ไม่ตรงกับ ACS URL ของระบบนี้',
      action: 'แจ้งผู้ดูแลระบบตรวจสอบค่า ACS URL ในผู้ให้บริการยืนยันตัวตน',
    },
  },
  saml_missing_response: {
    tone: 'warn',
    en: {
      title: 'Missing SAML response',
      detail: 'No SAML assertion payload was received from your identity provider.',
      action: 'Try signing in again below.',
    },
    th: {
      title: 'ไม่พบข้อมูล SAML ที่ส่งกลับมา',
      detail: 'ไม่ได้รับข้อมูลยืนยันตัวตน SAML จากผู้ให้บริการ',
      action: 'ลองเข้าสู่ระบบใหม่อีกครั้งด้านล่าง',
    },
  },
  saml_error: {
    tone: 'bad',
    en: {
      title: 'SAML sign-in failed',
      detail: 'Your SAML 2.0 identity provider returned an unsuccessful status.',
      action: 'Try signing in again, or ask your administrator to review the SAML configuration.',
    },
    th: {
      title: 'เข้าสู่ระบบผ่าน SAML ไม่สำเร็จ',
      detail: 'ผู้ให้บริการ SAML 2.0 ส่งสถานะข้อผิดพลาดกลับมา',
      action: 'ลองใหม่อีกครั้ง หรือแจ้งผู้ดูแลระบบตรวจสอบการตั้งค่า SAML',
    },
  },
  cohort_expired: {
    tone: 'warn',
    en: {
      title: 'Access window expired',
      detail: 'Your program or cohort access grant has ended.',
      action: 'Contact your program administrator if you need renewed access.',
    },
    th: {
      title: 'สิทธิ์การใช้งานสิ้นสุดแล้ว',
      detail: 'ช่วงเวลาการใช้งานของโครงการหรือกลุ่มสิทธิ์ของคุณสิ้นสุดลงแล้ว',
      action: 'ติดต่อผู้ดูแลโครงการหากต้องการต่ออายุสิทธิ์',
    },
  },
  missing_citizen_id: {
    tone: 'bad',
    en: {
      title: 'Digital ID identifier missing',
      detail: 'The digital identity provider did not return a required citizen identifier.',
      action: 'Try signing in again and approve the requested identity scope.',
    },
    th: {
      title: 'ไม่พบรหัสยืนยันตัวตนดิจิทัล',
      detail: 'ระบบยืนยันตัวตนไม่ได้ส่งข้อมูลระบุตัวตนที่จำเป็นกลับมา',
      action: 'ลองเข้าสู่ระบบอีกครั้งและยืนยันการอนุญาตข้อมูล',
    },
  },
  invalid_citizen_id: {
    tone: 'bad',
    en: {
      title: 'Invalid digital ID response',
      detail: 'The identifier returned by your digital identity provider could not be validated.',
      action: 'Try signing in again or contact support.',
    },
    th: {
      title: 'ข้อมูลดิจิทัลไอดีไม่ถูกต้อง',
      detail: 'ไม่สามารถตรวจสอบรหัสที่ส่งกลับมาจากระบบดิจิทัลไอดีได้',
      action: 'ลองเข้าสู่ระบบอีกครั้ง หรือติดต่อผู้ดูแลระบบ',
    },
  },
  duplicate_citizen: {
    tone: 'bad',
    en: {
      title: 'Digital ID already linked',
      detail: 'This digital identity is already linked to another account.',
      action: 'Contact your administrator to review the linked account.',
    },
    th: {
      title: 'ดิจิทัลไอดีนี้ถูกเชื่อมกับบัญชีอื่นแล้ว',
      detail: 'รหัสยืนยันตัวตนดิจิทัลนี้ถูกใช้งานกับบัญชีอื่นในระบบแล้ว',
      action: 'ติดต่อผู้ดูแลระบบเพื่อตรวจสอบบัญชีที่เชื่อมอยู่',
    },
  },
  citizen_id_conflict: {
    tone: 'bad',
    en: {
      title: 'Digital ID mismatch',
      detail: 'The signed-in digital identity does not match the identifier on file for your account.',
      action: 'Contact your administrator to resolve the account record.',
    },
    th: {
      title: 'ข้อมูลดิจิทัลไอดีไม่ตรงกับบัญชีเดิม',
      detail: 'ข้อมูลยืนยันตัวตนไม่ตรงกับรหัสที่บันทึกไว้ในบัญชีของคุณ',
      action: 'ติดต่อผู้ดูแลระบบเพื่อตรวจสอบข้อมูลบัญชี',
    },
  },
};

export function urlAuthErrorNotice(
  code: string,
  email: string | null,
  copy: PortalCopy['authGate'],
  locale: PortalLocale = 'en',
): UrlAuthErrorNotice {
  const normalized = code.trim().toLowerCase();
  const texts = copy.urlErrors;
  if (normalized === 'unmapped_group') {
    const { title, detailWithEmail, detailNoEmail, action } = texts.unmapped_group;
    return {
      code,
      title,
      detail: email ? detailWithEmail.replace('{email}', () => email) : detailNoEmail,
      action,
      tone: 'warn',
    };
  }
  const known = Object.hasOwn(KNOWN_COPY_KEYS, normalized) ? KNOWN_COPY_KEYS[normalized] : null;
  if (known) return { code, ...texts[known.text], tone: known.tone };

  const extended = Object.hasOwn(EXTENDED_ERRORS, normalized) ? EXTENDED_ERRORS[normalized] : null;
  if (extended) {
    const msg = locale === 'th' ? extended.th : extended.en;
    return { code, ...msg, tone: extended.tone };
  }

  return {
    code,
    ...texts.default,
    detail: texts.default.detail.replace('{code}', () => code),
    tone: 'bad',
  };
}
