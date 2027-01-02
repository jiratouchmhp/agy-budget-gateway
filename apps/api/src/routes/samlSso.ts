import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { SignJWT, jwtVerify } from 'jose';
import {
  DEFAULT_DOWNGRADE_MAP,
  isSafeHttpsIssuerUrl,
  type IdpConfig,
  type IdpSourceConfig,
  type User,
} from '@agy/shared';
import { isStandaloneIdpProvider } from '../config.js';
import { loadStarterBootstrapConfig } from '../db/bootstrap.js';
import {
  idpSourceToConfig,
  isEmailDomainAllowedForSource,
  isExplicitPlatformManagedMode,
  linkLocalUserToExternalIdpSource,
  resolveCanonicalUserForSource,
  resolveEffectiveRoleManagementMode,
  resolveMultiSourceMembershipChange,
} from '../services/multiIdpUserResolver.js';
import {
  buildSessionCookieHeader,
  createSessionToken,
  parseCookieHeader,
} from '../services/sessionAuth.js';
import {
  deriveControlPlaneOrigin,
  getAuthenticatedUser,
  getIapIdentity,
  isCohortExpired,
  recordAdminAudit,
  resolveAllowlistedServiceAccountUser,
  wouldLeaveZeroActiveOrgAdmins,
  type AppServices,
} from './context.js';
import { sanitizeSameOriginReturnTo } from './oidcSso.js';

export const SAML_STATE_COOKIE_NAME = 'agy_saml_state';
const SAML_STATE_TTL_SECONDS = 10 * 60;
const SAML_STATE_ISSUER = 'agy-control-plane';
const SAML_STATE_AUDIENCE = 'agy-saml-state';
const SAML_CLOCK_SKEW_MS = 120 * 1000;
const SAML_DEFAULT_REPLAY_TTL_SECONDS = 15 * 60;
const SAML_MIN_REPLAY_TTL_SECONDS = 5 * 60;
const SAML_MAX_REPLAY_TTL_SECONDS = 24 * 60 * 60;
const SAML_MAX_REPLAY_RECORD_TTL_SECONDS =
  SAML_MAX_REPLAY_TTL_SECONDS + Math.ceil(SAML_CLOCK_SKEW_MS / 1000);
export const SAML_MAX_XML_DEPTH = 64;
export const SAML_MAX_XML_NODES = 10_000;

const SAML_STATUS_SUCCESS = 'urn:oasis:names:tc:SAML:2.0:status:Success';
const SAML_CM_BEARER = 'urn:oasis:names:tc:SAML:2.0:cm:bearer';
const XMLDSIG_NS = 'http://www.w3.org/2000/09/xmldsig#';
const EXC_C14N_ALG = 'http://www.w3.org/2001/10/xml-exc-c14n#';

interface SamlStatePayload {
  sourceId: string;
  requestId: string;
  mode: 'login' | 'test';
  returnTo: string;
  initiatorUserId: string | null;
}

export interface SamlParsedAssertion {
  statusCode: string | null;
  issuer: string | null;
  assertionIssuer?: string | null;
  responseIssuer?: string | null;
  assertionId: string | null;
  responseId: string | null;
  nameId: string | null;
  email: string | null;
  displayName: string | null;
  groups: string[];
  audience: string | null;
  audiences: string[];
  audienceRestrictions: string[][];
  notBefore: string | null;
  notOnOrAfter: string | null;
  conditionsNotOnOrAfter?: string | null;
  subjectConfirmationNotOnOrAfter?: string | null;
  subjectConfirmationNotBefore?: string | null;
  notOnOrAfterInvalid?: boolean;
  notBeforeInvalid?: boolean;
  subjectConfirmationMethod?: string | null;
  inResponseTo: string | null;
  assertionInResponseTo?: string | null;
  responseInResponseTo?: string | null;
  inResponseToConflict?: boolean;
  recipient?: string | null;
  destination: string | null;
}

// ---------------------------------------------------------------------------
// Minimal Strict XML DOM + W3C Exclusive XML Canonicalization 1.0 (Exc-C14N)
// ---------------------------------------------------------------------------

interface XmlAttr {
  name: string;
  prefix: string;
  localName: string;
  value: string;
}

interface XmlElementNode {
  type: 'element';
  tagName: string;
  prefix: string;
  localName: string;
  /** Namespace declarations explicitly present on this element (`""` = default `xmlns`) */
  nsDecls: Map<string, string>;
  /** Non-namespace attributes on this element */
  attrs: XmlAttr[];
  children: Array<XmlElementNode | XmlTextNode>;
  startOffset: number;
  endOffset: number;
  parent: XmlElementNode | null;
}

interface XmlTextNode {
  type: 'text';
  value: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(value: string): string {
  return value.replace(
    /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([a-zA-Z]+));/g,
    (full, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex) {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
      }
      if (dec) {
        const cp = Number.parseInt(dec, 10);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
      }
      switch (named) {
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        case 'amp':
          return '&';
        default:
          return full;
      }
    },
  );
}

function escapeC14nAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/"/g, '&quot;')
    .replace(/\t/g, '&#x9;')
    .replace(/\n/g, '&#xA;')
    .replace(/\r/g, '&#xD;');
}

function escapeC14nText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#xD;');
}

function splitQName(name: string): { prefix: string; localName: string } {
  const idx = name.indexOf(':');
  if (idx < 0) return { prefix: '', localName: name };
  return { prefix: name.slice(0, idx), localName: name.slice(idx + 1) };
}

/**
 * Iteratively verifies that raw XML contains no DTD/ENTITY declarations and does not exceed
 * maximum element nesting depth or total element/node count before DOM allocation or parsing.
 */
export function checkXmlSafetyLimits(
  rawXml: string,
  maxDepth = SAML_MAX_XML_DEPTH,
  maxNodes = SAML_MAX_XML_NODES,
): { ok: true } | { ok: false; reason: string } {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(rawXml)) {
    return { ok: false, reason: 'XML DTD/ENTITY declarations are forbidden in SAML XML' };
  }
  const len = rawXml.length;
  let i = 0;
  let depth = 0;
  let nodeCount = 0;
  while (i < len) {
    const lt = rawXml.indexOf('<', i);
    if (lt < 0) {
      if (depth > 0 && rawXml.slice(i).length > 0) {
        nodeCount += 1;
        if (nodeCount > maxNodes) {
          return { ok: false, reason: `SAML XML exceeds maximum node count (${maxNodes})` };
        }
      }
      break;
    }
    if (lt > i && depth > 0) {
      nodeCount += 1;
      if (nodeCount > maxNodes) {
        return { ok: false, reason: `SAML XML exceeds maximum node count (${maxNodes})` };
      }
    }
    if (rawXml.startsWith('<!--', lt)) {
      const end = rawXml.indexOf('-->', lt + 4);
      if (end < 0) return { ok: false, reason: 'Unterminated XML comment in SAML XML' };
      i = end + 3;
      continue;
    }
    if (rawXml.startsWith('<![CDATA[', lt)) {
      const end = rawXml.indexOf(']]>', lt + 9);
      if (end < 0) return { ok: false, reason: 'Unterminated XML CDATA section in SAML XML' };
      if (depth > 0) {
        nodeCount += 1;
        if (nodeCount > maxNodes) {
          return { ok: false, reason: `SAML XML exceeds maximum node count (${maxNodes})` };
        }
      }
      i = end + 3;
      continue;
    }
    if (rawXml.startsWith('<?', lt)) {
      const end = rawXml.indexOf('?>', lt + 2);
      if (end < 0) return { ok: false, reason: 'Unterminated XML processing instruction' };
      i = end + 2;
      continue;
    }
    if (rawXml.startsWith('<!', lt)) {
      return { ok: false, reason: 'XML DTD/ENTITY declarations are forbidden in SAML XML' };
    }
    if (rawXml[lt + 1] === '/') {
      const gt = rawXml.indexOf('>', lt + 2);
      if (gt < 0) return { ok: false, reason: 'Unterminated XML closing tag' };
      if (depth <= 0) return { ok: false, reason: 'Unbalanced XML closing tag' };
      depth -= 1;
      i = gt + 1;
      continue;
    }
    // Start tag: advance past quoted attribute values
    let cursor = lt + 1;
    let selfClosing = false;
    let closed = false;
    while (cursor < len) {
      const ch = rawXml[cursor];
      if (ch === '"' || ch === "'") {
        const endQuote = rawXml.indexOf(ch, cursor + 1);
        if (endQuote < 0) return { ok: false, reason: 'Unterminated XML attribute value' };
        cursor = endQuote + 1;
        continue;
      }
      if (ch === '/' && rawXml[cursor + 1] === '>') {
        selfClosing = true;
        cursor += 2;
        closed = true;
        break;
      }
      if (ch === '>') {
        cursor += 1;
        closed = true;
        break;
      }
      cursor += 1;
    }
    if (!closed) return { ok: false, reason: 'Unterminated XML start tag' };
    nodeCount += 1;
    if (nodeCount > maxNodes) {
      return { ok: false, reason: `SAML XML exceeds maximum node count (${maxNodes})` };
    }
    const nextDepth = depth + 1;
    if (nextDepth > maxDepth) {
      return { ok: false, reason: `SAML XML exceeds maximum nesting depth (${maxDepth})` };
    }
    if (!selfClosing) {
      depth = nextDepth;
    }
    i = cursor;
  }
  return { ok: true };
}

function parseXmlStrict(rawXml: string): XmlElementNode | null {
  if (!checkXmlSafetyLimits(rawXml).ok) {
    return null;
  }
  const xml = rawXml.replace(/\r\n?/g, '\n');
  let i = 0;
  const len = xml.length;
  const stack: XmlElementNode[] = [];
  let root: XmlElementNode | null = null;
  let nodeCount = 0;

  const appendText = (text: string) => {
    if (stack.length === 0) {
      if (text.trim().length > 0) {
        throw new Error('Unexpected character data outside XML root element');
      }
      return;
    }
    nodeCount += 1;
    if (nodeCount > SAML_MAX_XML_NODES) {
      throw new Error('SAML XML node limit exceeded');
    }
    stack[stack.length - 1].children.push({ type: 'text', value: unescapeXml(text) });
  };

  try {
    while (i < len) {
      const lt = xml.indexOf('<', i);
      if (lt < 0) {
        appendText(xml.slice(i));
        break;
      }
      if (lt > i) {
        appendText(xml.slice(i, lt));
      }

      if (xml.startsWith('<!--', lt)) {
        const end = xml.indexOf('-->', lt + 4);
        if (end < 0) return null;
        i = end + 3;
        continue;
      }
      if (xml.startsWith('<![CDATA[', lt)) {
        const end = xml.indexOf(']]>', lt + 9);
        if (end < 0) return null;
        if (stack.length > 0) {
          stack[stack.length - 1].children.push({
            type: 'text',
            value: xml.slice(lt + 9, end),
          });
        }
        i = end + 3;
        continue;
      }
      if (xml.startsWith('<?', lt)) {
        const end = xml.indexOf('?>', lt + 2);
        if (end < 0) return null;
        i = end + 2;
        continue;
      }
      if (xml.startsWith('<!', lt)) {
        // Forbid DOCTYPE / ENTITY / processing declarations
        return null;
      }

      if (xml[lt + 1] === '/') {
        const gt = xml.indexOf('>', lt + 2);
        if (gt < 0) return null;
        const closeName = xml.slice(lt + 2, gt).trim();
        const top = stack.pop();
        if (!top || top.tagName !== closeName) {
          return null;
        }
        top.endOffset = gt + 1;
        i = gt + 1;
        continue;
      }

      // Parse start tag (respecting quoted attribute values that may contain `>`)
      let cursor = lt + 1;
      while (cursor < len && !/[\s/>]/.test(xml[cursor])) {
        cursor += 1;
      }
      const tagName = xml.slice(lt + 1, cursor);
      if (!tagName || !/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(tagName)) {
        return null;
      }

      const nsDecls = new Map<string, string>();
      const seenAttrNames = new Set<string>();
      const attrs: XmlAttr[] = [];
      let selfClosing = false;

      while (cursor < len) {
        while (cursor < len && /\s/.test(xml[cursor])) cursor += 1;
        if (cursor >= len) return null;
        if (xml[cursor] === '>') {
          cursor += 1;
          break;
        }
        if (xml[cursor] === '/' && xml[cursor + 1] === '>') {
          selfClosing = true;
          cursor += 2;
          break;
        }

        const attrNameStart = cursor;
        while (cursor < len && !/[\s=/>]/.test(xml[cursor])) cursor += 1;
        const attrName = xml.slice(attrNameStart, cursor);
        if (!attrName) return null;
        while (cursor < len && /\s/.test(xml[cursor])) cursor += 1;
        if (xml[cursor] !== '=') return null;
        cursor += 1;
        while (cursor < len && /\s/.test(xml[cursor])) cursor += 1;
        const quote = xml[cursor];
        if (quote !== '"' && quote !== "'") return null;
        cursor += 1;
        const valStart = cursor;
        const valEnd = xml.indexOf(quote, valStart);
        if (valEnd < 0) return null;
        const rawVal = xml.slice(valStart, valEnd);
        cursor = valEnd + 1;

        const attrVal = unescapeXml(rawVal);
        if (attrName === 'xmlns') {
          if (nsDecls.has('')) return null;
          nsDecls.set('', attrVal);
        } else if (attrName.startsWith('xmlns:')) {
          const nsPrefix = attrName.slice(6);
          if (nsDecls.has(nsPrefix)) return null;
          nsDecls.set(nsPrefix, attrVal);
        } else {
          // XML 1.0 well-formedness forbids duplicate attributes on the same element
          // (blocks parser-differential attacks like `<saml:Assertion ID="a" ID="b">`).
          if (seenAttrNames.has(attrName)) return null;
          seenAttrNames.add(attrName);
          const { prefix, localName } = splitQName(attrName);
          attrs.push({ name: attrName, prefix, localName, value: attrVal });
        }
      }

      const { prefix, localName } = splitQName(tagName);
      const parent = stack.length > 0 ? stack[stack.length - 1] : null;
      nodeCount += 1;
      if (nodeCount > SAML_MAX_XML_NODES || stack.length + 1 > SAML_MAX_XML_DEPTH) {
        return null;
      }
      const node: XmlElementNode = {
        type: 'element',
        tagName,
        prefix,
        localName,
        nsDecls,
        attrs,
        children: [],
        startOffset: lt,
        endOffset: cursor,
        parent,
      };

      if (parent) {
        parent.children.push(node);
      } else {
        if (root !== null) {
          // Multiple root elements are invalid XML
          return null;
        }
        root = node;
      }

      if (!selfClosing) {
        stack.push(node);
      }
      i = cursor;
    }

    if (stack.length !== 0 || !root) {
      return null;
    }
    return root;
  } catch {
    return null;
  }
}

function getInScopeNamespaces(node: XmlElementNode): Map<string, string> {
  const chain: XmlElementNode[] = [];
  let cur: XmlElementNode | null = node;
  while (cur) {
    chain.push(cur);
    cur = cur.parent;
  }
  const nsMap = new Map<string, string>();
  for (let idx = chain.length - 1; idx >= 0; idx -= 1) {
    for (const [k, v] of chain[idx].nsDecls.entries()) {
      nsMap.set(k, v);
    }
  }
  return nsMap;
}

/**
 * Serializes an XML element subtree using W3C Exclusive XML Canonicalization 1.0
 * (`http://www.w3.org/2001/10/xml-exc-c14n#`), optionally omitting a specific child node
 * (for the enveloped-signature transform) and honoring `InclusiveNamespaces PrefixList`.
 */
export function canonicalizeExclusiveC14n(
  node: XmlElementNode,
  options: {
    omitNode?: XmlElementNode | null;
    inclusivePrefixes?: ReadonlySet<string>;
  } = {},
): string {
  const initialInScope = node.parent ? getInScopeNamespaces(node.parent) : new Map<string, string>();
  const inclusivePrefixes = options.inclusivePrefixes ?? new Set<string>();

  const renderElement = (
    el: XmlElementNode,
    parentInScope: Map<string, string>,
    renderedNs: Map<string, string>,
  ): string => {
    const currentInScope = new Map<string, string>(parentInScope);
    for (const [k, v] of el.nsDecls.entries()) {
      currentInScope.set(k, v);
    }

    // Visibly utilized prefixes on this element + any requested InclusiveNamespaces prefixes
    const neededPrefixes = new Set<string>();
    neededPrefixes.add(el.prefix);
    for (const attr of el.attrs) {
      if (attr.prefix && attr.prefix !== 'xml') {
        neededPrefixes.add(attr.prefix);
      }
    }
    for (const p of inclusivePrefixes) {
      const normalized = p === '#default' ? '' : p;
      if (currentInScope.has(normalized)) {
        neededPrefixes.add(normalized);
      }
    }

    const nsToEmit: Array<[string, string]> = [];
    const nextRenderedNs = new Map<string, string>(renderedNs);

    for (const prefix of neededPrefixes) {
      if (prefix === 'xml') continue;
      const uri = currentInScope.get(prefix);
      if (uri === undefined) {
        // Default namespace undeclared when previously rendered non-empty
        if (prefix === '' && (renderedNs.get('') ?? '') !== '') {
          nsToEmit.push(['', '']);
          nextRenderedNs.set('', '');
        }
        continue;
      }
      const alreadyRendered = renderedNs.get(prefix);
      if (alreadyRendered !== uri) {
        if (prefix === '' && uri === '' && alreadyRendered === undefined) {
          continue;
        }
        nsToEmit.push([prefix, uri]);
        nextRenderedNs.set(prefix, uri);
      }
    }

    nsToEmit.sort((a, b) => {
      if (a[0] === '') return -1;
      if (b[0] === '') return 1;
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });

    const sortedAttrs = [...el.attrs].sort((a, b) => {
      const nsA = a.prefix ? (currentInScope.get(a.prefix) ?? '') : '';
      const nsB = b.prefix ? (currentInScope.get(b.prefix) ?? '') : '';
      if (nsA !== nsB) return nsA < nsB ? -1 : 1;
      return a.localName < b.localName ? -1 : a.localName > b.localName ? 1 : 0;
    });

    let out = `<${el.tagName}`;
    for (const [prefix, uri] of nsToEmit) {
      const attrName = prefix === '' ? 'xmlns' : `xmlns:${prefix}`;
      out += ` ${attrName}="${escapeC14nAttr(uri)}"`;
    }
    for (const attr of sortedAttrs) {
      out += ` ${attr.name}="${escapeC14nAttr(attr.value)}"`;
    }
    out += '>';

    for (const child of el.children) {
      if (child === options.omitNode) continue;
      if (child.type === 'text') {
        out += escapeC14nText(child.value);
      } else {
        out += renderElement(child, currentInScope, nextRenderedNs);
      }
    }

    out += `</${el.tagName}>`;
    return out;
  };

  return renderElement(node, initialInScope, new Map<string, string>());
}

function getElementAttr(el: XmlElementNode, localName: string): string | null {
  const lower = localName.toLowerCase();
  const found = el.attrs.find(
    (a) => a.localName.toLowerCase() === lower || a.name.toLowerCase() === lower,
  );
  return found ? found.value.trim() || null : null;
}

function getElementText(el: XmlElementNode): string {
  let out = '';
  for (const child of el.children) {
    if (child.type === 'text') {
      out += child.value;
    } else {
      out += getElementText(child);
    }
  }
  return out;
}

function findDirectChildren(el: XmlElementNode, localName: string): XmlElementNode[] {
  const lower = localName.toLowerCase();
  return el.children.filter(
    (c): c is XmlElementNode => c.type === 'element' && c.localName.toLowerCase() === lower,
  );
}

function findFirstDescendant(el: XmlElementNode, localName: string): XmlElementNode | null {
  const lower = localName.toLowerCase();
  for (const child of el.children) {
    if (child.type !== 'element') continue;
    if (child.localName.toLowerCase() === lower) return child;
    const nested = findFirstDescendant(child, localName);
    if (nested) return nested;
  }
  return null;
}

function findAllDescendants(el: XmlElementNode, localName: string): XmlElementNode[] {
  const lower = localName.toLowerCase();
  const matches: XmlElementNode[] = [];
  const walk = (node: XmlElementNode) => {
    for (const child of node.children) {
      if (child.type !== 'element') continue;
      if (child.localName.toLowerCase() === lower) {
        matches.push(child);
      }
      walk(child);
    }
  };
  walk(el);
  return matches;
}

function walkElements(root: XmlElementNode, visit: (el: XmlElementNode) => void): void {
  visit(root);
  for (const child of root.children) {
    if (child.type === 'element') {
      walkElements(child, visit);
    }
  }
}

function parseInclusivePrefixList(parentEl: XmlElementNode | null): Set<string> {
  const prefixes = new Set<string>();
  if (!parentEl) return prefixes;
  const incNode = findFirstDescendant(parentEl, 'InclusiveNamespaces');
  if (!incNode) return prefixes;
  const rawList = getElementAttr(incNode, 'PrefixList') ?? '';
  for (const token of rawList.split(/\s+/)) {
    const trimmed = token.trim();
    if (trimmed) prefixes.add(trimmed);
  }
  return prefixes;
}

function extractSamlClaimsFromVerifiedDom(
  responseEl: XmlElementNode,
  assertionEl: XmlElementNode,
): SamlParsedAssertion {
  const statusEl = findFirstDescendant(responseEl, 'Status');
  const statusCodeEl = statusEl ? findFirstDescendant(statusEl, 'StatusCode') : null;
  const statusCode = statusCodeEl ? getElementAttr(statusCodeEl, 'Value') : null;

  const assertionIssuerEl = findDirectChildren(assertionEl, 'Issuer')[0] ?? null;
  const responseIssuerEl = findDirectChildren(responseEl, 'Issuer')[0] ?? null;
  const assertionIssuer = assertionIssuerEl ? getElementText(assertionIssuerEl).trim() || null : null;
  const responseIssuer = responseIssuerEl ? getElementText(responseIssuerEl).trim() || null : null;
  const issuer = assertionIssuer ?? responseIssuer ?? null;

  const subjectEl = findDirectChildren(assertionEl, 'Subject')[0] ?? null;
  const nameIdEl = subjectEl ? findDirectChildren(subjectEl, 'NameID')[0] ?? findFirstDescendant(subjectEl, 'NameID') : null;
  const nameId = nameIdEl ? getElementText(nameIdEl).trim() || null : null;

  const subjConfEls = subjectEl ? findDirectChildren(subjectEl, 'SubjectConfirmation') : [];
  const bearerSubjConfEl =
    subjConfEls.find((el) => getElementAttr(el, 'Method') === SAML_CM_BEARER) ??
    subjConfEls[0] ??
    null;
  const subjectConfirmationMethod = bearerSubjConfEl
    ? getElementAttr(bearerSubjConfEl, 'Method')
    : null;
  const subjConfDataEl = bearerSubjConfEl
    ? (findDirectChildren(bearerSubjConfEl, 'SubjectConfirmationData')[0] ?? null)
    : null;

  const conditionsEl = findDirectChildren(assertionEl, 'Conditions')[0] ?? null;
  const audienceRestrictions: string[][] = [];
  if (conditionsEl) {
    const restrictionEls = findDirectChildren(conditionsEl, 'AudienceRestriction');
    for (const rEl of restrictionEls) {
      const auds = findDirectChildren(rEl, 'Audience')
        .map((el) => getElementText(el).trim())
        .filter(Boolean);
      if (auds.length > 0) {
        audienceRestrictions.push(auds);
      }
    }
    if (audienceRestrictions.length === 0) {
      const fallbackAuds = findAllDescendants(conditionsEl, 'Audience')
        .map((el) => getElementText(el).trim())
        .filter(Boolean);
      if (fallbackAuds.length > 0) {
        audienceRestrictions.push(fallbackAuds);
      }
    }
  }
  const audiences = Array.from(new Set(audienceRestrictions.flat()));
  const audience = audiences[0] ?? null;

  const conditionsNotBefore = conditionsEl ? getElementAttr(conditionsEl, 'NotBefore') : null;
  const subjectConfirmationNotBefore = subjConfDataEl
    ? getElementAttr(subjConfDataEl, 'NotBefore')
    : null;
  const conditionsNotOnOrAfter = conditionsEl ? getElementAttr(conditionsEl, 'NotOnOrAfter') : null;
  const subjectConfirmationNotOnOrAfter = subjConfDataEl
    ? getElementAttr(subjConfDataEl, 'NotOnOrAfter')
    : null;

  let notBeforeInvalid = false;
  let notBefore: string | null = null;
  let maxNotBeforeMs = -Infinity;
  for (const rawNb of [conditionsNotBefore, subjectConfirmationNotBefore]) {
    if (!rawNb) continue;
    const ms = Date.parse(rawNb);
    if (!Number.isFinite(ms)) {
      notBeforeInvalid = true;
    } else if (ms > maxNotBeforeMs) {
      maxNotBeforeMs = ms;
      notBefore = rawNb;
    }
  }

  let notOnOrAfterInvalid = false;
  let notOnOrAfter: string | null = null;
  let minNotOnOrAfterMs = Infinity;
  for (const rawNoa of [conditionsNotOnOrAfter, subjectConfirmationNotOnOrAfter]) {
    if (!rawNoa) continue;
    const ms = Date.parse(rawNoa);
    if (!Number.isFinite(ms)) {
      notOnOrAfterInvalid = true;
    } else if (ms < minNotOnOrAfterMs) {
      minNotOnOrAfterMs = ms;
      notOnOrAfter = rawNoa;
    }
  }

  const responseInResponseTo = getElementAttr(responseEl, 'InResponseTo');
  const assertionInResponseTo = subjConfDataEl
    ? getElementAttr(subjConfDataEl, 'InResponseTo')
    : null;
  const inResponseToConflict = Boolean(
    responseInResponseTo &&
      assertionInResponseTo &&
      responseInResponseTo !== assertionInResponseTo,
  );
  // Prefer the assertion-level SubjectConfirmationData@InResponseTo (cryptographically bound
  // whenever <Assertion> is signed) over the outer <Response@InResponseTo>.
  const inResponseTo = assertionInResponseTo ?? responseInResponseTo;
  const recipient = subjConfDataEl ? getElementAttr(subjConfDataEl, 'Recipient') : null;

  const destination = getElementAttr(responseEl, 'Destination');
  const assertionId = getElementAttr(assertionEl, 'ID');
  const responseId = getElementAttr(responseEl, 'ID');

  const attrMap = new Map<string, string[]>();
  const attrStatements = findDirectChildren(assertionEl, 'AttributeStatement');
  for (const stmt of attrStatements) {
    for (const attrEl of findDirectChildren(stmt, 'Attribute')) {
      const attrName = (getElementAttr(attrEl, 'Name') ?? '').toLowerCase();
      if (!attrName) continue;
      const values: string[] = [];
      for (const valEl of findDirectChildren(attrEl, 'AttributeValue')) {
        const text = getElementText(valEl).trim();
        if (text) values.push(text);
      }
      if (values.length > 0) {
        const existing = attrMap.get(attrName) ?? [];
        existing.push(...values);
        attrMap.set(attrName, existing);
      }
    }
  }

  const pickFirstAttr = (keys: string[]): string | null => {
    for (const k of keys) {
      const vals = attrMap.get(k.toLowerCase());
      if (vals && vals.length > 0) return vals[0];
    }
    return null;
  };
  const pickAllAttrs = (keys: string[]): string[] => {
    const out: string[] = [];
    for (const k of keys) {
      const vals = attrMap.get(k.toLowerCase());
      if (vals) out.push(...vals);
    }
    return Array.from(new Set(out));
  };

  const email =
    pickFirstAttr([
      'email',
      'mail',
      'emailaddress',
      'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
      'urn:oid:0.9.2342.19200300.100.1.3',
    ]) ?? (nameId && nameId.includes('@') ? nameId : null);

  const displayName = pickFirstAttr([
    'displayname',
    'name',
    'cn',
    'fullname',
    'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name',
    'http://schemas.microsoft.com/identity/claims/displayname',
  ]);

  const groups = pickAllAttrs([
    'groups',
    'group',
    'memberof',
    'http://schemas.microsoft.com/ws/2008/06/identity/claims/groups',
    'http://schemas.xmlsoap.org/claims/group',
  ]);

  return {
    statusCode,
    issuer,
    assertionIssuer,
    responseIssuer,
    assertionId,
    responseId,
    nameId,
    email: email ? email.trim().toLowerCase() : null,
    displayName,
    groups,
    audience,
    audiences,
    audienceRestrictions,
    notBefore,
    notOnOrAfter,
    conditionsNotOnOrAfter,
    subjectConfirmationNotOnOrAfter,
    subjectConfirmationNotBefore,
    notOnOrAfterInvalid,
    notBeforeInvalid,
    subjectConfirmationMethod,
    inResponseTo,
    assertionInResponseTo,
    responseInResponseTo,
    inResponseToConflict,
    recipient,
    destination,
  };
}

function mapXmlDigestAlg(uri: string | null): 'sha256' | 'sha384' | 'sha512' | null {
  const u = (uri ?? '').trim().toLowerCase();
  if (u.endsWith('#sha256') || u === 'http://www.w3.org/2001/04/xmlenc#sha256') return 'sha256';
  if (u.endsWith('#sha384')) return 'sha384';
  if (u.endsWith('#sha512')) return 'sha512';
  // Explicitly reject legacy SHA-1 XML digest algorithms (#sha1)
  return null;
}

function mapXmlSigAlg(
  uri: string | null,
): { nodeAlg: 'RSA-SHA256' | 'RSA-SHA384' | 'RSA-SHA512' | 'SHA256'; isEcdsa: boolean } | null {
  const u = (uri ?? '').trim().toLowerCase();
  if (u.endsWith('#rsa-sha256')) return { nodeAlg: 'RSA-SHA256', isEcdsa: false };
  if (u.endsWith('#rsa-sha384')) return { nodeAlg: 'RSA-SHA384', isEcdsa: false };
  if (u.endsWith('#rsa-sha512')) return { nodeAlg: 'RSA-SHA512', isEcdsa: false };
  if (u.endsWith('#ecdsa-sha256')) return { nodeAlg: 'SHA256', isEcdsa: true };
  // Explicitly reject legacy SHA-1 XML signature algorithms (#rsa-sha1, #dsa-sha1, #ecdsa-sha1)
  return null;
}

type ResolvedCertKeyResult =
  | { ok: true; publicKey: crypto.KeyObject }
  | {
      ok: false;
      code: 'INVALID_SAML_SIGNATURE' | 'SAML_CERT_EXPIRED' | 'SAML_CERT_NOT_YET_VALID';
      reason: string;
    };

function resolvePublicKeyFromCertPem(certPem: string): ResolvedCertKeyResult {
  const trimmed = certPem.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: 'INVALID_SAML_SIGNATURE',
      reason: 'Configured SAML X.509 certificate PEM is invalid',
    };
  }
  try {
    if (trimmed.includes('BEGIN CERTIFICATE')) {
      const cert = new crypto.X509Certificate(trimmed);
      const validFromMs = Date.parse(cert.validFrom);
      const validToMs = Date.parse(cert.validTo);
      const nowMs = Date.now();
      if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs)) {
        return {
          ok: false,
          code: 'INVALID_SAML_SIGNATURE',
          reason: 'Configured SAML X.509 certificate has invalid validity dates',
        };
      }
      if (nowMs < validFromMs) {
        return {
          ok: false,
          code: 'SAML_CERT_NOT_YET_VALID',
          reason: `Configured SAML IdP X.509 certificate is not yet valid (validFrom=${cert.validFrom})`,
        };
      }
      if (nowMs > validToMs) {
        return {
          ok: false,
          code: 'SAML_CERT_EXPIRED',
          reason: `Configured SAML IdP X.509 certificate has expired (validTo=${cert.validTo})`,
        };
      }
      return { ok: true, publicKey: cert.publicKey };
    }
    return { ok: true, publicKey: crypto.createPublicKey(trimmed) };
  } catch {
    return {
      ok: false,
      code: 'INVALID_SAML_SIGNATURE',
      reason: 'Configured SAML X.509 certificate PEM is invalid',
    };
  }
}

export interface SamlSignatureVerificationResult {
  valid: boolean;
  reason?: string;
  code?:
    | 'INVALID_SAML_SIGNATURE'
    | 'SAML_XSW_DETECTED'
    | 'INVALID_SAML_RESPONSE'
    | 'SAML_CERT_EXPIRED'
    | 'SAML_CERT_NOT_YET_VALID';
  signedTargetType?: 'Response' | 'Assertion';
  signedTargetId?: string;
  responseSigned?: boolean;
  assertionSigned?: boolean;
  parsed?: SamlParsedAssertion;
}

function verifySingleEnvelopedSignature(params: {
  rawXml: string;
  targetEl: XmlElementNode;
  sigEl: XmlElementNode;
  publicKey: crypto.KeyObject;
  idCounts: Map<string, number>;
}): { valid: boolean; reason?: string; code?: 'INVALID_SAML_SIGNATURE' | 'SAML_XSW_DETECTED' } {
  const { rawXml, targetEl, sigEl, publicKey, idCounts } = params;

  const targetId = getElementAttr(targetEl, 'ID');
  if (!targetId) {
    return {
      valid: false,
      code: 'SAML_XSW_DETECTED',
      reason: `Signed SAML <${targetEl.localName}> element is missing a required ID attribute`,
    };
  }
  if ((idCounts.get(targetId) ?? 0) !== 1) {
    return {
      valid: false,
      code: 'SAML_XSW_DETECTED',
      reason: `Duplicate SAML element ID '${targetId}' detected (XML Signature Wrapping blocked)`,
    };
  }

  const signedInfoEl = findDirectChildren(sigEl, 'SignedInfo')[0] ?? null;
  if (!signedInfoEl) {
    return { valid: false, code: 'INVALID_SAML_SIGNATURE', reason: 'SAML Signature is missing SignedInfo' };
  }
  const sigValueEl = findDirectChildren(sigEl, 'SignatureValue')[0] ?? null;
  const signatureValueB64 = sigValueEl
    ? getElementText(sigValueEl).replace(/\s+/g, '')
    : '';
  if (!signatureValueB64) {
    return {
      valid: false,
      code: 'INVALID_SAML_SIGNATURE',
      reason: 'SAML Signature is missing SignatureValue',
    };
  }

  const sigMethodEl = findDirectChildren(signedInfoEl, 'SignatureMethod')[0] ?? null;
  const sigMethodAlg = sigMethodEl ? getElementAttr(sigMethodEl, 'Algorithm') : null;
  const mappedSigAlg = mapXmlSigAlg(sigMethodAlg);
  if (!mappedSigAlg) {
    return {
      valid: false,
      code: 'INVALID_SAML_SIGNATURE',
      reason: `Unsupported XML SignatureMethod algorithm '${sigMethodAlg ?? 'unknown'}'`,
    };
  }

  // Strictly require exactly ONE <ds:Reference> targeting the parent <Response> or <Assertion> ID
  const references = findDirectChildren(signedInfoEl, 'Reference');
  if (references.length !== 1) {
    return {
      valid: false,
      code: 'SAML_XSW_DETECTED',
      reason: `SAML SignedInfo must contain strictly 1 Reference element (found ${references.length})`,
    };
  }
  const refEl = references[0];
  const refUri = getElementAttr(refEl, 'URI') ?? '';
  if (!refUri.startsWith('#') || refUri.slice(1) !== targetId) {
    return {
      valid: false,
      code: 'SAML_XSW_DETECTED',
      reason: `SAML Reference URI '${refUri || '<empty>'}' does not bind to <${targetEl.localName} ID="${targetId}"> (XML Signature Wrapping blocked)`,
    };
  }

  const digestMethodEl = findDirectChildren(refEl, 'DigestMethod')[0] ?? null;
  const digestMethodAlg = digestMethodEl ? getElementAttr(digestMethodEl, 'Algorithm') : null;
  const nodeDigestAlg = mapXmlDigestAlg(digestMethodAlg);
  const digestValueEl = findDirectChildren(refEl, 'DigestValue')[0] ?? null;
  const expectedDigestB64 = digestValueEl
    ? getElementText(digestValueEl).replace(/\s+/g, '')
    : '';
  if (!nodeDigestAlg || !expectedDigestB64) {
    return {
      valid: false,
      code: 'INVALID_SAML_SIGNATURE',
      reason: 'SAML SignedInfo is missing valid DigestMethod or DigestValue',
    };
  }

  // Inspect Transforms for InclusiveNamespaces PrefixList and Exc-C14N flag
  const transformsEl = findDirectChildren(refEl, 'Transforms')[0] ?? null;
  const transformEls = transformsEl ? findDirectChildren(transformsEl, 'Transform') : [];
  const hasExplicitExcC14nTransform = transformEls.some(
    (t) => (getElementAttr(t, 'Algorithm') ?? '').toLowerCase().startsWith(EXC_C14N_ALG),
  );
  const refInclusivePrefixes = parseInclusivePrefixList(transformsEl);

  const c14nTarget = canonicalizeExclusiveC14n(targetEl, {
    omitNode: sigEl,
    inclusivePrefixes: refInclusivePrefixes,
  });

  const digestCandidates: string[] = [c14nTarget];
  if (!hasExplicitExcC14nTransform) {
    // Allow raw enveloped slice when IdP/fixture omitted the exc-c14n transform step
    const normalizedXml = rawXml.replace(/\r\n?/g, '\n');
    const rawTarget = normalizedXml.slice(targetEl.startOffset, targetEl.endOffset);
    const rawSig = normalizedXml.slice(sigEl.startOffset, sigEl.endOffset);
    const rawWithoutSig = rawTarget.replace(rawSig, '');
    if (rawWithoutSig !== c14nTarget) {
      digestCandidates.push(rawWithoutSig);
    }
  }

  const expectedBuf = Buffer.from(expectedDigestB64, 'utf8');
  let digestMatched = false;
  for (const candidate of digestCandidates) {
    const computedDigest = crypto
      .createHash(nodeDigestAlg)
      .update(candidate, 'utf8')
      .digest('base64');
    const computedBuf = Buffer.from(computedDigest, 'utf8');
    if (
      expectedBuf.length === computedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, computedBuf)
    ) {
      digestMatched = true;
      break;
    }
  }
  if (!digestMatched) {
    return {
      valid: false,
      code: 'INVALID_SAML_SIGNATURE',
      reason: 'SAML XML Reference DigestValue mismatch',
    };
  }

  // Verify SignatureValue over Exclusive-C14N <SignedInfo> (with raw fallback for fixtures)
  const c14nMethodEl = findDirectChildren(signedInfoEl, 'CanonicalizationMethod')[0] ?? null;
  const signedInfoInclusivePrefixes = parseInclusivePrefixList(c14nMethodEl);
  const c14nSignedInfo = canonicalizeExclusiveC14n(signedInfoEl, {
    inclusivePrefixes: signedInfoInclusivePrefixes,
  });

  const normalizedXml = rawXml.replace(/\r\n?/g, '\n');
  const rawSignedInfo = normalizedXml.slice(signedInfoEl.startOffset, signedInfoEl.endOffset);
  const signedInfoCandidates: string[] = [c14nSignedInfo];
  if (rawSignedInfo && rawSignedInfo !== c14nSignedInfo) {
    signedInfoCandidates.push(rawSignedInfo);
    const prefix = signedInfoEl.prefix;
    const nsAttr = prefix ? `xmlns:${prefix}` : 'xmlns';
    if (!signedInfoEl.nsDecls.has(prefix)) {
      const openEnd = rawSignedInfo.indexOf('>');
      if (openEnd > 0) {
        const withNs =
          rawSignedInfo.slice(0, openEnd) +
          ` ${nsAttr}="${XMLDSIG_NS}"` +
          rawSignedInfo.slice(openEnd);
        signedInfoCandidates.push(withNs);
      }
    }
  }

  const signatureBytes = Buffer.from(signatureValueB64, 'base64');
  for (const candidate of signedInfoCandidates) {
    try {
      const verifier = crypto.createVerify(mappedSigAlg.nodeAlg);
      verifier.update(candidate, 'utf8');
      verifier.end();
      if (verifier.verify(publicKey, signatureBytes)) {
        return { valid: true };
      }
      if (mappedSigAlg.isEcdsa) {
        const ieeeVerifier = crypto.createVerify(mappedSigAlg.nodeAlg);
        ieeeVerifier.update(candidate, 'utf8');
        ieeeVerifier.end();
        if (
          ieeeVerifier.verify(
            { key: publicKey, dsaEncoding: 'ieee-p1363' },
            signatureBytes,
          )
        ) {
          return { valid: true };
        }
      }
    } catch {
      // Try next canonical variant
    }
  }

  return {
    valid: false,
    code: 'INVALID_SAML_SIGNATURE',
    reason: 'SAML XML SignatureValue verification failed',
  };
}

/**
 * Cryptographically verifies an enveloped XML Digital Signature (`<Signature>`) inside a
 * SAML 2.0 Response or Assertion against the configured IdP X.509 certificate PEM using
 * Exclusive C14N canonicalization and strict XML Signature Wrapping (XSW) defenses:
 * - Strictly 1 root `<Response>` and strictly 1 `<Assertion>` as a direct child of `<Response>`
 * - Rejects `<EncryptedAssertion>`, duplicate element IDs, detached/wrapped `<Signature>` nodes,
 *   and mismatched `<Reference URI="#...">` targets
 * - Extracts SAML claims EXCLUSIVELY from the verified DOM element.
 */
export function verifySamlXmlSignature(
  xml: string,
  certificatePem: string,
): SamlSignatureVerificationResult {
  const keyResult = resolvePublicKeyFromCertPem(certificatePem);
  if (!keyResult.ok) {
    return {
      valid: false,
      code: keyResult.code,
      reason: keyResult.reason,
    };
  }
  const publicKey = keyResult.publicKey;

  const safetyCheck = checkXmlSafetyLimits(xml);
  if (!safetyCheck.ok) {
    return {
      valid: false,
      code: 'INVALID_SAML_RESPONSE',
      reason: safetyCheck.reason,
    };
  }

  const root = parseXmlStrict(xml);
  if (!root || root.localName.toLowerCase() !== 'response') {
    return {
      valid: false,
      code: 'INVALID_SAML_RESPONSE',
      reason: 'SAML response XML must have a single well-formed <Response> root element',
    };
  }

  // Structural XSW defense: strictly 1 <Response>, strictly 1 <Assertion> direct child of root,
  // zero <EncryptedAssertion>, and track every ID occurrence across the document.
  const allResponses: XmlElementNode[] = [];
  const allAssertions: XmlElementNode[] = [];
  const allEncryptedAssertions: XmlElementNode[] = [];
  const allSignatures: XmlElementNode[] = [];
  const idCounts = new Map<string, number>();

  walkElements(root, (el) => {
    const local = el.localName.toLowerCase();
    if (local === 'response') allResponses.push(el);
    else if (local === 'assertion') allAssertions.push(el);
    else if (local === 'encryptedassertion') allEncryptedAssertions.push(el);
    else if (local === 'signature') allSignatures.push(el);

    const idVal = getElementAttr(el, 'ID');
    if (idVal) {
      idCounts.set(idVal, (idCounts.get(idVal) ?? 0) + 1);
    }
  });

  if (allResponses.length !== 1) {
    return {
      valid: false,
      code: 'SAML_XSW_DETECTED',
      reason: `Expected strictly 1 SAML Response element (found ${allResponses.length})`,
    };
  }
  if (allEncryptedAssertions.length > 0) {
    return {
      valid: false,
      code: 'SAML_XSW_DETECTED',
      reason: 'Encrypted SAML assertions are not supported; configure signed unencrypted assertions',
    };
  }
  if (allAssertions.length !== 1) {
    return {
      valid: false,
      code: 'SAML_XSW_DETECTED',
      reason: `SAML response must contain strictly 1 Assertion element (found ${allAssertions.length}; multiple or missing assertions rejected)`,
    };
  }

  const assertionEl = allAssertions[0];
  if (assertionEl.parent !== root) {
    return {
      valid: false,
      code: 'SAML_XSW_DETECTED',
      reason: 'SAML Assertion must be a direct child of the root Response element (XML Signature Wrapping blocked)',
    };
  }

  // Every <Signature> in the document MUST be a direct child of root <Response> or sole <Assertion>
  const directResponseSigs = findDirectChildren(root, 'Signature');
  const directAssertionSigs = findDirectChildren(assertionEl, 'Signature');
  const allowedDirectSigs = new Set<XmlElementNode>([
    ...directResponseSigs,
    ...directAssertionSigs,
  ]);
  for (const sig of allSignatures) {
    if (!allowedDirectSigs.has(sig)) {
      return {
        valid: false,
        code: 'SAML_XSW_DETECTED',
        reason: 'Detached or wrapped XML Signature outside Response/Assertion rejected (XML Signature Wrapping blocked)',
      };
    }
  }
  if (directResponseSigs.length > 1 || directAssertionSigs.length > 1) {
    return {
      valid: false,
      code: 'SAML_XSW_DETECTED',
      reason: 'Multiple XML Signature elements on the same SAML element are forbidden',
    };
  }
  if (allowedDirectSigs.size === 0) {
    return {
      valid: false,
      code: 'INVALID_SAML_SIGNATURE',
      reason: 'SAML response is missing XML Digital Signature',
    };
  }

  let verifiedType: 'Response' | 'Assertion' | undefined;
  let verifiedId: string | undefined;

  for (const sig of directResponseSigs) {
    const res = verifySingleEnvelopedSignature({
      rawXml: xml,
      targetEl: root,
      sigEl: sig,
      publicKey,
      idCounts,
    });
    if (!res.valid) {
      return { valid: false, code: res.code, reason: res.reason };
    }
    verifiedType = 'Response';
    verifiedId = getElementAttr(root, 'ID') ?? undefined;
  }

  for (const sig of directAssertionSigs) {
    const res = verifySingleEnvelopedSignature({
      rawXml: xml,
      targetEl: assertionEl,
      sigEl: sig,
      publicKey,
      idCounts,
    });
    if (!res.valid) {
      return { valid: false, code: res.code, reason: res.reason };
    }
    verifiedType = 'Assertion';
    verifiedId = getElementAttr(assertionEl, 'ID') ?? undefined;
  }

  const parsed = extractSamlClaimsFromVerifiedDom(root, assertionEl);
  return {
    valid: true,
    signedTargetType: verifiedType,
    signedTargetId: verifiedId,
    responseSigned: directResponseSigs.length > 0,
    assertionSigned: directAssertionSigs.length > 0,
    parsed,
  };
}

function isSecureCookieRequest(req: FastifyRequest, nodeEnv: string): boolean {
  if (nodeEnv === 'production') return true;
  const rawProto = req.headers['x-forwarded-proto'];
  const proto = (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(',')[0]?.trim();
  return proto === 'https' || req.protocol === 'https';
}

function deriveDisplayName(email: string): string {
  const local = email.split('@')[0] ?? 'User';
  const formatted = local
    .split(/[._+-]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ')
    .trim();
  return formatted.length >= 2 ? formatted.slice(0, 120) : email.slice(0, 120);
}

function timingSafeStringMatch(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function buildSamlStateCookieHeader(token: string, secure: boolean): string {
  // Use SameSite=None; Secure on HTTPS so browsers send `agy_saml_state` on cross-site SAML HTTP-POST ACS
  const parts = [
    `${SAML_STATE_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    secure ? 'SameSite=None' : 'SameSite=Lax',
    `Max-Age=${SAML_STATE_TTL_SECONDS}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function buildClearSamlStateCookieHeader(secure: boolean): string {
  const parts = [
    `${SAML_STATE_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    secure ? 'SameSite=None' : 'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function appendQueryParamsToRelativePath(
  basePath: string,
  params: Record<string, string | null | undefined>,
): string {
  const safeBase = sanitizeSameOriginReturnTo(basePath) ?? '/access';
  const parsed = new URL(safeBase, 'https://control-plane.invalid');
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      parsed.searchParams.set(k, v);
    }
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function prefersJsonResponse(req: FastifyRequest): boolean {
  const accept = String(req.headers.accept ?? '').toLowerCase();
  return accept.includes('application/json') && !accept.includes('text/html');
}

function replySamlAcsError(
  req: FastifyRequest,
  reply: FastifyReply,
  options: {
    statusCode: number;
    apiCode: string;
    authErrorCode: string;
    message: string;
    clearStateCookie: string;
    testMode?: {
      returnTo: string;
      sourceId: string | null;
    } | null;
  },
): FastifyReply {
  reply.header('Set-Cookie', options.clearStateCookie);
  reply.header('Cache-Control', 'no-store');
  if (options.testMode) {
    const target = appendQueryParamsToRelativePath(options.testMode.returnTo || '/access', {
      sso_test: 'fail',
      sourceId: options.testMode.sourceId ?? undefined,
      reason: options.authErrorCode,
    });
    return reply.code(302).redirect(target);
  }
  if (prefersJsonResponse(req)) {
    return reply.code(options.statusCode).send({
      error: options.message,
      code: options.apiCode,
    });
  }
  const params = new URLSearchParams({ auth_error: options.authErrorCode });
  return reply.code(302).redirect(`/?${params.toString()}`);
}

async function resolveCurrentOrgAdminCaller(
  req: FastifyRequest,
  services: AppServices,
): Promise<User | null> {
  const direct = getAuthenticatedUser(req);
  if (direct) return direct;
  if (services.config.trustIapHeaders) {
    const iap = getIapIdentity(req);
    if (iap) {
      const byEmail = await services.repo.getUserByEmail(iap.email);
      if (byEmail) return byEmail;
      return resolveAllowlistedServiceAccountUser(services, {
        email: iap.email,
        subject: iap.subject,
        provider: 'gcp_cloud_identity',
      });
    }
  }
  return null;
}

async function verifySamlStateJwt(
  token: string,
  sessionSecret: string,
): Promise<SamlStatePayload | null> {
  const trimmed = token.trim();
  if (!trimmed) return null;
  try {
    const stateKey = new TextEncoder().encode(sessionSecret);
    const { payload } = await jwtVerify(trimmed, stateKey, {
      algorithms: ['HS256'],
      issuer: SAML_STATE_ISSUER,
      audience: SAML_STATE_AUDIENCE,
    });
    const sourceId = typeof payload.sourceId === 'string' ? payload.sourceId.trim() : '';
    const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
    if (!sourceId || !requestId) return null;
    const mode: 'login' | 'test' = payload.mode === 'test' ? 'test' : 'login';
    const returnTo =
      sanitizeSameOriginReturnTo(
        typeof payload.returnTo === 'string' ? payload.returnTo : undefined,
      ) ?? (mode === 'test' ? '/access' : '/');
    const initiatorUserId =
      typeof payload.initiatorUserId === 'string' && payload.initiatorUserId.trim().length > 0
        ? payload.initiatorUserId.trim()
        : null;
    return { sourceId, requestId, mode, returnTo, initiatorUserId };
  } catch {
    return null;
  }
}

export function registerSamlSsoRoutes(app: FastifyInstance, services: AppServices): void {
  // DB-backed durable Assertion ID replay defense (fail closed on duplicate or store error).
  const checkAndRecordAssertionId = async (
    sourceId: string,
    assertionId: string,
    notOnOrAfterIso: string | null,
  ): Promise<'fresh' | 'replay' | 'error'> => {
    const nowMs = Date.now();
    let ttlSeconds = SAML_DEFAULT_REPLAY_TTL_SECONDS;
    if (notOnOrAfterIso) {
      const expMs = Date.parse(notOnOrAfterIso);
      if (Number.isFinite(expMs)) {
        const remainingSec = Math.ceil((expMs - nowMs + SAML_CLOCK_SKEW_MS) / 1000);
        // Retain the replay record through the full 24h max NotOnOrAfter plus 120s clock-skew tail.
        ttlSeconds = Math.min(
          SAML_MAX_REPLAY_RECORD_TTL_SECONDS,
          Math.max(SAML_MIN_REPLAY_TTL_SECONDS, remainingSec),
        );
      }
    }

    const scopedAssertionId = `${sourceId}:${assertionId}`;
    const expiresAtIso = new Date(nowMs + ttlSeconds * 1000).toISOString();

    try {
      const recorded = await services.repo.recordSamlAssertionReplay(
        scopedAssertionId,
        expiresAtIso,
      );
      if (!recorded) {
        return 'replay';
      }
    } catch {
      return 'error';
    }

    return 'fresh';
  };

  // Zero-dependency application/x-www-form-urlencoded parser for SAML 2.0 HTTP-POST Binding
  if (!app.hasContentTypeParser('application/x-www-form-urlencoded')) {
    app.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string' },
      (_req, body, done) => {
        try {
          const raw = typeof body === 'string' ? body : body.toString('utf8');
          const params = new URLSearchParams(raw);
          const obj: Record<string, string> = {};
          for (const [k, v] of params.entries()) {
            obj[k] = v;
          }
          done(null, obj);
        } catch (err) {
          done(err instanceof Error ? err : new Error('Invalid form payload'));
        }
      },
    );
  }

  // 1. SAML 2.0 Service Provider Metadata XML
  // AuthnRequestsSigned="false" avoids advertising ephemeral per-boot signing certs while
  // strictly requiring signed IdP assertions (WantAssertionsSigned="true").
  app.get<{ Params: { sourceId: string } }>(
    '/api/v1/auth/saml/metadata/:sourceId',
    async (req, reply) => {
      const source = await services.repo.getIdpSource(req.params.sourceId);
      if (!source) {
        return reply.code(404).send({
          error: `Identity provider source '${req.params.sourceId}' not found`,
          code: 'IDP_SOURCE_NOT_FOUND',
        });
      }
      if (source.provider !== 'saml_sso') {
        return reply.code(400).send({
          error: `Identity provider source '${source.sourceId}' is configured as '${source.provider}', not 'saml_sso'`,
          code: 'INVALID_IDP_PROVIDER',
        });
      }

      const opsSettings = await services.repo.getOpsSettings();
      const origin = deriveControlPlaneOrigin(
        req,
        opsSettings.controlPlaneHost || services.config.controlPlaneHost,
        {
          nodeEnv: services.config.nodeEnv,
          fallbackControlPlaneHost: services.config.controlPlaneHost,
        },
      );
      const spEntityId = `${origin}/api/v1/auth/saml/metadata/${encodeURIComponent(source.sourceId)}`;
      const acsUrl = `${origin}/api/v1/auth/saml/acs`;

      const metadataXml =
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${escapeXml(spEntityId)}">\n` +
        `  <md:SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="true" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">\n` +
        `    <md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>\n` +
        `    <md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${escapeXml(acsUrl)}" index="1" isDefault="true"/>\n` +
        `  </md:SPSSODescriptor>\n` +
        `</md:EntityDescriptor>\n`;

      reply.header('Content-Type', 'application/samlmetadata+xml; charset=utf-8');
      reply.header('Cache-Control', 'no-store');
      return reply.code(200).send(metadataXml);
    },
  );

  // 2. SAML 2.0 SP-Initiated Login (HTTP-Redirect Binding with HMAC-signed agy_saml_state)
  app.get<{ Querystring: { sourceId?: string; mode?: string; returnTo?: string } }>(
    '/api/v1/auth/saml/start',
    async (req, reply) => {
      const rawMode = (req.query?.mode ?? '').trim().toLowerCase();
      const isJsonMode = rawMode === 'json';
      const flowMode: 'login' | 'test' = rawMode === 'test' ? 'test' : 'login';
      const sanitizedReturnTo = sanitizeSameOriginReturnTo(req.query?.returnTo);
      const effectiveReturnTo =
        sanitizedReturnTo ?? (flowMode === 'test' ? '/access' : '/');

      let initiatorUserId: string | null = null;
      if (flowMode === 'test') {
        const caller = await resolveCurrentOrgAdminCaller(req, services);
        if (services.config.authMode !== 'dev_open') {
          if (!caller) {
            return reply.code(401).send({
              error: 'An authenticated organization administrator session is required to run an interactive SAML SSO test.',
              code: 'UNAUTHENTICATED',
            });
          }
          if (caller.status !== 'active') {
            return reply.code(403).send({
              error: `Access denied: enterprise account is '${caller.status}'`,
              code: 'USER_INACTIVE',
            });
          }
          if (caller.role !== 'org_admin') {
            return reply.code(403).send({
              error: 'Only organization administrators can run an interactive SAML SSO login test.',
              code: 'FORBIDDEN_ROLE',
            });
          }
          initiatorUserId = caller.userId;
        } else {
          initiatorUserId = caller?.userId ?? '__dev_open__';
        }
      }

      const allSources = await services.repo.listIdpSources();
      const requestedSourceId = req.query?.sourceId?.trim() || '';
      const source = requestedSourceId
        ? (allSources.find((s) => s.sourceId === requestedSourceId) ?? null)
        : (allSources.find((s) => s.provider === 'saml_sso' && s.enabled) ?? null);

      if (!source) {
        return reply.code(404).send({
          error: requestedSourceId
            ? `SAML identity provider source '${requestedSourceId}' not found`
            : 'No enabled SAML 2.0 identity provider source is configured',
          code: 'IDP_SOURCE_NOT_FOUND',
        });
      }
      if (source.provider !== 'saml_sso') {
        return reply.code(400).send({
          error: `Identity provider source '${source.sourceId}' is not a SAML 2.0 source`,
          code: 'INVALID_IDP_PROVIDER',
        });
      }
      if (!source.enabled) {
        return reply.code(403).send({
          error: `Identity provider source '${source.name}' is disabled`,
          code: 'IDP_SOURCE_DISABLED',
        });
      }
      const samlSsoUrl = (source.samlSsoUrl ?? '').trim();
      if (!samlSsoUrl || !isSafeHttpsIssuerUrl(samlSsoUrl)) {
        return reply.code(400).send({
          error: 'SAML 2.0 source is missing a valid HTTPS Single Sign-On URL (samlSsoUrl)',
          code: 'SAML_NOT_CONFIGURED',
        });
      }

      const opsSettings = await services.repo.getOpsSettings();
      const origin = deriveControlPlaneOrigin(
        req,
        opsSettings.controlPlaneHost || services.config.controlPlaneHost,
        {
          nodeEnv: services.config.nodeEnv,
          fallbackControlPlaneHost: services.config.controlPlaneHost,
        },
      );
      const spEntityId = `${origin}/api/v1/auth/saml/metadata/${encodeURIComponent(source.sourceId)}`;
      const acsUrl = `${origin}/api/v1/auth/saml/acs`;
      const requestId = `_${crypto.randomBytes(16).toString('hex')}`;
      const issueInstant = new Date().toISOString();

      const authnRequestXml =
        `<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"` +
        ` ID="${escapeXml(requestId)}" Version="2.0" IssueInstant="${escapeXml(issueInstant)}"` +
        ` Destination="${escapeXml(samlSsoUrl)}"` +
        ` ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"` +
        ` AssertionConsumerServiceURL="${escapeXml(acsUrl)}">` +
        `<saml:Issuer>${escapeXml(spEntityId)}</saml:Issuer>` +
        `<samlp:NameIDPolicy Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress" AllowCreate="true"/>` +
        `</samlp:AuthnRequest>`;

      const samlRequestB64 = zlib.deflateRawSync(Buffer.from(authnRequestXml, 'utf8')).toString('base64');

      const stateKey = new TextEncoder().encode(services.sessionSecret);
      const nowSec = Math.floor(Date.now() / 1000);
      const relayStateJwt = await new SignJWT({
        sourceId: source.sourceId,
        requestId,
        mode: flowMode,
        returnTo: effectiveReturnTo,
        initiatorUserId,
      })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setIssuer(SAML_STATE_ISSUER)
        .setAudience(SAML_STATE_AUDIENCE)
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + SAML_STATE_TTL_SECONDS)
        .sign(stateKey);

      // Omit AuthnRequest SigAlg/Signature because no persistent SP signing key is configured
      // and SP metadata advertises AuthnRequestsSigned="false" (avoids ephemeral key mismatch).
      const redirectQueryString =
        `SAMLRequest=${encodeURIComponent(samlRequestB64)}` +
        `&RelayState=${encodeURIComponent(relayStateJwt)}`;

      const separator = samlSsoUrl.includes('?') ? '&' : '?';
      const redirectUrl = `${samlSsoUrl}${separator}${redirectQueryString}`;

      const secure = isSecureCookieRequest(req, services.config.nodeEnv);
      reply.header('Set-Cookie', buildSamlStateCookieHeader(relayStateJwt, secure));
      reply.header('Cache-Control', 'no-store');

      if (isJsonMode) {
        return reply.code(200).send({
          redirectUrl,
          requestId,
          sourceId: source.sourceId,
          spEntityId,
          acsUrl,
          returnTo: effectiveReturnTo,
          mode: flowMode,
        });
      }
      return reply.code(302).redirect(redirectUrl);
    },
  );

  // 3. SAML 2.0 Assertion Consumer Service (HTTP-POST Binding)
  app.post('/api/v1/auth/saml/acs', async (req, reply) => {
    const secure = isSecureCookieRequest(req, services.config.nodeEnv);
    const clearStateCookie = buildClearSamlStateCookieHeader(secure);
    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};

    // Verify signed SAML state from `agy_saml_state` cookie and `RelayState` form field.
    // Never fall back from a missing cookie to `RelayState` (blocks SP-initiated login CSRF).
    const cookies = parseCookieHeader(req.headers.cookie);
    const rawCookieState = (cookies[SAML_STATE_COOKIE_NAME] ?? '').trim();
    const cookieState = await verifySamlStateJwt(rawCookieState, services.sessionSecret);
    const rawRelayState =
      typeof body.RelayState === 'string' ? body.RelayState.trim() : '';
    const relayState = await verifySamlStateJwt(rawRelayState, services.sessionSecret);

    if (cookieState) {
      if (
        !relayState ||
        !timingSafeStringMatch(cookieState.requestId, relayState.requestId) ||
        cookieState.sourceId !== relayState.sourceId ||
        cookieState.mode !== relayState.mode
      ) {
        return replySamlAcsError(req, reply, {
          statusCode: 401,
          apiCode: 'SAML_IN_RESPONSE_TO_MISMATCH',
          authErrorCode: 'saml_in_response_to_mismatch',
          message: 'SAML state cookie and RelayState do not match',
          clearStateCookie,
          testMode:
            cookieState.mode === 'test'
              ? { returnTo: cookieState.returnTo, sourceId: cookieState.sourceId }
              : null,
        });
      }
    } else if (rawCookieState.length > 0 || relayState !== null) {
      return replySamlAcsError(req, reply, {
        statusCode: 401,
        apiCode: 'SAML_IN_RESPONSE_TO_MISMATCH',
        authErrorCode: 'saml_in_response_to_mismatch',
        message: 'Missing or invalid agy_saml_state cookie matching RelayState',
        clearStateCookie,
      });
    }

    const activeState: SamlStatePayload | null = cookieState;
    const testContext =
      activeState?.mode === 'test'
        ? { returnTo: activeState.returnTo, sourceId: activeState.sourceId }
        : null;

    const failAcs = (
      statusCode: number,
      apiCode: string,
      authErrorCode: string,
      message: string,
      sourceIdOverride?: string | null,
    ) =>
      replySamlAcsError(req, reply, {
        statusCode,
        apiCode,
        authErrorCode,
        message,
        clearStateCookie,
        testMode: testContext
          ? {
              returnTo: testContext.returnTo,
              sourceId: sourceIdOverride ?? testContext.sourceId,
            }
          : null,
      });

    const rawSamlResponse =
      typeof body.SAMLResponse === 'string'
        ? body.SAMLResponse.trim()
        : typeof body.samlResponse === 'string'
          ? body.samlResponse.trim()
          : '';
    if (!rawSamlResponse) {
      return failAcs(
        400,
        'MISSING_SAML_RESPONSE',
        'saml_missing_response',
        'Missing SAMLResponse payload',
      );
    }

    let xml: string;
    try {
      xml = Buffer.from(rawSamlResponse, 'base64').toString('utf8');
      if (!xml.includes('<') || !xml.includes('>')) {
        throw new Error('Decoded payload is not valid XML');
      }
    } catch {
      return failAcs(
        400,
        'INVALID_SAML_RESPONSE',
        'saml_assertion_invalid',
        'SAMLResponse must be valid base64-encoded XML',
      );
    }

    // XXE & depth/node-count protection before XML parsing
    const xmlSafety = checkXmlSafetyLimits(xml);
    if (!xmlSafety.ok) {
      return failAcs(
        400,
        'UNSAFE_SAML_XML',
        'saml_assertion_invalid',
        xmlSafety.reason,
      );
    }

    // Parse structure early ONLY to resolve candidate sourceId/Issuer before strict signature verification
    const unverifiedRoot = parseXmlStrict(xml);
    if (!unverifiedRoot || unverifiedRoot.localName.toLowerCase() !== 'response') {
      return failAcs(
        400,
        'INVALID_SAML_RESPONSE',
        'saml_assertion_invalid',
        'SAMLResponse is not a well-formed SAML 2.0 <Response> XML document',
      );
    }

    const unverifiedAssertions = findAllDescendants(unverifiedRoot, 'Assertion');
    const unverifiedIssuer =
      (unverifiedAssertions.length === 1 && unverifiedAssertions[0].parent === unverifiedRoot
        ? (() => {
            const el = findDirectChildren(unverifiedAssertions[0], 'Issuer')[0];
            return el ? getElementText(el).trim() : '';
          })()
        : '') ||
      (() => {
        const el = findDirectChildren(unverifiedRoot, 'Issuer')[0];
        return el ? getElementText(el).trim() : '';
      })() ||
      null;

    const explicitSourceId =
      activeState?.sourceId ||
      (typeof body.sourceId === 'string' ? body.sourceId.trim() : '') ||
      (typeof (req.query as Record<string, unknown> | undefined)?.sourceId === 'string'
        ? String((req.query as Record<string, unknown>).sourceId).trim()
        : '');

    const [idpConfig, allSources, opsSettings] = await Promise.all([
      services.repo.getIdpConfig(),
      services.repo.listIdpSources(),
      services.repo.getOpsSettings(),
    ]);

    const samlSources = allSources.filter((s) => s.provider === 'saml_sso');
    let source: IdpSourceConfig | null = null;
    if (explicitSourceId) {
      source = samlSources.find((s) => s.sourceId === explicitSourceId) ?? null;
    }
    if (!source && unverifiedIssuer) {
      source =
        samlSources.find(
          (s) =>
            s.enabled &&
            s.samlEntityId &&
            s.samlEntityId.trim().toLowerCase() === unverifiedIssuer.trim().toLowerCase(),
        ) ?? null;
    }

    if (!source) {
      return failAcs(
        401,
        'SAML_SOURCE_NOT_FOUND',
        'saml_not_configured',
        'No configured SAML 2.0 identity source matched this SAMLResponse',
      );
    }
    if (!source.enabled) {
      return failAcs(
        403,
        'IDP_SOURCE_DISABLED',
        'idp_source_disabled',
        `SAML 2.0 identity source '${source.name}' is disabled`,
        source.sourceId,
      );
    }

    const certPem = (source.samlCertificatePem ?? source.samlCertPem ?? '').trim();
    if (!certPem) {
      return failAcs(
        400,
        'SAML_CERT_NOT_CONFIGURED',
        'saml_not_configured',
        'SAML 2.0 source is missing X.509 signing certificate (samlCertificatePem)',
        source.sourceId,
      );
    }

    // Strict Exc-C14N + XSW-safe XML Signature Verification (extracts claims ONLY from verified DOM)
    const sigCheck = verifySamlXmlSignature(xml, certPem);
    if (!sigCheck.valid || !sigCheck.parsed) {
      const apiCode = sigCheck.code ?? 'INVALID_SAML_SIGNATURE';
      const authErrorCode =
        apiCode === 'SAML_XSW_DETECTED' || apiCode === 'INVALID_SAML_RESPONSE'
          ? 'saml_assertion_invalid'
          : 'saml_signature_invalid';
      return failAcs(
        401,
        apiCode,
        authErrorCode,
        sigCheck.reason ?? 'Invalid SAML XML signature',
        source.sourceId,
      );
    }

    const parsed = sigCheck.parsed;
    if (parsed.statusCode !== SAML_STATUS_SUCCESS) {
      return failAcs(
        401,
        'SAML_AUTH_FAILED',
        'saml_error',
        parsed.statusCode
          ? `SAML IdP returned non-success status '${parsed.statusCode}'`
          : 'SAML response is missing required StatusCode Value',
        source.sourceId,
      );
    }

    // Require configured samlEntityId and verify Issuer strictly from signed XML scope
    // (when only <Assertion> is signed, do not trust an unsigned outer <Response>/<Issuer>).
    const expectedIssuer = (source.samlEntityId ?? '').trim();
    if (!expectedIssuer) {
      return failAcs(
        400,
        'SAML_NOT_CONFIGURED',
        'saml_not_configured',
        'SAML 2.0 source is missing configured IdP Entity ID (samlEntityId)',
        source.sourceId,
      );
    }
    const verifiedIssuer = sigCheck.responseSigned
      ? (parsed.assertionIssuer ?? parsed.responseIssuer)
      : parsed.assertionIssuer;
    if (
      !verifiedIssuer ||
      verifiedIssuer.trim().toLowerCase() !== expectedIssuer.toLowerCase()
    ) {
      return failAcs(
        401,
        'INVALID_SAML_ISSUER',
        'saml_assertion_invalid',
        'SAML assertion Issuer is missing or does not match configured IdP Entity ID',
        source.sourceId,
      );
    }

    // Require SAML 2.0 bearer SubjectConfirmation Method
    if (parsed.subjectConfirmationMethod !== SAML_CM_BEARER) {
      return failAcs(
        401,
        'INVALID_SAML_SUBJECT_CONFIRMATION',
        'saml_assertion_invalid',
        'SAML assertion is missing required SubjectConfirmation Method urn:oasis:names:tc:SAML:2.0:cm:bearer',
        source.sourceId,
      );
    }

    // Verify InResponseTo against HMAC-signed `agy_saml_state` cookie requestId.
    // Unsolicited IdP-initiated SAML is permitted ONLY when `source.samlAllowIdpInitiated === true`
    // AND InResponseTo is absent on both <Response> and <SubjectConfirmationData>.
    // Always reject conflicting Response vs SubjectConfirmationData InResponseTo attributes.
    if (parsed.inResponseToConflict) {
      return failAcs(
        401,
        'SAML_IN_RESPONSE_TO_MISMATCH',
        'saml_in_response_to_mismatch',
        'SAML Response InResponseTo conflicts with signed Assertion SubjectConfirmationData InResponseTo',
        source.sourceId,
      );
    }
    const allowIdpInitiated = source.samlAllowIdpInitiated === true;
    const responseIrt = parsed.responseInResponseTo ?? null;
    const assertionIrt = parsed.assertionInResponseTo ?? null;
    if (activeState?.requestId) {
      // When only <Assertion> is signed (not <Response>), require SubjectConfirmationData@InResponseTo
      // so an attacker cannot wrap an IdP-initiated assertion in an unsigned <Response InResponseTo="...">.
      const verifiedInResponseTo = sigCheck.responseSigned
        ? (assertionIrt ?? responseIrt)
        : assertionIrt;
      if (
        !verifiedInResponseTo ||
        !timingSafeStringMatch(verifiedInResponseTo, activeState.requestId)
      ) {
        return failAcs(
          401,
          'SAML_IN_RESPONSE_TO_MISMATCH',
          'saml_in_response_to_mismatch',
          'SAML SubjectConfirmationData InResponseTo is missing or does not match the active AuthnRequest ID',
          source.sourceId,
        );
      }
    } else if (!allowIdpInitiated || responseIrt !== null || assertionIrt !== null) {
      return failAcs(
        401,
        'SAML_IN_RESPONSE_TO_MISMATCH',
        'saml_in_response_to_mismatch',
        'Unsolicited IdP-initiated SAML responses require samlAllowIdpInitiated=true with no InResponseTo; otherwise start sign-in from the console with agy_saml_state cookie.',
        source.sourceId,
      );
    }

    const origin = deriveControlPlaneOrigin(
      req,
      opsSettings.controlPlaneHost || services.config.controlPlaneHost,
      {
        nodeEnv: services.config.nodeEnv,
        fallbackControlPlaneHost: services.config.controlPlaneHost,
      },
    );
    const expectedAcsUrl = `${origin.replace(/\/+$/, '')}/api/v1/auth/saml/acs`;
    if (parsed.destination) {
      const normalizedDest = parsed.destination.trim().replace(/\/+$/, '');
      if (normalizedDest !== expectedAcsUrl) {
        return failAcs(
          401,
          'INVALID_SAML_DESTINATION',
          'saml_destination_mismatch',
          `SAML response Destination '${parsed.destination}' does not match ACS URL '${expectedAcsUrl}'`,
          source.sourceId,
        );
      }
    } else if (sigCheck.responseSigned) {
      return failAcs(
        401,
        'INVALID_SAML_DESTINATION',
        'saml_destination_mismatch',
        'Signed SAML response is missing required Destination attribute',
        source.sourceId,
      );
    }
    if (!parsed.recipient || parsed.recipient.trim().replace(/\/+$/, '') !== expectedAcsUrl) {
      return failAcs(
        401,
        'INVALID_SAML_DESTINATION',
        'saml_destination_mismatch',
        parsed.recipient
          ? `SAML SubjectConfirmationData Recipient '${parsed.recipient}' does not match ACS URL '${expectedAcsUrl}'`
          : 'SAML SubjectConfirmationData is missing required Recipient attribute',
        source.sourceId,
      );
    }

    // Require <AudienceRestriction> matching the exact SP Entity ID (never bare origin or shared ACS URL)
    const expectedSpEntityId = `${origin}/api/v1/auth/saml/metadata/${encodeURIComponent(source.sourceId)}`;
    const normalizedSpEntityId = expectedSpEntityId.replace(/\/+$/, '');
    const restrictionsToCheck =
      parsed.audienceRestrictions && parsed.audienceRestrictions.length > 0
        ? parsed.audienceRestrictions
        : parsed.audience
          ? [[parsed.audience]]
          : [];
    if (restrictionsToCheck.length === 0) {
      return failAcs(
        401,
        'INVALID_SAML_AUDIENCE',
        'saml_audience_mismatch',
        'SAML assertion is missing required AudienceRestriction element',
        source.sourceId,
      );
    }
    const allRestrictionsSatisfied = restrictionsToCheck.every((group) =>
      group.some((aud) => aud.trim().replace(/\/+$/, '') === normalizedSpEntityId),
    );
    if (!allRestrictionsSatisfied) {
      return failAcs(
        401,
        'INVALID_SAML_AUDIENCE',
        'saml_audience_mismatch',
        `SAML assertion Audience(s) [${parsed.audiences.join(', ')}] do not match SP Entity ID '${normalizedSpEntityId}'`,
        source.sourceId,
      );
    }

    // Require NotOnOrAfter and enforce min(Conditions@NotOnOrAfter, SubjectConfirmationData@NotOnOrAfter)
    // with bounded clock skew (±120s) and max lifetime (<= 24h replay window).
    const nowMs = Date.now();
    if (parsed.notOnOrAfterInvalid || !parsed.notOnOrAfter) {
      return failAcs(
        401,
        'SAML_MISSING_NOT_ON_OR_AFTER',
        'saml_assertion_invalid',
        'SAML assertion is missing a valid required NotOnOrAfter expiration condition',
        source.sourceId,
      );
    }
    if (parsed.notBeforeInvalid) {
      return failAcs(
        401,
        'SAML_ASSERTION_NOT_YET_VALID',
        'saml_response_expired',
        'SAML assertion contains an invalid NotBefore timestamp',
        source.sourceId,
      );
    }
    if (parsed.notBefore) {
      const nbMs = Date.parse(parsed.notBefore);
      if (!Number.isFinite(nbMs) || nowMs + SAML_CLOCK_SKEW_MS < nbMs) {
        return failAcs(
          401,
          'SAML_ASSERTION_NOT_YET_VALID',
          'saml_response_expired',
          'SAML assertion is not yet valid (NotBefore condition failed)',
          source.sourceId,
        );
      }
    }
    {
      const noaMs = Date.parse(parsed.notOnOrAfter);
      if (!Number.isFinite(noaMs) || nowMs - SAML_CLOCK_SKEW_MS >= noaMs) {
        return failAcs(
          401,
          'SAML_ASSERTION_EXPIRED',
          'saml_response_expired',
          'SAML assertion has expired (NotOnOrAfter condition failed)',
          source.sourceId,
        );
      }
      if (noaMs - nowMs > SAML_MAX_REPLAY_TTL_SECONDS * 1000) {
        return failAcs(
          401,
          'SAML_ASSERTION_EXPIRED',
          'saml_response_expired',
          'SAML assertion NotOnOrAfter exceeds maximum allowed 24-hour replay lifetime',
          source.sourceId,
        );
      }
    }

    // DB-backed Assertion ID replay defense (fails closed on duplicate or DB error)
    if (!parsed.assertionId) {
      return failAcs(
        400,
        'MISSING_SAML_ASSERTION_ID',
        'saml_assertion_invalid',
        'SAML assertion is missing a required ID attribute',
        source.sourceId,
      );
    }
    const replayStatus = await checkAndRecordAssertionId(
      source.sourceId,
      parsed.assertionId,
      parsed.notOnOrAfter,
    );
    if (replayStatus === 'replay') {
      return failAcs(
        401,
        'SAML_REPLAY_DETECTED',
        'saml_replay_detected',
        'SAML assertion replay detected; each assertion may only be redeemed once',
        source.sourceId,
      );
    }
    if (replayStatus === 'error') {
      return failAcs(
        503,
        'SAML_REPLAY_STORE_UNAVAILABLE',
        'saml_error',
        'Unable to verify SAML assertion replay status; please retry',
        source.sourceId,
      );
    }

    const email = parsed.email;
    const subject = (parsed.nameId || email || '').trim();
    if (!email || !email.includes('@') || !subject) {
      return failAcs(
        400,
        'MISSING_SAML_EMAIL',
        'saml_assertion_invalid',
        'SAML assertion is missing a valid email / NameID claim',
        source.sourceId,
      );
    }

    if (!isEmailDomainAllowedForSource(email, source)) {
      return failAcs(
        403,
        'DOMAIN_MISMATCH',
        'domain_mismatch',
        `Email '${email}' is not in an allowed domain for SAML source '${source.name}'`,
        source.sourceId,
      );
    }

    const displayName = parsed.displayName?.trim() || deriveDisplayName(email);
    const effectiveIdpConfig: IdpConfig = idpSourceToConfig(source, idpConfig);
    const mappings = await services.repo.listIdpGroupMappings();
    const sameProviderSources = allSources.filter((s) => s.provider === 'saml_sso');
    const isSoleOrPrimary = source.isPrimary || sameProviderSources.length <= 1;
    const sourceMappings = mappings.filter((m) => {
      if (m.sourceId) {
        return m.sourceId === source!.sourceId && m.idpProvider === 'saml_sso';
      }
      return m.idpProvider === 'saml_sso' && isSoleOrPrimary;
    });

    const effectiveRoleManagementMode = resolveEffectiveRoleManagementMode({
      configuredMode:
        source.roleManagementMode ??
        effectiveIdpConfig.roleManagementMode ??
        idpConfig.roleManagementMode ??
        'platform_managed',
      sourceMappingsCount: sourceMappings.length,
      unmappedUserPolicy: effectiveIdpConfig.unmappedUserPolicy,
      explicitlyPlatformManaged: await isExplicitPlatformManagedMode(
        services.repo,
        source.sourceId,
      ),
    });

    const matchedMapping =
      effectiveRoleManagementMode === 'platform_managed'
        ? null
        : services.idpAdapter.resolveMappingForGroups(
            'saml_sso',
            parsed.groups,
            sourceMappings,
            source.sourceId,
          ).primary;

    const resolution = await resolveCanonicalUserForSource({
      repo: services.repo,
      source,
      idpSubject: subject,
      email,
      emailVerified: true,
      accountLinkingPolicy: idpConfig.accountLinkingPolicy ?? 'verified_email',
      sources: allSources,
    });

    if (resolution.outcome === 'conflict') {
      const errCode =
        resolution.reason === 'email_domain_not_allowed'
          ? 'domain_mismatch'
          : resolution.reason === 'privileged_account_link_denied'
            ? 'account_link_denied'
            : 'identity_conflict';
      return failAcs(
        403,
        'IDENTITY_CONFLICT',
        errCode,
        `SAML account resolution blocked: ${resolution.reason}`,
        source.sourceId,
      );
    }

    const nowIso = new Date().toISOString();

    // Interactive SAML SSO Login Test Mode (`?mode=test`):
    // Records per-source verification without overwriting the admin's active `agy_session` cookie.
    if (testContext && activeState) {
      if (services.config.authMode !== 'dev_open') {
        const currentCaller = await resolveCurrentOrgAdminCaller(req, services);
        // If a session caller is attached to this request, it MUST be the active org_admin
        // who initiated the test. Only fall back to the HMAC-signed state initiator when no
        // session cookie was sent (cross-site HTTP-POST where SameSite=Lax omits `agy_session`).
        let verifiedAdmin: User | null = null;
        if (currentCaller) {
          if (
            currentCaller.status === 'active' &&
            currentCaller.role === 'org_admin' &&
            (!activeState.initiatorUserId || currentCaller.userId === activeState.initiatorUserId)
          ) {
            verifiedAdmin = currentCaller;
          }
        } else if (activeState.initiatorUserId) {
          const initiator = await services.repo.getUser(activeState.initiatorUserId);
          if (initiator && initiator.status === 'active' && initiator.role === 'org_admin') {
            verifiedAdmin = initiator;
          }
        }

        if (!verifiedAdmin) {
          return failAcs(
            403,
            'ADMIN_SESSION_REQUIRED',
            'admin_session_required',
            'Active organization administrator session required for SAML interactive test',
            source.sourceId,
          );
        }
      }

      if (resolution.user) {
        if (resolution.user.status !== 'active') {
          return failAcs(
            403,
            'USER_INACTIVE',
            'account_inactive',
            `Access denied: enterprise account is '${resolution.user.status}'`,
            source.sourceId,
          );
        }
        const existingTeam = await services.repo.getTeam(resolution.user.teamId);
        if (existingTeam && isCohortExpired(existingTeam.expiresAt)) {
          return failAcs(
            403,
            'COHORT_EXPIRED',
            'cohort_expired',
            'Access denied: assigned team cohort has expired',
            source.sourceId,
          );
        }
      } else if (!matchedMapping && effectiveIdpConfig.unmappedUserPolicy !== 'jit_default_team') {
        return failAcs(
          403,
          'UNMAPPED_IDP_GROUP',
          'unmapped_group',
          'SAML user is not mapped to any authorized enterprise group',
          source.sourceId,
        );
      }

      const resolvedIsOrgAdmin = Boolean(
        matchedMapping?.assignedRole === 'org_admin' ||
          (resolution.user &&
            resolution.user.role === 'org_admin' &&
            resolution.user.status === 'active'),
      );

      await services.repo.recordIdpSourceSsoVerification(source.sourceId, {
        verifiedAt: nowIso,
        isOrgAdmin: resolvedIsOrgAdmin,
        email,
      });

      await recordAdminAudit(services, req, {
        action: 'auth.sso_interactive_test',
        targetType: 'idp_source',
        targetId: source.sourceId,
        actorEmail: email,
        actorRole: resolvedIsOrgAdmin ? 'org_admin' : (resolution.user?.role ?? 'developer'),
        authSource: 'saml_sso',
        summary: `Interactive SAML 2.0 SSO test for '${source.name}' completed for '${email}' (isOrgAdmin=${resolvedIsOrgAdmin})`,
        after: {
          sourceId: source.sourceId,
          provider: 'saml_sso',
          verifiedEmail: email,
          isOrgAdmin: resolvedIsOrgAdmin,
          verifiedAt: nowIso,
        },
      });

      if (!resolvedIsOrgAdmin) {
        return failAcs(
          403,
          'NOT_ORG_ADMIN',
          'not_org_admin',
          'SAML SSO test verified a non-admin account; sign in with an org_admin account to unlock IdP-only mode.',
          source.sourceId,
        );
      }

      const target = appendQueryParamsToRelativePath(testContext.returnTo || '/access', {
        sso_test: 'pass',
        sourceId: source.sourceId,
        verifiedEmail: email,
      });
      reply.header('Set-Cookie', clearStateCookie);
      reply.header('Cache-Control', 'no-store');
      return reply.code(302).redirect(target);
    }

    let defaultPolicy = {
      monthlyUsdLimit: opsSettings.defaultUserMonthlyUsdLimit ?? 100,
      dailyUsdLimit:
        opsSettings.defaultUserDailyUsdLimit !== undefined
          ? opsSettings.defaultUserDailyUsdLimit
          : (25 as number | null),
      alertPct1: 70,
      alertPct2: 85,
      downgradePct: 90,
      hardStopPct: 100,
    };
    try {
      const starterDefault = loadStarterBootstrapConfig(services.config).defaultUserPolicy;
      defaultPolicy = {
        ...starterDefault,
        monthlyUsdLimit:
          opsSettings.defaultUserMonthlyUsdLimit ?? starterDefault.monthlyUsdLimit,
        dailyUsdLimit:
          opsSettings.defaultUserDailyUsdLimit !== undefined
            ? opsSettings.defaultUserDailyUsdLimit
            : starterDefault.dailyUsdLimit,
      };
    } catch {
      // Fallback to live opsSettings defaults
    }

    let user: User | null = resolution.user;
    if (user) {
      if (user.status !== 'active') {
        return failAcs(
          403,
          'USER_INACTIVE',
          'account_inactive',
          `Access denied: enterprise account is '${user.status}'`,
          source.sourceId,
        );
      }
      const existingTeam = await services.repo.getTeam(user.teamId);
      if (existingTeam && isCohortExpired(existingTeam.expiresAt)) {
        return failAcs(
          403,
          'COHORT_EXPIRED',
          'cohort_expired',
          'Access denied: assigned team cohort has expired',
          source.sourceId,
        );
      }

      const migratingFromLocal = isStandaloneIdpProvider(user.idpProvider);

      if (matchedMapping) {
        const targetTeam = await services.repo.getTeam(matchedMapping.teamId);
        if (targetTeam && !isCohortExpired(targetTeam.expiresAt)) {
          const isLastOrgAdmin =
            user.role === 'org_admin' &&
            (await wouldLeaveZeroActiveOrgAdmins(services, user.userId, 'developer', user.status));
          const existingIdentities = await services.repo.listUserIdentities(user.userId);
          const authoritativeSource =
            (user.authoritativeSourceId
              ? allSources.find((s) => s.sourceId === user!.authoritativeSourceId)
              : undefined) ??
            allSources.find(
              (s) =>
                existingIdentities.some((id) => id.isAuthoritative && id.sourceId === s.sourceId),
            ) ??
            null;
          const membershipRes = resolveMultiSourceMembershipChange({
            existingUser: user,
            incomingSource: source,
            incomingMapping: {
              teamId: targetTeam.teamId,
              buId: targetTeam.buId,
              role: matchedMapping.assignedRole,
            },
            authoritativeSource,
            conflictPolicy: idpConfig.multiIdpConflictPolicy ?? 'source_priority',
            isLastOrgAdmin,
          });
          const extraPatch = {
            displayName: membershipRes.incomingIsAuthoritative ? displayName : user.displayName,
            buId: membershipRes.nextBuId,
            teamId: membershipRes.nextTeamId,
            role: membershipRes.nextRole,
            identityConflict: membershipRes.flagConflict
              ? true
              : membershipRes.clearConflict
                ? false
                : Boolean(user.identityConflict),
            identityConflictDetail: membershipRes.flagConflict
              ? membershipRes.conflictDetail
              : membershipRes.clearConflict
                ? null
                : (user.identityConflictDetail ?? null),
            lastIdpSyncAt: nowIso,
          };
          if (migratingFromLocal) {
            const linked = await linkLocalUserToExternalIdpSource({
              repo: services.repo,
              user,
              source,
              idpSubject: subject,
              externalEmail: email,
              emailVerified: true,
              isAuthoritative: true,
              lastGroups: parsed.groups,
              lastSeenAt: nowIso,
              extraUserPatch: extraPatch,
            });
            user = linked.user;
          } else {
            user =
              (await services.repo.updateUser(user.userId, {
                ...extraPatch,
                authoritativeSourceId: membershipRes.nextAuthoritativeSourceId,
              })) ?? user;
            await services.repo.upsertUserIdentity({
              userId: user.userId,
              sourceId: source.sourceId,
              idpProvider: 'saml_sso',
              idpSubject: subject,
              externalEmail: email,
              emailVerified: true,
              isAuthoritative:
                !user.authoritativeSourceId || user.authoritativeSourceId === source.sourceId,
              status: 'active',
              lastGroups: parsed.groups,
              lastSeenAt: nowIso,
            });
          }
        } else if (migratingFromLocal) {
          const linked = await linkLocalUserToExternalIdpSource({
            repo: services.repo,
            user,
            source,
            idpSubject: subject,
            externalEmail: email,
            emailVerified: true,
            isAuthoritative: true,
            lastGroups: parsed.groups,
            lastSeenAt: nowIso,
          });
          user = linked.user;
        } else {
          user =
            (await services.repo.updateUser(user.userId, { lastIdpSyncAt: nowIso })) ?? user;
          await services.repo.upsertUserIdentity({
            userId: user.userId,
            sourceId: source.sourceId,
            idpProvider: 'saml_sso',
            idpSubject: subject,
            externalEmail: email,
            emailVerified: true,
            isAuthoritative:
              !user.authoritativeSourceId || user.authoritativeSourceId === source.sourceId,
            status: 'active',
            lastGroups: parsed.groups,
            lastSeenAt: nowIso,
          });
        }
      } else if (migratingFromLocal) {
        const linked = await linkLocalUserToExternalIdpSource({
          repo: services.repo,
          user,
          source,
          idpSubject: subject,
          externalEmail: email,
          emailVerified: true,
          isAuthoritative: true,
          lastGroups: parsed.groups,
          lastSeenAt: nowIso,
        });
        user = linked.user;
      } else {
        user =
          (await services.repo.updateUser(user.userId, {
            lastIdpSyncAt: nowIso,
          })) ?? user;
        await services.repo.upsertUserIdentity({
          userId: user.userId,
          sourceId: source.sourceId,
          idpProvider: 'saml_sso',
          idpSubject: subject,
          externalEmail: email,
          emailVerified: true,
          isAuthoritative:
            !user.authoritativeSourceId || user.authoritativeSourceId === source.sourceId,
          status: 'active',
          lastGroups: parsed.groups,
          lastSeenAt: nowIso,
        });
      }

      await services.budgetEngine.syncUserIdentityToRedis(user);
    } else if (matchedMapping) {
      const targetTeam = await services.repo.getTeam(matchedMapping.teamId);
      if (!targetTeam || !targetTeam.active || isCohortExpired(targetTeam.expiresAt)) {
        return failAcs(
          403,
          'TEAM_UNAVAILABLE',
          'team_unavailable',
          'Mapped team is unavailable or expired',
          source.sourceId,
        );
      }
      user = await services.repo.createUser({
        email,
        displayName,
        orgId: targetTeam.orgId,
        buId: targetTeam.buId,
        teamId: targetTeam.teamId,
        role: matchedMapping.assignedRole,
        status: 'active',
        statusSource: 'idp',
        idpProvider: 'saml_sso',
        idpSubject: subject,
        authoritativeSourceId: source.sourceId,
        lastIdpSyncAt: nowIso,
      });
      await services.repo.upsertUserIdentity({
        userId: user.userId,
        sourceId: source.sourceId,
        idpProvider: 'saml_sso',
        idpSubject: subject,
        externalEmail: email,
        emailVerified: true,
        isAuthoritative: true,
        status: 'active',
        lastGroups: parsed.groups,
        lastSeenAt: nowIso,
      });
      const policy = await services.repo.upsertBudgetPolicy('user', user.userId, {
        monthlyUsdLimit: defaultPolicy.monthlyUsdLimit,
        dailyUsdLimit: defaultPolicy.dailyUsdLimit,
        alertPct1: defaultPolicy.alertPct1,
        alertPct2: defaultPolicy.alertPct2,
        downgradePct: defaultPolicy.downgradePct,
        hardStopPct: defaultPolicy.hardStopPct,
        downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
        updatedBy: `saml-sso:${matchedMapping.idpGroupId}`,
      });
      await services.budgetEngine.syncPolicyToRedis(policy);
      await services.budgetEngine.syncUserIdentityToRedis(user);
    } else if (effectiveIdpConfig.unmappedUserPolicy === 'jit_default_team') {
      const teams = await services.repo.listTeams();
      const preferredDefaultTeamId = effectiveIdpConfig.defaultTeamId ?? idpConfig.defaultTeamId;
      const targetTeam =
        (preferredDefaultTeamId
          ? teams.find((t) => t.teamId === preferredDefaultTeamId && t.active)
          : null) ??
        teams.find((t) => t.active) ??
        null;
      if (!targetTeam || isCohortExpired(targetTeam.expiresAt)) {
        return failAcs(
          403,
          'TEAM_UNAVAILABLE',
          'team_unavailable',
          'No active default team available for SAML JIT provisioning',
          source.sourceId,
        );
      }
      user = await services.repo.createUser({
        email,
        displayName,
        orgId: targetTeam.orgId,
        buId: targetTeam.buId,
        teamId: targetTeam.teamId,
        role: 'developer',
        status: 'active',
        statusSource: 'idp',
        idpProvider: 'saml_sso',
        idpSubject: subject,
        authoritativeSourceId: source.sourceId,
        lastIdpSyncAt: nowIso,
      });
      await services.repo.upsertUserIdentity({
        userId: user.userId,
        sourceId: source.sourceId,
        idpProvider: 'saml_sso',
        idpSubject: subject,
        externalEmail: email,
        emailVerified: true,
        isAuthoritative: true,
        status: 'active',
        lastGroups: parsed.groups,
        lastSeenAt: nowIso,
      });
      const policy = await services.repo.upsertBudgetPolicy('user', user.userId, {
        monthlyUsdLimit: defaultPolicy.monthlyUsdLimit,
        dailyUsdLimit: defaultPolicy.dailyUsdLimit,
        alertPct1: defaultPolicy.alertPct1,
        alertPct2: defaultPolicy.alertPct2,
        downgradePct: defaultPolicy.downgradePct,
        hardStopPct: defaultPolicy.hardStopPct,
        downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
        updatedBy: 'saml-sso-jit-default-team',
      });
      await services.budgetEngine.syncPolicyToRedis(policy);
      await services.budgetEngine.syncUserIdentityToRedis(user);
    } else {
      return failAcs(
        403,
        'UNMAPPED_IDP_GROUP',
        'unmapped_group',
        'SAML user is not mapped to any authorized enterprise group',
        source.sourceId,
      );
    }

    // Record per-source SSO verification (stamps lastVerifiedAdminSsoAt when user is org_admin)
    await services.repo.recordIdpSourceSsoVerification(source.sourceId, {
      verifiedAt: nowIso,
      isOrgAdmin: user.role === 'org_admin',
      email: user.email,
    });

    await recordAdminAudit(services, req, {
      action: 'auth.saml_login',
      targetType: 'user',
      targetId: user.userId,
      actorEmail: user.email,
      actorRole: user.role,
      authSource: 'saml_sso',
      buId: user.buId,
      summary: `User '${user.email}' authenticated via SAML 2.0 source '${source.name}'`,
      after: { sourceId: source.sourceId, email: user.email, role: user.role },
    });

    const sessionToken = await createSessionToken(user, services.sessionSecret, {
      authMethod: 'saml',
    });
    const sessionCookie = buildSessionCookieHeader(sessionToken, { secure });
    reply.header('Set-Cookie', [clearStateCookie, sessionCookie]);
    reply.header('Cache-Control', 'no-store');

    if (prefersJsonResponse(req)) {
      return reply.code(200).send({
        authenticated: true,
        user,
        sourceId: source.sourceId,
        authMethod: 'saml',
      });
    }
    return reply.code(302).redirect(activeState?.returnTo || '/');
  });
}
