'use strict';

/**
 * Offers the Gateway's models to GitHub Copilot Chat in VS Code.
 *
 * VS Code asks for the model list and hands over each chat request. Both go through the local proxy
 * that already signs the calls for Antigravity, so budgets, safety checks and reports are the same.
 */

const http = require('node:http');
const { buildChatRequest, createAnswerReader, createEventParser } = require('./chatMessages');
const { TEXT, describeProblem, readErrorMessage } = require('./gatewayProblems');

const COPILOT_VENDOR = 'agy-gateway';
const COPILOT_CLIENT_SURFACE = 'copilot-vscode';
/** Older versions show an answer from these models only when it is complete. */
const MIN_COPILOT_VSCODE_VERSION = '1.147';
const COPILOT_CALLERS = new Set(['core', 'github.copilot-chat', 'github.copilot']);
const LIST_FRESH_MS = 60 * 1000;
/** After a failed try. The VPN may only just be connecting. */
const LIST_RETRY_MS = 15 * 1000;
const LIST_TIMEOUT_MS = 8 * 1000;
/** Longer than any model thinks without a word. After that the connection is dead. */
const ANSWER_SILENCE_MS = 10 * 60 * 1000;
const MAX_ERROR_BYTES = 64 * 1024;
const MAX_LIST_BYTES = 2 * 1024 * 1024;
/** What a picture costs a model, more or less. */
const PICTURE_TOKENS = 1120;
const EFFORT_LABELS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
const SMALL_TASKS_SETTING = 'byokUtilityModelDefault';
const SMALL_TASKS_STATE_KEY = 'agyConnect.copilotSmallTasks.v1';
const DEFAULT_MODEL_SETTING = 'defaultModel';
const UTILITY_MODEL_SETTING = 'utilityModel';
const UTILITY_SMALL_MODEL_SETTING = 'utilitySmallModel';
const ADMIN_MODELS_STATE_KEY = 'agyConnect.copilotAdminModels.v1';

const NOT_READY = 'The connection to your company gateway is not ready yet. Try again in a few seconds.';
const EMPTY_ANSWER = 'The model sent an empty answer. Try again.';
const ANSWER_TOO_LONG =
  'The answer was cut off because it reached the longest allowed length. Ask for a smaller step.';

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const toCount = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback);

function isAtLeastVersion(version, wanted) {
  const [major = 0, minor = 0] = String(version || '').split('.').map((part) => Number.parseInt(part, 10) || 0);
  const [wantedMajor, wantedMinor] = wanted.split('.').map(Number);
  return major > wantedMajor || (major === wantedMajor && minor >= wantedMinor);
}

/** A Gateway from before this version sends IDs only, so every other field has a careful default. */
function readModel(entry) {
  if (!isObject(entry) || typeof entry.id !== 'string' || !entry.id.trim()) return null;
  const id = entry.id.trim();
  const displayName = typeof entry.display_name === 'string' ? entry.display_name.trim() : '';
  const contextWindow = toCount(entry.context_window, 128000);
  const maxOutputTokens = Math.min(toCount(entry.max_output_tokens, 8192), Math.floor(contextWindow / 2));
  const effortLevels = (Array.isArray(entry.effort_levels) ? entry.effort_levels : []).filter(
    (level) => typeof level === 'string' && Object.hasOwn(EFFORT_LABELS, level),
  );
  return {
    id,
    name: displayName || id,
    maxInputTokens: contextWindow - maxOutputTokens,
    maxOutputTokens,
    supportsImages: entry.supports_images === true,
    supportsTools: entry.supports_tools !== false,
    effortLevels,
    defaultEffort: effortLevels.includes(entry.default_effort)
      ? entry.default_effort
      : (effortLevels[0] ?? null),
    ...(isObject(entry.pricing) ? { pricing: entry.pricing } : {}),
  };
}

function toChatInformation(model) {
  return {
    id: model.id,
    name: model.name,
    family: model.id,
    version: '1',
    tooltip: 'Runs through your company gateway. Your usual budget and safety checks apply.',
    maxInputTokens: model.maxInputTokens,
    maxOutputTokens: model.maxOutputTokens,
    capabilities: { imageInput: model.supportsImages, toolCalling: model.supportsTools },
    ...(model.effortLevels.length > 1
      ? {
          configurationSchema: {
            properties: {
              reasoningEffort: {
                type: 'string',
                title: 'Effort',
                enum: model.effortLevels,
                enumItemLabels: model.effortLevels.map((level) => EFFORT_LABELS[level]),
                default: model.defaultEffort,
                group: 'navigation',
              },
            },
          },
        }
      : {}),
  };
}

function sendToProxy({ port, method, path, headers, body, timeoutMs, onRequest }) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        agent: false,
        headers: {
          ...headers,
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
        },
      },
      resolve,
    );
    if (timeoutMs > 0) {
      request.setTimeout(timeoutMs, () =>
        request.destroy(Object.assign(new Error('Timed out'), { code: 'ECONNRESET' })),
      );
    }
    request.on('error', reject);
    if (onRequest) onRequest(request);
    request.end(body);
  });
}

async function readText(response, maxBytes = MAX_ERROR_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= maxBytes) break;
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Starts a new paragraph, outside of a code block that the answer has not closed. */
function startNote(answer) {
  if (!answer) return '';
  let openFence = '';
  for (const line of answer.split(/\r?\n/)) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    if (!openFence) {
      if (!(match[1][0] === '`' && match[2].includes('`'))) openFence = match[1];
    } else if (match[1][0] === openFence[0] && match[1].length >= openFence.length && !match[2].trim()) {
      openFence = '';
    }
  }
  return openFence ? `\n${openFence}\n\n` : '\n\n';
}

/**
 * @param {{
 *   vscodeApi: any,
 *   getConnection: () => { port: number, localSecret: string, account: string } | null,
 *   isSignedIn?: () => boolean,
 *   getAttribution?: () => Record<string, string>,
 *   onStatusChange?: () => void,
 *   onList?: (models: object[]) => void,
 *   log?: (level: string, message: string) => void,
 *   nowFn?: () => number,
 *   answerSilenceMs?: number,
 * }} input
 */
function createCopilotProvider({
  vscodeApi,
  getConnection,
  isSignedIn = () => false,
  getAttribution = () => ({}),
  onStatusChange = () => {},
  onList = () => {},
  log = () => {},
  nowFn = Date.now,
  answerSilenceMs = ANSWER_SILENCE_MS,
}) {
  const changed =
    typeof vscodeApi.EventEmitter === 'function'
      ? new vscodeApi.EventEmitter()
      : { event: () => ({ dispose() {} }), fire() {}, dispose() {} };
  let models = [];
  let account = null;
  let loadedAt = 0;
  /** Why the list may be empty: null, 'off', 'signed_out' or 'unreachable'. */
  let problem = null;
  let loading = null;
  let lastConnectionKey = '';
  let hasLeft = false;
  /** Models that a chat of this window has used. Without them VS Code asks for a GitHub sign-in. */
  const usedModels = new Map();

  const connectionKey = (connection) =>
    connection ? `${connection.port}|${connection.localSecret}|${connection.account}` : '';
  /** Signed in, but the local proxy is still starting or moves to another window. */
  const isConnecting = () => !getConnection() && !hasLeft && isSignedIn();

  function setList(next, nextProblem) {
    const before = JSON.stringify([models, problem]);
    models = next;
    problem = nextProblem;
    if (JSON.stringify([models, problem]) === before) return false;
    onStatusChange();
    return true;
  }

  /** Resolves to whether the list changed. */
  async function fetchList(connection) {
    let removedOld = false;
    if (connection.account !== account) {
      account = connection.account;
      usedModels.clear();
      removedOld = setList([], null);
    }
    const isNew = await requestList(connection);
    return isNew || removedOld;
  }

  async function requestList(connection) {
    let result;
    try {
      const response = await sendToProxy({
        port: connection.port,
        method: 'GET',
        path: '/v1/models',
        headers: {
          'X-AGY-Local-Secret': connection.localSecret,
          'X-AGY-Client-Surface': COPILOT_CLIENT_SURFACE,
        },
        timeoutMs: LIST_TIMEOUT_MS,
      });
      result = {
        statusCode: response.statusCode,
        headers: response.headers,
        json: parseJson(await readText(response, MAX_LIST_BYTES)),
      };
    } catch (err) {
      result = { statusCode: 0, error: err };
    }
    if (connectionKey(getConnection()) !== connectionKey(connection)) return false;

    loadedAt = nowFn();
    if (result.statusCode === 200 && isObject(result.json) && Array.isArray(result.json.data)) {
      const isChanged = setList(result.json.data.map(readModel).filter(Boolean), null);
      onList(models, result.json.data);
      return isChanged;
    }
    const errorCode = String(
      result.headers?.['x-agy-error-code'] || result.json?.code || result.json?.error?.code || '',
    ).toUpperCase();
    if (
      result.statusCode === 403 &&
      (errorCode === 'COPILOT_DISABLED' || readErrorMessage(result.json).startsWith('COPILOT_DISABLED'))
    ) {
      const isChanged = setList([], 'off');
      onList(models, null);
      return isChanged;
    }
    if (result.statusCode === 401) return setList([], 'signed_out');
    log(
      'WARN',
      `Copilot model list failed: ${result.error ? result.error.message : `HTTP ${result.statusCode}`}`,
    );
    // Keep the last list. A short network problem should not take the models away.
    return setList(models, 'unreachable');
  }

  /** One request at a time for each connection. Resolves to whether the list changed. */
  function loadList({ maxAgeMs = LIST_FRESH_MS } = {}) {
    const connection = getConnection();
    if (!connection) {
      if (isConnecting()) return Promise.resolve(false);
      account = null;
      loadedAt = 0;
      usedModels.clear();
      return Promise.resolve(setList([], null));
    }
    const key = connectionKey(connection);
    if (loading && loading.key === key) return loading.result;
    const maxAge = problem === 'unreachable' ? Math.min(maxAgeMs, LIST_RETRY_MS) : maxAgeMs;
    if (connection.account === account && nowFn() - loadedAt < maxAge) return Promise.resolve(false);
    const current = { key, result: null };
    current.result = fetchList(connection).finally(() => {
      if (loading === current) loading = null;
    });
    loading = current;
    return current.result;
  }

  async function refresh({ maxAgeMs = 0 } = {}) {
    if (await loadList({ maxAgeMs })) changed.fire();
  }

  function connectionChanged() {
    const connection = getConnection();
    if (connection) hasLeft = false;
    const key = isConnecting() ? 'connecting' : connectionKey(connection);
    if (key === lastConnectionKey) return;
    lastConnectionKey = key;
    refresh().catch((err) => log('WARN', `Copilot model list failed: ${err.message}`));
  }

  /** Signed out. The models go at once, even if another account is still saved. */
  function leave() {
    hasLeft = true;
    usedModels.clear();
    connectionChanged();
  }

  async function provideLanguageModelChatInformation(options) {
    const caller =
      options && typeof options.requestInitiator === 'string'
        ? options.requestInitiator.trim()
        : '';
    if (caller && !COPILOT_CALLERS.has(caller)) {
      return [];
    }
    if (!getConnection() && !isConnecting() && options && options.silent === false) {
      await vscodeApi.commands.executeCommand('agyConnect.connect');
    }
    await loadList();
    const gone = [...usedModels.values()].filter((used) => !models.some((entry) => entry.id === used.id));
    return [...models, ...gone.map((used) => ({ ...used, name: `${used.name} (not available)` }))].map(
      toChatInformation,
    );
  }

  async function provideLanguageModelChatResponse(information, messages, options, progress, token) {
    // Another extension could use these models without the user noticing. VS Code 1.147+ populates
    // requestInitiator; fail closed when the caller is absent or not GitHub Copilot.
    const caller =
      options && typeof options.requestInitiator === 'string'
        ? options.requestInitiator.trim()
        : '';
    if (!caller || !COPILOT_CALLERS.has(caller)) {
      throw vscodeApi.LanguageModelError.NoPermissions('Only GitHub Copilot can use these models.');
    }

    let written = '';
    const say = (text) => {
      written += text;
      progress.report(new vscodeApi.LanguageModelTextPart(text));
    };
    const refuse = (text) => {
      // Requests without tools write chat titles and commit messages. An answer would end up there.
      if (!options.tools || options.tools.length === 0) throw new Error(text);
      say(startNote(written) + text);
    };

    const rawModel = models.find((entry) => entry.id === information.id) || {
      ...readModel({ id: information.id, display_name: information.name }),
      maxOutputTokens: information.maxOutputTokens,
      supportsImages: Boolean(information.capabilities && information.capabilities.imageInput),
    };
    const model = {
      ...rawModel,
      name: String(rawModel.name || rawModel.id).replace(/ \(not available\)$/, ''),
    };
    if (getConnection() || isConnecting()) {
      usedModels.set(model.id, model);
    }
    const body = JSON.stringify(buildChatRequest({ vscodeApi, model, messages, options }));
    /** Shows why a call failed. Copilot tries again by itself when this throws. */
    const explain = (failure) => {
      const reason = describeProblem({ ...failure, modelName: model.name });
      log('WARN', `Copilot call failed (${model.id}, HTTP ${failure.statusCode}): ${reason.details}`);
      if (reason.listChanged) refresh().catch(() => {});
      if (!reason.isFinal) throw new Error(reason.text);
      refuse(reason.text);
    };

    let running = null;
    const stop = token.onCancellationRequested(() => running && running.destroy());
    try {
      let response = null;
      for (let attempt = 1; ; attempt += 1) {
        const connection = getConnection();
        if (!connection && isConnecting()) throw new Error(NOT_READY);
        if (!connection) return refuse(TEXT.signedOut);
        const attribution = getAttribution();
        const conversationId = options.modelOptions && options.modelOptions._conversationId;
        response = await sendToProxy({
          port: connection.port,
          method: 'POST',
          path: '/v1/chat/completions',
          headers: {
            ...attribution,
            ...(conversationId && attribution['X-AGY-Conversation-Id']
              ? { 'X-AGY-Conversation-Id': String(conversationId) }
              : {}),
            'X-AGY-Local-Secret': connection.localSecret,
            'X-AGY-Client-Surface': COPILOT_CLIENT_SURFACE,
          },
          body,
          timeoutMs: answerSilenceMs,
          onRequest: (request) => {
            running = request;
            if (token.isCancellationRequested) request.destroy();
          },
        });
        if (response.statusCode === 200) break;

        const text = await readText(response);
        // The proxy gets a new token after a 401, so one more try is worth it.
        if (response.statusCode === 401 && attempt === 1 && !/"reEnrollRequired":\s*true/.test(text)) continue;
        return explain({ statusCode: response.statusCode, headers: response.headers, body: text });
      }
      await readAnswer({ response, model, progress, say, refuse, explain });
    } catch (err) {
      if (token.isCancellationRequested) return undefined;
      if (err && err.code === 'ECONNREFUSED') throw new Error(NOT_READY);
      if (err && (err.code === 'ECONNRESET' || err.code === 'EPIPE')) throw new Error(TEXT.lost);
      throw err;
    } finally {
      stop.dispose();
      if (running) running.destroy();
    }
    return undefined;
  }

  async function readAnswer({ response, model, progress, say, refuse, explain }) {
    const events = createEventParser();
    // When a budget runs low, the gateway may answer with a cheaper model than the chosen one.
    const answer = createAnswerReader(response.headers['x-agy-served-model'] || model.id);
    const hasThinking = typeof vscodeApi.LanguageModelThinkingPart === 'function';
    let hasOutput = false;

    /** Returns false when the answer was stopped. */
    const show = (steps) => {
      for (const step of steps) {
        if (step.type === 'error') {
          explain({
            statusCode: Number(step.error.code) || 502,
            body: JSON.stringify({ error: step.error }),
          });
          return false;
        }
        if (step.type === 'text') {
          hasOutput = true;
          say(step.text);
        } else if (hasThinking) {
          progress.report(new vscodeApi.LanguageModelThinkingPart(step.text, step.id, step.metadata));
        }
      }
      return true;
    };

    for await (const chunk of response) {
      for (const event of events.push(chunk)) if (!show(answer.read(event))) return;
    }
    for (const event of events.end()) if (!show(answer.read(event))) return;

    const end = answer.finish();
    if (end.usage) {
      progress.report(
        new vscodeApi.LanguageModelDataPart(new TextEncoder().encode(JSON.stringify(end.usage)), 'usage'),
      );
    }
    if (end.finishReason === 'content_filter') return refuse(TEXT.answerStopped);
    if (end.finishReason === 'length' && end.steps.length === 0) return refuse(ANSWER_TOO_LONG);
    if (!end.complete) throw new Error(TEXT.lost);
    if (!hasOutput && end.steps.length === 0) throw new Error(EMPTY_ANSWER);
    for (const step of end.steps) {
      progress.report(new vscodeApi.LanguageModelToolCallPart(step.id, step.name, step.input));
    }
  }

  /** Copilot only needs a rough number to plan long chats. The real count comes with each answer. */
  function countTokens(part) {
    if (typeof part === 'string') return Math.ceil(part.length / 4);
    // A message, or the result of a tool
    if (Array.isArray(part.content)) {
      return part.content.reduce((sum, inner) => sum + countTokens(inner), 4);
    }
    if (part instanceof vscodeApi.LanguageModelDataPart) {
      return /^image\//.test(part.mimeType) ? PICTURE_TOKENS : Math.ceil(part.data.length / 4);
    }
    return countTokens(typeof part.value === 'string' ? part.value : JSON.stringify(part) || '');
  }

  /** What the Connection tab shows. */
  function getStatus() {
    const { version, env = {} } = vscodeApi;
    let state = 'ready';
    if (!isAtLeastVersion(version, MIN_COPILOT_VSCODE_VERSION)) state = 'old_vscode';
    else if (isConnecting()) state = 'connecting';
    else if (!getConnection() || problem === 'signed_out') state = 'signed_out';
    else if (problem === 'off') state = 'off';
    else if (env.remoteName) state = 'remote';
    else if (models.length === 0) state = problem === 'unreachable' ? 'unreachable' : 'empty';
    return { state, modelCount: models.length, minVersion: MIN_COPILOT_VSCODE_VERSION };
  }

  return {
    onDidChangeLanguageModelChatInformation: changed.event,
    provideLanguageModelChatInformation,
    provideLanguageModelChatResponse,
    provideTokenCount: async (_information, value) => countTokens(value),
    connectionChanged,
    leave,
    refresh,
    getModels: () => models,
    isDisabled: () => problem === 'off',
    getStatus,
    dispose: () => changed.dispose(),
  };
}

/** Copilot lives in VS Code itself. Other editors that are built on VS Code do not have it. */
function hasCopilot(vscodeApi) {
  return /^vscode(-insiders)?$/.test(String((vscodeApi.env && vscodeApi.env.uriScheme) || ''));
}

/** Makes the models show up in Copilot. Does nothing in a version that cannot use them well. */
function registerCopilotProvider(vscodeApi, provider) {
  const canRegister =
    hasCopilot(vscodeApi) &&
    typeof vscodeApi.lm?.registerLanguageModelChatProvider === 'function' &&
    isAtLeastVersion(vscodeApi.version, MIN_COPILOT_VSCODE_VERSION);
  return canRegister ? vscodeApi.lm.registerLanguageModelChatProvider(COPILOT_VENDOR, provider) : null;
}

/**
 * Chat titles and commit messages use a GitHub model unless this setting says otherwise. The value
 * is only set when the user has none, and `restoreSmallTasksModel` takes it away again.
 *
 * It is set once for each sign-in. VS Code saves "GitHub Copilot" as no value at all, so a value that
 * is gone later was the choice of the user.
 */
async function useChosenModelForSmallTasks(vscodeApi, state, options = null) {
  if (
    options &&
    typeof options === 'object' &&
    (options.defaultModelId || options.smallTaskModelId)
  ) {
    return applyAdminCopilotModels(vscodeApi, state, options);
  }
  if (state.get(SMALL_TASKS_STATE_KEY)) return false;
  const settings = vscodeApi.workspace.getConfiguration('chat');
  const current = settings.inspect(SMALL_TASKS_SETTING);
  if (!current || current.defaultValue === undefined) return false;
  const isSet = [current.globalValue, current.workspaceValue, current.workspaceFolderValue].some(
    (value) => value !== undefined,
  );
  if (isSet) return false;
  await state.update(SMALL_TASKS_STATE_KEY, true);
  try {
    await settings.update(SMALL_TASKS_SETTING, 'mainAgent', vscodeApi.ConfigurationTarget.Global);
  } catch (err) {
    await state.update(SMALL_TASKS_STATE_KEY, undefined);
    throw err;
  }
  return true;
}

function readManagedAdminModels(state) {
  const raw = state && typeof state.get === 'function' ? state.get(ADMIN_MODELS_STATE_KEY) : null;
  if (!isObject(raw)) return {};
  const out = {};
  for (const key of [DEFAULT_MODEL_SETTING, UTILITY_MODEL_SETTING, UTILITY_SMALL_MODEL_SETTING]) {
    if (typeof raw[key] === 'string' && raw[key]) out[key] = raw[key];
  }
  return out;
}

async function applyAdminCopilotModels(
  vscodeApi,
  state,
  { defaultModelId = null, smallTaskModelId = null, models = [] } = {},
) {
  const allowedIds = new Set(
    (Array.isArray(models) ? models : [])
      .map((entry) => (typeof entry === 'string' ? entry : entry && (entry.id || entry.modelId)))
      .filter((id) => typeof id === 'string' && id.trim())
      .map((id) => id.trim()),
  );
  const validDefault =
    typeof defaultModelId === 'string' && defaultModelId.trim() && allowedIds.has(defaultModelId.trim())
      ? `${COPILOT_VENDOR}/${defaultModelId.trim()}`
      : null;
  const validSmall =
    typeof smallTaskModelId === 'string' &&
    smallTaskModelId.trim() &&
    allowedIds.has(smallTaskModelId.trim())
      ? `${COPILOT_VENDOR}/${smallTaskModelId.trim()}`
      : null;

  const settings = vscodeApi.workspace.getConfiguration('chat');
  const managed = readManagedAdminModels(state);
  let changed = false;

  const syncSetting = async (settingKey, wanted) => {
    const current = settings.inspect(settingKey);
    if (!current) return false;
    const prevManaged = Object.prototype.hasOwnProperty.call(managed, settingKey)
      ? managed[settingKey]
      : undefined;

    if (!wanted) {
      if (prevManaged === undefined) return false;
      const snapshot = { ...managed };
      delete managed[settingKey];
      await state.update(ADMIN_MODELS_STATE_KEY, Object.keys(managed).length ? { ...managed } : undefined);
      try {
        if (current.globalValue === prevManaged) {
          await settings.update(settingKey, undefined, vscodeApi.ConfigurationTarget.Global);
          return true;
        }
        return false;
      } catch (err) {
        Object.assign(managed, snapshot);
        await state.update(ADMIN_MODELS_STATE_KEY, snapshot);
        throw err;
      }
    }

    if (prevManaged !== undefined) {
      if (current.globalValue !== prevManaged || prevManaged === wanted) {
        return false;
      }
    } else {
      const isSet = [current.globalValue, current.workspaceValue, current.workspaceFolderValue].some(
        (value) => value !== undefined && value !== null && value !== '',
      );
      if (isSet) return false;
    }

    const snapshot = { ...managed };
    managed[settingKey] = wanted;
    await state.update(ADMIN_MODELS_STATE_KEY, { ...managed });
    try {
      await settings.update(settingKey, wanted, vscodeApi.ConfigurationTarget.Global);
      return true;
    } catch (err) {
      for (const k of Object.keys(managed)) delete managed[k];
      Object.assign(managed, snapshot);
      await state.update(ADMIN_MODELS_STATE_KEY, Object.keys(snapshot).length ? snapshot : undefined);
      throw err;
    }
  };

  if (await syncSetting(DEFAULT_MODEL_SETTING, validDefault)) changed = true;
  if (validSmall) {
    const updatedUtil = await syncSetting(UTILITY_MODEL_SETTING, validSmall);
    const updatedSmall = await syncSetting(UTILITY_SMALL_MODEL_SETTING, validSmall);
    if (updatedUtil || updatedSmall) changed = true;
    if (managed[UTILITY_MODEL_SETTING] === validSmall && state.get(SMALL_TASKS_STATE_KEY)) {
      const byokCur = settings.inspect(SMALL_TASKS_SETTING);
      if (byokCur && byokCur.globalValue === 'mainAgent') {
        await settings.update(SMALL_TASKS_SETTING, undefined, vscodeApi.ConfigurationTarget.Global);
      }
      await state.update(SMALL_TASKS_STATE_KEY, undefined);
      changed = true;
    }
  } else {
    if (await syncSetting(UTILITY_MODEL_SETTING, null)) changed = true;
    if (await syncSetting(UTILITY_SMALL_MODEL_SETTING, null)) changed = true;
    if (await useChosenModelForSmallTasks(vscodeApi, state)) changed = true;
  }

  return changed;
}

async function restoreAdminCopilotModels(vscodeApi, state) {
  const managed = readManagedAdminModels(state);
  const keys = Object.keys(managed);
  if (keys.length === 0) return false;
  const settings = vscodeApi.workspace.getConfiguration('chat');
  let restored = false;
  for (const settingKey of keys) {
    const current = settings.inspect(settingKey);
    if (current && current.globalValue === managed[settingKey]) {
      await settings.update(settingKey, undefined, vscodeApi.ConfigurationTarget.Global);
      restored = true;
    }
  }
  await state.update(ADMIN_MODELS_STATE_KEY, undefined);
  return restored;
}

async function restoreSmallTasksModel(vscodeApi, state) {
  const restoredAdmin = await restoreAdminCopilotModels(vscodeApi, state);
  if (!state.get(SMALL_TASKS_STATE_KEY)) return restoredAdmin;
  const settings = vscodeApi.workspace.getConfiguration('chat');
  const current = settings.inspect(SMALL_TASKS_SETTING);
  if (current && current.globalValue === 'mainAgent') {
    await settings.update(SMALL_TASKS_SETTING, undefined, vscodeApi.ConfigurationTarget.Global);
  }
  await state.update(SMALL_TASKS_STATE_KEY, undefined);
  return true;
}

module.exports = {
  COPILOT_CLIENT_SURFACE,
  COPILOT_VENDOR,
  MIN_COPILOT_VSCODE_VERSION,
  applyAdminCopilotModels,
  createCopilotProvider,
  hasCopilot,
  readModel,
  registerCopilotProvider,
  restoreAdminCopilotModels,
  restoreSmallTasksModel,
  toChatInformation,
  useChosenModelForSmallTasks,
};
