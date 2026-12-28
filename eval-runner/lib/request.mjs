// Checks a model request before it leaves the sandbox. The model provider can search the web
// and open links for a caller, so only what `agy` needs to talk to its model gets through.

const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;
// Same table as THINKING_LEVEL_TO_BUDGET in gateway/callbacks.py.
const LEVEL_BUDGETS = { max: 32768, xhigh: 32768, high: 16384, medium: 8192, low: 2048, minimal: 1024 };

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const levelOf = (value) => {
  const level = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return Object.hasOwn(LEVEL_BUDGETS, level) ? level : null;
};

/**
 * The effort a request runs at, `default` when it names none. Follows `_resolve_request_effort` in
 * the Gateway: a level in the body wins, then the model ID. test/effort_cases.json checks both.
 */
export function observedEffort(urlModel, body, assignedModelId) {
  let budget = 0;
  for (const config of [body?.generationConfig, body?.generation_config, body?.config]) {
    const thinking = config?.thinkingConfig || config?.thinking_config;
    if (!isObject(thinking)) continue;
    const level = levelOf(thinking.thinkingLevel || thinking.thinking_level);
    if (level) return level;
    budget ||= Math.max(0, Number(thinking.thinkingBudget || thinking.thinking_budget) || 0);
  }
  const named = body?.reasoning_effort ?? body?.reasoning?.effort;
  if (typeof named === 'string' && named.trim()) return levelOf(named) ?? 'default';

  if (urlModel !== assignedModelId) {
    const suffix = EFFORT_SUFFIX.exec(urlModel);
    if (suffix) return suffix[1];
  }
  if (budget > 0 && !urlModel.includes('gemini')) {
    // Max and XHigh share one budget. Claude has Max, the other providers have XHigh.
    const shared = urlModel.includes('claude') ? 'xhigh' : 'max';
    const match = Object.entries(LEVEL_BUDGETS).find(([level, size]) => size === budget && level !== shared);
    if (match) return match[0];
  }
  return 'default';
}

const PASSED_FIELDS = new Set([
  'contents',
  'systemInstruction',
  'system_instruction',
  'toolConfig',
  'tool_config',
  'safetySettings',
  'safety_settings',
  'generationConfig',
  'generation_config',
  'labels',
  'reasoning_effort',
  'reasoning',
]);

const linksToFile = (part) =>
  isObject(part) &&
  ('fileData' in part ||
    'file_data' in part ||
    [part.functionResponse, part.function_response].some(
      (response) => Array.isArray(response?.parts) && response.parts.some(linksToFile),
    ));

/**
 * Returns `{ body, dropped }`, or `{ status, error }` when the request must not be sent. Provider tools and
 * unknown fields are taken out and named in `dropped`. The body is written again from what was
 * checked, so nobody downstream can read it another way.
 */
export function cleanRequest(raw, allowedModels) {
  let input;
  try {
    input = JSON.parse(raw.toString('utf8'));
  } catch {
    input = null;
  }
  if (!isObject(input)) return { status: 400, error: 'The request is not JSON.' };

  const named = input.model;
  if (named !== undefined && !allowedModels.has(String(named).replace(/^models\//, ''))) {
    return { status: 403, error: 'Only the assigned model is available here.' };
  }
  const messages = [input.contents, input.systemInstruction, input.system_instruction].flat();
  if (messages.some((m) => [m?.parts, m].flat().some(linksToFile))) {
    return { status: 403, error: 'Links to files are not available here.' };
  }

  const body = {};
  const dropped = new Set();
  for (const [key, value] of Object.entries(input)) {
    if (PASSED_FIELDS.has(key)) body[key] = value;
    else if (key !== 'model' && key !== 'tools' && key !== 'config') dropped.add(key.slice(0, 60));
  }
  if (isObject(input.config)) {
    for (const [key, value] of Object.entries(input.config)) {
      if (key === 'thinkingConfig' || key === 'thinking_config') body.config = { ...body.config, [key]: value };
      else dropped.add(`config.${key}`.slice(0, 60));
    }
  }
  const tools = [];
  for (const tool of [input.tools ?? []].flat()) {
    for (const [key, value] of Object.entries(isObject(tool) ? tool : {})) {
      if (key === 'functionDeclarations' || key === 'function_declarations') tools.push({ [key]: value });
      else dropped.add(`tools.${key}`.slice(0, 60));
    }
  }
  if (tools.length) body.tools = tools;
  return { body: Buffer.from(JSON.stringify(body)), parsed: body, dropped: [...dropped] };
}
