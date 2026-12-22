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
    uncapped: 'No cap',
    active: 'Active',
    revoked: 'Disconnected',
    expires: 'Expires',
    languageLabel: 'Language selector',
    hidePassword: 'Hide password',
    showPassword: 'Show password',
    clearSearch: 'Clear search',
    tryAgain: 'Try again',
  },
  authGate: {
    brandSubtitle: 'AI spend and access',
    badgeInitialSetup: 'Setup in progress',
    badgeEnterpriseSso: 'Company sign-in',
    badgeHybridSso: 'Company or local sign-in',
    ssoTag: 'Company sign-in',
    ssoProvidersCount: 'sign-in providers',
    ssoTitle: 'Sign in to Antigravity',
    ssoSubtitle:
      'Use your company or national digital ID account to view your usage and connect a laptop.',
    hybridSetupSubtitle:
      'Sign in with your company identity provider or local administrator account to finish setup.',
    localSetupSubtitle:
      'Sign in with your administrator email and password to finish initial setup.',
    orLocalAccount: 'or sign in with email and password',
    ssoNotReadyNotice:
      'Company sign-in is not finished yet. An administrator can complete it under Identity and access.',
    ssoButtonPrefix: 'Continue with',
    accessPolicyLabel: 'Access policy',
    accessPolicyPlatformTag: 'Managed in console',
    accessPolicyPlatformDesc:
      'Your identity provider checks who you are. Administrators manage roles and team budgets in this console.',
    accessPolicyStrictTag: 'Group membership required',
    accessPolicyJitTag: 'Automatic team enrollment',
    accessPolicyStrictDesc:
      'Roles and team budgets come automatically from your organization groups.',
    accessPolicyJitDesc:
      'Verified accounts match a mapped group or join the default team automatically.',
    breakGlassTitle: 'Emergency administrator sign-in',
    breakGlassDesc:
      'Backup local administrator access. Turn this off in Identity and access once company sign-in is verified.',
    breakGlassEmailLabel: 'Administrator email',
    breakGlassPasswordLabel: 'Recovery password',
    breakGlassPasswordPlaceholder: 'Enter recovery password',
    breakGlassSubmitIdle: 'Sign in as backup admin',
    breakGlassSubmitBusy: 'Signing in…',
    tabSignIn: 'Sign in',
    tabRegister: 'Create account',
    localSignInTitle: 'Sign in to Antigravity',
    localSignInSubtitle: 'Enter your work email and password to open your usage page.',
    workEmailLabel: 'Work email',
    passwordLabel: 'Password',
    passwordPlaceholder: 'Enter your password',
    signInIdle: 'Sign in',
    signInBusy: 'Signing in…',
    needAccessPrompt: 'Need access?',
    createAccountLink: 'Create a developer account',
    adminProvisionedNote: 'Accounts are created by your organization administrator.',
    registerTitle: 'Create a developer account',
    registerSubtitle: 'Join your team to receive your personal AI budget.',
    fullNameLabel: 'Full name',
    allowedDomainsLabel: 'Allowed email domains:',
    minCharsHint: 'At least 10 characters',
    charsCountSuffix: '/10+ chars',
    teamLabel: 'Team',
    loadingTeams: 'Loading teams…',
    noActiveTeams: 'No active teams available',
    inviteCodeLabel: 'Organization invite code',
    inviteCodePlaceholder: 'Enter invite code',
    registerSubmitIdle: 'Create account',
    registerSubmitBusy: 'Creating account…',
    alreadyHaveAccount: 'Already have an account?',
    signInInsteadLink: 'Sign in instead',
    errEnterCredentials: 'Enter your email and password to sign in.',
    errSignInFailed: 'Could not sign in. Check your email and password and try again.',
    errNameTooShort: 'Enter at least 2 characters for your name.',
    errPasswordTooShort: 'Password must be at least 10 characters.',
    errTeamRequired: 'Choose a team before creating your account.',
    errInviteRequired: 'Enter your organization invite code to continue.',
    errRegisterFailed: 'Could not create your account. Review the fields and try again.',
    footerSecurity: 'Antigravity FinOps · Encrypted sign-in session',
    urlErrors: {
      unmapped_group: {
        title: 'Group membership required',
        detailWithEmail:
          'Your account ({email}) signed in, but is not in an authorized group linked to a team yet.',
        detailNoEmail:
          'Your account signed in, but is not in an authorized group linked to a team yet.',
        action:
          'Ask your organization administrator to add you to an authorized group, then try signing in again.',
      },
      domain_mismatch: {
        title: 'Work email domain required',
        detail: 'Your email domain is not allowed by this organization’s sign-in policy.',
        action: 'Try again with an approved work account.',
      },
      idp_error: {
        title: 'Sign-in cancelled or rejected',
        detail: 'Your identity provider returned an error before sign-in finished.',
        action: 'Try signing in again, or ask your administrator to check the sign-in configuration.',
      },
      invalid_state: {
        title: 'Sign-in session timed out',
        detail: 'Your sign-in window expired before verification completed.',
        action: 'Start a fresh sign-in below.',
      },
      token_error: {
        title: 'Sign-in verification failed',
        detail: 'The platform could not verify the response from your identity provider.',
        action: 'Try again, or ask your administrator to check the OIDC settings.',
      },
      email_missing: {
        title: 'Verified email missing',
        detail: 'Your identity provider did not return a verified email address.',
        action: 'Make sure your account has a verified email address, then try again.',
      },
      account_inactive: {
        title: 'Account inactive',
        detail: 'Your account is currently suspended or offboarded.',
        action: 'Contact your administrator to restore access.',
      },
      provisioning_failed: {
        title: 'Automatic enrollment unavailable',
        detail: 'No active team could be assigned to your account right now.',
        action: 'Ask your administrator to confirm team assignments.',
      },
      default: {
        title: 'Sign-in error',
        detail: 'Sign-in could not be completed ({code}).',
        action: 'Try again or contact your organization administrator.',
      },
    },
  },
  portal: {
    pageTitle: 'My usage',
    adminPreviewLabel: 'Viewing as',
    adminPreviewAria: 'Preview usage page as another person',
    adminPreviewSearchPlaceholder: 'Search by name or email…',
    adminPreviewSearching: 'Searching…',
    adminPreviewNoResults: 'No matching active people',
    adminPreviewShowingPrefix: 'Showing',
    adminPreviewShowingOf: 'of',
    adminPreviewShowingSuffix: 'active people — type to narrow',
    quotaSectionTitle: 'Budget and limits',
    resetsLabel: 'Resets',
    grantEndsLabel: 'Grant ends',
    tempTopupPrefix: 'Extra budget',
    topupExpiresPrefix: 'until',
    askMoreBudgetBtn: 'Ask for more budget',
    askTeamBudgetBtn: 'Ask for more team budget',
    askUnitBudgetBtn: 'Ask for more unit budget',
    thisMonthLabel: 'This month',
    todayLabel: 'Today',
    teamCapLabel: 'Team cap',
    unitCapLabel: 'Business unit cap',
    noDailyCap: 'No daily cap',
    leftLabel: 'left',
    overCapLabel: 'at cap',
    closestLimitPrefix: 'Closest limit:',
    closestLimitAllClear: 'All personal and team limits have room left.',
    statusStoppedAtCap: 'Stopped at cap',
    statusCheaperModel: 'Moved to a cheaper model',
    statusNearCap: 'Near cap',
    scopeNameUserDaily: 'your daily limit',
    scopeNameUserMonthly: 'your monthly cap',
    scopeNameTeamMonthly: 'your team cap',
    scopeNameBuMonthly: 'your business unit cap',
    scopeNameOrgMonthly: 'the organization cap',
    spendByDayTitle: 'Spend by day',
    spendByDaySubtitle: 'Last 14 days of requests routed through the gateway.',
    monthEndLikelyLabel: 'Likely month end',
    reachesCapAround: 'May reach cap around',
    cheaperModelsAround: 'Cheaper models may start around',
    cacheHitLabel: 'Cache hit',
    teamAvgShort: 'team avg',
    dayTooltipRequests: 'requests',
    dayTooltipRequest: 'request',
    peakDayLabel: 'highest day',
    velocityTokPerMin: 'tokens/min',
    velocityReqPerMin: 'requests/min',
    velocityConcurrent: 'concurrent',
    noDailySpendYet: 'No requests recorded in the last 14 days.',
    spendByModelTitle: 'Spend by model',
    spendByModelSubtitle: 'Share of your spend this month.',
    spendByModelEmpty: 'No model calls recorded this billing period yet.',
    requestsShort: 'requests',
    tokenMixLabel: 'Token mix this month',
    tokenUncachedInput: 'New input',
    tokenOutput: 'Output',
    tokenReasoning: 'Reasoning',
    tokenCachedInput: 'Cached input',
    tokenSavedPrefix: 'Saved',
    tokenUnit: 'tokens',
    allowedModelsLabel: 'Allowed models',
    topToolsLabel: 'Most used tools',
    tipsHeading: 'Ways to stretch your budget',
    tipCacheBelowTeamTitle: 'Prompt cache hits ({personal}%) are below your team average ({team}%)',
    tipCacheBelowTeamDetail:
      'Keep related edits in the same thread instead of starting fresh so cached context stays warm.',
    tipCacheLowTitle: 'Prompt cache hit rate is {personal}%',
    tipCacheLowDetail:
      'Reuse an open session for multi-step edits so shared repository context is billed at the cached rate.',
    tipThinkingHighTitle: '{pct}% of your output spend goes to reasoning tokens',
    tipThinkingHighDetail:
      'Use a lighter reasoning setting or a faster model for routine edits, and save deep reasoning for harder bugs.',
    tipLongContextTitle: '{count} {label} crossed the long-context price step',
    tipLongContextDetail:
      'Very large multi-file prompts cost more per token on some models. Start a fresh thread when switching tasks.',
    tipFrontierHeavyTitle: '{model} accounts for {spendPct}% of your spend',
    tipFrontierHeavyDetail:
      'Only {reqPct}% of your requests used {model}. Using a faster default model for everyday edits stretches your cap further.',
    recentRequestsTitle: 'Recent requests',
    recentRequestsSubtitle: 'Why a request was answered, moved to a cheaper model, or stopped.',
    recentRequestsEmptyTitle: 'No requests yet',
    recentRequestsEmptyBody:
      'After you connect a laptop and send a prompt from Antigravity or the CLI, your recent calls appear here.',
    colTime: 'Time',
    colModel: 'Model',
    colResult: 'Result',
    colTokens: 'Tokens (in / out / cached)',
    colCost: 'Cost',
    colLatency: 'Speed',
    resultAnswered: 'Answered',
    resultCheaperModel: 'Moved to a cheaper model',
    resultStoppedAtCap: 'Stopped at cap',
    resultBlockedArmor: 'Blocked by Model Armor',
    resultFailed: 'Failed',
    showMoreRequests: 'Show all',
    showFewerRequests: 'Show fewer',
    budgetRequestsTitle: 'Budget requests',
    budgetRequestsSubtitle: 'Your open and decided requests for temporary extra budget.',
    budgetRequestsEmptyTitle: 'No budget requests yet',
    budgetRequestsEmptyBody:
      'If you run close to your cap or your team cap, ask for extra budget from the button at the top.',
    reqStatusPending: 'Waiting for decision',
    reqStatusApproved: 'Approved',
    reqStatusRejected: 'Declined',
    reqStatusExpired: 'Expired',
    reqDurationSuffix: 'days',
    reqDurationSingular: 'day',
    reqNotePrefix: 'Reviewer note:',
    connectedDevicesSectionTitle: 'Connected devices',
    connectedDevicesSectionHint: 'Laptops currently authorized to call models under your account.',
    connectCardTitle: 'Connect a laptop',
    connectCardSubtitle:
      'Secure sign-in that backs up your existing config automatically — no saved API keys on disk.',
    connectedSummaryPrefix: 'Connected on',
    connectedDeviceSingular: 'device',
    connectedDevicePlural: 'devices',
    addAnotherDevice: 'Connect another laptop',
    hideSetup: 'Hide instructions',
    noChannelsEnabled:
      'Self-serve setup is turned off by your organization. Contact IT if your laptop is managed centrally.',
    channelIdeExtension: 'IDE extension',
    channelDesktopInstaller: 'Desktop installer (IDE + CLI)',
    channelBrowserWorkspace: 'Browser workspace',
    channelShellScript: 'Shell script (dev lab)',
    badgeRecommended: 'Recommended',
    badgePrimary: 'Primary',
    badgeZeroInstall: 'No install',
    badgeInternalOnly: 'Internal only',
    step1InstallExtension: '1. Install the extension',
    vsixReadyTag: 'Package ready',
    ideMarketplaceDesc:
      'Install Antigravity Connect from Open VSX, or download the offline .vsix package below.',
    ideOfflineDesc:
      'Download agy-connect.vsix and install it inside Antigravity IDE or VS Code.',
    btnInstallOpenVsx: 'Install from Open VSX',
    btnDownloadVsix: 'Download .vsix',
    btnDownloadFullVsix: 'Download agy-connect.vsix',
    vsixStep1: 'Open Antigravity IDE → Extensions',
    vsixStep2Prefix: 'Select',
    vsixStep2Middle: '→ Install from VSIX… and pick',
    copySha256: 'Copy SHA-256',
    step2OneClickConnect: '2. Connect in one click',
    singleUseCodeTag: '5-minute code',
    ideConnectDesc:
      'Creates a 5-minute single-use code and opens your IDE to link this laptop automatically.',
    btnConnectIde: 'Connect IDE',
    btnMintingLink: 'Preparing link…',
    fallbackHeading: 'Did the editor not open?',
    ideFallbackDesc:
      'Open the Command Palette in Antigravity IDE or VS Code, run this command, and paste the link:',
    ideFallbackCommandName: 'Antigravity Connect: Connect with Enrollment Code',
    btnLaunchAntigravityAgain: 'Open Antigravity IDE',
    btnLaunchVsCode: 'Open VS Code',
    btnCopyDeepLink: 'Copy link',
    deepLinkCopied: 'Link copied',
    btnCopyCode: 'Copy code',
    step1InstallHelper: '1. Install the local helper',
    signedPackageReady: 'Installer ready',
    verifiedBinaryTag: 'Standalone binary',
    desktopInstallerDesc:
      'Download and run the installer. It sets up Antigravity, VS Code, and the CLI without terminal steps.',
    desktopBinaryOnlyDesc:
      'Download the verified binary for your computer and run the two lines below in a terminal:',
    desktopNoArtifacts:
      'No installer or binary is published for this operating system yet. Use the IDE extension tab instead.',
    desktopQuickStepsTitle: 'Terminal setup',
    desktopConnectStep2Title: '2. Link this computer',
    desktopOneClickDesc:
      'After installing, click below to open the local helper and link this computer.',
    desktopBinaryConnectDesc:
      'Generate a 5-minute single-use sign-in command with your organization addresses filled in.',
    btnConnectDesktop: 'Connect desktop app',
    btnGenerateCliLogin: 'Generate sign-in command',
    desktopFallbackDesc:
      'Run this command in your terminal (includes your organization URLs and single-use code):',
    btnCopyCliCommand: 'Copy command',
    btnLaunchDesktopAgain: 'Open agy-connect:// again',
    jetbrainsTitle: 'JetBrains IDEs and Zed',
    jetbrainsDesc:
      'After linking this laptop, run this command to print the environment variables for JetBrains or Zed:',
    jetbrainsHint:
      'Paste the output into Settings → Tools → AI / ACP Agents → Antigravity → Environment Variables.',
    btnCopyEnvCmd: 'Copy command',
    browserWorkspaceTitle: 'Browser workspace',
    browserWorkspaceDesc:
      'Code in your browser with no downloads, no admin permissions, and no changes to your laptop.',
    browserWorkspaceEndpoint: 'Workspace URL:',
    btnLaunchBrowserWorkspace: 'Open browser workspace',
    shellDevOnlyTag: 'Internal dev lab',
    shellDevOnlyNote:
      'Enabled for internal testing. Use the IDE extension or desktop installer for daily work.',
    shellInstallLabel: 'Install and connect',
    monitorUsageTitle: 'Monitor usage in your editor and terminal',
    monitorUsageHint: 'Live status bar meter, sidebar summary, and CLI commands',
    monitorIdeTitle: 'IDE status bar and sidebar',
    monitorIdeBody:
      'The extension shows spend, remaining cap, and threshold notices (70 / 85 / 90 / 100%) in the bottom bar and Activity Bar using your existing laptop sign-in.',
    monitorCliTitle: 'Terminal commands',
    monitorCmdUsage: 'Interactive terminal summary',
    monitorCmdOnce: 'One-line snapshot',
    monitorCmdShellInit: 'Optional footer after each agy command',
    revertToggleTitle: 'Disconnect and restore original settings',
    revertToggleHint: 'Switch back to your personal Antigravity configuration anytime',
    revertBody:
      'Your original local config is backed up automatically before connecting. Disconnecting stops the helper and restores your previous settings.',
    revertIdeTitle: 'In the IDE extension',
    revertIdeDesc:
      'Click Antigravity Connect in the bottom status bar → Disconnect and restore original config.',
    revertDesktopTitle: 'From the desktop helper or CLI',
    revertDesktopDesc: 'Uninstall from your system apps list, or run:',
    advancedLegacyTitle: 'Personal API keys and local helper (legacy)',
    advancedLegacySubtitle:
      'Temporary static keys, manual config download, and the legacy Python local helper.',
    legacyKeySectionTitle: 'Temporary personal API keys',
    legacyKeySectionHint:
      'For pilot testing only. Use the device-bound connection above for everyday work.',
    legacyKeyAliasLabel: 'Laptop or key name',
    legacyKeyExpiryLabel: 'Expires after',
    legacyKeyDaysOption: 'days',
    legacyKeyGenerateBtn: 'Create key',
    legacyKeyGeneratingBtn: 'Creating…',
    legacyKeyIssuedHeading: 'Key created — copy it now, it is shown only once',
    legacyDownloadConfigBtn: 'Download config.json',
    legacyDownloadMdmBtn: 'Download MDM config',
    legacyDownloadingBtn: 'Downloading…',
    legacyCopyCommandBtn: 'Copy commands',
    legacyIssuedListTitle: 'Your issued keys',
    legacyIssuedEmpty: 'No personal keys issued yet.',
    legacyKeyTypeShort: 'Short-lived key',
    legacyKeyTypeStatic: 'Personal key',
    legacyRevokeBtn: 'Revoke',
    legacyPythonTitle: 'Legacy Python local helper (127.0.0.1:8787)',
    legacyPythonHint:
      'Exchanges a sign-in token for a 4-hour memory-only key without saving static keys to disk.',
    legacyPythonTestBtn: 'Test 4-hour token exchange',
    legacyPythonTestingBtn: 'Exchanging token…',
    legacyPythonActiveHeading: '4-hour memory-only key active',
    legacyPythonMdmNote: 'Download the MDM config pointing Antigravity to http://127.0.0.1:8787.',
    legacyPythonDownloadMdmBtn: 'Download local-helper MDM config',
    legacyPythonRunLabel: 'Start local helper',
    iapEnrollBadge: 'Account activation',
    iapEnrollTitlePrefix: 'Signed in as',
    iapEnrollDescWithKeys: 'Activate your account to track your budget and connect a laptop.',
    iapEnrollDescNoKeys: 'Activate your account to start using your AI budget and connect a laptop.',
    iapEnrollTeamAria: 'Choose your team',
    btnEnrollAccount: 'Activate my account',
    btnEnrolling: 'Activating…',
    noProfileTitle: 'No personal profile yet',
    noProfileDesc:
      'Ask your organization administrator to finish setup or add your account.',
    noProfileAdminDesc:
      'Sync users from your identity provider or add someone in People to preview their view here.',
    loadErrorWhat: 'Your usage data',
    toastEnrolledTitle: 'Account activated',
    toastAlreadyEnrolledTitle: 'Account already active',
    toastEnrolledConnectSuffix: 'You can connect a laptop below.',
    toastEnrolledKeysSuffix: 'You can connect a laptop or check your budget below.',
    toastBootstrapOk: 'Created a 5-minute single-use code. Fallback steps are shown below.',
    toastBootstrapErrTitle: 'Could not start connection',
    toastKeyIssuedTitle: 'Created temporary key',
    toastKeyIssuedDesc: 'Copy it now — it will not be shown again.',
    toastKeyRevokedTitle: 'Key revoked',
    toastKeyRevokedDesc: 'This key stopped working immediately.',
    toastExchangeTitle: 'Created 4-hour memory-only key',
    toastExchangeDesc: 'No static key was saved to disk.',
    roles: {
      org_admin: 'Organization admin',
      bu_admin: 'Unit admin',
      team_manager: 'Team manager',
      finops_viewer: 'FinOps viewer',
      security_auditor: 'Security auditor',
      developer: 'Developer',
    },
  },
  devices: {
    title: 'Connected devices',
    quotaUnit: 'devices',
    empty:
      'No laptops connected yet. Use the setup instructions below to link this computer without saving static keys.',
    keyPrefix: 'Device key',
    lastSeenPrefix: 'Last active',
    revokedPrefix: 'Disconnected',
    btnRevoke: 'Disconnect',
    btnConfirmRevoke: 'Confirm disconnect',
    btnRevoking: 'Disconnecting…',
    toastRevokedTitle: 'Disconnected',
    toastRevokedDesc: 'Access for this device was revoked right away.',
    toastRevokeFailed: 'Could not disconnect device',
  },
  deviceApproval: {
    headerSubtitle: 'Device sign-in',
    badgeCitizen: 'Citizen sign-in',
    badgeEnterprise: 'Device sign-in',
    eyebrow: 'Laptop sign-in request',
    zeroKeyTag: 'No saved key',
    titlePending: 'Approve this device',
    titleApproved: 'Device approved',
    subtitlePending:
      'Check that the laptop details match yours, then enter the 8-character code shown on that screen.',
    subtitleApproved:
      'This device is authorized and will finish connecting automatically.',
    phishingWarningTitle: 'Confirm you started this sign-in',
    phishingWarningBody:
      'Only approve if you recognize the device name, operating system, and network below, and the 8-character code matches your own screen. Never approve a link sent by someone else.',
    signedInAs: 'Signed in as',
    deviceDetailsTitle: 'Device asking for access',
    loadingDeviceDetails: 'Loading device details…',
    fieldDeviceName: 'Device name',
    fieldPlatform: 'System',
    fieldClientVersion: 'App version',
    fieldIpPrefix: 'Network (IP)',
    fieldRequestedAt: 'Requested',
    fieldExpiresAt: 'Expires',
    ipUnavailable: 'Not reported',
    codeLabel: '8-character verification code',
    codeHint: 'Enter the code (XXXX-XXXX) shown in your terminal or editor.',
    infoFooterNote:
      'Approving lets this device make AI requests under your budget using short-lived tokens. You can disconnect it anytime from My usage.',
    btnApprove: 'Approve device',
    btnApproving: 'Approving…',
    btnOpenWorkspace: 'Open my usage',
    approvedHeading: 'Device connected',
    approvedBody:
      'You can close this tab and return to your terminal or editor — setup finishes in a few seconds.',
    footerNote: 'Secure device sign-in · Your original local config is backed up automatically',
    errors: {
      USER_CODE_REQUIRED: 'Enter the 8-character code shown on your device.',
      USER_CODE_MISMATCH:
        'That code does not match this request. Check the 8-character code on your device screen and try again.',
      COHORT_EXPIRED:
        'Your program access period has ended. Ask your coordinator to renew it.',
      ENROLLMENT_EXPIRED:
        'This sign-in request expired after 10 minutes. Start sign-in again from your device.',
      ENROLLMENT_ALREADY_PROCESSED: 'This device request has already been handled.',
      ENROLLMENT_NOT_FOUND:
        'No waiting device request was found. Check the code or start sign-in again on your device.',
      BROKER_DISABLED: 'Device sign-in is currently turned off by your organization.',
      USER_INACTIVE: 'Your account is inactive and cannot approve new devices.',
      UNAUTHENTICATED: 'Your browser session expired. Sign in again to approve this device.',
      generic: 'Could not approve this device. Try again.',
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
    hidePassword: 'ซ่อนรหัสผ่าน',
    showPassword: 'แสดงรหัสผ่าน',
    clearSearch: 'ล้างคำค้นหา',
    tryAgain: 'ลองอีกครั้ง',
  },
  authGate: {
    brandSubtitle: 'การใช้งานและงบประมาณ AI',
    badgeInitialSetup: 'กำลังตั้งค่าระบบ',
    badgeEnterpriseSso: 'เข้าสู่ระบบของหน่วยงาน',
    badgeHybridSso: 'เข้าสู่ระบบผ่าน SSO หรือบัญชีภายใน',
    ssoTag: 'เข้าสู่ระบบผ่านระบบกลาง (SSO)',
    ssoProvidersCount: 'ผู้ให้บริการยืนยันตัวตน',
    ssoTitle: 'เข้าสู่ระบบ Antigravity',
    ssoSubtitle:
      'ใช้บัญชีหน่วยงานหรือดิจิทัลไอดีของคุณเพื่อดูยอดใช้งานและเชื่อมต่อเครื่องคอมพิวเตอร์',
    hybridSetupSubtitle:
      'เข้าสู่ระบบด้วยบัญชีหน่วยงานหรือบัญชีผู้ดูแลระบบเพื่อตั้งค่าเบื้องต้นให้เสร็จสมบูรณ์',
    localSetupSubtitle:
      'เข้าสู่ระบบด้วยอีเมลและรหัสผ่านผู้ดูแลระบบเพื่อดำเนินการตั้งค่าเบื้องต้น',
    orLocalAccount: 'หรือเข้าสู่ระบบด้วยอีเมลและรหัสผ่าน',
    ssoNotReadyNotice:
      'การตั้งค่าระบบเข้าสู่ระบบกลางยังไม่สมบูรณ์ ผู้ดูแลระบบสามารถตั้งค่าต่อได้ที่เมนูการเข้าถึง',
    ssoButtonPrefix: 'เข้าสู่ระบบด้วย',
    accessPolicyLabel: 'นโยบายการเข้าถึง',
    accessPolicyPlatformTag: 'จัดการสิทธิ์ในระบบ',
    accessPolicyPlatformDesc:
      'ระบบยืนยันตัวตนตรวจสอบบัญชีของคุณ ส่วนผู้ดูแลระบบกำหนดบทบาทและงบประมาณทีมในหน้าจัดการ',
    accessPolicyStrictTag: 'ต้องอยู่ในกลุ่มที่อนุญาต',
    accessPolicyJitTag: 'จัดเข้าทีมอัตโนมัติ',
    accessPolicyStrictDesc:
      'บทบาทและงบประมาณทีมกำหนดโดยอัตโนมัติตามกลุ่มสมาชิกในระบบของหน่วยงาน',
    accessPolicyJitDesc:
      'บัญชีที่ยืนยันตัวตนแล้วจะได้รับสิทธิ์ตามกลุ่ม หรือเข้าร่วมทีมเริ่มต้นโดยอัตโนมัติ',
    breakGlassTitle: 'เข้าสู่ระบบฉุกเฉินสำหรับผู้ดูแลระบบ',
    breakGlassDesc:
      'ช่องทางสำรองสำหรับผู้ดูแลระบบ ควรปิดรหัสผ่านนี้เมื่อตรวจสอบการเข้าสู่ระบบผ่าน SSO เรียบร้อยแล้ว',
    breakGlassEmailLabel: 'อีเมลผู้ดูแลระบบ',
    breakGlassPasswordLabel: 'รหัสผ่านฉุกเฉิน',
    breakGlassPasswordPlaceholder: 'กรอกรหัสผ่านฉุกเฉิน',
    breakGlassSubmitIdle: 'เข้าสู่ระบบฉุกเฉิน',
    breakGlassSubmitBusy: 'กำลังเข้าสู่ระบบ…',
    tabSignIn: 'เข้าสู่ระบบ',
    tabRegister: 'สร้างบัญชีใหม่',
    localSignInTitle: 'เข้าสู่ระบบ Antigravity',
    localSignInSubtitle: 'กรอกอีเมลทำงานและรหัสผ่านเพื่อดูหน้าการใช้งานของคุณ',
    workEmailLabel: 'อีเมลทำงาน',
    passwordLabel: 'รหัสผ่าน',
    passwordPlaceholder: 'กรอกรหัสผ่านของคุณ',
    signInIdle: 'เข้าสู่ระบบ',
    signInBusy: 'กำลังเข้าสู่ระบบ…',
    needAccessPrompt: 'ยังไม่มีบัญชี?',
    createAccountLink: 'สร้างบัญชีนักพัฒนา',
    adminProvisionedNote: 'บัญชีผู้ใช้งานจัดสร้างโดยผู้ดูแลระบบของหน่วยงาน',
    registerTitle: 'สร้างบัญชีนักพัฒนา',
    registerSubtitle: 'เข้าร่วมทีมของคุณเพื่อรับงบประมาณการใช้งาน AI ส่วนบุคคล',
    fullNameLabel: 'ชื่อ-นามสกุล',
    allowedDomainsLabel: 'โดเมนอีเมลที่อนุญาต:',
    minCharsHint: 'อย่างน้อย 10 ตัวอักษร',
    charsCountSuffix: '/10+ ตัวอักษร',
    teamLabel: 'ทีม',
    loadingTeams: 'กำลังโหลดรายชื่อทีม…',
    noActiveTeams: 'ยังไม่มีทีมที่เปิดใช้งาน',
    inviteCodeLabel: 'รหัสเชิญของหน่วยงาน',
    inviteCodePlaceholder: 'กรอกรหัสเชิญ',
    registerSubmitIdle: 'สร้างบัญชี',
    registerSubmitBusy: 'กำลังสร้างบัญชี…',
    alreadyHaveAccount: 'มีบัญชีอยู่แล้ว?',
    signInInsteadLink: 'กลับไปหน้าเข้าสู่ระบบ',
    errEnterCredentials: 'กรุณากรอกอีเมลและรหัสผ่านเพื่อเข้าสู่ระบบ',
    errSignInFailed: 'ไม่สามารถเข้าสู่ระบบได้ กรุณาตรวจสอบอีเมลและรหัสผ่านแล้วลองอีกครั้ง',
    errNameTooShort: 'ชื่อ-นามสกุลต้องมีอย่างน้อย 2 ตัวอักษร',
    errPasswordTooShort: 'รหัสผ่านต้องมีความยาวอย่างน้อย 10 ตัวอักษร',
    errTeamRequired: 'กรุณาเลือกทีมก่อนสร้างบัญชี',
    errInviteRequired: 'กรุณากรอกรหัสเชิญของหน่วยงานก่อนดำเนินการต่อ',
    errRegisterFailed: 'สร้างบัญชีไม่สำเร็จ กรุณาตรวจสอบข้อมูลแล้วลองอีกครั้ง',
    footerSecurity: 'Antigravity FinOps · เซสชันเข้าสู่ระบบแบบเข้ารหัส',
    urlErrors: {
      unmapped_group: {
        title: 'ต้องอยู่ในกลุ่มที่ได้รับอนุญาต',
        detailWithEmail:
          'บัญชีของคุณ ({email}) ยืนยันตัวตนสำเร็จแล้ว แต่ยังไม่ได้อยู่ในกลุ่มที่เชื่อมกับทีมใช้งาน',
        detailNoEmail:
          'บัญชีของคุณยืนยันตัวตนสำเร็จแล้ว แต่ยังไม่ได้อยู่ในกลุ่มที่เชื่อมกับทีมใช้งาน',
        action:
          'ติดต่อผู้ดูแลระบบเพื่อเพิ่มบัญชีของคุณเข้ากลุ่มที่ได้รับอนุญาต แล้วลองเข้าสู่ระบบอีกครั้ง',
      },
      domain_mismatch: {
        title: 'ต้องใช้อีเมลโดเมนของหน่วยงาน',
        detail: 'โดเมนอีเมลของคุณไม่ได้รับอนุญาตตามนโยบายการเข้าถึงของระบบนี้',
        action: 'ลองเข้าสู่ระบบอีกครั้งด้วยบัญชีทางการของหน่วยงาน',
      },
      idp_error: {
        title: 'การเข้าสู่ระบบถูกยกเลิกหรือถูกปฏิเสธ',
        detail: 'ระบบยืนยันตัวตนส่งข้อผิดพลาดกลับมาก่อนการเข้าสู่ระบบจะเสร็จสิ้น',
        action: 'ลองเข้าสู่ระบบอีกครั้ง หรือแจ้งผู้ดูแลระบบตรวจสอบการตั้งค่า SSO',
      },
      invalid_state: {
        title: 'เซสชันการเข้าสู่ระบบหมดเวลา',
        detail: 'หน้าต่างการยืนยันตัวตนหมดอายุก่อนดำเนินการเสร็จสิ้น',
        action: 'กดเข้าสู่ระบบใหม่อีกครั้งด้านล่าง',
      },
      token_error: {
        title: 'ตรวจสอบข้อมูลการเข้าสู่ระบบไม่สำเร็จ',
        detail: 'ระบบไม่สามารถตรวจสอบการตอบกลับจากผู้ให้บริการยืนยันตัวตนได้',
        action: 'ลองใหม่อีกครั้ง หรือแจ้งผู้ดูแลระบบตรวจสอบการตั้งค่า OIDC',
      },
      email_missing: {
        title: 'ไม่พบอีเมลที่ผ่านการยืนยัน',
        detail: 'ผู้ให้บริการยืนยันตัวตนไม่ได้ส่งอีเมลที่ยืนยันแล้วกลับมา',
        action: 'ตรวจสอบว่าบัญชีของคุณมีอีเมลที่ยืนยันแล้ว จากนั้นลองอีกครั้ง',
      },
      account_inactive: {
        title: 'บัญชีไม่ได้เปิดใช้งาน',
        detail: 'บัญชีของคุณถูกระงับหรือยกเลิกสิทธิ์การใช้งานอยู่',
        action: 'ติดต่อผู้ดูแลระบบเพื่อขอเปิดสิทธิ์การใช้งานอีกครั้ง',
      },
      provisioning_failed: {
        title: 'ไม่สามารถจัดเข้าทีมอัตโนมัติได้',
        detail: 'ยังไม่มีทีมที่เปิดใช้งานสำหรับจัดสรรให้บัญชีของคุณในขณะนี้',
        action: 'ติดต่อผู้ดูแลระบบเพื่อตรวจสอบการตั้งค่าทีม',
      },
      default: {
        title: 'เข้าสู่ระบบไม่สำเร็จ',
        detail: 'ไม่สามารถยืนยันตัวตนได้ในขณะนี้ ({code})',
        action: 'ลองเข้าสู่ระบบอีกครั้ง หรือติดต่อผู้ดูแลระบบของหน่วยงาน',
      },
    },
  },
  portal: {
    pageTitle: 'การใช้งานของฉัน',
    adminPreviewLabel: 'กำลังดูในนามของ',
    adminPreviewAria: 'เลือกดูหน้าการใช้งานของพนักงานคนอื่น',
    adminPreviewSearchPlaceholder: 'ค้นหาด้วยชื่อหรืออีเมล…',
    adminPreviewSearching: 'กำลังค้นหา…',
    adminPreviewNoResults: 'ไม่พบผู้ใช้งานที่ตรงกับคำค้นหา',
    adminPreviewShowingPrefix: 'แสดง',
    adminPreviewShowingOf: 'จาก',
    adminPreviewShowingSuffix: 'คน — พิมพ์เพื่อกรองเพิ่ม',
    quotaSectionTitle: 'งบประมาณและวงเงิน',
    resetsLabel: 'รีเซ็ตวันที่',
    grantEndsLabel: 'สิทธิ์สิ้นสุด',
    tempTopupPrefix: 'งบประมาณเสริม',
    topupExpiresPrefix: 'ถึง',
    askMoreBudgetBtn: 'ขอเพิ่มงบประมาณ',
    askTeamBudgetBtn: 'ขอเพิ่มงบประมาณทีม',
    askUnitBudgetBtn: 'ขอเพิ่มงบประมาณหน่วยงาน',
    thisMonthLabel: 'เดือนนี้',
    todayLabel: 'วันนี้',
    teamCapLabel: 'วงเงินทีม',
    unitCapLabel: 'วงเงินหน่วยงาน',
    noDailyCap: 'ไม่จำกัดรายวัน',
    leftLabel: 'คงเหลือ',
    overCapLabel: 'เต็มวงเงินแล้ว',
    closestLimitPrefix: 'วงเงินที่ใกล้เต็มที่สุด:',
    closestLimitAllClear: 'วงเงินส่วนตัวและวงเงินทีมยังมีพื้นที่เหลือเพียงพอ',
    statusStoppedAtCap: 'หยุดที่วงเงิน',
    statusCheaperModel: 'สลับไปยังโมเดลประหยัด',
    statusNearCap: 'ใกล้ถึงวงเงิน',
    scopeNameUserDaily: 'วงเงินรายวันของคุณ',
    scopeNameUserMonthly: 'วงเงินรายเดือนของคุณ',
    scopeNameTeamMonthly: 'วงเงินของทีม',
    scopeNameBuMonthly: 'วงเงินของหน่วยงาน',
    scopeNameOrgMonthly: 'วงเงินขององค์กร',
    spendByDayTitle: 'ค่าใช้จ่ายรายวัน',
    spendByDaySubtitle: 'ยอดใช้งาน 14 วันล่าสุดผ่านระบบเกตเวย์',
    monthEndLikelyLabel: 'คาดการณ์สิ้นเดือน',
    reachesCapAround: 'อาจถึงวงเงินราววันที่',
    cheaperModelsAround: 'อาจเริ่มสลับไปโมเดลประหยัดราววันที่',
    cacheHitLabel: 'อัตราใช้แคช',
    teamAvgShort: 'ค่าเฉลี่ยทีม',
    dayTooltipRequests: 'คำขอ',
    dayTooltipRequest: 'คำขอ',
    peakDayLabel: 'วันสูงสุด',
    velocityTokPerMin: 'โทเค็น/นาที',
    velocityReqPerMin: 'คำขอ/นาที',
    velocityConcurrent: 'พร้อมกันสูงสุด',
    noDailySpendYet: 'ยังไม่มีการใช้งานในช่วง 14 วันที่ผ่านมา',
    spendByModelTitle: 'ค่าใช้จ่ายแยกตามโมเดล',
    spendByModelSubtitle: 'สัดส่วนค่าใช้จ่ายของคุณในเดือนนี้',
    spendByModelEmpty: 'ยังไม่มีการเรียกใช้โมเดลในรอบบิลนี้',
    requestsShort: 'คำขอ',
    tokenMixLabel: 'สัดส่วนโทเค็นเดือนนี้',
    tokenUncachedInput: 'อินพุตใหม่',
    tokenOutput: 'เอาต์พุต',
    tokenReasoning: 'การคิดวิเคราะห์',
    tokenCachedInput: 'อินพุตจากแคช',
    tokenSavedPrefix: 'ประหยัดได้',
    tokenUnit: 'โทเค็น',
    allowedModelsLabel: 'โมเดลที่ใช้งานได้',
    topToolsLabel: 'เครื่องมือที่ใช้บ่อย',
    tipsHeading: 'วิธีใช้งบประมาณให้คุ้มค่าขึ้น',
    tipCacheBelowTeamTitle: 'อัตราใช้แคชของคุณ ({personal}%) ต่ำกว่าค่าเฉลี่ยทีม ({team}%)',
    tipCacheBelowTeamDetail:
      'ทำงานแก้ไขที่เกี่ยวข้องกันต่อในเธรดเดิมแทนการเปิดใหม่บ่อยๆ เพื่อให้ใช้แคชบริบทได้คุ้มค่าขึ้น',
    tipCacheLowTitle: 'อัตราใช้แคชอยู่ที่ {personal}%',
    tipCacheLowDetail:
      'ใช้เธรดเดิมต่อเนื่องเมื่อแก้ไขหลายขั้นตอน เพื่อให้บริบทโค้ดเดิมถูกคิดราคาในอัตราแคช',
    tipThinkingHighTitle: 'ค่าใช้จ่ายเอาต์พุต {pct}% มาจากโทเค็นการคิดวิเคราะห์',
    tipThinkingHighDetail:
      'ปรับระดับการคิดเป็นปานกลางหรือใช้โมเดลที่เร็วกว่าสำหรับงานแก้โค้ดทั่วไป แล้วเก็บการคิดลึกไว้สำหรับบั๊กที่ซับซ้อน',
    tipLongContextTitle: 'มี {count} คำขอที่ข้ามช่วงราคาบริบทขนาดใหญ่',
    tipLongContextDetail:
      'พรอมต์ที่แนบหลายไฟล์ขนาดใหญ่อาจมีอัตราค่าบริการสูงขึ้น ควรเริ่มเธรดใหม่เมื่อเปลี่ยนหัวข้องาน',
    tipFrontierHeavyTitle: '{model} คิดเป็น {spendPct}% ของค่าใช้จ่ายทั้งหมด',
    tipFrontierHeavyDetail:
      'มีเพียง {reqPct}% ของคำขอที่ใช้ {model} การใช้โมเดลเริ่มต้นที่ประหยัดกว่าสำหรับงานประจำวันช่วยยืดงบประมาณรายเดือนได้มาก',
    recentRequestsTitle: 'คำขอล่าสุด',
    recentRequestsSubtitle: 'ดูว่าคำขอใดตอบกลับปกติ สลับไปยังโมเดลประหยัด หรือถูกหยุดไว้เพราะเหตุใด',
    recentRequestsEmptyTitle: 'ยังไม่มีคำขอใช้งาน',
    recentRequestsEmptyBody:
      'เมื่อเชื่อมต่อเครื่องคอมพิวเตอร์และส่งพรอมต์จาก Antigravity หรือ CLI รายการคำขอล่าสุดจะปรากฏที่นี่',
    colTime: 'เวลา',
    colModel: 'โมเดล',
    colResult: 'ผลลัพธ์',
    colTokens: 'โทเค็น (อินพุต / เอาต์พุต / แคช)',
    colCost: 'ค่าใช้จ่าย',
    colLatency: 'ความเร็ว',
    resultAnswered: 'ตอบกลับสำเร็จ',
    resultCheaperModel: 'สลับไปยังโมเดลประหยัด',
    resultStoppedAtCap: 'หยุดที่วงเงิน',
    resultBlockedArmor: 'ถูกบล็อกโดย Model Armor',
    resultFailed: 'ไม่สำเร็จ',
    showMoreRequests: 'แสดงทั้งหมด',
    showFewerRequests: 'ย่อรายการ',
    budgetRequestsTitle: 'คำขอเพิ่มงบประมาณ',
    budgetRequestsSubtitle: 'คำขอเพิ่มงบประมาณชั่วคราวที่รอการตัดสินใจและรายการที่ผ่านมา',
    budgetRequestsEmptyTitle: 'ยังไม่มีคำขอเพิ่มงบประมาณ',
    budgetRequestsEmptyBody:
      'หากใช้งานใกล้ถึงวงเงินส่วนตัวหรือวงเงินทีม สามารถกดปุ่มขอเพิ่มงบประมาณด้านบนได้ทันที',
    reqStatusPending: 'รอการตัดสินใจ',
    reqStatusApproved: 'อนุมัติแล้ว',
    reqStatusRejected: 'ไม่อนุมัติ',
    reqStatusExpired: 'หมดอายุแล้ว',
    reqDurationSuffix: 'วัน',
    reqDurationSingular: 'วัน',
    reqNotePrefix: 'หมายเหตุผู้อนุมัติ:',
    connectedDevicesSectionTitle: 'อุปกรณ์ที่เชื่อมต่อ',
    connectedDevicesSectionHint: 'เครื่องคอมพิวเตอร์ที่ได้รับอนุญาตให้เรียกใช้โมเดลภายใต้บัญชีของคุณ',
    connectCardTitle: 'เชื่อมต่อเครื่องคอมพิวเตอร์',
    connectCardSubtitle:
      'เข้าสู่ระบบแบบปลอดภัยพร้อมสำรองการตั้งค่าเดิมอัตโนมัติ โดยไม่บันทึกคีย์ถาวรลงเครื่อง',
    connectedSummaryPrefix: 'เชื่อมต่อแล้ว',
    connectedDeviceSingular: 'เครื่อง',
    connectedDevicePlural: 'เครื่อง',
    addAnotherDevice: 'เชื่อมต่อเครื่องอื่น',
    hideSetup: 'ซ่อนขั้นตอน',
    noChannelsEnabled:
      'หน่วยงานไม่ได้เปิดการเชื่อมต่อด้วยตนเอง กรุณาติดต่อฝ่ายไอทีหากเครื่องของคุณถูกตั้งค่าจากส่วนกลาง',
    channelIdeExtension: 'ส่วนขยาย IDE',
    channelDesktopInstaller: 'ตัวติดตั้งเดสก์ท็อป (IDE + CLI)',
    channelBrowserWorkspace: 'ใช้งานผ่านเบราว์เซอร์',
    channelShellScript: 'สคริปต์เทอร์มินัล (ทดสอบภายใน)',
    badgeRecommended: 'แนะนำ',
    badgePrimary: 'ช่องทางหลัก',
    badgeZeroInstall: 'ไม่ต้องติดตั้ง',
    badgeInternalOnly: 'ภายในเท่านั้น',
    step1InstallExtension: '1. ติดตั้งส่วนขยาย',
    vsixReadyTag: 'ไฟล์พร้อมใช้',
    ideMarketplaceDesc:
      'ติดตั้งส่วนขยาย Antigravity Connect จาก Open VSX หรือดาวน์โหลดไฟล์ .vsix ด้านล่าง',
    ideOfflineDesc:
      'ดาวน์โหลดไฟล์ agy-connect.vsix แล้วติดตั้งภายใน Antigravity IDE หรือ VS Code',
    btnInstallOpenVsx: 'ติดตั้งจาก Open VSX',
    btnDownloadVsix: 'ดาวน์โหลด .vsix',
    btnDownloadFullVsix: 'ดาวน์โหลด agy-connect.vsix',
    vsixStep1: 'เปิด Antigravity IDE → Extensions',
    vsixStep2Prefix: 'เลือก',
    vsixStep2Middle: '→ Install from VSIX… แล้วเลือกไฟล์',
    copySha256: 'คัดลอก SHA-256',
    step2OneClickConnect: '2. เชื่อมต่อในคลิกเดียว',
    singleUseCodeTag: 'รหัสอายุ 5 นาที',
    ideConnectDesc:
      'สร้างรหัสใช้ครั้งเดียว (อายุ 5 นาที) และเปิดโปรแกรมแก้ไขโค้ดเพื่อเชื่อมต่อเครื่องนี้อัตโนมัติ',
    btnConnectIde: 'เชื่อมต่อ IDE',
    btnMintingLink: 'กำลังเตรียมลิงก์…',
    fallbackHeading: 'โปรแกรมไม่เปิดขึ้นโดยอัตโนมัติ?',
    ideFallbackDesc:
      'เปิด Command Palette ใน Antigravity IDE หรือ VS Code เรียกคำสั่งด้านล่าง แล้ววางลิงก์:',
    ideFallbackCommandName: 'Antigravity Connect: Connect with Enrollment Code',
    btnLaunchAntigravityAgain: 'เปิดใน Antigravity IDE',
    btnLaunchVsCode: 'เปิดใน VS Code',
    btnCopyDeepLink: 'คัดลอกลิงก์',
    deepLinkCopied: 'คัดลอกลิงก์แล้ว',
    btnCopyCode: 'คัดลอกรหัส',
    step1InstallHelper: '1. ติดตั้งตัวช่วยบนเครื่อง',
    signedPackageReady: 'ตัวติดตั้งพร้อมใช้',
    verifiedBinaryTag: 'ไฟล์ไบนารี',
    desktopInstallerDesc:
      'ดาวน์โหลดและรันตัวติดตั้ง ระบบจะตั้งค่า Antigravity, VS Code และ CLI ให้โดยไม่ต้องพิมพ์คำสั่ง',
    desktopBinaryOnlyDesc:
      'ดาวน์โหลดไฟล์ไบนารีสำหรับเครื่องของคุณ แล้วรันคำสั่ง 2 บรรทัดด้านล่างในเทอร์มินัล:',
    desktopNoArtifacts:
      'ยังไม่มีไฟล์ติดตั้งสำหรับระบบปฏิบัติการนี้ กรุณาใช้แท็บส่วนขยาย IDE แทน',
    desktopQuickStepsTitle: 'ตั้งค่าผ่านเทอร์มินัล',
    desktopConnectStep2Title: '2. เชื่อมต่อเครื่องนี้',
    desktopOneClickDesc:
      'หลังติดตั้งเสร็จ กดปุ่มด้านล่างเพื่อเปิดตัวช่วยบนเครื่องและเชื่อมต่อบัญชีของคุณ',
    desktopBinaryConnectDesc:
      'สร้างคำสั่งเข้าสู่ระบบแบบใช้ครั้งเดียว (อายุ 5 นาที) พร้อมที่อยู่ระบบที่เติมไว้ให้ครบ',
    btnConnectDesktop: 'เชื่อมต่อแอปเดสก์ท็อป',
    btnGenerateCliLogin: 'สร้างคำสั่งเข้าสู่ระบบ',
    desktopFallbackDesc:
      'รันคำสั่งนี้ในเทอร์มินัล (ระบุที่อยู่ระบบและรหัสใช้ครั้งเดียวครบถ้วนแล้ว):',
    btnCopyCliCommand: 'คัดลอกคำสั่ง',
    btnLaunchDesktopAgain: 'เปิด agy-connect:// อีกครั้ง',
    jetbrainsTitle: 'JetBrains IDEs และ Zed',
    jetbrainsDesc:
      'หลังเชื่อมต่อเครื่องนี้แล้ว รันคำสั่งด้านล่างเพื่อแสดงตัวแปรสภาพแวดล้อมสำหรับ JetBrains หรือ Zed:',
    jetbrainsHint:
      'นำค่าที่ได้ไปวางใน Settings → Tools → AI / ACP Agents → Antigravity → Environment Variables',
    btnCopyEnvCmd: 'คัดลอกคำสั่ง',
    browserWorkspaceTitle: 'พื้นที่ทำงานผ่านเบราว์เซอร์',
    browserWorkspaceDesc:
      'เขียนโค้ดในเบราว์เซอร์ได้ทันทีโดยไม่ต้องดาวน์โหลด ไม่ต้องใช้สิทธิ์ผู้ดูแลเครื่อง และไม่แก้ไฟล์ตั้งค่าบนเครื่อง',
    browserWorkspaceEndpoint: 'ที่อยู่พื้นที่ทำงาน:',
    btnLaunchBrowserWorkspace: 'เปิดพื้นที่ทำงานบนเบราว์เซอร์',
    shellDevOnlyTag: 'ห้องทดลองภายใน',
    shellDevOnlyNote:
      'เปิดไว้สำหรับการทดสอบภายใน สำหรับการใช้งานประจำวันแนะนำส่วนขยาย IDE หรือตัวติดตั้งเดสก์ท็อป',
    shellInstallLabel: 'ติดตั้งและเชื่อมต่อ',
    monitorUsageTitle: 'ดูยอดใช้งานในโปรแกรมแก้ไขโค้ดและเทอร์มินัล',
    monitorUsageHint: 'แถบสถานะแบบเรียลไทม์ แผงด้านข้าง และคำสั่ง CLI',
    monitorIdeTitle: 'แถบสถานะและแผงด้านข้างใน IDE',
    monitorIdeBody:
      'ส่วนขยายจะแสดงยอดใช้จ่าย วงเงินคงเหลือ และการแจ้งเตือนที่ 70 / 85 / 90 / 100% ที่แถบด้านล่างและ Activity Bar โดยใช้การเชื่อมต่อเดิมของเครื่อง',
    monitorCliTitle: 'คำสั่งเทอร์มินัล',
    monitorCmdUsage: 'หน้าสรุปการใช้งานแบบโต้ตอบ',
    monitorCmdOnce: 'สรุปยอดแบบรวดเร็วในบรรทัดเดียว',
    monitorCmdShellInit: 'แสดงสรุปท้ายคำสั่ง agy อัตโนมัติ',
    revertToggleTitle: 'ยกเลิกการเชื่อมต่อและคืนค่าเดิม',
    revertToggleHint: 'สลับกลับไปใช้การตั้งค่า Antigravity ส่วนตัวเดิมของคุณได้ทุกเมื่อ',
    revertBody:
      'ระบบสำรองการตั้งค่าเดิมของคุณไว้โดยอัตโนมัติก่อนเชื่อมต่อ การยกเลิกจะหยุดตัวช่วยบนเครื่องและคืนค่าการตั้งค่าเดิมให้ครบถ้วน',
    revertIdeTitle: 'ในส่วนขยาย IDE',
    revertIdeDesc:
      'คลิก Antigravity Connect ที่แถบสถานะด้านล่าง → Disconnect and restore original config',
    revertDesktopTitle: 'ผ่านตัวช่วยเดสก์ท็อปหรือ CLI',
    revertDesktopDesc: 'ถอนการติดตั้งจากรายการแอปของเครื่อง หรือรันคำสั่ง:',
    advancedLegacyTitle: 'คีย์ API ส่วนบุคคลและตัวช่วยแบบเดิม',
    advancedLegacySubtitle:
      'คีย์ชั่วคราวสำหรับการทดสอบ ดาวน์โหลดไฟล์ตั้งค่าด้วยตนเอง และตัวช่วย Python แบบเดิม',
    legacyKeySectionTitle: 'คีย์ API ส่วนบุคคลชั่วคราว',
    legacyKeySectionHint:
      'ใช้สำหรับการทดสอบเท่านั้น แนะนำให้ใช้การเชื่อมต่อแบบผูกกับอุปกรณ์ด้านบนสำหรับการทำงานประจำวัน',
    legacyKeyAliasLabel: 'ชื่อเครื่องหรือชื่อคีย์',
    legacyKeyExpiryLabel: 'หมดอายุใน',
    legacyKeyDaysOption: 'วัน',
    legacyKeyGenerateBtn: 'สร้างคีย์',
    legacyKeyGeneratingBtn: 'กำลังสร้าง…',
    legacyKeyIssuedHeading: 'สร้างคีย์แล้ว — คัดลอกเก็บไว้ทันที ระบบจะแสดงเพียงครั้งเดียว',
    legacyDownloadConfigBtn: 'ดาวน์โหลด config.json',
    legacyDownloadMdmBtn: 'ดาวน์โหลดไฟล์ตั้งค่า MDM',
    legacyDownloadingBtn: 'กำลังดาวน์โหลด…',
    legacyCopyCommandBtn: 'คัดลอกคำสั่ง',
    legacyIssuedListTitle: 'คีย์ที่คุณสร้างไว้',
    legacyIssuedEmpty: 'ยังไม่มีคีย์ส่วนบุคคลที่สร้างไว้',
    legacyKeyTypeShort: 'คีย์อายุสั้น',
    legacyKeyTypeStatic: 'คีย์ส่วนบุคคล',
    legacyRevokeBtn: 'เพิกถอน',
    legacyPythonTitle: 'ตัวช่วย Python บนเครื่องแบบเดิม (127.0.0.1:8787)',
    legacyPythonHint:
      'แลกโทเค็นเข้าสู่ระบบเป็นคีย์ชั่วคราวอายุ 4 ชั่วโมงในหน่วยความจำโดยไม่บันทึกคีย์ถาวรลงดิสก์',
    legacyPythonTestBtn: 'ทดสอบแลกคีย์ชั่วคราว 4 ชั่วโมง',
    legacyPythonTestingBtn: 'กำลังแลกโทเค็น…',
    legacyPythonActiveHeading: 'คีย์ในหน่วยความจำอายุ 4 ชั่วโมงพร้อมใช้งาน',
    legacyPythonMdmNote: 'ดาวน์โหลดไฟล์ตั้งค่า MDM ที่ชี้ Antigravity ไปยัง http://127.0.0.1:8787',
    legacyPythonDownloadMdmBtn: 'ดาวน์โหลดไฟล์ MDM สำหรับตัวช่วยบนเครื่อง',
    legacyPythonRunLabel: 'คำสั่งเริ่มตัวช่วยบนเครื่อง',
    iapEnrollBadge: 'เปิดใช้งานบัญชี',
    iapEnrollTitlePrefix: 'เข้าสู่ระบบในนาม',
    iapEnrollDescWithKeys: 'เปิดใช้งานบัญชีเพื่อติดตามงบประมาณและเชื่อมต่อเครื่องคอมพิวเตอร์',
    iapEnrollDescNoKeys: 'เปิดใช้งานบัญชีเพื่อเริ่มใช้งบประมาณ AI และเชื่อมต่อเครื่องคอมพิวเตอร์',
    iapEnrollTeamAria: 'เลือกทีมของคุณ',
    btnEnrollAccount: 'เปิดใช้งานบัญชีของฉัน',
    btnEnrolling: 'กำลังเปิดใช้งาน…',
    noProfileTitle: 'ยังไม่มีโปรไฟล์ผู้ใช้งาน',
    noProfileDesc: 'กรุณาแจ้งผู้ดูแลระบบของหน่วยงานให้ตั้งค่าให้เสร็จหรือเพิ่มบัญชีของคุณ',
    noProfileAdminDesc:
      'ซิงก์ผู้ใช้จากระบบยืนยันตัวตน หรือเพิ่มผู้ใช้ในหน้าบุคลากรเพื่อดูตัวอย่างหน้านี้',
    loadErrorWhat: 'ข้อมูลการใช้งานของคุณ',
    toastEnrolledTitle: 'เปิดใช้งานบัญชีแล้ว',
    toastAlreadyEnrolledTitle: 'บัญชีเปิดใช้งานอยู่แล้ว',
    toastEnrolledConnectSuffix: 'คุณสามารถเชื่อมต่อเครื่องคอมพิวเตอร์ด้านล่างได้เลย',
    toastEnrolledKeysSuffix: 'คุณสามารถเชื่อมต่อเครื่องคอมพิวเตอร์หรือดูงบประมาณด้านล่างได้เลย',
    toastBootstrapOk: 'สร้างรหัสใช้ครั้งเดียว (อายุ 5 นาที) เรียบร้อยแล้ว ขั้นตอนสำรองอยู่ด้านล่าง',
    toastBootstrapErrTitle: 'ไม่สามารถเริ่มการเชื่อมต่อได้',
    toastKeyIssuedTitle: 'สร้างคีย์ชั่วคราวแล้ว',
    toastKeyIssuedDesc: 'คัดลอกเก็บไว้ทันที ระบบจะไม่แสดงคีย์นี้อีก',
    toastKeyRevokedTitle: 'เพิกถอนคีย์แล้ว',
    toastKeyRevokedDesc: 'คีย์นี้หยุดทำงานทันที',
    toastExchangeTitle: 'สร้างคีย์อายุ 4 ชั่วโมงในหน่วยความจำแล้ว',
    toastExchangeDesc: 'ไม่มีการบันทึกคีย์ถาวรลงเครื่อง',
    roles: {
      org_admin: 'ผู้ดูแลองค์กร',
      bu_admin: 'ผู้ดูแลหน่วยงาน',
      team_manager: 'ผู้จัดการทีม',
      finops_viewer: 'ผู้ดูข้อมูลค่าใช้จ่าย',
      security_auditor: 'ผู้ตรวจสอบความปลอดภัย',
      developer: 'นักพัฒนา',
    },
  },
  devices: {
    title: 'อุปกรณ์ที่เชื่อมต่อ',
    quotaUnit: 'เครื่อง',
    empty:
      'ยังไม่มีเครื่องที่เชื่อมต่อ ใช้ขั้นตอนด้านล่างเพื่อผูกเครื่องนี้กับบัญชีของคุณโดยไม่ต้องเก็บคีย์ถาวร',
    keyPrefix: 'คีย์ของเครื่อง',
    lastSeenPrefix: 'ใช้งานล่าสุด',
    revokedPrefix: 'ยกเลิกเมื่อ',
    btnRevoke: 'ยกเลิกการเชื่อมต่อ',
    btnConfirmRevoke: 'ยืนยันการยกเลิก',
    btnRevoking: 'กำลังยกเลิก…',
    toastRevokedTitle: 'ยกเลิกการเชื่อมต่อแล้ว',
    toastRevokedDesc: 'สิทธิ์การเข้าถึงของอุปกรณ์นี้ถูกเพิกถอนทันที',
    toastRevokeFailed: 'ไม่สามารถยกเลิกการเชื่อมต่อได้',
  },
  deviceApproval: {
    headerSubtitle: 'ยืนยันการเชื่อมต่ออุปกรณ์',
    badgeCitizen: 'ยืนยันอุปกรณ์ประชาชน',
    badgeEnterprise: 'ยืนยันอุปกรณ์',
    eyebrow: 'คำขอเชื่อมต่อคอมพิวเตอร์',
    zeroKeyTag: 'ไม่บันทึกคีย์ถาวร',
    titlePending: 'อนุมัติอุปกรณ์นี้',
    titleApproved: 'อนุมัติอุปกรณ์แล้ว',
    subtitlePending:
      'ตรวจสอบว่าข้อมูลเครื่องตรงกับของคุณ จากนั้นกรอกรหัส 8 หลักที่แสดงบนหน้าจอเครื่องนั้น',
    subtitleApproved: 'อุปกรณ์นี้ได้รับอนุญาตแล้ว และกำลังเชื่อมต่อให้เสร็จโดยอัตโนมัติ',
    phishingWarningTitle: 'ยืนยันว่าคุณเป็นผู้เริ่มการเชื่อมต่อนี้เอง',
    phishingWarningBody:
      'อนุมัติเฉพาะเมื่อชื่อเครื่อง ระบบปฏิบัติการ และเครือข่ายด้านล่างตรงกับเครื่องของคุณ และรหัส 8 หลักตรงกับที่แสดงบนหน้าจอของคุณเท่านั้น ห้ามอนุมัติลิงก์ที่ผู้อื่นส่งมาให้',
    signedInAs: 'เข้าสู่ระบบในนาม',
    deviceDetailsTitle: 'อุปกรณ์ที่กำลังขอสิทธิ์เข้าถึง',
    loadingDeviceDetails: 'กำลังโหลดข้อมูลอุปกรณ์…',
    fieldDeviceName: 'ชื่ออุปกรณ์',
    fieldPlatform: 'ระบบปฏิบัติการ',
    fieldClientVersion: 'เวอร์ชันแอป',
    fieldIpPrefix: 'เครือข่าย (IP)',
    fieldRequestedAt: 'เวลาที่ร้องขอ',
    fieldExpiresAt: 'หมดอายุ',
    ipUnavailable: 'ไม่ระบุ',
    codeLabel: 'รหัสยืนยัน 8 หลัก',
    codeHint: 'กรอกรหัส (XXXX-XXXX) ที่แสดงในเทอร์มินัลหรือโปรแกรมแก้ไขโค้ดของคุณ',
    infoFooterNote:
      'การอนุมัติจะอนุญาตให้อุปกรณ์นี้เรียกใช้ AI ภายใต้งบประมาณของคุณด้วยโทเค็นอายุสั้น คุณสามารถยกเลิกการเชื่อมต่อได้ทุกเมื่อจากหน้าการใช้งานของฉัน',
    btnApprove: 'อนุมัติอุปกรณ์นี้',
    btnApproving: 'กำลังอนุมัติ…',
    btnOpenWorkspace: 'เปิดหน้าการใช้งานของฉัน',
    approvedHeading: 'เชื่อมต่ออุปกรณ์แล้ว',
    approvedBody:
      'คุณสามารถปิดแท็บนี้และกลับไปยังเทอร์มินัลหรือโปรแกรมแก้ไขโค้ดได้ — การเชื่อมต่อจะเสร็จสิ้นภายในไม่กี่วินาที',
    footerNote: 'การเชื่อมต่ออุปกรณ์แบบปลอดภัย · สำรองการตั้งค่าเดิมบนเครื่องให้อัตโนมัติ',
    errors: {
      USER_CODE_REQUIRED: 'กรุณากรอกรหัสยืนยัน 8 หลักที่แสดงบนอุปกรณ์ของคุณ',
      USER_CODE_MISMATCH:
        'รหัสยืนยันไม่ตรงกับคำขอนี้ กรุณาตรวจสอบรหัส 8 หลักบนหน้าจออุปกรณ์แล้วลองอีกครั้ง',
      COHORT_EXPIRED: 'ช่วงเวลาสิทธิ์ของโครงการสิ้นสุดลงแล้ว กรุณาติดต่อผู้ประสานงานเพื่อต่ออายุ',
      ENROLLMENT_EXPIRED:
        'คำขอเชื่อมต่อนี้หมดอายุแล้ว (จำกัดเวลา 10 นาที) กรุณาเริ่มเข้าสู่ระบบใหม่จากอุปกรณ์ของคุณ',
      ENROLLMENT_ALREADY_PROCESSED: 'คำขอเชื่อมต่ออุปกรณ์นี้ได้รับการดำเนินการไปแล้ว',
      ENROLLMENT_NOT_FOUND:
        'ไม่พบคำขอเชื่อมต่อที่รอดำเนินการ กรุณาตรวจสอบรหัสหรือเริ่มเข้าสู่ระบบใหม่จากอุปกรณ์ของคุณ',
      BROKER_DISABLED: 'หน่วยงานปิดการใช้งานการเชื่อมต่ออุปกรณ์อยู่ในขณะนี้',
      USER_INACTIVE: 'บัญชีของคุณไม่ได้เปิดใช้งาน จึงไม่สามารถอนุมัติอุปกรณ์ใหม่ได้',
      UNAUTHENTICATED:
        'เซสชันเบราว์เซอร์หมดอายุ กรุณาเข้าสู่ระบบอีกครั้งก่อนอนุมัติอุปกรณ์นี้',
      generic: 'ไม่สามารถอนุมัติอุปกรณ์นี้ได้ กรุณาลองอีกครั้ง',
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
  const startDay = Math.min(28, Math.max(1, Math.round(billingCycleStartDay || 1)));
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
    const isBeforeStartDay = d < startDay;
    const nextMonthUtc = new Date(
      Date.UTC(y, isBeforeStartDay ? m - 1 : m, startDay, 12, 0, 0),
    );
    const dateLabel = new Intl.DateTimeFormat(locale === 'th' ? 'th-TH' : 'en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(nextMonthUtc);
    return { dateLabel, timeZone: safeTz };
  } catch {
    const now = new Date();
    const nextMonthUtc = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, startDay, 12, 0, 0),
    );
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
    'rounded px-2.5 py-1 text-caption font-semibold bg-card text-ink shadow-[var(--shadow-ledger)] transition-colors';
  const idleCls =
    'rounded px-2.5 py-1 text-caption font-medium text-mid hover:text-ink transition-colors';

  return createElement(
    'div',
    {
      role: 'group',
      'aria-label': label,
      'data-testid': 'portal-locale-toggle',
      className: `inline-flex items-center rounded-lg border border-line bg-well p-0.5 ${className}`.trim(),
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
