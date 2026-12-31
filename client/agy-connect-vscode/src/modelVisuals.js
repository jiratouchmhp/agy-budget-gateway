'use strict';

/**
 * Zero-dependency visual primitives for the AI Enterprise Gateway VS Code sidebar:
 * - All 20 official model provider SVG marks (exact path parity with apps/web BrandIcons.tsx)
 * - Adaptive model display name + reasoning effort extraction
 * - Tool category, device OS, and crisp UI icons
 * - Theme-adaptive inline SVG scene illustrations using VS Code / --agy-* CSS variables
 *
 * Strict CSP guarantee: NEVER emits inline `style="..."` or `on*="..."` attributes.
 * Every dynamic text value is escaped via `escapeHtml()`.
 */

const MODEL_PROVIDERS = Object.freeze([
  'google',
  'anthropic',
  'openai',
  'xai',
  'meta',
  'mistral',
  'deepseek',
  'azure_openai',
  'custom_openai',
  'qwen',
  'aws_bedrock',
  'groq',
  'together',
  'openrouter',
  'ai21',
  'zai',
  'writer',
  'moonshot',
  'minimax',
  'vertex_partner',
]);

const KNOWN_MODEL_PROVIDERS = new Set(MODEL_PROVIDERS);

const PUBLISHER_PROVIDER_ALIASES = Object.freeze({
  mistralai: 'mistral',
  'deepseek-ai': 'deepseek',
  'zai-org': 'zai',
  moonshotai: 'moonshot',
  minimaxai: 'minimax',
});

const PROVIDER_LABELS = Object.freeze({
  google: 'Google',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  xai: 'xAI',
  meta: 'Meta',
  mistral: 'Mistral',
  deepseek: 'DeepSeek',
  azure_openai: 'Azure OpenAI',
  custom_openai: 'Custom Endpoint',
  qwen: 'Qwen',
  aws_bedrock: 'AWS Bedrock',
  groq: 'Groq',
  together: 'Together AI',
  openrouter: 'OpenRouter',
  ai21: 'AI21 Labs',
  zai: 'Zhipu AI',
  writer: 'Writer',
  moonshot: 'Moonshot',
  minimax: 'MiniMax',
  vertex_partner: 'Vertex Partner',
});

const EFFORT_LABELS = Object.freeze({
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
});

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;

const TRAILING_DESCRIPTIVE_OR_EFFORT_PAREN_RE =
  /\s*\((?:low|medium|high|x-?high|max|workhorse|balanced(?:\s+pro)?|frontier(?:\s+reasoning)?|deep\s+reasoning|reasoning|thinking|fast(?:\s+worker)?|economy|preview|public\s+preview|private\s+preview|experimental|beta)\)\s*$/i;

const ROUTING_PREFIX_SET = new Set([
  'vertex_ai',
  'vertex',
  'google',
  'anthropic',
  'openai',
  'azure',
  'azure_openai',
  'bedrock',
  'aws_bedrock',
  'groq',
  'together',
  'together_ai',
  'openrouter',
  'meta',
  'mistral',
  'mistralai',
  'deepseek',
  'deepseek-ai',
  'qwen',
  'xai',
  'ai21',
  'zai',
  'zai-org',
  'writer',
  'moonshot',
  'moonshotai',
  'minimax',
  'minimaxai',
  'custom_openai',
  'models',
]);

const OPENAI_O_SERIES_RE = /(?:^|[-_./])o[134](?:$|[-_./])/;
const META_WORD_RE = /(?:^|[-_./])meta(?:$|[-_./])/;

const SPECIAL_TOKEN_CASING = Object.freeze({
  gpt: 'GPT',
  deepseek: 'DeepSeek',
  minimax: 'MiniMax',
  openai: 'OpenAI',
  xai: 'xAI',
  ai21: 'AI21',
  glm: 'GLM',
  qwq: 'QwQ',
  qwen: 'Qwen',
  codestral: 'Codestral',
  mixtral: 'Mixtral',
  mistral: 'Mistral',
  palmyra: 'Palmyra',
  kimi: 'Kimi',
  jamba: 'Jamba',
  llama: 'Llama',
  grok: 'Grok',
  claude: 'Claude',
  gemini: 'Gemini',
  o1: 'o1',
  o3: 'o3',
  o4: 'o4',
});

const UI_ICON_NAMES = Object.freeze([
  'refresh',
  'chevron',
  'external',
  'copy',
  'terminal',
  'shield',
  'wallet',
  'check',
  'alert',
  'clock',
  'bolt',
  'sliders',
  'layers',
  'activity',
  'server',
]);

/**
 * Strictly escapes untrusted strings before HTML/SVG interpolation.
 * @param {unknown} value
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;');
}

function sanitizeSize(size, fallback) {
  const n = typeof size === 'number' && Number.isFinite(size) ? Math.round(size) : fallback;
  return Math.max(8, Math.min(256, n));
}

function sanitizeUidPrefix(prefix, fallback) {
  const cleaned = String(prefix ?? '').replace(/[^A-Za-z0-9_-]/g, '');
  return cleaned || fallback;
}

/**
 * Exact official SVG icon bodies matching `apps/web/src/components/icons/BrandIcons.tsx`.
 * Every entry uses only SVG presentation attributes and `currentColor`.
 */
const PROVIDER_ICON_DEFS = Object.freeze({
  google: {
    attrs: 'fill="currentColor" fill-rule="evenodd"',
    body: '<path d="M20.616 10.835a14.147 14.147 0 0 1 -4.45 -3.001 14.111 14.111 0 0 1 -3.678 -6.452 .503 .503 0 0 0 -.975 0 14.134 14.134 0 0 1 -3.679 6.452 14.155 14.155 0 0 1 -4.45 3.001c-.65.28-1.318.505-2.002.678a.502 .502 0 0 0 0 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 0 1 4.45 3.001 14.112 14.112 0 0 1 3.679 6.453 .502 .502 0 0 0 .975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 0 1 3.001 -4.45 14.113 14.113 0 0 1 6.453 -3.678 .503 .503 0 0 0 0 -.975 13.245 13.245 0 0 1 -2.003 -.678z" />',
  },
  anthropic: {
    attrs: 'fill="currentColor" fill-rule="evenodd"',
    body: '<path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z" />',
  },
  openai: {
    attrs: 'fill="currentColor" fill-rule="evenodd"',
    body: '<path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z" />',
  },
  xai: {
    attrs: 'fill="currentColor" fill-rule="evenodd"',
    body: '<path d="M6.469 8.776L16.512 23h-4.464L2.005 8.776H6.47zm-.004 7.9l2.233 3.164L6.467 23H2l4.465-6.324zM22 2.582V23h-3.659V7.764L22 2.582zM22 1l-9.952 14.095-2.233-3.163L17.533 1H22z" />',
  },
  meta: {
    attrs: 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"',
    body: '<path d="M18.178 8c5.096 0 5.096 8 0 8-5.095 0-7.133-8-12.739-8-4.585 0-4.585 8 0 8 5.606 0 7.644-8 12.74-8z" />',
  },
  mistral: {
    attrs: 'fill="currentColor"',
    body: '<path d="M3 4h4v4H3V4zm14 0h4v4h-4V4zM3 8h8v4H3V8zm10 0h8v4h-8V8zM3 12h18v4H3v-4zm0 4h4v4H3v-4zm7 0h4v4h-4v-4zm7 0h4v4h-4v-4z" />',
  },
  deepseek: {
    attrs: 'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"',
    body: '<circle cx="12" cy="12" r="9" /><path d="M15.8 8.2l-2.4 6.2-6.2 2.4 2.4-6.2 6.2-2.4z" />',
  },
  azure_openai: {
    attrs: 'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"',
    body: '<path d="M13 3L4 19h5l2.5-4.5L15 19h5L13 3z" /><path d="M9.5 14.5h6" />',
  },
  custom_openai: {
    attrs: 'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"',
    body: '<rect x="3" y="4" width="18" height="6" rx="1.5" /><rect x="3" y="14" width="18" height="6" rx="1.5" /><circle cx="7" cy="7" r="1" fill="currentColor" /><circle cx="7" cy="17" r="1" fill="currentColor" />',
  },
  qwen: {
    attrs: 'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"',
    body: '<polygon points="12 3 20 7.5 20 16.5 12 21 4 16.5 4 7.5 12 3" /><circle cx="12" cy="12" r="3" /><path d="M14.5 14.5L18 18" />',
  },
  aws_bedrock: {
    attrs: 'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"',
    body: '<path d="M12 3l8 4.5-8 4.5-8-4.5L12 3z" /><path d="M4 12l8 4.5 8-4.5" /><path d="M4 16.5L12 21l8-4.5" />',
  },
  groq: {
    attrs: 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"',
    body: '<path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" />',
  },
  together: {
    attrs: 'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"',
    body: '<circle cx="9" cy="12" r="5" /><circle cx="15" cy="12" r="5" />',
  },
  openrouter: {
    attrs: 'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"',
    body: '<circle cx="5" cy="12" r="2.2" /><circle cx="19" cy="6" r="2.2" /><circle cx="19" cy="18" r="2.2" /><path d="M7.2 11.2L16.8 6.8" /><path d="M7.2 12.8L16.8 17.2" />',
  },
  ai21: {
    attrs: 'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"',
    body: '<path d="M4 18L10 6l6 12" /><path d="M6.5 14h7" /><path d="M19 6v12" />',
  },
  zai: {
    attrs: 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"',
    body: '<path d="M5 6h14L5 18h14" />',
  },
  writer: {
    attrs: 'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"',
    body: '<path d="M4 6l3.5 12L12 8l4.5 10L20 6" />',
  },
  moonshot: {
    attrs: 'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"',
    body: '<path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z" />',
  },
  minimax: {
    attrs: 'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"',
    body: '<path d="M4 18V7l5 6 3-4 3 4 5-6v11" />',
  },
  vertex_partner: {
    attrs: 'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"',
    body: '<polygon points="12 2.5 20 7 20 17 12 21.5 4 17 4 7 12 2.5" /><circle cx="12" cy="12" r="2.5" fill="currentColor" />',
  },
});

/**
 * Resolves the canonical provider key (one of 20 official `MODEL_PROVIDERS`) from a
 * model ID and optional explicit provider string. Mirrors `BrandIcons.tsx` parity,
 * including publisher aliases, routing prefixes, and effort suffixes.
 *
 * @param {string | null | undefined} modelId
 * @param {string | null | undefined} [explicitProvider]
 * @returns {string}
 */
function inferProviderFromModel(modelId, explicitProvider) {
  const rawProvider =
    typeof explicitProvider === 'string' ? explicitProvider.trim().toLowerCase() : '';
  if (rawProvider) {
    const aliased = PUBLISHER_PROVIDER_ALIASES[rawProvider] || rawProvider;
    if (KNOWN_MODEL_PROVIDERS.has(aliased)) {
      return aliased;
    }
  }

  const rawLower = typeof modelId === 'string' ? modelId.trim().toLowerCase() : '';
  const strippedEffort = rawLower.replace(EFFORT_SUFFIX_RE, '');
  const segments = strippedEffort.split('/').filter(Boolean);
  const hasSeg = (name) => segments.includes(name);

  if (strippedEffort.includes('bedrock')) return 'aws_bedrock';
  if (strippedEffort.includes('qwen')) return 'qwen';
  if (strippedEffort.includes('groq')) return 'groq';
  if (strippedEffort.includes('together')) return 'together';
  if (strippedEffort.includes('openrouter')) return 'openrouter';
  if (
    strippedEffort.includes('claude') ||
    strippedEffort.includes('opus') ||
    strippedEffort.includes('sonnet') ||
    strippedEffort.includes('haiku') ||
    strippedEffort.includes('fable') ||
    hasSeg('anthropic')
  ) {
    return 'anthropic';
  }
  if (strippedEffort.includes('azure')) return 'azure_openai';
  if (strippedEffort.includes('gpt') || OPENAI_O_SERIES_RE.test(strippedEffort)) {
    return 'openai';
  }
  if (strippedEffort.includes('grok') || hasSeg('xai')) return 'xai';
  if (strippedEffort.includes('llama') || META_WORD_RE.test(strippedEffort)) return 'meta';
  if (
    strippedEffort.includes('mistral') ||
    strippedEffort.includes('codestral') ||
    strippedEffort.includes('mixtral') ||
    hasSeg('mistralai')
  ) {
    return 'mistral';
  }
  if (strippedEffort.includes('deepseek') || hasSeg('deepseek-ai')) return 'deepseek';
  if (strippedEffort.includes('jamba') || strippedEffort.includes('ai21')) return 'ai21';
  if (strippedEffort.includes('glm') || strippedEffort.includes('zai') || hasSeg('zai-org')) {
    return 'zai';
  }
  if (strippedEffort.includes('palmyra') || strippedEffort.includes('writer')) return 'writer';
  if (
    strippedEffort.includes('kimi') ||
    strippedEffort.includes('moonshot') ||
    hasSeg('moonshotai')
  ) {
    return 'moonshot';
  }
  if (strippedEffort.includes('minimax') || hasSeg('minimaxai')) return 'minimax';
  if (hasSeg('openai')) return 'openai';
  if (strippedEffort.includes('gemini') || hasSeg('google')) return 'google';

  if (rawProvider && rawProvider !== 'google') {
    return 'vertex_partner';
  }
  return 'google';
}

/**
 * Renders the crisp inline official SVG icon for any model or provider.
 * @param {string | null | undefined} modelId
 * @param {string | null | undefined} [provider]
 * @param {number} [size=14]
 * @returns {string}
 */
function renderModelIconSvg(modelId, provider, size = 14) {
  const resolved = inferProviderFromModel(modelId, provider);
  const spec = PROVIDER_ICON_DEFS[resolved] || PROVIDER_ICON_DEFS.google;
  const px = sanitizeSize(size, 14);
  return `<svg class="mv-svg mv-p-${resolved}" width="${px}" height="${px}" viewBox="0 0 24 24" ${spec.attrs} xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${spec.body}</svg>`;
}

/**
 * Renders the provider SVG icon wrapped in a themed squircle badge.
 * @param {string | null | undefined} modelId
 * @param {string | null | undefined} [provider]
 * @param {number} [size=14]
 * @returns {string}
 */
function renderModelIconBadge(modelId, provider, size = 14) {
  const resolved = inferProviderFromModel(modelId, provider);
  return `<span class="mv-badge mv-p-${resolved}" aria-hidden="true">${renderModelIconSvg(modelId, resolved, size)}</span>`;
}

/**
 * Strips provider routing prefixes like `vertex_ai/`, `anthropic/`, `openai/`,
 * `publishers/<pub>/models/`, and publisher namespaces for clean display naming.
 * @param {string} slug
 * @returns {string}
 */
function stripRoutingPrefixes(slug) {
  let current = String(slug || '').trim();
  if (!current) return '';

  // Handle Vertex publisher paths: vertex_ai/publishers/<pub>/models/<id>
  const publisherMatch = /^(?:vertex_ai\/)?publishers\/[^/]+\/models\/(.+)$/i.exec(current);
  if (publisherMatch) {
    current = publisherMatch[1].trim();
  }

  let guard = 0;
  while (current.includes('/') && guard < 4) {
    guard += 1;
    const slashIdx = current.indexOf('/');
    const head = current.slice(0, slashIdx).trim().toLowerCase();
    const rest = current.slice(slashIdx + 1).trim();
    if (!rest) break;
    if (ROUTING_PREFIX_SET.has(head)) {
      current = rest;
    } else {
      break;
    }
  }
  return current;
}

/**
 * Strips redundant trailing parentheticals like `(Workhorse)`, `(Balanced Pro)`, `(High)`.
 * @param {string} name
 * @returns {string}
 */
function stripTrailingModelParens(name) {
  let cleaned = String(name || '').trim();
  while (TRAILING_DESCRIPTIVE_OR_EFFORT_PAREN_RE.test(cleaned)) {
    const next = cleaned.replace(TRAILING_DESCRIPTIVE_OR_EFFORT_PAREN_RE, '').trim();
    if (!next || next === cleaned) break;
    cleaned = next;
  }
  return cleaned;
}

function lookupCatalogEntry(catalogNameMap, keys) {
  if (!catalogNameMap || typeof catalogNameMap !== 'object') return null;
  const isMap = typeof catalogNameMap.get === 'function';

  for (const key of keys) {
    if (!key) continue;
    const raw = isMap
      ? catalogNameMap.get(key)
      : Object.prototype.hasOwnProperty.call(catalogNameMap, key)
        ? catalogNameMap[key]
        : undefined;
    if (typeof raw === 'string' && raw.trim()) {
      return { displayName: raw.trim(), provider: null };
    }
    if (raw && typeof raw === 'object') {
      const displayName =
        typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName.trim() : '';
      const provider =
        typeof raw.provider === 'string' && raw.provider.trim() ? raw.provider.trim() : null;
      if (displayName || provider) {
        return { displayName, provider };
      }
    }
  }
  return null;
}

function formatSlugFallbackName(unprefixedSlug) {
  let clean = String(unprefixedSlug || '').trim();
  if (!clean) return 'Unknown model';

  // Strip Vertex snapshot version suffix (e.g. `@20250514`, `@default`)
  clean = clean.replace(/@(?:[0-9]{6,8}|default|latest)$/i, '').trim();
  if (!clean) return 'Unknown model';

  const rawTokens = clean.split(/[-_\s]+/).filter(Boolean);
  if (rawTokens.length === 0) return clean;

  // Expand fused brand + version tokens like `qwen3` -> `qwen`, `3`
  const expanded = [];
  for (const tok of rawTokens) {
    const fused = /^(qwen|llama|grok)(\d+(?:\.\d+)?)$/i.exec(tok);
    if (fused) {
      expanded.push(fused[1], fused[2]);
    } else {
      expanded.push(tok);
    }
  }

  // Merge adjacent 1-2 digit version pairs (`5`, `5` -> `5.5`; `6`, `2` -> `6.2`; `4`, `7` -> `4.7`)
  const merged = [];
  for (let i = 0; i < expanded.length; i += 1) {
    const cur = expanded[i];
    const next = expanded[i + 1];
    if (/^\d{1,2}$/.test(cur) && typeof next === 'string' && /^\d{1,2}$/.test(next)) {
      merged.push(`${cur}.${next}`);
      i += 1;
    } else {
      merged.push(cur);
    }
  }

  const formatted = merged.map((tok) => {
    const lower = tok.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(SPECIAL_TOKEN_CASING, lower)) {
      return SPECIAL_TOKEN_CASING[lower];
    }
    if (/^\d+(?:\.\d+)?$/.test(tok)) {
      return tok;
    }
    if (/^\d+(?:\.\d+)?[a-z]$/i.test(tok)) {
      // e.g. `4o`, `70b` -> keep `4o` lowercase 'o', uppercase `B`/`M` parameter sizes
      const unit = tok.slice(-1).toLowerCase();
      if (unit === 'b' || unit === 'm') {
        return `${tok.slice(0, -1)}${unit.toUpperCase()}`;
      }
      return lower;
    }
    const alphaNumModel = /^([rvkm])(\d+(?:\.\d+)?)$/i.exec(tok);
    if (alphaNumModel) {
      return `${alphaNumModel[1].toUpperCase()}${alphaNumModel[2]}`;
    }
    return lower.charAt(0).toUpperCase() + lower.slice(1);
  });

  // Join tokens cleanly, keeping `GPT-<version>` hyphenated (`GPT-6.2 Sol`, `GPT-4o Mini`)
  let out = '';
  for (let i = 0; i < formatted.length; i += 1) {
    const part = formatted[i];
    if (i === 0) {
      out = part;
    } else if (formatted[i - 1] === 'GPT' && /^\d+(?:\.\d+)?[a-z]?$/i.test(part)) {
      out += `-${part}`;
    } else {
      out += ` ${part}`;
    }
  }
  return out;
}

/**
 * Formats any model ID into a clean human display name, effort metadata, and provider.
 *
 * @param {string | null | undefined} modelId
 * @param {{
 *   displayName?: string | null,
 *   provider?: string | null,
 *   catalogNameMap?: Map<string, string | { displayName?: string, provider?: string }> | Record<string, string | { displayName?: string, provider?: string }> | null
 * }} [opts={}]
 * @returns {{
 *   baseModelId: string,
 *   baseName: string,
 *   effortKey: string | null,
 *   effortLabel: string | null,
 *   provider: string
 * }}
 */
function formatModelDisplay(modelId, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const rawId = typeof modelId === 'string' ? modelId.trim() : '';

  const effortMatch = rawId ? EFFORT_SUFFIX_RE.exec(rawId) : null;
  const effortKey = effortMatch ? effortMatch[1].toLowerCase() : null;
  const effortLabel = effortKey ? EFFORT_LABELS[effortKey] || null : null;
  const effortStrippedId = effortMatch ? rawId.slice(0, -effortMatch[0].length) : rawId;

  const unprefixedRawId = stripRoutingPrefixes(rawId);
  const unprefixedBaseId = stripRoutingPrefixes(effortStrippedId);
  const baseModelId = unprefixedBaseId || effortStrippedId;

  const catalogHit = lookupCatalogEntry(safeOpts.catalogNameMap, [
    rawId,
    effortStrippedId,
    unprefixedRawId,
    unprefixedBaseId,
  ]);

  const provider = inferProviderFromModel(
    rawId,
    safeOpts.provider || (catalogHit && catalogHit.provider) || null,
  );

  const explicitDisplay =
    typeof safeOpts.displayName === 'string' && safeOpts.displayName.trim()
      ? safeOpts.displayName.trim()
      : catalogHit && catalogHit.displayName
        ? catalogHit.displayName
        : '';

  const rawSlugSet = new Set(
    [rawId, effortStrippedId, unprefixedRawId, unprefixedBaseId]
      .filter(Boolean)
      .map((s) => s.toLowerCase()),
  );

  let baseName = '';
  if (explicitDisplay) {
    const cleanedExplicit = stripTrailingModelParens(explicitDisplay);
    // If caller passed a raw lowercase slug as displayName (e.g., backend fallback), humanize it
    if (cleanedExplicit && !rawSlugSet.has(cleanedExplicit.toLowerCase())) {
      baseName = cleanedExplicit;
    }
  }

  if (!baseName) {
    baseName = baseModelId ? formatSlugFallbackName(baseModelId) : 'Unknown model';
  }

  return {
    baseModelId,
    baseName,
    effortKey,
    effortLabel,
    provider,
  };
}

function normalizeToolCategory(category, toolName) {
  const cat = typeof category === 'string' ? category.trim().toLowerCase() : '';
  const name = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';

  if (cat === 'git') return 'git';
  if (cat === 'filesystem' || cat === 'file' || cat === 'files') return 'filesystem';
  if (cat === 'terminal' || cat === 'shell' || cat === 'bash' || cat === 'command') {
    return 'terminal';
  }
  if (cat === 'search' || cat === 'code_search' || cat === 'grep') return 'search';
  if (cat === 'planning' || cat === 'plan' || cat === 'subagent' || cat === 'workflow') {
    return 'planning';
  }
  if (cat === 'mcp' || cat === 'hook') return 'mcp';
  if (cat === 'web' || cat === 'web_browser' || cat === 'browser' || cat === 'http') return 'web';

  // Fallback inference from toolName when category is missing or 'other'
  if (name) {
    if (/^(?:git|gh)[-_:]|\b(?:git_diff|git_status|git_commit|pull_request)\b/.test(name)) {
      return 'git';
    }
    if (/^mcp(?:__|:|_)|:/.test(name)) return 'mcp';
    if (
      /(?:read_file|view_file|edit_file|write_file|write_to_file|replace_file|list_dir|create_file|delete_file|apply_patch|notebook)/.test(
        name,
      )
    ) {
      return 'filesystem';
    }
    if (/(?:run_command|command_status|terminal|bash|shell|execute_command|manage_task)/.test(name)) {
      return 'terminal';
    }
    if (/(?:grep|find_by_name|code_search|codebase_search|ripgrep|glob|search_files|^cs$)/.test(name)) {
      return 'search';
    }
    if (/(?:search_web|web_search|web_fetch|fetch_url|read_url|browser|moma_search)/.test(name)) {
      return 'web';
    }
    if (/(?:plan|step|focus|subagent|swarm|workflow|schedule|skill_search|task_boundary)/.test(name)) {
      return 'planning';
    }
  }

  return 'other';
}

const TOOL_CATEGORY_SHORT_LABELS = Object.freeze({
  filesystem: 'Files',
  terminal: 'Terminal',
  search: 'Search',
  planning: 'Plan',
  mcp: 'MCP',
  web: 'Web',
  git: 'Git',
  other: 'Tool',
});

const TOOL_ICON_BODIES = Object.freeze({
  filesystem:
    '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="8" y1="13" x2="16" y2="13" /><line x1="8" y1="17" x2="13" y2="17" />',
  terminal:
    '<polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" />',
  search:
    '<circle cx="11" cy="11" r="7" /><line x1="21" y1="21" x2="16.65" y2="16.65" />',
  planning:
    '<polygon points="12 2 2 7 12 12 22 7 12 2" /><polyline points="2 12 12 17 22 12" /><polyline points="2 17 12 22 22 17" />',
  mcp:
    '<path d="M12 22v-5" /><path d="M9 8V2" /><path d="M15 8V2" /><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />',
  web:
    '<circle cx="12" cy="12" r="9" /><line x1="3" y1="12" x2="21" y2="12" /><path d="M12 3a14.5 14.5 0 0 0 0 18 14.5 14.5 0 0 0 0-18" />',
  git:
    '<line x1="6" y1="3" x2="6" y2="15" /><circle cx="18" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M18 9a9 9 0 0 1-9 9" />',
  other:
    '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />',
});

/**
 * Returns a short human label for a tool category.
 * @param {string | null | undefined} category
 * @returns {string}
 */
function formatToolCategoryLabel(category) {
  const key = normalizeToolCategory(category, '');
  return TOOL_CATEGORY_SHORT_LABELS[key] || 'Tool';
}

/**
 * Renders a crisp Lucide-style inline SVG icon for a tool category or tool name.
 * @param {string | null | undefined} category
 * @param {string | null | undefined} [toolName]
 * @param {number} [size=13]
 * @returns {string}
 */
function renderToolIconSvg(category, toolName, size = 13) {
  const key = normalizeToolCategory(category, toolName);
  const body = TOOL_ICON_BODIES[key] || TOOL_ICON_BODIES.other;
  const px = sanitizeSize(size, 13);
  return `<svg class="mv-svg mv-tool mv-tool-${key}" width="${px}" height="${px}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${body}</svg>`;
}

/**
 * Renders a crisp inline SVG icon for a workstation operating system (`darwin`/macOS,
 * `windows`, `linux`, or generic laptop).
 * @param {string | null | undefined} os
 * @param {number} [size=14]
 * @returns {string}
 */
function renderDeviceOsIconSvg(os, size = 14) {
  const raw = typeof os === 'string' ? os.trim().toLowerCase() : '';
  const px = sanitizeSize(size, 14);

  if (raw.includes('darwin') || raw.includes('mac') || raw.includes('osx') || raw.includes('apple')) {
    return `<svg class="mv-svg mv-os mv-os-macos" width="${px}" height="${px}" viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M16.52 12.46c-.03-2.55 2.08-3.78 2.18-3.84-1.19-1.74-3.04-1.97-3.69-2-1.56-.16-3.07.93-3.86.93-.8 0-2.02-.91-3.33-.88-1.7.03-3.28.99-4.15 2.52-1.79 3.1-.46 7.67 1.27 10.18.85 1.23 1.86 2.61 3.19 2.56 1.28-.05 1.77-.83 3.32-.83 1.54 0 1.99.83 3.34.8 1.38-.03 2.26-1.25 3.1-2.48.98-1.43 1.38-2.82 1.4-2.89-.03-.02-2.74-1.05-2.77-4.07zM14 5.1c.71-.86 1.19-2.05 1.06-3.24-1.02.04-2.26.68-2.99 1.54-.65.75-1.23 1.96-1.07 3.12 1.14.09 2.3-.58 3-1.42z" /></svg>`;
  }

  if (raw.includes('win')) {
    return `<svg class="mv-svg mv-os mv-os-windows" width="${px}" height="${px}" viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="3" y="3" width="8.2" height="8.2" rx="1" /><rect x="12.8" y="3" width="8.2" height="8.2" rx="1" /><rect x="3" y="12.8" width="8.2" height="8.2" rx="1" /><rect x="12.8" y="12.8" width="8.2" height="8.2" rx="1" /></svg>`;
  }

  if (
    raw.includes('linux') ||
    raw.includes('ubuntu') ||
    raw.includes('debian') ||
    raw.includes('fedora') ||
    raw.includes('arch') ||
    raw.includes('centos') ||
    raw.includes('wsl') ||
    raw.includes('chromeos')
  ) {
    return `<svg class="mv-svg mv-os mv-os-linux" width="${px}" height="${px}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M8.5 7.5a3.5 3.5 0 0 1 7 0v2.3c1.6 1.5 2.5 3.8 2.5 6.2 0 1.9-1 3.5-2.7 4H8.7C7 19.5 6 17.9 6 16c0-2.4.9-4.7 2.5-6.2V7.5Z" /><circle cx="10.5" cy="7.5" r="0.7" fill="currentColor" /><circle cx="13.5" cy="7.5" r="0.7" fill="currentColor" /><path d="M10.5 10c.9.6 2.1.6 3 0" /><path d="M7.5 20.5h3.5" /><path d="M13 20.5h3.5" /></svg>`;
  }

  return `<svg class="mv-svg mv-os mv-os-generic" width="${px}" height="${px}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="4" y="5" width="16" height="11" rx="2" /><line x1="2" y1="20" x2="22" y2="20" /></svg>`;
}

const UI_ICON_BODIES = Object.freeze({
  refresh:
    '<path d="M21 12a9 9 0 1 1-2.64-6.36" /><polyline points="21 3 21 9 15 9" />',
  chevron: '<polyline points="9 18 15 12 9 6" />',
  external:
    '<path d="M15 3h6v6" /><path d="M10 14 21 3" /><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />',
  copy:
    '<rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />',
  terminal:
    '<polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" />',
  shield:
    '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /><path d="m9 12 2 2 4-4" />',
  wallet:
    '<path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1" /><path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4" />',
  check: '<polyline points="20 6 9 17 4 12" />',
  alert:
    '<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" />',
  clock:
    '<circle cx="12" cy="12" r="9" /><polyline points="12 7 12 12 15.5 14" />',
  bolt: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />',
  sliders:
    '<line x1="21" y1="4" x2="14" y2="4" /><line x1="10" y1="4" x2="3" y2="4" /><line x1="21" y1="12" x2="12" y2="12" /><line x1="8" y1="12" x2="3" y2="12" /><line x1="21" y1="20" x2="16" y2="20" /><line x1="12" y1="20" x2="3" y2="20" /><line x1="14" y1="2" x2="14" y2="6" /><line x1="8" y1="10" x2="8" y2="14" /><line x1="16" y1="18" x2="16" y2="22" />',
  layers:
    '<polygon points="12 2 2 7 12 12 22 7 12 2" /><polyline points="2 12 12 17 22 12" /><polyline points="2 17 12 22 22 17" />',
  activity: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />',
  server:
    '<rect x="2" y="3" width="20" height="7" rx="2" /><rect x="2" y="14" width="20" height="7" rx="2" /><line x1="6" y1="6.5" x2="6.01" y2="6.5" /><line x1="6" y1="17.5" x2="6.01" y2="17.5" />',
});

/**
 * Renders a crisp 14px UI icon by name.
 * @param {string} name
 * @param {number} [size=14]
 * @returns {string}
 */
function renderUiIconSvg(name, size = 14) {
  const raw = typeof name === 'string' ? name.trim().toLowerCase() : '';
  const key = Object.prototype.hasOwnProperty.call(UI_ICON_BODIES, raw) ? raw : 'activity';
  const px = sanitizeSize(size, 14);
  return `<svg class="mv-svg mv-ui mv-ui-${key}" width="${px}" height="${px}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${UI_ICON_BODIES[key]}</svg>`;
}

/**
 * Renders bespoke, theme-adaptive inline SVG illustrations using CSS variables
 * and CSP-safe CSS animation classes (zero inline `style=""` attributes).
 *
 * Supported scenes:
 * - `disconnected` (240x96): IDE card -> shimmering cobalt shield -> Cloud Gateway node
 * - `pending` (220x88): Browser tab card + pulsing cobalt approval ring + Editor card
 * - `ready` (220x84): Smooth ascending sparkline card + emerald check medallion
 * - `topology` (292x68): 3-node Editor -> Local Proxy (:port) -> AI Gateway flow
 * - `empty_chart` (180x76): Clean mini bar + trend vector scene
 * - `empty_list` (160x68): Clean stacked cards vector scene
 *
 * @param {string} scene
 * @param {{
 *   uidPrefix?: string,
 *   status?: 'active' | 'restarting' | 'reload_needed' | 'extension_missing' | 'error' | string,
 *   port?: number
 * }} [opts={}]
 * @returns {string}
 */
function renderSceneGraphic(scene, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const kind = typeof scene === 'string' ? scene.trim().toLowerCase() : 'empty_list';

  if (kind === 'disconnected') {
    const uid = sanitizeUidPrefix(safeOpts.uidPrefix, 'sc-disc');
    const gShield = `${uid}-shield`;
    const gBar = `${uid}-bar`;
    return `<svg class="mv-scene mv-scene-disconnected" width="240" height="96" viewBox="0 0 240 96" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <defs>
    <linearGradient id="${gShield}" x1="112" y1="35" x2="128" y2="55" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="var(--agy-accent-2)" stop-opacity="0.28" />
      <stop offset="100%" stop-color="var(--agy-accent)" stop-opacity="0.10" />
    </linearGradient>
    <linearGradient id="${gBar}" x1="168" y1="25" x2="218" y2="25" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="var(--agy-accent)" />
      <stop offset="100%" stop-color="var(--agy-accent-2)" />
    </linearGradient>
  </defs>
  <ellipse cx="120" cy="87" rx="96" ry="5" fill="var(--agy-border)" opacity="0.55" />
  <path d="M80 45H160" stroke="var(--agy-border)" stroke-width="1.5" />
  <path class="mv-flow-dash" d="M80 45H160" stroke="var(--agy-accent-2)" stroke-width="1.75" stroke-dasharray="4 4" stroke-linecap="round" />
  <circle class="mv-flow-dot" cx="93" cy="45" r="3" fill="var(--agy-accent)" />
  <circle class="mv-flow-dot mv-flow-dot-2" cx="147" cy="45" r="2.6" fill="var(--agy-accent-2)" />
  <g class="mv-node-card">
    <rect x="14" y="18" width="66" height="54" rx="9" fill="var(--agy-surface)" stroke="var(--agy-border)" stroke-width="1.25" />
    <path d="M14 31H80" stroke="var(--agy-border)" stroke-width="1" />
    <circle cx="23" cy="24.5" r="1.8" fill="var(--agy-muted)" opacity="0.55" />
    <circle cx="29" cy="24.5" r="1.8" fill="var(--agy-muted)" opacity="0.55" />
    <circle cx="35" cy="24.5" r="1.8" fill="var(--agy-muted)" opacity="0.55" />
    <rect x="22" y="38" width="18" height="4" rx="2" fill="var(--agy-accent-2)" opacity="0.85" />
    <rect x="43" y="38" width="26" height="4" rx="2" fill="var(--agy-border)" />
    <rect x="26" y="47" width="38" height="4" rx="2" fill="var(--agy-border)" />
    <rect x="22" y="56" width="26" height="4" rx="2" fill="var(--agy-accent)" opacity="0.45" />
    <rect x="52" y="56" width="16" height="4" rx="2" fill="var(--agy-border)" opacity="0.8" />
  </g>
  <g class="mv-shield-hub">
    <circle class="mv-pulse-ring" cx="120" cy="45" r="21" fill="var(--agy-accent)" fill-opacity="0.11" stroke="var(--agy-accent-2)" stroke-opacity="0.38" stroke-width="1" />
    <circle cx="120" cy="45" r="15.5" fill="var(--agy-surface)" stroke="var(--agy-accent)" stroke-width="1.5" />
    <path d="M120 35.5L127.5 38.5V44.4C127.5 49.1 124.3 52.7 120 54.4C115.7 52.7 112.5 49.1 112.5 44.4V38.5L120 35.5Z" fill="url(#${gShield})" stroke="var(--agy-accent)" stroke-width="1.4" stroke-linejoin="round" />
    <path d="M116.8 45.1L119.1 47.4L123.5 42.8" stroke="var(--agy-accent)" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
  </g>
  <g class="mv-node-card">
    <rect x="160" y="18" width="66" height="54" rx="9" fill="var(--agy-surface)" stroke="var(--agy-border)" stroke-width="1.25" />
    <rect x="170" y="25" width="46" height="3" rx="1.5" fill="url(#${gBar})" />
    <path d="M181.5 51H204.5A6 6 0 0 0 205.4 39.1A8.4 8.4 0 0 0 189.2 36.2A6.8 6.8 0 0 0 181.5 41.8A4.7 4.7 0 0 0 181.5 51Z" fill="var(--agy-accent)" fill-opacity="0.12" stroke="var(--agy-accent-2)" stroke-width="1.5" stroke-linejoin="round" />
    <circle cx="182" cy="60" r="2.2" fill="var(--agy-accent-2)" opacity="0.85" />
    <circle cx="193" cy="60" r="2.2" fill="var(--agy-accent)" opacity="0.6" />
    <circle cx="204" cy="60" r="2.2" fill="var(--agy-green)" />
  </g>
</svg>`;
  }

  if (kind === 'pending') {
    const uid = sanitizeUidPrefix(safeOpts.uidPrefix, 'sc-pend');
    const gRing = `${uid}-ring`;
    return `<svg class="mv-scene mv-scene-pending" width="220" height="88" viewBox="0 0 220 88" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <defs>
    <linearGradient id="${gRing}" x1="94" y1="25" x2="126" y2="57" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="var(--agy-accent-2)" />
      <stop offset="100%" stop-color="var(--agy-accent)" />
    </linearGradient>
  </defs>
  <ellipse cx="110" cy="80" rx="86" ry="4.5" fill="var(--agy-border)" opacity="0.55" />
  <path d="M76 41H144" stroke="var(--agy-border)" stroke-width="1.4" />
  <path class="mv-flow-dash" d="M76 41H144" stroke="var(--agy-accent-2)" stroke-width="1.6" stroke-dasharray="3.5 3.5" stroke-linecap="round" />
  <g class="mv-node-card">
    <rect x="12" y="16" width="64" height="50" rx="8" fill="var(--agy-surface)" stroke="var(--agy-border)" stroke-width="1.25" />
    <path d="M12 28H76" stroke="var(--agy-border)" stroke-width="1" />
    <circle cx="20" cy="22" r="2" fill="var(--agy-green)" />
    <rect x="26" y="20" width="38" height="4" rx="2" fill="var(--agy-border)" />
    <rect x="21" y="35" width="46" height="5" rx="2.5" fill="var(--agy-border)" />
    <rect x="26" y="45" width="36" height="12" rx="4" fill="var(--agy-accent)" fill-opacity="0.14" stroke="var(--agy-accent-2)" stroke-width="1.1" />
    <path d="M40.5 51L43 53.3L47.5 48.8" stroke="var(--agy-accent)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
  </g>
  <g class="mv-approval-hub">
    <circle class="mv-pulse-ring" cx="110" cy="41" r="19" fill="var(--agy-accent)" fill-opacity="0.11" stroke="var(--agy-accent-2)" stroke-opacity="0.42" stroke-width="1.1" />
    <circle cx="110" cy="41" r="13.5" fill="var(--agy-surface)" stroke="url(#${gRing})" stroke-width="1.6" />
    <path d="M105 41H115M111.5 37.5L115 41L111.5 44.5" stroke="var(--agy-accent)" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
  </g>
  <g class="mv-node-card">
    <rect x="144" y="16" width="64" height="50" rx="8" fill="var(--agy-surface)" stroke="var(--agy-border)" stroke-width="1.25" />
    <path d="M158 16V66" stroke="var(--agy-border)" stroke-width="1" />
    <circle cx="151" cy="25" r="2" fill="var(--agy-accent-2)" opacity="0.85" />
    <circle cx="151" cy="34" r="2" fill="var(--agy-border)" />
    <circle cx="151" cy="43" r="2" fill="var(--agy-border)" />
    <rect x="164" y="25" width="34" height="4.5" rx="2.25" fill="var(--agy-accent-2)" opacity="0.75" />
    <rect x="164" y="35" width="26" height="4.5" rx="2.25" fill="var(--agy-border)" />
    <rect x="164" y="45" width="36" height="4.5" rx="2.25" fill="var(--agy-border)" />
    <rect x="164" y="55" width="20" height="4" rx="2" fill="var(--agy-accent)" opacity="0.45" />
  </g>
</svg>`;
  }

  if (kind === 'ready') {
    const uid = sanitizeUidPrefix(safeOpts.uidPrefix, 'sc-ready');
    const gArea = `${uid}-area`;
    return `<svg class="mv-scene mv-scene-ready" width="220" height="84" viewBox="0 0 220 84" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <defs>
    <linearGradient id="${gArea}" x1="98" y1="18" x2="98" y2="62" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="var(--agy-accent-2)" stop-opacity="0.30" />
      <stop offset="100%" stop-color="var(--agy-accent-2)" stop-opacity="0.02" />
    </linearGradient>
  </defs>
  <ellipse cx="108" cy="76" rx="82" ry="4.5" fill="var(--agy-border)" opacity="0.55" />
  <rect x="26" y="10" width="146" height="58" rx="10" fill="var(--agy-surface)" stroke="var(--agy-border)" stroke-width="1.25" />
  <path d="M40 26H158M40 40H158M40 54H158" stroke="var(--agy-border)" stroke-width="0.9" opacity="0.7" />
  <path d="M42 54C58 52 66 44 82 41C98 38 108 30 124 27C136 24 146 21 156 19V60H42Z" fill="url(#${gArea})" />
  <path class="mv-spark-line" d="M42 54C58 52 66 44 82 41C98 38 108 30 124 27C136 24 146 21 156 19" stroke="var(--agy-accent-2)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
  <circle cx="82" cy="41" r="2.4" fill="var(--agy-surface)" stroke="var(--agy-accent-2)" stroke-width="1.5" />
  <circle cx="124" cy="27" r="2.4" fill="var(--agy-surface)" stroke="var(--agy-accent-2)" stroke-width="1.5" />
  <circle cx="156" cy="19" r="3" fill="var(--agy-accent)" stroke="var(--agy-surface)" stroke-width="1.5" />
  <g class="mv-ready-medallion">
    <circle class="mv-pulse-ring" cx="170" cy="54" r="18.5" fill="var(--agy-green)" fill-opacity="0.14" />
    <circle cx="170" cy="54" r="13.5" fill="var(--agy-surface)" stroke="var(--agy-green)" stroke-width="2" />
    <path d="M164.5 54.2L168.4 58.1L175.8 50.3" stroke="var(--agy-green)" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" />
  </g>
</svg>`;
  }

  if (kind === 'topology') {
    const uid = sanitizeUidPrefix(safeOpts.uidPrefix, 'sc-topo');
    const rawStatus =
      typeof safeOpts.status === 'string' ? safeOpts.status.trim().toLowerCase() : 'active';
    const portNum =
      typeof safeOpts.port === 'number' &&
      Number.isInteger(safeOpts.port) &&
      safeOpts.port > 0 &&
      safeOpts.port <= 65535
        ? safeOpts.port
        : 8787;

    let tone = 'ok';
    let strokeColor = 'var(--agy-green)';
    let isFlowing = rawStatus === 'active' || rawStatus === '';
    if (rawStatus === 'error') {
      tone = 'err';
      strokeColor = 'var(--agy-red)';
      isFlowing = false;
    } else if (
      rawStatus === 'restarting' ||
      rawStatus === 'reload_needed' ||
      rawStatus === 'extension_missing'
    ) {
      tone = 'warn';
      strokeColor = 'var(--agy-amber)';
      isFlowing = false;
    }

    const dashAttr = isFlowing
      ? ' stroke-dasharray="3.5 3.5"'
      : tone === 'warn'
        ? ' stroke-dasharray="2.5 3"'
        : '';
    const lineCls = isFlowing ? ' class="mv-flow-dash"' : '';
    const leftIndicator = isFlowing
      ? `<circle class="mv-flow-dot" cx="92" cy="34" r="2.7" fill="${strokeColor}" />`
      : `<circle cx="94" cy="34" r="2.6" fill="${strokeColor}" />`;
    const rightIndicator = isFlowing
      ? `<circle class="mv-flow-dot mv-flow-dot-2" cx="196" cy="34" r="2.7" fill="${strokeColor}" />`
      : tone === 'err'
        ? '<path d="M195 31L201 37M201 31L195 37" stroke="var(--agy-red)" stroke-width="1.8" stroke-linecap="round" />'
        : `<circle cx="198" cy="34" r="2.6" fill="${strokeColor}" />`;

    const gProxy = `${uid}-proxy`;

    return `<svg class="mv-scene mv-scene-topology mv-status-${tone}" width="292" height="68" viewBox="0 0 292 68" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <defs>
    <linearGradient id="${gProxy}" x1="108" y1="8" x2="184" y2="60" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="${strokeColor}" stop-opacity="0.12" />
      <stop offset="100%" stop-color="${strokeColor}" stop-opacity="0.02" />
    </linearGradient>
  </defs>
  <path d="M80 34H108" stroke="var(--agy-border)" stroke-width="1.5" />
  <path${lineCls} d="M80 34H106" stroke="${strokeColor}" stroke-width="1.75"${dashAttr} stroke-linecap="round" />
  <path d="M103 30.8L107.2 34L103 37.2" stroke="${strokeColor}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
  ${leftIndicator}
  <path d="M184 34H212" stroke="var(--agy-border)" stroke-width="1.5" />
  <path${lineCls} d="M184 34H210" stroke="${strokeColor}" stroke-width="1.75"${dashAttr} stroke-linecap="round" />
  <path d="M207 30.8L211.2 34L207 37.2" stroke="${strokeColor}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
  ${rightIndicator}
  <g class="mv-topo-node">
    <rect x="4" y="12" width="76" height="44" rx="8" fill="var(--agy-surface)" stroke="var(--agy-border)" stroke-width="1.25" />
    <rect x="33" y="19" width="18" height="12" rx="2.5" fill="none" stroke="var(--agy-accent-2)" stroke-width="1.4" />
    <path d="M38 24L40.5 26L38 28M43 28H46.5" stroke="var(--agy-accent-2)" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
    <text x="42" y="46" text-anchor="middle" fill="var(--agy-fg)" font-size="9.5" font-weight="600" class="mv-svg-label">Editor</text>
  </g>
  <g class="mv-topo-node mv-topo-proxy">
    <rect x="108" y="8" width="76" height="52" rx="8" fill="var(--agy-surface)" stroke="${strokeColor}" stroke-width="1.4" />
    <rect x="109" y="9" width="74" height="50" rx="7" fill="url(#${gProxy})" />
    <circle class="${isFlowing ? 'mv-live-dot' : 'mv-status-dot'}" cx="175" cy="17" r="3" fill="${strokeColor}" />
    <path d="M146 15.5L151.5 17.8V21.8C151.5 25.1 149.2 27.6 146 28.8C142.8 27.6 140.5 25.1 140.5 21.8V17.8L146 15.5Z" fill="none" stroke="${strokeColor}" stroke-width="1.4" stroke-linejoin="round" />
    <text x="146" y="42" text-anchor="middle" fill="var(--agy-fg)" font-size="9" font-weight="600" class="mv-svg-label">Local Proxy</text>
    <text x="146" y="53" text-anchor="middle" fill="var(--agy-muted)" font-size="8.5" class="mv-svg-mono">:${escapeHtml(String(portNum))}</text>
  </g>
  <g class="mv-topo-node">
    <rect x="212" y="12" width="76" height="44" rx="8" fill="var(--agy-surface)" stroke="var(--agy-border)" stroke-width="1.25" />
    <path d="M241 31H259A4.2 4.2 0 0 0 259.6 22.7A6 6 0 0 0 248 20.6A4.9 4.9 0 0 0 242.5 24.6A3.4 3.4 0 0 0 241 31Z" fill="var(--agy-accent)" fill-opacity="0.12" stroke="var(--agy-accent-2)" stroke-width="1.4" stroke-linejoin="round" />
    <text x="250" y="46" text-anchor="middle" fill="var(--agy-fg)" font-size="9.5" font-weight="600" class="mv-svg-label">AI Gateway</text>
  </g>
</svg>`;
  }

  if (kind === 'empty_chart') {
    const uid = sanitizeUidPrefix(safeOpts.uidPrefix, 'sc-echart');
    const gPeak = `${uid}-peak`;
    return `<svg class="mv-scene mv-scene-empty-chart" width="180" height="76" viewBox="0 0 180 76" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <defs>
    <linearGradient id="${gPeak}" x1="128" y1="22" x2="128" y2="58" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="var(--agy-accent)" />
      <stop offset="100%" stop-color="var(--agy-accent-2)" stop-opacity="0.7" />
    </linearGradient>
  </defs>
  <ellipse cx="90" cy="70" rx="64" ry="4" fill="var(--agy-border)" opacity="0.5" />
  <rect x="26" y="6" width="128" height="60" rx="10" fill="var(--agy-surface)" stroke="var(--agy-border)" stroke-width="1.25" />
  <path d="M38 22H142M38 35H142M38 48H142" stroke="var(--agy-border)" stroke-width="0.9" opacity="0.75" />
  <rect x="44" y="44" width="11" height="14" rx="2.5" fill="var(--agy-border)" />
  <rect x="64" y="37" width="11" height="21" rx="2.5" fill="var(--agy-border)" />
  <rect x="84" y="41" width="11" height="17" rx="2.5" fill="var(--agy-accent-2)" fill-opacity="0.32" />
  <rect x="104" y="30" width="11" height="28" rx="2.5" fill="var(--agy-accent-2)" fill-opacity="0.58" />
  <rect x="124" y="23" width="11" height="35" rx="2.5" fill="url(#${gPeak})" />
  <path d="M49 38L69 31L89 35L109 24L129 17" stroke="var(--agy-accent-2)" stroke-width="1.8" stroke-dasharray="1 5.5" stroke-linecap="round" />
</svg>`;
  }

  // Default: 'empty_list' (160x68)
  return `<svg class="mv-scene mv-scene-empty-list" width="160" height="68" viewBox="0 0 160 68" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <ellipse cx="80" cy="63" rx="56" ry="3.5" fill="var(--agy-border)" opacity="0.5" />
  <g opacity="1">
    <rect x="22" y="6" width="116" height="17" rx="6" fill="var(--agy-surface)" stroke="var(--agy-border)" stroke-width="1.15" />
    <circle cx="33" cy="14.5" r="4.2" fill="var(--agy-accent-2)" fill-opacity="0.3" />
    <rect x="42" y="10.5" width="48" height="3.6" rx="1.8" fill="var(--agy-border)" />
    <rect x="42" y="16" width="28" height="3" rx="1.5" fill="var(--agy-border)" opacity="0.7" />
  </g>
  <g opacity="0.74">
    <rect x="26" y="26" width="108" height="17" rx="6" fill="var(--agy-surface)" stroke="var(--agy-border)" stroke-width="1.15" />
    <circle cx="37" cy="34.5" r="4.2" fill="var(--agy-border)" />
    <rect x="46" y="30.5" width="42" height="3.6" rx="1.8" fill="var(--agy-border)" />
    <rect x="46" y="36" width="24" height="3" rx="1.5" fill="var(--agy-border)" opacity="0.7" />
  </g>
  <g opacity="0.48">
    <rect x="30" y="46" width="100" height="15" rx="6" fill="var(--agy-surface)" stroke="var(--agy-border)" stroke-width="1.15" />
    <circle cx="41" cy="53.5" r="3.8" fill="var(--agy-border)" />
    <rect x="50" y="50" width="36" height="3.2" rx="1.6" fill="var(--agy-border)" />
    <rect x="50" y="55" width="20" height="2.6" rx="1.3" fill="var(--agy-border)" opacity="0.7" />
  </g>
</svg>`;
}

module.exports = {
  MODEL_PROVIDERS,
  PROVIDER_LABELS,
  EFFORT_LABELS,
  UI_ICON_NAMES,
  escapeHtml,
  inferProviderFromModel,
  renderModelIconSvg,
  renderModelIconBadge,
  formatModelDisplay,
  formatToolCategoryLabel,
  renderToolIconSvg,
  renderDeviceOsIconSvg,
  renderUiIconSvg,
  renderSceneGraphic,
};
