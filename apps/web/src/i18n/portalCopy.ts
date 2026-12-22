import { createElement, useCallback, useEffect, useState } from 'react';

export type PortalLocale = 'en' | 'th';

export const LOCALE_STORAGE_KEY = 'agy.locale';
const LOCALE_CHANGE_EVENT = 'agy:locale-change';

function readStoredLocale(): PortalLocale {
  if (typeof window === 'undefined') return 'en';
  try {
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === 'th' || saved === 'en') {
      return saved;
    }
    const navLang = (window.navigator.language || '').toLowerCase();
    if (navLang.startsWith('th')) return 'th';
  } catch {
    // Ignore restricted storage access
  }
  return 'en';
}

function writeStoredLocale(locale: PortalLocale): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    window.dispatchEvent(new CustomEvent<PortalLocale>(LOCALE_CHANGE_EVENT, { detail: locale }));
  } catch {
    // Ignore restricted storage access
  }
}

const EN_COPY = {
  common: {
    copy: 'Copy',
    copied: 'Copied',
    cancel: 'Cancel',
    refresh: 'Refresh',
    close: 'Close',
    uncapped: 'Uncapped',
    active: 'ACTIVE',
    revoked: 'REVOKED',
    expires: 'Expires',
    languageLabel: 'Language selector',
  },
  authGate: {
    brandSubtitle: 'Enterprise AI Budget Gateway',
    badgeInitialSetup: 'SETUP IN PROGRESS',
    badgeEnterpriseSso: 'ENTERPRISE SSO',
    day0Title: 'Workspace setup in progress',
    day0Subtitle:
      'Your organization administrator is completing initial setup for this workspace. Regular sign-in will open automatically once setup finishes.',
    day0Notice:
      'If you are a developer or citizen participant, please check back shortly or contact your program coordinator.',
    day0AdminDisclosure: 'Administrator sign-in',
    day0AdminHint:
      'Sign in with the initial administrator email and one-time bootstrap password configured for this deployment.',
    day0AdminEmailLabel: 'Administrator Email',
    day0AdminPasswordLabel: 'One-Time Setup Password',
    day0AdminPasswordPlaceholder: 'Enter setup password',
    day0SubmitIdle: 'Sign In & Begin Setup',
    day0SubmitBusy: 'Verifying Administrator…',
    ssoTag: 'Enterprise Identity SSO',
    ssoTitle: 'Sign in to Antigravity',
    ssoSubtitle:
      'Access your workspace and AI usage quota using your organization or national digital identity account.',
    ssoNotReadyNotice:
      'OIDC single sign-on is not fully configured yet. An administrator can complete setup under Identity & Access.',
    ssoButtonPrefix: 'Sign in with',
    accessPolicyLabel: 'Access policy',
    accessPolicyStrictTag: 'STRICT GROUP MAPPING',
    accessPolicyJitTag: 'AUTO-ENROLL TEAM',
    accessPolicyStrictDesc:
      'Roles and team quotas are assigned automatically from your organization group memberships.',
    accessPolicyJitDesc:
      'Verified accounts inherit mapped group roles or enroll automatically into the default team.',
    breakGlassTitle: 'Break-glass admin recovery',
    breakGlassDesc:
      'Emergency local administrator access. Retire this password from Identity & Access once SSO sign-in is verified.',
    breakGlassEmailLabel: 'Admin Email',
    breakGlassPasswordLabel: 'Recovery Password',
    breakGlassPasswordPlaceholder: 'Enter recovery password',
    breakGlassSubmitIdle: 'Sign In (Break-Glass Admin)',
    breakGlassSubmitBusy: 'Signing in…',
    tabSignIn: 'Sign In',
    tabRegister: 'Create Developer Account',
    localSignInTitle: 'Sign in to Antigravity',
    localSignInSubtitle: 'Enter your work email and password to access your workspace.',
    workEmailLabel: 'Work Email',
    passwordLabel: 'Password',
    passwordPlaceholder: 'Enter your password',
    signInIdle: 'Sign In',
    signInBusy: 'Signing in…',
    needAccessPrompt: 'Need workspace access?',
    createAccountLink: 'Create a developer account',
    adminProvisionedNote: 'Accounts are provisioned by your platform administrator.',
    registerTitle: 'Create Developer Account',
    registerSubtitle: 'Enroll into your team pool to receive your personal AI usage quota.',
    fullNameLabel: 'Full Name',
    allowedDomainsLabel: 'Allowed email domains:',
    minCharsHint: 'Minimum 10 characters',
    charsCountSuffix: '/10+ chars',
    teamLabel: 'Engineering Team',
    loadingTeams: 'Loading teams…',
    noActiveTeams: 'No active teams available',
    inviteCodeLabel: 'Organization Invite Code',
    inviteCodePlaceholder: 'Enter team invite code',
    registerSubmitIdle: 'Create Developer Account',
    registerSubmitBusy: 'Creating Account…',
    alreadyHaveAccount: 'Already have an account?',
    signInInsteadLink: 'Sign in instead',
    errEnterCredentials: 'Enter your email and password to sign in.',
    errSignInFailed: 'Unable to sign in. Please check your credentials.',
    errNameTooShort: 'Display name must be at least 2 characters.',
    errPasswordTooShort: 'Password must be at least 10 characters.',
    errTeamRequired: 'Select an active team to assign your quota.',
    errInviteRequired: 'An organization invite code is required to register.',
    errRegisterFailed: 'Registration failed. Review your details and try again.',
    footerSecurity: 'Antigravity Control Plane · Encrypted HTTP-Only Session',
    urlErrors: {
      unmapped_group: {
        title: 'Group Membership Required',
        detailWithEmail:
          'Your account ({email}) signed in via SSO, but is not yet in an authorized group mapped to an AI Gateway team.',
        detailNoEmail:
          'Your account signed in via SSO, but is not yet in an authorized group mapped to an AI Gateway team.',
        action:
          'Ask your organization administrator to add your account to an authorized group, then try signing in again.',
      },
      domain_mismatch: {
        title: 'Authorized Domain Required',
        detail: 'Your account domain is not permitted under this workspace’s sign-in policy.',
        action: 'Sign in again with an approved organization account.',
      },
      idp_error: {
        title: 'Sign-In Cancelled or Rejected',
        detail: 'Your identity provider returned an authentication error before sign-in finished.',
        action: 'Retry sign-in or ask your administrator to verify the SSO app settings.',
      },
      invalid_state: {
        title: 'Sign-In Session Expired',
        detail: 'Your login session timed out before completing verification.',
        action: 'Start a fresh sign-in below.',
      },
      token_error: {
        title: 'Single Sign-On Verification Failed',
        detail: 'The platform could not verify your identity provider sign-in response.',
        action: 'Please retry or contact your administrator to review the OIDC settings.',
      },
      email_missing: {
        title: 'Verified Email Missing',
        detail: 'Your identity provider did not provide a verified email address.',
        action: 'Ensure your account has a verified email address, then try again.',
      },
      account_inactive: {
        title: 'Account Inactive',
        detail: 'Your workspace account is currently suspended or offboarded.',
        action: 'Contact your administrator to restore access.',
      },
      provisioning_failed: {
        title: 'Automatic Enrollment Unavailable',
        detail: 'No active team could be assigned for your account right now.',
        action: 'Contact your administrator to confirm team assignments.',
      },
      default: {
        title: 'Sign-In Error',
        detail: 'Authentication could not be completed ({code}).',
        action: 'Retry signing in or contact your organization administrator.',
      },
    },
  },
  portal: {
    pageTitle: 'My Workspace',
    quotaSectionTitle: 'AI Usage Quota',
    quotaSectionSubtitle: 'Live personal and pool allowances enforced automatically on every request.',
    resetsLabel: 'Resets',
    grantEndsLabel: 'Grant ends',
    tempTopupPrefix: 'Temp top-up',
    topupExpiresPrefix: 'expires',
    requestTopupBtn: 'Request Top-Up',
    requestTeamTopupBtn: 'Request Team Top-Up',
    requestBuTopupBtn: 'Request BU Top-Up',
    requestScopeLink: 'Request top-up',
    myDailyQuota: 'My Daily Quota',
    myMonthlyQuota: 'My Monthly Quota',
    teamPool: 'Team Pool',
    buPool: 'BU Pool',
    limitingScopeNote: 'Currently constrained by',
    connectCardTitle: 'Connect Antigravity',
    connectCardSubtitle:
      'Hardware-bound sign-in with automatic config backup — no API keys are saved on your computer.',
    connectZeroKeyTag: 'NO STATIC KEYS',
    connectCitizenTag: 'CITIZEN GRANT',
    connectedSummaryPrefix: 'Connected on',
    connectedDeviceSingular: 'device',
    connectedDevicePlural: 'devices',
    addAnotherDevice: 'Add another device',
    hideSetup: 'Hide setup',
    noChannelsEnabled:
      'No self-serve connection channels are currently enabled. Contact your IT team if your device is managed centrally.',
    channelIdeExtension: 'Antigravity IDE Extension',
    channelDesktopInstaller: 'Desktop Installer (IDE + CLI)',
    channelBrowserWorkspace: 'Browser Cloud Workspace',
    channelShellScript: 'Shell Script (Dev Lab Only)',
    badgeRecommended: 'Recommended',
    badgePrimary: 'Primary',
    badgeZeroInstall: 'Zero Install',
    badgeInternalOnly: 'Internal Only',
    step1InstallExtension: 'Step 1 · Install Extension',
    vsixReadyTag: 'EXTENSION READY',
    ideMarketplaceDesc:
      'Install the official Antigravity Connect extension from Open VSX Marketplace, or download the verified offline .vsix package.',
    ideOfflineDesc:
      'Download the verified agy-connect.vsix extension and install it directly inside Antigravity IDE.',
    btnInstallOpenVsx: 'Install from Open VSX',
    btnDownloadVsix: 'Download .vsix',
    btnDownloadFullVsix: 'Download agy-connect.vsix',
    vsixStep1: 'Open Antigravity IDE → Extensions',
    vsixStep2Prefix: 'Click',
    vsixStep2Middle: '→ Install from VSIX… and choose',
    copySha256: 'Copy SHA-256',
    step2OneClickConnect: 'Step 2 · 1-Click Connect',
    singleUseCodeTag: '5-MIN SINGLE-USE',
    ideConnectDesc:
      'Generates a 5-minute single-use code and opens Antigravity IDE to enable hardware-bound sign-in automatically.',
    btnConnectIde: 'Connect Antigravity IDE (1-Click)',
    btnMintingLink: 'Preparing 1-Click Link…',
    fallbackHeading: "Didn't open automatically?",
    ideFallbackDesc:
      'Open Command Palette in Antigravity IDE or VS Code, run the exact command below, and paste the full link directly:',
    ideFallbackCommandName: 'Antigravity Connect: Connect with Enrollment Code',
    btnLaunchAntigravityAgain: 'Open in Antigravity IDE',
    btnLaunchVsCode: 'Open in VS Code',
    btnCopyDeepLink: 'Copy Full Link',
    deepLinkCopied: 'Link Copied',
    btnCopyCode: 'Copy Code',
    step1InstallHelper: 'Step 1 · Install Local Security Helper',
    signedPackageReady: 'INSTALLER READY',
    verifiedBinaryTag: 'STANDALONE BINARY',
    desktopInstallerDesc:
      'Download and double-click the native installer. It registers one-click sign-in and configures Antigravity App, VS Code, and CLI without opening a terminal.',
    desktopBinaryOnlyDesc:
      'Native .pkg / .msi packages are not published on this server yet. Download the verified binary below and run the 2-line setup command in your terminal:',
    desktopNoArtifacts:
      'No desktop packages or binaries for this operating system are available yet. Use the Antigravity IDE Extension tab instead.',
    desktopQuickStepsTitle: '2-Line Terminal Setup',
    desktopConnectStep2Title: 'Step 2 · Connect Your Device',
    desktopOneClickDesc:
      'After installing, click below to open the local security helper and bind this computer automatically.',
    desktopBinaryConnectDesc:
      'Click below to generate a 5-minute single-use login command with your pre-filled gateway and broker URLs.',
    btnConnectDesktop: 'Connect Desktop App (1-Click)',
    btnGenerateCliLogin: 'Generate 1-Line Login Command',
    desktopFallbackDesc:
      'Run this complete command in your terminal (includes broker URL, gateway URL, and your single-use code):',
    btnCopyCliCommand: 'Copy Command',
    btnLaunchDesktopAgain: 'Launch agy-connect:// again',
    jetbrainsTitle: 'JetBrains IDEs & Zed (ACP)',
    jetbrainsDesc:
      'After connecting this device above, run the command below to print your ready-to-paste JetBrains / Zed environment variables (including the local security secret header):',
    jetbrainsHint:
      'Paste the printed AGY_LLM_GATEWAY_URL, AGY_LLM_GATEWAY_API_KEY, AGY_LLM_GATEWAY_WIRE_PROTOCOL, and AGY_LLM_GATEWAY_HEADERS (with X-AGY-Local-Secret) into Settings → Tools → AI / ACP Agents → Antigravity → Environment Variables.',
    btnCopyEnvCmd: 'Copy Command',
    browserWorkspaceTitle: 'Browser Cloud Workspace',
    browserWorkspaceDesc:
      'Code directly in your browser with zero downloads, zero admin permissions, and zero changes to your computer.',
    browserWorkspaceEndpoint: 'Workspace URL:',
    btnLaunchBrowserWorkspace: 'Launch Browser Workspace',
    shellDevOnlyTag: 'INTERNAL DEVELOPER ONLY',
    shellDevOnlyNote:
      'Dev lab opt-in enabled by administrator. Prefer the IDE Extension or Desktop Installer for everyday use.',
    revertToggleTitle: 'Disconnect & Restore Original Config',
    revertToggleHint: 'Switch back to your previous personal Antigravity settings anytime',
    revertBody:
      'Your original local Antigravity config file is backed up automatically before connecting. Disconnecting stops the local security helper and restores your previous personal configuration cleanly.',
    revertIdeTitle: 'In Antigravity IDE Extension (No Terminal)',
    revertIdeDesc:
      'Click Antigravity Connect in Antigravity IDE’s bottom status bar → Disconnect & Restore Original Config.',
    revertDesktopTitle: 'Desktop Helper / CLI Clean Revert',
    revertDesktopDesc: 'Uninstall via OS Apps / Programs, or run:',
    tokenBreakdownTitle: 'My Usage Breakdown (MTD)',
    tokenBreakdownSubtitle:
      'Token usage separated into uncached input, prompt cache reads, output, and reasoning.',
    coachingTitle: 'My Spend Pace & Cost Tips',
    coachingSubtitle:
      '14-day spend trajectory, allowed models, and practical ways to stretch your quota.',
    topupsHistoryTitle: 'My Top-Up Requests',
    topupsHistorySubtitle: 'Track approval status, temporary headroom expiry, and reviewer notes.',
    topupsEmpty:
      'No top-up requests submitted yet. If you reach downgrade or hard stop, submit a request above.',
    advancedLegacyTitle: 'Advanced / Legacy Access',
    advancedLegacySubtitle:
      'Static API keys (POC only), Python local helper, and MDM configuration downloads.',
    iapEnrollBadge: 'Self-Serve Enrollment',
    iapEnrollTitlePrefix: 'Signed in as',
    iapEnrollDescWithKeys: 'Enroll your account to track your AI quota and connect Antigravity.',
    iapEnrollDescNoKeys: 'Enroll your account to activate your AI quota and connect Antigravity.',
    btnEnrollAccount: 'Enroll My Account',
    btnEnrolling: 'Enrolling…',
    noProfileTitle: 'No workspace profile provisioned yet',
    noProfileDesc:
      'Ask your organization administrator to finish onboarding or provision your account.',
    toastEnrolledTitle: 'Account enrolled',
    toastAlreadyEnrolledTitle: 'Account already registered',
    toastEnrolledConnectSuffix: 'Connect Antigravity below to get started.',
    toastEnrolledKeysSuffix: 'You can now connect Antigravity or manage workspace access.',
  },
  devices: {
    title: 'Connected Devices',
    quotaUnit: 'devices',
    empty:
      'No devices connected yet. Use the connection option above to link this computer with hardware-bound sign-in — no static API keys required.',
    keyPrefix: 'Hardware-bound key',
    lastSeenPrefix: 'Last active',
    revokedPrefix: 'Disconnected',
    btnRevoke: 'Disconnect Device',
    btnConfirmRevoke: 'Confirm Disconnect',
    btnRevoking: 'Disconnecting…',
    toastRevokedTitle: 'Disconnected',
    toastRevokedDesc: 'Access for this device was revoked immediately across the gateway.',
    toastRevokeFailed: 'Disconnect failed',
  },
  deviceApproval: {
    headerSubtitle: 'Device Sign-In Confirmation',
    badgeCitizen: 'CITIZEN SIGN-IN',
    badgeEnterprise: 'HARDWARE-BOUND SIGN-IN',
    eyebrow: 'Workstation Sign-In',
    zeroKeyTag: 'NO STATIC KEY',
    titlePending: 'Approve this device for Antigravity',
    titleApproved: 'Device approved',
    subtitlePending:
      'Verify the device details below and enter the 8-character code displayed in your terminal or app to authorize access.',
    subtitleApproved:
      'Your device has received authorization and is finishing setup automatically.',
    phishingWarningTitle: 'Security Check — Confirm You Started This Sign-In',
    phishingWarningBody:
      'Only approve if you recognize the device name, operating system, and network below, and the 8-character code matches what is shown on your own screen. Never approve a link sent by someone else.',
    signedInAs: 'Signed-In Account',
    deviceDetailsTitle: 'Pending Device Details',
    loadingDeviceDetails: 'Loading pending device details…',
    fieldDeviceName: 'Device Name',
    fieldPlatform: 'OS / Arch',
    fieldClientVersion: 'Client Version',
    fieldIpPrefix: 'Requesting IP Prefix',
    fieldRequestedAt: 'Requested Time',
    fieldExpiresAt: 'Expires At',
    ipUnavailable: 'Unavailable',
    codeLabel: '8-Character Verification Code',
    codeHint: 'Type the exact 8-character code (XXXX-XXXX) shown in your terminal or app.',
    infoFooterNote:
      'Short-lived tokens stay in memory and rotate automatically. You can disconnect this device anytime from My Workspace.',
    btnApprove: 'Approve Device',
    btnApproving: 'Approving Device…',
    btnOpenWorkspace: 'Open My Workspace',
    approvedHeading: 'Authorization confirmed',
    approvedBody:
      'You can close this tab and return to your terminal or app — Antigravity will finish connecting within a few seconds.',
    footerNote:
      'Hardware-bound device authentication · Your original local config is backed up automatically',
    errors: {
      USER_CODE_REQUIRED: 'Enter the 8-character verification code shown on your device.',
      USER_CODE_MISMATCH:
        'The verification code does not match this device request. Double-check the 8-character code on your screen.',
      COHORT_EXPIRED:
        'Your program grant has expired. Contact your program administrator to renew access.',
      ENROLLMENT_EXPIRED:
        'This sign-in request has expired (10-minute limit). Start sign-in again from your device.',
      ENROLLMENT_ALREADY_PROCESSED:
        'This device request has already been approved or completed.',
      ENROLLMENT_NOT_FOUND:
        'No pending device request was found. Check the code or restart sign-in on your device.',
      BROKER_DISABLED:
        'Hardware-bound device sign-in is currently disabled by organization policy.',
      USER_INACTIVE: 'Your account is currently inactive and cannot authorize new devices.',
      UNAUTHENTICATED:
        'Your browser session could not be verified. Sign in again to authorize this device.',
      generic: 'Unable to approve device enrollment.',
    },
  },
};

export type PortalCopy = typeof EN_COPY;

const TH_COPY: PortalCopy = {
  common: {
    copy: 'คัดลอก',
    copied: 'คัดลอกแล้ว',
    cancel: 'ยกเลิก',
    refresh: 'รีเฟรช',
    close: 'ปิด',
    uncapped: 'ไม่จำกัดวงเงิน',
    active: 'ใช้งานอยู่',
    revoked: 'ยกเลิกแล้ว',
    expires: 'หมดอายุ',
    languageLabel: 'เลือกภาษา',
  },
  authGate: {
    brandSubtitle: 'ระบบบริหารจัดการสิทธิ์และโควต้า AI',
    badgeInitialSetup: 'กำลังตั้งค่าระบบ',
    badgeEnterpriseSso: 'เข้าสู่ระบบผ่าน SSO',
    day0Title: 'กำลังตั้งค่าระบบพื้นที่ทำงาน',
    day0Subtitle:
      'ผู้ดูแลระบบของหน่วยงานกำลังดำเนินการตั้งค่าระบบเบื้องต้น การเข้าสู่ระบบสำหรับผู้ใช้งานทั่วไปจะเปิดให้บริการโดยอัตโนมัติเมื่อการตั้งค่าเสร็จสมบูรณ์',
    day0Notice:
      'หากคุณเป็นนักพัฒนาหรือประชาชนผู้เข้าร่วมโครงการ กรุณากลับมาตรวจสอบอีกครั้งในภายหลัง หรือติดต่อผู้ประสานงานโครงการ',
    day0AdminDisclosure: 'เข้าสู่ระบบสำหรับผู้ดูแลระบบ',
    day0AdminHint:
      'เข้าสู่ระบบด้วยอีเมลผู้ดูแลระบบเริ่มต้นและรหัสผ่านชั่วคราวที่จัดเตรียมไว้สำหรับการติดตั้งระบบนี้',
    day0AdminEmailLabel: 'อีเมลผู้ดูแลระบบ',
    day0AdminPasswordLabel: 'รหัสผ่านตั้งค่าเริ่มต้น (ใช้ครั้งเดียว)',
    day0AdminPasswordPlaceholder: 'กรอกรหัสผ่านตั้งค่าระบบ',
    day0SubmitIdle: 'เข้าสู่ระบบและเริ่มตั้งค่า',
    day0SubmitBusy: 'กำลังตรวจสอบสิทธิ์ผู้ดูแลระบบ…',
    ssoTag: 'ยืนยันตัวตนผ่านระบบกลาง (SSO)',
    ssoTitle: 'เข้าสู่ระบบ Antigravity',
    ssoSubtitle:
      'เข้าถึงพื้นที่ทำงาน ตรวจสอบโควต้าการใช้งาน AI และเชื่อมต่ออุปกรณ์ด้วยบัญชีหน่วยงานหรือดิจิทัลไอดีของคุณ',
    ssoNotReadyNotice:
      'การตั้งค่า SSO ยังไม่สมบูรณ์ ผู้ดูแลระบบสามารถเข้าไปกำหนดค่าให้ครบถ้วนได้ที่เมนู Identity & Access',
    ssoButtonPrefix: 'เข้าสู่ระบบด้วย',
    accessPolicyLabel: 'นโยบายการเข้าถึง',
    accessPolicyStrictTag: 'ตรวจสอบสิทธิ์ตามกลุ่ม',
    accessPolicyJitTag: 'ลงทะเบียนเข้ากลุ่มอัตโนมัติ',
    accessPolicyStrictDesc:
      'สิทธิ์การใช้งานและวงเงินโควต้าจะถูกกำหนดโดยอัตโนมัติตามกลุ่มสมาชิกในระบบยืนยันตัวตนของหน่วยงาน',
    accessPolicyJitDesc:
      'บัญชีที่ยืนยันตัวตนแล้วจะได้รับสิทธิ์ตามกลุ่ม หรือถูกจัดเข้าทีมเริ่มต้นโดยอัตโนมัติ',
    breakGlassTitle: 'เข้าสู่ระบบฉุกเฉินสำหรับผู้ดูแลระบบ',
    breakGlassDesc:
      'ช่องทางสำรองสำหรับผู้ดูแลระบบ แนะนำให้ปิดรหัสผ่านนี้ในเมนู Identity & Access เมื่อทดสอบการเข้าสู่ระบบผ่าน SSO เรียบร้อยแล้ว',
    breakGlassEmailLabel: 'อีเมลผู้ดูแลระบบ',
    breakGlassPasswordLabel: 'รหัสผ่านฉุกเฉิน',
    breakGlassPasswordPlaceholder: 'กรอกรหัสผ่านฉุกเฉิน',
    breakGlassSubmitIdle: 'เข้าสู่ระบบฉุกเฉิน',
    breakGlassSubmitBusy: 'กำลังเข้าสู่ระบบ…',
    tabSignIn: 'เข้าสู่ระบบ',
    tabRegister: 'สร้างบัญชีผู้ใช้งาน',
    localSignInTitle: 'เข้าสู่ระบบ Antigravity',
    localSignInSubtitle: 'กรอกอีเมลและรหัสผ่านของคุณเพื่อเข้าสู่พื้นที่ทำงาน',
    workEmailLabel: 'อีเมลผู้ใช้งาน',
    passwordLabel: 'รหัสผ่าน',
    passwordPlaceholder: 'กรอกรหัสผ่านของคุณ',
    signInIdle: 'เข้าสู่ระบบ',
    signInBusy: 'กำลังเข้าสู่ระบบ…',
    needAccessPrompt: 'ยังไม่มีบัญชีผู้ใช้งาน?',
    createAccountLink: 'สร้างบัญชีผู้ใช้งานใหม่',
    adminProvisionedNote: 'บัญชีผู้ใช้งานจัดสรรโดยผู้ดูแลระบบของหน่วยงาน',
    registerTitle: 'สร้างบัญชีผู้ใช้งาน',
    registerSubtitle: 'ลงทะเบียนเข้าทีมเพื่อรับโควต้าการใช้งาน AI ส่วนบุคคล',
    fullNameLabel: 'ชื่อ-นามสกุล',
    allowedDomainsLabel: 'โดเมนอีเมลที่อนุญาต:',
    minCharsHint: 'ความยาวอย่างน้อย 10 ตัวอักษร',
    charsCountSuffix: '/10+ ตัวอักษร',
    teamLabel: 'ทีม / โครงการ',
    loadingTeams: 'กำลังโหลดรายชื่อทีม…',
    noActiveTeams: 'ยังไม่มีทีมที่เปิดใช้งาน',
    inviteCodeLabel: 'รหัสเชิญของหน่วยงาน',
    inviteCodePlaceholder: 'กรอกรหัสเชิญเข้าร่วมโครงการ',
    registerSubmitIdle: 'สร้างบัญชีผู้ใช้งาน',
    registerSubmitBusy: 'กำลังสร้างบัญชี…',
    alreadyHaveAccount: 'มีบัญชีผู้ใช้งานอยู่แล้ว?',
    signInInsteadLink: 'กลับไปหน้าเข้าสู่ระบบ',
    errEnterCredentials: 'กรุณากรอกอีเมลและรหัสผ่านเพื่อเข้าสู่ระบบ',
    errSignInFailed: 'ไม่สามารถเข้าสู่ระบบได้ กรุณาตรวจสอบอีเมลและรหัสผ่านอีกครั้ง',
    errNameTooShort: 'ชื่อ-นามสกุลต้องมีความยาวอย่างน้อย 2 ตัวอักษร',
    errPasswordTooShort: 'รหัสผ่านต้องมีความยาวอย่างน้อย 10 ตัวอักษร',
    errTeamRequired: 'กรุณาเลือกทีมหรือโครงการเพื่อจัดสรรโควต้า',
    errInviteRequired: 'กรุณากรอกรหัสเชิญของหน่วยงานก่อนลงทะเบียน',
    errRegisterFailed: 'ลงทะเบียนไม่สำเร็จ กรุณาตรวจสอบข้อมูลแล้วลองอีกครั้ง',
    footerSecurity: 'Antigravity Control Plane · เซสชันปลอดภัยแบบเข้ารหัส',
    urlErrors: {
      unmapped_group: {
        title: 'จำเป็นต้องอยู่ในกลุ่มที่ได้รับอนุญาต',
        detailWithEmail:
          'บัญชีของคุณ ({email}) ยืนยันตัวตนผ่าน SSO สำเร็จแล้ว แต่ยังไม่ได้อยู่ในกลุ่มที่ได้รับสิทธิ์ใช้งานระบบ AI',
        detailNoEmail:
          'บัญชีของคุณยืนยันตัวตนผ่าน SSO สำเร็จแล้ว แต่ยังไม่ได้อยู่ในกลุ่มที่ได้รับสิทธิ์ใช้งานระบบ AI',
        action:
          'กรุณาติดต่อผู้ดูแลระบบเพื่อเพิ่มบัญชีของคุณเข้าสู่กลุ่มที่ได้รับอนุญาต แล้วลองเข้าสู่ระบบอีกครั้ง',
      },
      domain_mismatch: {
        title: 'ต้องใช้บัญชีโดเมนที่ได้รับอนุญาต',
        detail: 'โดเมนอีเมลของคุณไม่ตรงกับนโยบายการเข้าถึงของพื้นที่ทำงานนี้',
        action: 'กรุณาเข้าสู่ระบบใหม่อีกครั้งด้วยบัญชีทางการของหน่วยงาน',
      },
      idp_error: {
        title: 'การยืนยันตัวตนถูกยกเลิกหรือถูกปฏิเสธ',
        detail: 'ระบบยืนยันตัวตนส่งข้อผิดพลาดกลับมาก่อนการเข้าสู่ระบบจะเสร็จสมบูรณ์',
        action: 'ลองเข้าสู่ระบบอีกครั้ง หรือติดต่อผู้ดูแลระบบเพื่อตรวจสอบการตั้งค่า SSO',
      },
      invalid_state: {
        title: 'เซสชันการเข้าสู่ระบบหมดอายุ',
        detail: 'ระยะเวลาการยืนยันตัวตนสิ้นสุดลงก่อนทำรายการเสร็จสมบูรณ์',
        action: 'กรุณากดเข้าสู่ระบบใหม่อีกครั้งด้านล่าง',
      },
      token_error: {
        title: 'ไม่สามารถตรวจสอบข้อมูลการเข้าสู่ระบบได้',
        detail: 'ระบบไม่สามารถยืนยันโทเค็นจากผู้ให้บริการยืนยันตัวตนได้',
        action: 'กรุณาลองใหม่อีกครั้ง หรือแจ้งผู้ดูแลระบบตรวจสอบการตั้งค่า OIDC',
      },
      email_missing: {
        title: 'ไม่พบอีเมลที่ผ่านการยืนยัน',
        detail: 'ผู้ให้บริการยืนยันตัวตนไม่ได้ส่งข้อมูลอีเมลที่ยืนยันแล้วกลับมา',
        action: 'ตรวจสอบว่าบัญชีของคุณมีอีเมลที่ยืนยันแล้ว จากนั้นลองใหม่อีกครั้ง',
      },
      account_inactive: {
        title: 'บัญชีถูกระงับหรือสิ้นสุดสิทธิ์การใช้งาน',
        detail: 'บัญชีผู้ใช้งานของคุณไม่ได้อยู่ในสถานะเปิดใช้งาน',
        action: 'กรุณาติดต่อผู้ดูแลระบบเพื่อขอเปิดใช้งานสิทธิ์อีกครั้ง',
      },
      provisioning_failed: {
        title: 'ไม่สามารถจัดสรรทีมโดยอัตโนมัติได้',
        detail: 'ไม่พบทีมหรือโครงการที่เปิดใช้งานสำหรับจัดสรรสิทธิ์ในขณะนี้',
        action: 'กรุณาติดต่อผู้ดูแลระบบเพื่อตรวจสอบการตั้งค่าทีม',
      },
      default: {
        title: 'เกิดข้อผิดพลาดในการเข้าสู่ระบบ',
        detail: 'ไม่สามารถยืนยันตัวตนได้ในขณะนี้ ({code})',
        action: 'กรุณาลองเข้าสู่ระบบอีกครั้ง หรือติดต่อผู้ดูแลระบบ',
      },
    },
  },
  portal: {
    pageTitle: 'พื้นที่ทำงานของฉัน',
    quotaSectionTitle: 'โควต้าการใช้งาน AI',
    quotaSectionSubtitle: 'วงเงินส่วนบุคคลและโควต้าโครงการที่อัปเดตแบบเรียลไทม์ทุกคำขอ',
    resetsLabel: 'รีเซ็ตวันที่',
    grantEndsLabel: 'สิทธิ์โครงการสิ้นสุด',
    tempTopupPrefix: 'วงเงินเสริม',
    topupExpiresPrefix: 'หมดอายุ',
    requestTopupBtn: 'ขอเพิ่มโควต้า',
    requestTeamTopupBtn: 'ขอเพิ่มโควต้าทีม',
    requestBuTopupBtn: 'ขอเพิ่มโควต้าหน่วยงาน',
    requestScopeLink: 'ขอเพิ่มโควต้า',
    myDailyQuota: 'โควต้ารายวันของฉัน',
    myMonthlyQuota: 'โควต้ารายเดือนของฉัน',
    teamPool: 'โควต้าทีม / โครงการ',
    buPool: 'โควต้าหน่วยงาน',
    limitingScopeNote: 'ขณะนี้จำกัดโดยวงเงินของ',
    connectCardTitle: 'เชื่อมต่อ Antigravity',
    connectCardSubtitle:
      'ยืนยันตัวตนแบบผูกกับอุปกรณ์พร้อมสำรองการตั้งค่าเดิมอัตโนมัติ ไม่มีการบันทึกคีย์ถาวรลงเครื่อง',
    connectZeroKeyTag: 'ไม่เก็บคีย์ถาวร',
    connectCitizenTag: 'สิทธิ์ประชาชน',
    connectedSummaryPrefix: 'เชื่อมต่อแล้ว',
    connectedDeviceSingular: 'อุปกรณ์',
    connectedDevicePlural: 'อุปกรณ์',
    addAnotherDevice: 'เพิ่มอุปกรณ์อื่น',
    hideSetup: 'ซ่อนขั้นตอนการเชื่อมต่อ',
    noChannelsEnabled:
      'ขณะนี้ผู้ดูแลระบบยังไม่ได้เปิดช่องทางการเชื่อมต่อด้วยตนเอง กรุณาติดต่อฝ่ายไอทีหากอุปกรณ์ของคุณจัดการจากส่วนกลาง',
    channelIdeExtension: 'ส่วนขยาย Antigravity IDE',
    channelDesktopInstaller: 'ตัวติดตั้งบนเดสก์ท็อป (IDE + CLI)',
    channelBrowserWorkspace: 'พื้นที่ทำงานผ่านเบราว์เซอร์',
    channelShellScript: 'สคริปต์เทอร์มินัล (เฉพาะนักพัฒนา)',
    badgeRecommended: 'แนะนำ',
    badgePrimary: 'ช่องทางหลัก',
    badgeZeroInstall: 'ไม่ต้องติดตั้ง',
    badgeInternalOnly: 'ภายในเท่านั้น',
    step1InstallExtension: 'ขั้นตอนที่ 1 · ติดตั้งส่วนขยาย',
    vsixReadyTag: 'ไฟล์ส่วนขยายพร้อมใช้',
    ideMarketplaceDesc:
      'ติดตั้งส่วนขยาย Antigravity Connect จาก Open VSX Marketplace หรือดาวน์โหลดไฟล์ .vsix ที่ตรวจสอบความถูกต้องแล้ว',
    ideOfflineDesc:
      'ดาวน์โหลดไฟล์ส่วนขยาย agy-connect.vsix แล้วติดตั้งโดยตรงภายในโปรแกรม Antigravity IDE',
    btnInstallOpenVsx: 'ติดตั้งจาก Open VSX',
    btnDownloadVsix: 'ดาวน์โหลด .vsix',
    btnDownloadFullVsix: 'ดาวน์โหลด agy-connect.vsix',
    vsixStep1: 'เปิด Antigravity IDE → ส่วนขยาย (Extensions)',
    vsixStep2Prefix: 'คลิกปุ่ม',
    vsixStep2Middle: '→ Install from VSIX… แล้วเลือกไฟล์',
    copySha256: 'คัดลอก SHA-256',
    step2OneClickConnect: 'ขั้นตอนที่ 2 · เชื่อมต่อในคลิกเดียว',
    singleUseCodeTag: 'ใช้ได้ครั้งเดียว (5 นาที)',
    ideConnectDesc:
      'สร้างรหัสเชื่อมต่อใช้ครั้งเดียวและเปิด Antigravity IDE เพื่อตั้งค่าการยืนยันตัวตนผูกกับอุปกรณ์โดยอัตโนมัติ',
    btnConnectIde: 'เชื่อมต่อ Antigravity IDE (คลิกเดียว)',
    btnMintingLink: 'กำลังสร้างลิงก์เชื่อมต่อ…',
    fallbackHeading: 'โปรแกรมไม่เปิดขึ้นโดยอัตโนมัติ?',
    ideFallbackDesc:
      'เปิด Command Palette ใน Antigravity IDE หรือ VS Code เรียกคำสั่งด้านล่างนี้ แล้ววางลิงก์เต็มได้ทันที:',
    ideFallbackCommandName: 'Antigravity Connect: Connect with Enrollment Code',
    btnLaunchAntigravityAgain: 'เปิดใน Antigravity IDE',
    btnLaunchVsCode: 'เปิดใน VS Code',
    btnCopyDeepLink: 'คัดลอกลิงก์เต็ม',
    deepLinkCopied: 'คัดลอกลิงก์แล้ว',
    btnCopyCode: 'คัดลอกรหัส',
    step1InstallHelper: 'ขั้นตอนที่ 1 · ติดตั้งตัวช่วยความปลอดภัยบนเครื่อง',
    signedPackageReady: 'ตัวติดตั้งพร้อมใช้',
    verifiedBinaryTag: 'ไฟล์ไบนารีที่ตรวจสอบแล้ว',
    desktopInstallerDesc:
      'ดาวน์โหลดและดับเบิลคลิกตัวติดตั้ง ระบบจะลงทะเบียนลิงก์คลิกเดียวและตั้งค่า Antigravity App, VS Code และ CLI ให้อัตโนมัติโดยไม่ต้องใช้เทอร์มินัล',
    desktopBinaryOnlyDesc:
      'เซิร์ฟเวอร์นี้ยังไม่มีแพ็กเกจตัวติดตั้ง .pkg / .msi ดาวน์โหลดไฟล์ไบนารีด้านล่างแล้วรันคำสั่ง 2 บรรทัดในเทอร์มินัล:',
    desktopNoArtifacts:
      'ยังไม่มีไฟล์ติดตั้งสำหรับระบบปฏิบัติการนี้ แนะนำให้ใช้งานผ่านแท็บส่วนขยาย Antigravity IDE แทน',
    desktopQuickStepsTitle: 'ตั้งค่าผ่านเทอร์มินัล (2 บรรทัด)',
    desktopConnectStep2Title: 'ขั้นตอนที่ 2 · เชื่อมต่ออุปกรณ์นี้',
    desktopOneClickDesc:
      'หลังติดตั้งเรียบร้อย คลิกปุ่มด้านล่างเพื่อเปิดโปรแกรมตัวช่วยและผูกอุปกรณ์นี้กับบัญชีของคุณโดยอัตโนมัติ',
    desktopBinaryConnectDesc:
      'คลิกด้านล่างเพื่อสร้างคำสั่งเข้าสู่ระบบแบบบรรทัดเดียว (ใช้ได้ 5 นาที) พร้อมลิงก์ระบบที่เติมไว้ให้ครบถ้วน',
    btnConnectDesktop: 'เชื่อมต่อแอปเดสก์ท็อป (คลิกเดียว)',
    btnGenerateCliLogin: 'สร้างคำสั่งเชื่อมต่อ (1 บรรทัด)',
    desktopFallbackDesc:
      'รันคำสั่งด้านล่างในเทอร์มินัล (ระบุ URL ของระบบและรหัสใช้ครั้งเดียวไว้ครบถ้วนแล้ว):',
    btnCopyCliCommand: 'คัดลอกคำสั่ง',
    btnLaunchDesktopAgain: 'เปิดลิงก์ agy-connect:// อีกครั้ง',
    jetbrainsTitle: 'JetBrains IDEs และ Zed (ACP)',
    jetbrainsDesc:
      'หลังจากเชื่อมต่ออุปกรณ์นี้แล้ว ให้รันคำสั่งด้านล่างเพื่อแสดงตัวแปรสภาพแวดล้อมสำหรับ JetBrains / Zed (รวมเฮดเดอร์ความปลอดภัยของเครื่อง):',
    jetbrainsHint:
      'นำค่า AGY_LLM_GATEWAY_URL, AGY_LLM_GATEWAY_API_KEY, AGY_LLM_GATEWAY_WIRE_PROTOCOL และ AGY_LLM_GATEWAY_HEADERS (ที่มี X-AGY-Local-Secret) ไปวางใน Settings → Tools → AI / ACP Agents → Antigravity → Environment Variables',
    btnCopyEnvCmd: 'คัดลอกคำสั่ง',
    browserWorkspaceTitle: 'พื้นที่ทำงานบนเบราว์เซอร์',
    browserWorkspaceDesc:
      'เขียนโค้ดผ่านเบราว์เซอร์ได้ทันทีโดยไม่ต้องดาวน์โหลด ไม่ต้องใช้สิทธิ์ผู้ดูแลเครื่อง และไม่แก้ไขไฟล์ตั้งค่าบนเครื่องของคุณ',
    browserWorkspaceEndpoint: 'ลิงก์พื้นที่ทำงาน:',
    btnLaunchBrowserWorkspace: 'เปิดพื้นที่ทำงานบนเบราว์เซอร์',
    shellDevOnlyTag: 'เฉพาะนักพัฒนาภายใน',
    shellDevOnlyNote:
      'เปิดใช้งานสำหรับห้องทดลองนักพัฒนา สำหรับผู้ใช้งานทั่วไปแนะนำให้ใช้ส่วนขยาย IDE หรือตัวติดตั้งเดสก์ท็อป',
    revertToggleTitle: 'ยกเลิกการเชื่อมต่อและคืนค่าเดิม',
    revertToggleHint: 'สลับกลับไปใช้การตั้งค่า Antigravity ส่วนตัวเดิมของคุณได้ทุกเมื่อ',
    revertBody:
      'ระบบได้สำรองไฟล์ตั้งค่าเดิมของคุณไว้โดยอัตโนมัติก่อนการเชื่อมต่อ การยกเลิกจะหยุดตัวช่วยความปลอดภัยบนเครื่องและคืนค่าการตั้งค่าเดิมให้สะอาดครบถ้วน',
    revertIdeTitle: 'ในส่วนขยาย Antigravity IDE (ไม่ต้องใช้เทอร์มินัล)',
    revertIdeDesc:
      'คลิก Antigravity Connect ที่แถบสถานะด้านล่างของ Antigravity IDE → Disconnect & Restore Original Config',
    revertDesktopTitle: 'ยกเลิกผ่านแอปเดสก์ท็อปหรือคำสั่ง CLI',
    revertDesktopDesc: 'ถอนการติดตั้งผ่านเมนู Apps / Programs ของระบบ หรือรันคำสั่ง:',
    tokenBreakdownTitle: 'รายละเอียดการใช้โทเค็น (เดือนนี้)',
    tokenBreakdownSubtitle:
      'แยกปริมาณการใช้งานเป็นอินพุตใหม่ แคชอินพุต เอาต์พุต และการคิดวิเคราะห์',
    coachingTitle: 'แนวโน้มการใช้งานและคำแนะนำประหยัดโควต้า',
    coachingSubtitle:
      'สถิติการใช้งาน 14 วันล่าสุด โมเดลที่ได้รับอนุญาต และแนวทางใช้โควต้าให้คุ้มค่า',
    topupsHistoryTitle: 'ประวัติคำขอเพิ่มโควต้าของฉัน',
    topupsHistorySubtitle: 'ติดตามสถานะการอนุมัติ วันหมดอายุวงเงินเสริม และหมายเหตุจากผู้อนุมัติ',
    topupsEmpty:
      'ยังไม่มีคำขอเพิ่มโควต้า หากใช้งานใกล้เต็มวงเงินสามารถกดปุ่มขอเพิ่มโควต้าด้านบนได้ทันที',
    advancedLegacyTitle: 'ขั้นสูง / การเชื่อมต่อแบบเดิม',
    advancedLegacySubtitle:
      'คีย์ API ชั่วคราว (เฉพาะทดสอบ), สคริปต์ Python ช่วยยืนยันตัวตน และไฟล์ตั้งค่า MDM',
    iapEnrollBadge: 'ลงทะเบียนด้วยตนเอง',
    iapEnrollTitlePrefix: 'เข้าสู่ระบบในนาม',
    iapEnrollDescWithKeys: 'ลงทะเบียนบัญชีเพื่อเปิดใช้งานโควต้าการใช้งาน AI และเชื่อมต่อ Antigravity',
    iapEnrollDescNoKeys: 'ลงทะเบียนบัญชีเพื่อเปิดใช้งานโควต้าการใช้งาน AI และเชื่อมต่อ Antigravity',
    btnEnrollAccount: 'ลงทะเบียนบัญชีของฉัน',
    btnEnrolling: 'กำลังลงทะเบียน…',
    noProfileTitle: 'ยังไม่ได้จัดสรรโปรไฟล์ผู้ใช้งาน',
    noProfileDesc: 'กรุณาติดต่อผู้ดูแลระบบของหน่วยงานเพื่อเปิดสิทธิ์การใช้งานบัญชีของคุณ',
    toastEnrolledTitle: 'ลงทะเบียนบัญชีสำเร็จ',
    toastAlreadyEnrolledTitle: 'บัญชีลงทะเบียนไว้แล้ว',
    toastEnrolledConnectSuffix: 'สามารถเชื่อมต่อ Antigravity ด้านล่างได้ทันที',
    toastEnrolledKeysSuffix: 'สามารถเชื่อมต่อ Antigravity หรือจัดการการใช้งานได้ทันที',
  },
  devices: {
    title: 'อุปกรณ์ที่เชื่อมต่อ',
    quotaUnit: 'อุปกรณ์',
    empty:
      'ยังไม่มีอุปกรณ์ที่เชื่อมต่อ เลือกวิธีเชื่อมต่อด้านบนเพื่อผูกเครื่องนี้กับบัญชีของคุณอย่างปลอดภัยโดยไม่ต้องเก็บคีย์ถาวร',
    keyPrefix: 'คีย์ผูกกับอุปกรณ์',
    lastSeenPrefix: 'ใช้งานล่าสุด',
    revokedPrefix: 'ยกเลิกเมื่อ',
    btnRevoke: 'ยกเลิกการเชื่อมต่อ',
    btnConfirmRevoke: 'ยืนยันการยกเลิก',
    btnRevoking: 'กำลังยกเลิก…',
    toastRevokedTitle: 'ยกเลิกการเชื่อมต่อแล้ว',
    toastRevokedDesc: 'เพิกถอนสิทธิ์การเข้าถึงของอุปกรณ์นี้ทันทีบนระบบเกตเวย์',
    toastRevokeFailed: 'ไม่สามารถยกเลิกอุปกรณ์ได้',
  },
  deviceApproval: {
    headerSubtitle: 'ยืนยันการเชื่อมต่ออุปกรณ์',
    badgeCitizen: 'ยืนยันอุปกรณ์ประชาชน',
    badgeEnterprise: 'ยืนยันตัวตนผูกกับอุปกรณ์',
    eyebrow: 'การเชื่อมต่ออุปกรณ์',
    zeroKeyTag: 'ไม่เก็บคีย์ถาวร',
    titlePending: 'ยืนยันการเชื่อมต่ออุปกรณ์นี้กับ Antigravity',
    titleApproved: 'อนุมัติอุปกรณ์เรียบร้อยแล้ว',
    subtitlePending:
      'ตรวจสอบข้อมูลอุปกรณ์ด้านล่างและกรอกรหัสยืนยัน 8 หลักที่แสดงในเทอร์มินัลหรือแอปของคุณเพื่ออนุญาตการเชื่อมต่อ',
    subtitleApproved: 'อุปกรณ์ของคุณได้รับอนุญาตแล้ว และกำลังตั้งค่าการเชื่อมต่อโดยอัตโนมัติ',
    phishingWarningTitle: 'คำเตือนความปลอดภัย — ตรวจสอบก่อนกดอนุมัติ',
    phishingWarningBody:
      'อนุมัติเฉพาะเมื่อชื่ออุปกรณ์ ระบบปฏิบัติการ และเครือข่ายด้านล่างตรงกับเครื่องของคุณ และรหัส 8 หลักตรงกับที่แสดงบนหน้าจอของคุณเท่านั้น ห้ามอนุมัติลิงก์ที่ผู้อื่นส่งมาให้',
    signedInAs: 'บัญชีที่เข้าสู่ระบบ',
    deviceDetailsTitle: 'รายละเอียดอุปกรณ์ที่ร้องขอ',
    loadingDeviceDetails: 'กำลังโหลดข้อมูลอุปกรณ์ที่ร้องขอ…',
    fieldDeviceName: 'ชื่ออุปกรณ์',
    fieldPlatform: 'ระบบปฏิบัติการ / สถาปัตยกรรม',
    fieldClientVersion: 'เวอร์ชันแอป',
    fieldIpPrefix: 'เครือข่ายที่ร้องขอ (IP)',
    fieldRequestedAt: 'เวลาที่ร้องขอ',
    fieldExpiresAt: 'หมดอายุเวลา',
    ipUnavailable: 'ไม่ระบุ',
    codeLabel: 'รหัสยืนยัน 8 หลัก',
    codeHint: 'กรอกรหัส 8 หลัก (XXXX-XXXX) ให้ตรงกับที่แสดงบนเทอร์มินัลหรือแอปของคุณ',
    infoFooterNote:
      'โทเค็นอายุสั้นจะเก็บไว้ในหน่วยความจำและหมุนเวียนอัตโนมัติ คุณสามารถยกเลิกการเชื่อมต่ออุปกรณ์นี้ได้ทุกเมื่อในพื้นที่ทำงานของฉัน',
    btnApprove: 'อนุมัติอุปกรณ์นี้',
    btnApproving: 'กำลังอนุมัติอุปกรณ์…',
    btnOpenWorkspace: 'เปิดพื้นที่ทำงานของฉัน',
    approvedHeading: 'ยืนยันสิทธิ์การเชื่อมต่อแล้ว',
    approvedBody:
      'คุณสามารถปิดแท็บนี้และกลับไปยังเทอร์มินัลหรือแอปได้ — Antigravity จะเชื่อมต่อเสร็จสมบูรณ์ภายในไม่กี่วินาที',
    footerNote:
      'การยืนยันตัวตนแบบผูกกับอุปกรณ์ · ระบบสำรองการตั้งค่าเดิมบนเครื่องให้อัตโนมัติ',
    errors: {
      USER_CODE_REQUIRED: 'กรุณากรอกรหัสยืนยัน 8 หลักที่แสดงบนอุปกรณ์ของคุณ',
      USER_CODE_MISMATCH:
        'รหัสยืนยันไม่ตรงกับคำขอของอุปกรณ์นี้ กรุณาตรวจสอบรหัส 8 หลักบนหน้าจอของคุณอีกครั้ง',
      COHORT_EXPIRED:
        'สิทธิ์โควต้าโครงการของคุณหมดอายุแล้ว กรุณาติดต่อผู้ดูแลโครงการเพื่อต่ออายุสิทธิ์',
      ENROLLMENT_EXPIRED:
        'คำขอเชื่อมต่อนี้หมดอายุแล้ว (จำกัดเวลา 10 นาที) กรุณาเริ่มเชื่อมต่อใหม่จากอุปกรณ์ของคุณ',
      ENROLLMENT_ALREADY_PROCESSED: 'คำขอเชื่อมต่ออุปกรณ์นี้ได้รับการอนุมัติหรือดำเนินการไปแล้ว',
      ENROLLMENT_NOT_FOUND:
        'ไม่พบคำขอเชื่อมต่ออุปกรณ์ที่รอดำเนินการ กรุณาตรวจสอบรหัสหรือเริ่มเชื่อมต่อใหม่',
      BROKER_DISABLED: 'ระบบเชื่อมต่ออุปกรณ์ถูกปิดใช้งานตามนโยบายของหน่วยงาน',
      USER_INACTIVE: 'บัญชีของคุณไม่ได้อยู่ในสถานะเปิดใช้งาน จึงไม่สามารถอนุมัติอุปกรณ์ใหม่ได้',
      UNAUTHENTICATED:
        'ไม่สามารถยืนยันเซสชันเบราว์เซอร์ได้ กรุณาเข้าสู่ระบบใหม่อีกครั้งก่อนอนุมัติอุปกรณ์',
      generic: 'ไม่สามารถอนุมัติการเชื่อมต่ออุปกรณ์ได้',
    },
  },
};

export const PORTAL_COPY: Record<PortalLocale, PortalCopy> = {
  en: EN_COPY,
  th: TH_COPY,
};

export function usePortalLocale(): {
  locale: PortalLocale;
  setLocale: (next: PortalLocale) => void;
  copy: PortalCopy;
} {
  const [locale, setLocaleState] = useState<PortalLocale>(() => readStoredLocale());

  const setLocale = useCallback((next: PortalLocale) => {
    setLocaleState(next);
    writeStoredLocale(next);
  }, []);

  useEffect(() => {
    const onCustomEvent = (evt: Event) => {
      const detail = (evt as CustomEvent<PortalLocale>).detail;
      if (detail === 'en' || detail === 'th') {
        setLocaleState(detail);
      }
    };
    const onStorage = (evt: StorageEvent) => {
      if (evt.key === LOCALE_STORAGE_KEY && (evt.newValue === 'en' || evt.newValue === 'th')) {
        setLocaleState(evt.newValue);
      }
    };
    window.addEventListener(LOCALE_CHANGE_EVENT, onCustomEvent);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(LOCALE_CHANGE_EVENT, onCustomEvent);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return {
    locale,
    setLocale,
    copy: PORTAL_COPY[locale],
  };
}

/**
 * The day on which monthly budgets start again: the next billing start day in `timeZone`, which is
 * the 1st unless an admin chose another day. Reads `Jan 1` in English or `1 ม.ค.` in Thai.
 */
export function formatNextMonthlyResetDate(
  timeZone: string | null | undefined,
  locale: PortalLocale,
  billingCycleStartDay = 1,
): { dateLabel: string; timeZone: string } {
  const safeTz = (timeZone && timeZone.trim()) || 'UTC';
  try {
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: safeTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const y = Number(parts.find((p) => p.type === 'year')?.value ?? now.getUTCFullYear());
    const m = Number(parts.find((p) => p.type === 'month')?.value ?? now.getUTCMonth() + 1);
    const d = Number(parts.find((p) => p.type === 'day')?.value ?? now.getUTCDate());
    const isBeforeStartDay = d < billingCycleStartDay;
    const nextMonthUtc = new Date(
      Date.UTC(y, isBeforeStartDay ? m - 1 : m, billingCycleStartDay, 12, 0, 0),
    );
    const dateLabel = new Intl.DateTimeFormat(locale === 'th' ? 'th-TH' : 'en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(nextMonthUtc);
    return { dateLabel, timeZone: safeTz };
  } catch {
    const now = new Date();
    const nextMonthUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 12, 0, 0));
    const dateLabel = new Intl.DateTimeFormat(locale === 'th' ? 'th-TH' : 'en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(nextMonthUtc);
    return { dateLabel, timeZone: 'UTC' };
  }
}

export interface PortalLocaleToggleProps {
  locale: PortalLocale;
  onChange: (next: PortalLocale) => void;
  className?: string;
}

/**
 * Compact `EN | ไทย` segmented toggle built without JSX so this module stays pure `.ts`.
 */
export function PortalLocaleToggle({
  locale,
  onChange,
  className = '',
}: PortalLocaleToggleProps) {
  const label = PORTAL_COPY[locale].common.languageLabel;
  const activeCls =
    'rounded px-2 py-0.5 text-[11px] font-semibold bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)] transition-colors';
  const idleCls =
    'rounded px-2 py-0.5 text-[11px] font-medium text-mid hover:text-ink transition-colors';

  return createElement(
    'div',
    {
      role: 'group',
      'aria-label': label,
      'data-testid': 'portal-locale-toggle',
      className: `inline-flex items-center rounded-md border border-line bg-well p-0.5 ${className}`.trim(),
    },
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'locale-btn-en',
        'aria-pressed': locale === 'en',
        onClick: () => onChange('en'),
        className: locale === 'en' ? activeCls : idleCls,
      },
      'EN',
    ),
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'locale-btn-th',
        'aria-pressed': locale === 'th',
        onClick: () => onChange('th'),
        className: locale === 'th' ? activeCls : idleCls,
      },
      'ไทย',
    ),
  );
}
