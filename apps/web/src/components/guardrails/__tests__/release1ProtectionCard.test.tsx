import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_OPS_SETTINGS,
  getRoleCapabilities,
  type OpsCapabilities,
  type OpsSettings,
  type UserRole,
} from '@agy/shared';
import { RouterProvider } from '../../../router';
import { SessionContext, type Session } from '../../../session';
import { ToastProvider } from '../../ToastProvider';
import { ProtectionCard, TOOL_RESULT_PI_ACTIONS } from '../ProtectionCard';

const originalWindow = (globalThis as { window?: unknown }).window;

beforeEach(() => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { pathname: '/guardrails', search: '', hash: '', origin: 'https://portal.acme.example' },
      addEventListener: () => {},
      removeEventListener: () => {},
      history: { pushState: () => {}, replaceState: () => {} },
    },
  });
});

afterEach(() => {
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: originalWindow,
    });
  }
});

function makeSettings(overrides: Partial<OpsSettings> = {}): OpsSettings {
  return {
    ...DEFAULT_OPS_SETTINGS,
    modelArmorMode: 'enforce_mask',
    modelArmorTemplateId: 'projects/acme-prod/locations/asia-southeast1/templates/default',
    updatedAt: '2026-12-30T00:00:00.000Z',
    ...overrides,
  };
}

function makeSession(role: UserRole = 'org_admin'): Session {
  const capabilities: OpsCapabilities = {
    authMode: 'oidc_sso',
    seedMode: 'bootstrap',
    enableGatewaySimulator: false,
    liveGatewayConnected: true,
    telemetrySource: 'sql',
    socViewerEnabled: true,
    billingExportConfigured: false,
    selfServeInviteRequired: false,
    onboardingCompleted: true,
    activeIdpProvider: 'entra_id',
    oidcSsoReady: true,
    oidcProviderLabel: 'Acme SSO',
    unmappedUserPolicy: 'deny',
    allowLocalSelfRegistration: false,
    bootstrapAdminRetired: true,
    modelGardenMaasOnly: true,
    allowPhase1StaticKeys: false,
    activePhase1KeyCount: 0,
  };
  return {
    capabilities,
    whoAmI: {
      authenticated: true,
      authSource: 'oidc',
      email: `${role}@acme.example`,
      user: null,
      canSelfEnroll: false,
      defaultTeamId: null,
      onboardingCompleted: true,
    },
    health: null,
    authMethods: null,
    authMethod: 'oidc',
    localAuthEnabled: false,
    role,
    can: getRoleCapabilities(role),
    access: {
      role,
      canTestModels: true,
      modelGardenMaasOnly: true,
      allowPhase1StaticKeys: false,
      activePhase1KeyCount: 0,
    },
    userId: `usr-${role}`,
    email: `${role}@acme.example`,
    teamId: 'team-1',
    buId: 'bu-1',
    tree: null,
    treeError: null,
    reloadTree: async () => {},
    inboxCounts: null,
    refreshInbox: () => {},
    refresh: async () => {},
    setupFinished: true,
    openSetup: null,
    restartSetup: null,
  };
}

function renderCard(element: ReactElement, role: UserRole = 'org_admin'): string {
  return renderToStaticMarkup(
    createElement(
      RouterProvider,
      null,
      createElement(
        ToastProvider,
        null,
        createElement(SessionContext.Provider, { value: makeSession(role) }, element),
      ),
    ),
  );
}

describe('Release 1 Item #6: ProtectionCard tool-result prompt-injection toggle', () => {
  it('defaults to leave_out when modelArmorToolResultPiAction is omitted and renders exact copy', () => {
    const settings = makeSettings();
    delete settings.modelArmorToolResultPiAction;

    const html = renderCard(
      createElement(ProtectionCard, {
        settings,
        canEdit: true,
        onSaved: () => {},
        onStale: async () => {},
      }),
    );

    expect(TOOL_RESULT_PI_ACTIONS.map((a) => a.id)).toEqual(['leave_out', 'stop_call']);
    expect(html).toContain('When a file or tool output looks like an attack');
    expect(html).toContain('Leave the text out');
    expect(html).toContain('Stop the call');
    expect(html).toContain(
      'The person can keep going when text is left out. What a person types directly is still stopped.',
    );
    expect(html).toMatch(/id="tool-result-pi-action-leave_out"[^>]*aria-checked="true"/);
    expect(html).toMatch(/id="tool-result-pi-action-stop_call"[^>]*aria-checked="false"/);
  });

  it('marks stop_call active when configured and renders read-only pill for non-editors', () => {
    const editHtml = renderCard(
      createElement(ProtectionCard, {
        settings: makeSettings({ modelArmorToolResultPiAction: 'stop_call' }),
        canEdit: true,
        onSaved: () => {},
        onStale: async () => {},
      }),
    );
    expect(editHtml).toMatch(/id="tool-result-pi-action-leave_out"[^>]*aria-checked="false"/);
    expect(editHtml).toMatch(/id="tool-result-pi-action-stop_call"[^>]*aria-checked="true"/);

    const readOnlyHtml = renderCard(
      createElement(ProtectionCard, {
        settings: makeSettings({ modelArmorToolResultPiAction: 'stop_call' }),
        canEdit: false,
        onSaved: () => {},
        onStale: async () => {},
      }),
      'bu_admin',
    );
    expect(readOnlyHtml).toContain('data-testid="tool-result-pi-action-readonly"');
    expect(readOnlyHtml).toContain('Stop the call');
    expect(readOnlyHtml).not.toContain('data-testid="tool-result-pi-action-group"');
  });

  it('submits modelArmorToolResultPiAction inside saveSettings', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../ProtectionCard.tsx'), 'utf8');
    expect(src).toContain('modelArmorToolResultPiAction: draft.modelArmorToolResultPiAction');
  });
});
