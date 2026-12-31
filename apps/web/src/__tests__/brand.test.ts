import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  BRAND_LONG_NAME,
  BRAND_NAME,
  BRAND_PRIMARY,
  BRAND_SECONDARY,
  EXTENSION_DISPLAY_NAME,
  formatPageTitle,
} from '@agy/shared';
import { BrandMark } from '../components/auth/AuthShell';
import { DeviceApprovalCard } from '../components/DeviceApprovalCard';
import { ThemeProvider } from '../components/ThemeProvider';
import { ToastProvider } from '../components/ToastProvider';
import { EN_COPY } from '../i18n/copy.en';
import { TH_COPY } from '../i18n/copy.th';

const stripTags = (html: string): string => html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

function collectStringLeaves(value: unknown, path: string): Array<{ path: string; value: string }> {
  if (typeof value === 'string') return [{ path, value }];
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, child]) => collectStringLeaves(child, `${path}.${key}`));
  }
  return [];
}

describe('AI Enterprise Gateway web brand contract', () => {
  it('exports the canonical brand constants and formats page titles', () => {
    expect(BRAND_PRIMARY).toBe('AI Enterprise');
    expect(BRAND_SECONDARY).toBe('Gateway');
    expect(BRAND_NAME).toBe('AI Enterprise Gateway');
    expect(BRAND_LONG_NAME).toBe('AI Enterprise Gateway');
    expect(EXTENSION_DISPLAY_NAME).toBe('AI Enterprise Gateway');

    expect(formatPageTitle()).toBe(BRAND_NAME);
    expect(formatPageTitle(null)).toBe(BRAND_NAME);
    expect(formatPageTitle('')).toBe(BRAND_NAME);
    expect(formatPageTitle('   ')).toBe(BRAND_NAME);
    expect(formatPageTitle('Costs')).toBe(`Costs · ${BRAND_NAME}`);
    expect(formatPageTitle('  Costs  ')).toBe(`Costs · ${BRAND_NAME}`);
    expect(formatPageTitle(`Sign in to ${BRAND_NAME}`)).toBe(`Sign in to ${BRAND_NAME}`);
  });

  it('uses the brand-mark favicon and canonical title in index.html', () => {
    const html = readFileSync(resolve(import.meta.dirname, '../../index.html'), 'utf8');
    const titleMatch = html.match(/<title>([^<]*)<\/title>/);
    expect(titleMatch?.[1]).toBe(BRAND_NAME);
    expect(html).toContain('href="/brand-mark.svg"');
    expect(html).not.toContain('antigravity.svg');
    expect(html).not.toContain('Antigravity FinOps');
  });

  it('renders BrandMark and DeviceApprovalCard with PlatformLogo, scoped gradient IDs, and no Antigravity FinOps text', () => {
    const defaultHtml = renderToStaticMarkup(createElement(BrandMark));
    expect(defaultHtml).toContain('viewBox="0 0 24 24"');
    expect(defaultHtml).toContain('aeg-grad-');
    expect(defaultHtml).not.toContain('<title>');
    expect(defaultHtml).not.toContain('Antigravity FinOps');
    expect(stripTags(defaultHtml)).toContain('AI Enterprise Gateway');

    const compactHtml = renderToStaticMarkup(
      createElement(BrandMark, { size: 22, hideNameOnMobile: false, compact: true }),
    );
    expect(stripTags(compactHtml)).toBe('AI Enterprise Gateway');
    expect(compactHtml).not.toContain('Antigravity FinOps');

    const pairHtml = renderToStaticMarkup(
      createElement(Fragment, null, createElement(BrandMark), createElement(BrandMark)),
    );
    const gradIds = [...pairHtml.matchAll(/id="(aeg-grad-[^"]+)"/g)].map((m) => m[1]);
    expect(gradIds).toHaveLength(2);
    expect(new Set(gradIds).size).toBe(2);

    const approvalHtml = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        null,
        createElement(
          ToastProvider,
          null,
          createElement(DeviceApprovalCard, {
            userEmail: 'dev@acme.example',
            onDone: () => {},
          }),
        ),
      ),
    );
    expect(approvalHtml).toContain('aeg-grad-');
    expect(approvalHtml).not.toContain('Antigravity FinOps');
    expect(stripTags(approvalHtml)).toContain('AI Enterprise Gateway');
  });

  it('uses BRAND_NAME across EN and TH authGate copy without legacy branding, exclamation marks, or em-dashes', () => {
    for (const [locale, authGate] of [
      ['en', EN_COPY.authGate],
      ['th', TH_COPY.authGate],
    ] as const) {
      expect(authGate.ssoTitle, `${locale}.ssoTitle`).toContain(BRAND_NAME);
      expect(authGate.localSignInTitle, `${locale}.localSignInTitle`).toContain(BRAND_NAME);
      expect(authGate.footerSecurity, `${locale}.footerSecurity`).toContain(BRAND_NAME);

      for (const { path, value } of collectStringLeaves(authGate, `${locale}.authGate`)) {
        expect(value, path).not.toContain('Antigravity FinOps');
        expect(value, path).not.toContain('Sign in to Antigravity');
        expect(value, path).not.toContain('เข้าสู่ระบบ Antigravity');
        expect(value, path).not.toMatch(/[!—]/);
      }
    }

    const enLeaves = collectStringLeaves(EN_COPY.authGate, 'authGate');
    const thLeaves = collectStringLeaves(TH_COPY.authGate, 'authGate');
    expect(thLeaves.map((l) => l.path)).toEqual(enLeaves.map((l) => l.path));
    for (let i = 0; i < enLeaves.length; i += 1) {
      const enVars = enLeaves[i].value.match(/\{\w+\}/g) ?? [];
      const thVars = thLeaves[i].value.match(/\{\w+\}/g) ?? [];
      expect(thVars, enLeaves[i].path).toEqual(enVars);
    }
  });
});
