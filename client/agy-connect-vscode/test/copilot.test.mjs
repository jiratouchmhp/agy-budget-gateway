import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { afterEach, describe, it } from 'node:test';
import './own_home.mjs';

const require = createRequire(import.meta.url);
const { buildChatRequest, createAnswerReader, createEventParser } = require('../src/chatMessages.js');
const {
  applyAdminCopilotModels,
  createCopilotProvider,
  hasCopilot,
  readModel,
  registerCopilotProvider,
  restoreAdminCopilotModels,
  restoreSmallTasksModel,
  useChosenModelForSmallTasks,
} = require('../src/copilotProvider.js');
const { generateDeviceKeypair } = require('../src/dpopCrypto.js');
const { describeProblem } = require('../src/gatewayProblems.js');
const { createLoopbackProxy } = require('../src/loopbackProxy.js');
const { mergeRecentCalls, renderUsageWebviewHtml } = require('../src/usageWebview.js');

class LanguageModelTextPart {
  constructor(value) {
    this.value = value;
  }
}
class LanguageModelToolCallPart {
  constructor(callId, name, input) {
    Object.assign(this, { callId, name, input });
  }
}
class LanguageModelToolResultPart {
  constructor(callId, content, isError = false) {
    Object.assign(this, { callId, content, isError });
  }
}
class LanguageModelDataPart {
  constructor(data, mimeType) {
    Object.assign(this, { data, mimeType });
  }
}
class LanguageModelThinkingPart {
  constructor(value, id, metadata) {
    Object.assign(this, { value, id, metadata });
  }
}
class LanguageModelError extends Error {
  static NoPermissions(message) {
    return Object.assign(new LanguageModelError(message), { code: 'NoPermissions' });
  }
}
class EventEmitter {
  listeners = [];
  event = (fn) => {
    this.listeners.push(fn);
    return { dispose() {} };
  };
  fire() {
    for (const fn of this.listeners) fn();
  }
  dispose() {
    this.listeners = [];
  }
}

function makeVscode(overrides = {}) {
  const executed = [];
  return {
    LanguageModelTextPart,
    LanguageModelToolCallPart,
    LanguageModelToolResultPart,
    LanguageModelDataPart,
    LanguageModelThinkingPart,
    LanguageModelError,
    EventEmitter,
    ConfigurationTarget: { Global: 1 },
    version: '1.151.1',
    env: { uriScheme: 'vscode' },
    executed,
    commands: { executeCommand: async (...args) => executed.push(args) },
    ...overrides,
  };
}

const vscodeApi = makeVscode();
const text = (value) => new LanguageModelTextPart(value);
const user = (...content) => ({ role: 1, content });
const assistant = (...content) => ({ role: 2, content });
const system = (...content) => ({ role: 3, content });
const picture = (mimeType) => new LanguageModelDataPart(Buffer.from('pic'), mimeType);
const GEMINI = {
  id: 'gemini-4-hydrogen',
  maxOutputTokens: 65536,
  supportsImages: true,
  effortLevels: ['low', 'medium', 'high', 'xhigh'],
  defaultEffort: 'medium',
};
const CLAUDE = { ...GEMINI, id: 'claude-opus-5-6', effortLevels: ['low', 'medium', 'high', 'max'] };
const build = (messages, model = GEMINI, options = {}) =>
  buildChatRequest({ vscodeApi, model, messages, options });

describe('Copilot messages to the chat route', () => {
  it('sends instructions, question, tools and the chosen effort', () => {
    const body = build([system(text('Be kind.')), user(text('Hello'))], GEMINI, {
      tools: [{ name: 'view', description: 'Read a file', inputSchema: { type: 'object', properties: { path: {} } } }],
      toolMode: 1,
      modelConfiguration: { reasoningEffort: 'xhigh' },
    });
    assert.deepEqual(body.messages, [
      { role: 'system', content: 'Be kind.' },
      { role: 'user', content: 'Hello' },
    ]);
    assert.equal(body.tools[0].function.name, 'view');
    assert.deepEqual(body.tools[0].function.parameters.properties, { path: {} });
    assert.equal(body.tool_choice, 'auto');
    assert.equal(body.reasoning_effort, 'xhigh');
    assert.deepEqual(body.stream_options, { include_usage: true });
  });

  it('uses the default effort for a level the model does not have, and none for a model without levels', () => {
    const messages = [user(text('Hi'))];
    const tools = [{ name: 'view' }];
    assert.equal(build(messages, GEMINI, { tools, modelConfiguration: { reasoningEffort: 'max' } }).reasoning_effort, 'medium');
    const plain = { ...GEMINI, effortLevels: [], defaultEffort: null };
    assert.equal('reasoning_effort' in build(messages, plain, { tools, modelConfiguration: { reasoningEffort: 'high' } }), false);
  });

  it('writes chat titles and commit messages with the lowest effort', () => {
    const body = build([user(text('Name this chat'))], GEMINI, { modelConfiguration: { reasoningEffort: 'high' } });
    assert.equal(body.reasoning_effort, 'low');
    assert.equal('tools' in body, false);
  });

  it('leaves the answer length out unless Copilot wants a shorter one', () => {
    const messages = [user(text('Hi'))];
    assert.equal('max_tokens' in build(messages, GEMINI, { modelOptions: { max_tokens: 65536 } }), false);
    assert.equal(build(messages, GEMINI, { modelOptions: { max_tokens: 400 } }).max_tokens, 400);
  });

  it('puts every tool result right after its call and keeps the IDs as they came', () => {
    const signed = 'call_1__thought__AY89a1+/Zz==';
    const { messages } = build([
      user(text('Read both')),
      assistant(
        text('Reading.'),
        new LanguageModelToolCallPart(signed, 'view', { path: 'a' }),
        new LanguageModelToolCallPart('call_2', 'view', { path: 'b' }),
      ),
      user(new LanguageModelToolResultPart('call_2', [text('second')])),
      user(text('Also this'), new LanguageModelToolResultPart(signed, [text('first')])),
    ]);
    assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'user']);
    assert.equal(messages[1].tool_calls[0].id, signed);
    assert.equal(messages[1].tool_calls[0].function.arguments, '{"path":"a"}');
    assert.deepEqual(messages[2], { role: 'tool', tool_call_id: signed, content: 'first' });
    assert.deepEqual(messages[3], { role: 'tool', tool_call_id: 'call_2', content: 'second' });
    assert.equal(messages[4].content, 'Also this');
  });

  it('answers a call that was stopped, and keeps a result whose call is gone', () => {
    const { messages } = build([
      user(new LanguageModelToolResultPart('lost', [text('old result')])),
      assistant(new LanguageModelToolCallPart('call_1', 'bash', { command: 'ls' })),
      user(text('Never mind')),
    ]);
    assert.match(messages[0].content, /^Result of an earlier step:\nold result$/);
    assert.equal(messages[1].content, null);
    assert.equal(messages[2].role, 'tool');
    assert.match(messages[2].content, /stopped/);
    assert.equal(messages[3].content, 'Never mind');
  });

  it('marks a failed tool and an empty result', () => {
    const { messages } = build([
      assistant(
        new LanguageModelToolCallPart('a', 'view', {}),
        new LanguageModelToolCallPart('b', 'view', {}),
      ),
      user(
        new LanguageModelToolResultPart('a', [text('file not found')], true),
        new LanguageModelToolResultPart('b', []),
      ),
    ]);
    assert.equal(messages[1].content, 'Error: file not found');
    assert.equal(messages[2].content, '(no output)');
  });

  it('sends pictures, also from tools, after the last tool message', () => {
    const { messages } = build([
      user(text('Look'), picture('image/png')),
      assistant(
        new LanguageModelToolCallPart('a', 'screenshotPage', {}),
        new LanguageModelToolCallPart('b', 'view', {}),
      ),
      user(new LanguageModelToolResultPart('a', [text('done'), picture('image/jpeg')])),
      user(new LanguageModelToolResultPart('b', [text('text')])),
    ]);
    assert.equal(messages[0].content[1].image_url.url, `data:image/png;base64,${Buffer.from('pic').toString('base64')}`);
    assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'user']);
    assert.equal(messages[4].content[0].text, 'Picture from screenshotPage:');
    assert.match(messages[4].content[1].image_url.url, /^data:image\/jpeg/);
  });

  it('leaves out pictures the model cannot read instead of failing every later message', () => {
    const chat = [user(text('Look'), picture('image/gif'))];
    assert.match(build(chat, GEMINI).messages[0].content, /left out because this model cannot read image\/gif/);
    assert.equal(build(chat, CLAUDE).messages[0].content[1].type, 'image_url');
    const blind = { ...GEMINI, supportsImages: false };
    assert.match(build([user(picture('image/png'))], blind).messages[0].content, /cannot read pictures/);
  });

  it('skips data that VS Code adds for itself', () => {
    const { messages } = build([
      assistant(new LanguageModelDataPart(Buffer.from('x'), 'stateful_marker')),
      user(text('Hi'), new LanguageModelDataPart(Buffer.from('x'), 'cache_control')),
    ]);
    assert.deepEqual(messages, [{ role: 'user', content: 'Hi' }]);
  });

  it('normalizes image/jpg to image/jpeg', () => {
    const { messages } = build([user(picture('image/jpg'))], GEMINI);
    assert.equal(messages[0].content[0].image_url.url, `data:image/jpeg;base64,${Buffer.from('pic').toString('base64')}`);
  });

  it('gives signed thinking back only to the same Claude model, without duplicating across parts', () => {
    const metadata = {
      agyClaudeThinking: {
        modelId: CLAUDE.id,
        blocks: [
          { type: 'thinking', thinking: 'full text', signature: 'sig' },
          { type: 'thinking', thinking: 'later', signature: 'sig2', text_offset: 3 },
        ],
      },
    };
    const chat = [
      user(text('Hi')),
      assistant(
        new LanguageModelThinkingPart('short', 't_0', {
          agyClaudeThinking: { modelId: CLAUDE.id, blocks: [metadata.agyClaudeThinking.blocks[0]] },
        }),
        text('OK!'),
        new LanguageModelThinkingPart('more', 't_1', metadata),
        new LanguageModelToolCallPart('a', 'view', {}),
      ),
      user(new LanguageModelToolResultPart('a', [text('ok')])),
    ];
    assert.deepEqual(build(chat, CLAUDE).messages[1].thinking_blocks, metadata.agyClaudeThinking.blocks);
    assert.equal('thinking_blocks' in build(chat, { ...CLAUDE, id: 'claude-sonnet-5-6' }).messages[1], false);
    assert.equal('thinking_blocks' in build(chat, GEMINI).messages[1], false);
  });
});

describe('answers from the chat route', () => {
  const chunk = (delta, finishReason = null) => ({ json: { choices: [{ delta, finish_reason: finishReason }] } });

  it('reads events that are split in the middle of a letter or a line break', () => {
    const parser = createEventParser();
    const bytes = Buffer.from('data: {"a":"é"}\r\n\r\ndata: {"b":2}\n\ndata: [DONE]\n\n');
    const events = [];
    for (let i = 0; i < bytes.length; i += 1) events.push(...parser.push(bytes.subarray(i, i + 1)));
    events.push(...parser.end());
    assert.deepEqual(events, [{ json: { a: 'é' } }, { json: { b: 2 } }, { done: true }]);
  });

  it('joins tool calls that arrive in pieces', () => {
    const reader = createAnswerReader('claude-opus-5-6');
    reader.read(chunk({ tool_calls: [{ index: 0, id: 'x', function: { name: 'view', arguments: '' } }] }));
    reader.read(chunk({ tool_calls: [{ index: 1, id: 'y', function: { name: 'bash', arguments: '{"command":' } }] }));
    reader.read(chunk({ tool_calls: [{ index: 0, function: { arguments: '{"path":"a"}' } }] }));
    reader.read(chunk({ tool_calls: [{ index: 1, function: { arguments: '"ls"}' } }] }));
    reader.read(chunk({}, 'tool_calls'));
    const end = reader.finish();
    assert.equal(end.complete, true);
    assert.deepEqual(end.steps.map(({ id, name, input }) => ({ id, name, input })), [
      { id: 'x', name: 'view', input: { path: 'a' } },
      { id: 'y', name: 'bash', input: { command: 'ls' } },
    ]);
  });

  it('joins tool call pieces without an index, and starts a new call on a new ID', () => {
    const reader = createAnswerReader('claude-opus-5-6');
    reader.read(chunk({ tool_calls: [{ id: 'c1', function: { name: 'view', arguments: '{"path":' } }] }));
    reader.read(chunk({ tool_calls: [{ function: { arguments: '"a"}' } }] }));
    reader.read(chunk({ tool_calls: [{ id: 'c2', function: { name: 'view', arguments: '{"path":"b"}' } }] }));
    reader.read(chunk({}, 'tool_calls'));
    assert.deepEqual(reader.finish().steps.map(({ id, input }) => ({ id, input })), [
      { id: 'c1', input: { path: 'a' } },
      { id: 'c2', input: { path: 'b' } },
    ]);
  });

  it('never runs a tool call that was cut off', () => {
    const reader = createAnswerReader('gemini-4-hydrogen');
    reader.read(chunk({ tool_calls: [{ index: 0, id: 'x', function: { name: 'bash', arguments: '{"command":"rm' } }] }));
    reader.read(chunk({}, 'length'));
    assert.deepEqual(reader.finish(), { complete: false, finishReason: 'length', usage: null, steps: [] });
  });

  it('keeps Claude thinking signatures, text offsets, and redacted blocks in order', () => {
    const reader = createAnswerReader('claude-opus-5-6');
    const steps = [
      ...reader.read(chunk({ reasoning_content: 'One ', thinking_blocks: [{ index: 0, thinking: 'One ' }] })),
      ...reader.read(chunk({ reasoning_content: 'two', thinking_blocks: [{ index: 0, thinking: 'two' }] })),
      ...reader.read(chunk({ reasoning_content: '', thinking_blocks: [{ index: 0, thinking: '', signature: 'sig' }] })),
      ...reader.read(chunk({ content: 'Hi 👋' })),
      ...reader.read(chunk({ reasoning_content: 'Next', thinking_blocks: [{ index: 1, thinking: 'Next', text_offset: 4 }] })),
      ...reader.read(chunk({ reasoning_content: '', thinking_blocks: [{ index: 1, thinking: '', signature: 'sig2' }] })),
      ...reader.read(chunk({ thinking_blocks: [{ index: 2, type: 'redacted_thinking', data: 'ENC' }] })),
    ];
    assert.deepEqual(steps.slice(0, 3).map((step) => step.text), ['One ', 'two', '']);
    assert.equal(new Set(steps.slice(0, 3).map((step) => step.id)).size, 1);
    const lastMeta = steps.at(-1).metadata;
    assert.equal(typeof lastMeta.encrypted_content, 'string');
    assert.deepEqual(JSON.parse(lastMeta.encrypted_content), {
      agyClaudeThinking: {
        modelId: 'claude-opus-5-6',
        blocks: [
          { type: 'thinking', thinking: 'One two', signature: 'sig' },
          { type: 'thinking', thinking: 'Next', signature: 'sig2', text_offset: 4 },
          { type: 'redacted_thinking', data: 'ENC', text_offset: 4 },
        ],
      },
    });
  });
});

describe('Copilot model provider', () => {
  const servers = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((done) => {
      server.closeAllConnections();
      server.close(done);
    })));
  });

  const LIST = [
    {
      id: 'gemini-4-hydrogen',
      display_name: 'Gemini 4 Hydrogen',
      context_window: 1048576,
      max_output_tokens: 65536,
      supports_images: true,
      supports_tools: true,
      effort_levels: ['low', 'medium', 'high', 'xhigh'],
      default_effort: 'medium',
    },
    { id: 'old-gateway-model' },
  ];
  const CONNECTION = { localSecret: 'secret', account: 'device-1' };
  const TOOLS = [{ name: 'view', description: '', inputSchema: { type: 'object' } }];

  /** A local proxy that answers `/v1/models` with `list` and hands chat calls to `onChat`. */
  async function startProxy({ list = LIST, onList, onChat } = {}) {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (part) => (body += part));
      req.on('end', () => {
        const request = { url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null };
        requests.push(request);
        if (req.url === '/v1/models') {
          if (onList) return onList(res, request);
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ object: 'list', data: list }));
        }
        return onChat(res, request, requests.filter((entry) => entry.url !== '/v1/models').length);
      });
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    servers.push(server);
    return { port: server.address().port, requests };
  }

  const sendEvents = (res, events) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end('data: [DONE]\n\n');
  };
  const delta = (value, finish = null) => ({ choices: [{ delta: value, finish_reason: finish }] });
  const refuse = (statusCode, message, headers = {}) => (res) => {
    res.writeHead(statusCode, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify({ error: { message } }));
  };

  function makeProvider(port, extra = {}) {
    const state = { connection: port ? { port, ...CONNECTION } : null, statusChanges: 0, listChanges: 0 };
    const api = extra.vscodeApi || makeVscode();
    const provider = createCopilotProvider({
      vscodeApi: api,
      getConnection: () => state.connection,
      onStatusChange: () => (state.statusChanges += 1),
      ...extra,
    });
    provider.onDidChangeLanguageModelChatInformation(() => (state.listChanges += 1));
    return { provider, state, api };
  }

  async function ask(provider, options = {}, cancel = null) {
    const [model] = await provider.provideLanguageModelChatInformation({ silent: true });
    const parts = [];
    const listeners = [];
    const token = {
      isCancellationRequested: false,
      onCancellationRequested: (fn) => {
        listeners.push(fn);
        return { dispose() {} };
      },
    };
    const stop = () => {
      token.isCancellationRequested = true;
      for (const fn of listeners) fn();
    };
    const running = provider.provideLanguageModelChatResponse(
      model,
      [user(text('Hi'))],
      { tools: TOOLS, toolMode: 1, requestInitiator: 'core', ...options },
      {
        report: (part) => {
          parts.push(part);
          if (cancel) cancel(part, stop);
        },
      },
      token,
    );
    await running;
    return parts;
  }

  it('lists the models with their limits and effort levels', async () => {
    const { port, requests } = await startProxy();
    const { provider } = makeProvider(port);
    const [gemini, old] = await provider.provideLanguageModelChatInformation({ silent: true });
    assert.equal(gemini.name, 'Gemini 4 Hydrogen');
    assert.equal(gemini.maxInputTokens + gemini.maxOutputTokens, 1048576);
    assert.deepEqual(gemini.capabilities, { imageInput: true, toolCalling: true });
    const effort = gemini.configurationSchema.properties.reasoningEffort;
    assert.deepEqual(effort.enumItemLabels, ['Low', 'Medium', 'High', 'Extra high']);
    assert.equal(effort.default, 'medium');
    assert.deepEqual([old.maxInputTokens, old.maxOutputTokens], [119808, 8192]);
    assert.equal('configurationSchema' in old, false);
    assert.equal(requests[0].headers['x-agy-client-surface'], 'copilot-vscode');
    assert.equal(requests[0].headers['x-agy-local-secret'], 'secret');
    assert.deepEqual(provider.getStatus(), { state: 'ready', modelCount: 2, minVersion: '1.147' });
  });

  it('has no models when signed out, and offers to sign in when the user asks for them', async () => {
    const { provider, api } = makeProvider(null);
    assert.deepEqual(await provider.provideLanguageModelChatInformation({ silent: true }), []);
    assert.deepEqual(api.executed, []);
    assert.deepEqual(await provider.provideLanguageModelChatInformation({ silent: false }), []);
    assert.deepEqual(api.executed, [['agyConnect.connect']]);
    assert.equal(provider.getStatus().state, 'signed_out');
  });

  it('shows the models after sign-in and takes them away after sign-out', async () => {
    const { port } = await startProxy();
    const { provider, state } = makeProvider(null);
    state.connection = { port, ...CONNECTION };
    provider.connectionChanged();
    await provider.provideLanguageModelChatInformation({ silent: true });
    await new Promise((done) => setTimeout(done, 20));
    assert.equal(state.listChanges, 1);
    provider.connectionChanged();
    state.connection = null;
    provider.connectionChanged();
    await new Promise((done) => setTimeout(done, 20));
    assert.equal(state.listChanges, 2);
    assert.deepEqual(await provider.provideLanguageModelChatInformation({ silent: true }), []);
  });

  it('does not show the models of the account that was there before', async () => {
    const slow = await startProxy({ onList: (res) => setTimeout(() => res.end(JSON.stringify({ data: [{ id: 'theirs' }] })), 60) });
    const next = await startProxy({ list: [{ id: 'mine' }] });
    const { provider, state } = makeProvider(slow.port);
    const first = provider.refresh();
    state.connection = { port: next.port, localSecret: 'other', account: 'device-2' };
    provider.connectionChanged();
    await first;
    const models = await provider.provideLanguageModelChatInformation({ silent: true });
    assert.deepEqual(models.map((model) => model.id), ['mine']);
  });

  it('removes the models when an admin switches Copilot off, and keeps them through a network problem', async () => {
    let answer = null;
    const { port } = await startProxy({
      onList: (res) => (answer || ((r) => r.end(JSON.stringify({ data: LIST }))))(res),
    });
    const { provider } = makeProvider(port);
    await provider.refresh();
    answer = refuse(503, 'try later');
    await provider.refresh();
    assert.equal(provider.getStatus().modelCount, 2);
    answer = refuse(403, 'COPILOT_DISABLED: Your admin has turned off GitHub Copilot for company models.');
    await provider.refresh();
    assert.deepEqual(provider.getStatus(), { state: 'off', modelCount: 0, minVersion: '1.147' });
  });

  it('streams thoughts, text, tool calls and usage, and names the tool and conversation', async () => {
    const { port, requests } = await startProxy({
      onChat: (res) =>
        sendEvents(res, [
          delta({ reasoning_content: 'Thinking' }),
          delta({ content: 'Looking.' }),
          delta({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'view', arguments: '{"path":"a"}' } }] }),
          delta({}, 'tool_calls'),
          { choices: [], usage: { prompt_tokens: 10, completion_tokens: 3 } },
        ]),
    });
    const { provider } = makeProvider(port, {
      getAttribution: () => ({ 'X-AGY-Repo': 'team/app', 'X-AGY-Client-Surface': 'vscode', 'X-AGY-Conversation-Id': 'window' }),
    });
    const parts = await ask(provider, { modelOptions: { _conversationId: 'chat-7' } });
    assert.deepEqual(parts.map((part) => part.constructor.name), [
      'LanguageModelThinkingPart',
      'LanguageModelTextPart',
      'LanguageModelDataPart',
      'LanguageModelToolCallPart',
    ]);
    assert.deepEqual(parts[3].input, { path: 'a' });
    assert.equal(parts[2].mimeType, 'usage');
    assert.equal(JSON.parse(Buffer.from(parts[2].data).toString()).prompt_tokens, 10);
    const { headers } = requests.at(-1);
    assert.equal(headers['x-agy-client-surface'], 'copilot-vscode');
    assert.equal(headers['x-agy-conversation-id'], 'chat-7');
    assert.equal(headers['x-agy-repo'], 'team/app');
  });

  it('answers with the reason when the budget is used up, so that Copilot does not try again', async () => {
    const { port, requests } = await startProxy({
      onChat: refuse(429, 'You have used your $25.00 budget for today. It resets on January 1 at 00:00 (UTC).', { 'x-agy-block-category': 'budget' }),
    });
    const { provider } = makeProvider(port);
    const parts = await ask(provider);
    assert.equal(parts.length, 1);
    assert.equal(
      parts[0].value,
      'You have used your $25.00 budget for today. It resets on January 1 at 00:00 (UTC). You can ask for more in the AI Enterprise Gateway panel.',
    );
    assert.equal(requests.filter((request) => request.url !== '/v1/models').length, 1);
    await assert.rejects(ask(provider, { tools: [] }), /budget for today/, 'must not become a chat title');
  });

  it('lets Copilot try again when the gateway is busy or the connection breaks', async () => {
    const busy = await startProxy({ onChat: refuse(429, 'Too many calls are running at once.', { 'x-agy-block-category': 'rate_limit' }) });
    await assert.rejects(ask(makeProvider(busy.port).provider), /Too many calls/);
    const cut = await startProxy({
      onChat: (res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify(delta({ content: 'Half' }))}\n\n`);
        setTimeout(() => res.destroy(), 20);
      },
    });
    await assert.rejects(ask(makeProvider(cut.port).provider), /connection to your company gateway was lost/);
    const quiet = await startProxy({ onChat: (res) => sendEvents(res, [delta({}, 'stop')]) });
    await assert.rejects(ask(makeProvider(quiet.port).provider), /empty answer/);
  });

  it('gets a new token once after a 401, but not when the sign-in is over', async () => {
    const renewed = await startProxy({
      onChat: (res, _request, count) =>
        count === 1 ? refuse(401, 'expired')(res) : sendEvents(res, [delta({ content: 'Hi' }, 'stop')]),
    });
    assert.equal((await ask(makeProvider(renewed.port).provider))[0].value, 'Hi');
    const over = await startProxy({
      onChat: (res) => {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'revoked', code: 'DEVICE_REVOKED', reEnrollRequired: true }));
      },
    });
    const parts = await ask(makeProvider(over.port).provider);
    assert.match(parts[0].value, /signed out/);
    assert.equal(over.requests.filter((request) => request.url !== '/v1/models').length, 1);
  });

  it('stops the call when the user presses Stop', async () => {
    let closed = null;
    const wasClosed = new Promise((done) => (closed = done));
    const { port } = await startProxy({
      onChat: (res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify(delta({ content: 'One' }))}\n\n`);
        res.on('close', closed);
      },
    });
    const parts = await ask(makeProvider(port).provider, {}, (_part, stop) => stop());
    await wasClosed;
    assert.deepEqual(parts.map((part) => part.value), ['One']);
  });

  it('says so when a safety check stops the answer, before its first words or later', async () => {
    const error = { message: 'MODEL_ARMOR_RESPONSE_BLOCKED: Response blocked by policy.', type: 'invalid_request_error', param: null, code: '400' };
    const later = await startProxy({ onChat: (res) => sendEvents(res, [delta({ content: 'The key is ' }), { error }]) });
    const parts = await ask(makeProvider(later.port).provider);
    assert.deepEqual(parts.map((part) => part.value), [
      'The key is ',
      '\n\nA safety check stopped this answer. Try to ask in a different way.',
    ]);

    const early = await startProxy({
      onChat: (res) => {
        res.writeHead(400, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`);
      },
    });
    assert.match((await ask(makeProvider(early.port).provider))[0].value, /safety check stopped this answer/);
    assert.equal(early.requests.filter((request) => request.url !== '/v1/models').length, 1);
  });

  it('closes an open code fence before appending a stop reason', async () => {
    for (const [opener, expectedClose] of [
      ['```js', '\n```\n\n'],
      ['~~~~py', '\n~~~~\n\n'],
    ]) {
      const { port } = await startProxy({
        onChat: (res) => sendEvents(res, [delta({ content: `Code:\n${opener}\nconst x = ` }, 'length')]),
      });
      const parts = await ask(makeProvider(port).provider);
      assert.equal(parts.at(-1).value, `${expectedClose}The answer was cut off because it reached the longest allowed length. Ask for a smaller step.`);
    }
  });

  it('lets Copilot try again with plain text and logs details when the model fails mid-stream', async () => {
    const logged = [];
    const { port } = await startProxy({
      onChat: (res) => sendEvents(res, [delta({ content: 'Half' }), { error: { message: 'litellm.InternalServerError: {"code":503}', code: '503' } }]),
    });
    await assert.rejects(
      ask(makeProvider(port, { log: (level, msg) => logged.push(`${level}:${msg}`) }).provider),
      /Gemini 4 Hydrogen did not answer\. Try again, or pick another model\./,
    );
    assert.ok(logged.some((line) => line.includes('litellm.InternalServerError')));
  });

  it('fires a list change when switching to an account with no models, and retries unreachable lists after 15s', async () => {
    let listAnswer = [{ id: 'only-a' }];
    let listCalls = 0;
    const { port } = await startProxy({
      onList: (res) => {
        listCalls += 1;
        if (listAnswer === 'fail') return refuse(503, 'down')(res);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: listAnswer }));
      },
    });
    let now = 100_000;
    const { provider, state } = makeProvider(port, { nowFn: () => now });
    await provider.refresh();
    assert.equal(state.listChanges, 1);
    listAnswer = [];
    state.connection = { port, localSecret: 's2', account: 'device-2' };
    await provider.refresh();
    assert.equal(state.listChanges, 2);
    assert.deepEqual(await provider.provideLanguageModelChatInformation({ silent: true }), []);

    listAnswer = 'fail';
    state.connection = { port, localSecret: 's3', account: 'device-3' };
    await provider.refresh();
    assert.equal(provider.getStatus().state, 'unreachable');
    const callsAfterFail = listCalls;
    listAnswer = [{ id: 'recovered' }];
    now += 10_000;
    await provider.refresh({ maxAgeMs: 5 * 60_000 });
    assert.equal(listCalls, callsAfterFail);
    now += 6_000;
    await provider.refresh({ maxAgeMs: 5 * 60_000 });
    assert.equal(listCalls, callsAfterFail + 1);
    assert.equal(provider.getStatus().state, 'ready');
  });

  it('treats connecting separately from signed out until leave() is called', async () => {
    const { provider, state, api } = makeProvider(null, { isSignedIn: () => true });
    assert.equal(provider.getStatus().state, 'connecting');
    await provider.provideLanguageModelChatInformation({ silent: false });
    assert.deepEqual(api.executed, []);
    const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
    await assert.rejects(
      provider.provideLanguageModelChatResponse(
        { id: 'm', name: 'M', maxOutputTokens: 100, capabilities: {} },
        [user(text('Hi'))],
        { tools: TOOLS, requestInitiator: 'core' },
        { report() {} },
        token,
      ),
      /not ready yet/,
    );
    provider.leave();
    await new Promise((done) => setTimeout(done, 10));
    assert.equal(provider.getStatus().state, 'signed_out');
    state.connection = null;
  });

  it('ends a silent answer after answerSilenceMs, reads multi-chunk >64KB model lists, and counts tool-result images as 1120 tokens', async () => {
    const bigList = Array.from({ length: 400 }, (_, i) => ({
      id: `model-${i}-${'x'.repeat(200)}`,
      display_name: `Model ${i}`,
    }));
    const payload = JSON.stringify({ data: bigList });
    assert.ok(payload.length > 80_000);
    const { port } = await startProxy({
      onList: (res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        for (let i = 0; i < payload.length; i += 8192) res.write(payload.slice(i, i + 8192));
        res.end();
      },
      onChat: (res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify(delta({ content: 'Wait' }))}\n\n`);
      },
    });
    const { provider } = makeProvider(port, { answerSilenceMs: 60 });
    const models = await provider.provideLanguageModelChatInformation({ silent: true });
    assert.equal(models.length, 400);
    await assert.rejects(ask(provider), /connection to your company gateway was lost/);
    const png = new Uint8Array(200_000);
    const tokens = await provider.provideTokenCount({}, {
      role: 1,
      content: [new LanguageModelToolResultPart('c1', [new LanguageModelDataPart(png, 'image/png')])],
    });
    assert.equal(tokens, 1128);
  });

  it('uses x-agy-served-model so downgraded Claude calls do not tag Gemini answers with Claude thinking', async () => {
    const { port } = await startProxy({
      list: [{ id: 'claude-opus-5-6', display_name: 'Claude Opus 5.6' }],
      onChat: (res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'x-agy-served-model': 'gemini-4-hydrogen' });
        res.write(`data: ${JSON.stringify(delta({ reasoning_content: 'Thought', thinking_blocks: [{ index: 0, thinking: 'Thought', signature: 'sig' }] }))}\n\n`);
        res.write(`data: ${JSON.stringify(delta({ content: 'Hi' }, 'stop'))}\n\n`);
        res.end('data: [DONE]\n\n');
      },
    });
    const parts = await ask(makeProvider(port).provider);
    assert.equal(
      parts.some((p) => p.metadata && (p.metadata.agyClaudeThinking || p.metadata.encrypted_content)),
      false,
    );
  });

  it('refuses other extensions', async () => {
    const { port, requests } = await startProxy();
    const { provider } = makeProvider(port);
    await assert.rejects(ask(provider, { requestInitiator: 'someone.else' }), { code: 'NoPermissions' });
    assert.equal(requests.length, 1);
  });

  it('is only registered in a VS Code that can use it', () => {
    const registered = [];
    const lm = { registerLanguageModelChatProvider: (vendor) => registered.push(vendor) };
    assert.equal(registerCopilotProvider(makeVscode({ lm, version: '1.146.2' }), {}), null);
    registerCopilotProvider(makeVscode({ lm }), {});
    registerCopilotProvider(makeVscode({ lm, version: '2.0.0' }), {});
    assert.deepEqual(registered, ['agy-gateway', 'agy-gateway']);
    assert.equal(registerCopilotProvider(makeVscode(), {}), null);
    assert.equal(hasCopilot(makeVscode({ env: { uriScheme: 'antigravity' } })), false);
    assert.equal(hasCopilot(makeVscode({ lm: undefined, version: '1.85.0' })), true);
    const old = createCopilotProvider({ vscodeApi: makeVscode({ version: '1.85.0', EventEmitter: undefined }), getConnection: () => null });
    assert.equal(old.getStatus().state, 'old_vscode');
  });
});

describe('Copilot in the usage panel', () => {
  const render = (copilot, snapshot = { cloud: null, localSession: null }) =>
    renderUsageWebviewHtml(snapshot, {
      state: { connected: true, port: 8787, copilot: copilot && { hasChat: true, cli: 'none', ...copilot } },
    });

  it('shows the models and a button when they are ready', () => {
    const html = render({ state: 'ready', modelCount: 6, minVersion: '1.147' });
    assert.match(html, /aria-label="GitHub Copilot"/);
    assert.match(html, /6 models/);
    assert.match(html, /data-action="openCopilotChat"/);
  });

  it('says why there are no models, without a button that leads nowhere', () => {
    const views = { off: /admin has turned off Copilot/, old_vscode: /Update VS Code to 1\.147/, remote: /SSH, WSL/ };
    for (const [state, expected] of Object.entries(views)) {
      const html = render({ state, modelCount: 0, minVersion: '1.147' });
      assert.match(html, expected);
      assert.doesNotMatch(html, /data-action="openCopilotChat"/);
    }
  });

  it('is not there in editors without Copilot', () => {
    assert.doesNotMatch(render(null), /GitHub Copilot/);
  });

  it('marks calls that came from Copilot', () => {
    const calls = mergeRecentCalls({
      localSession: { recentCalls: [{ requestId: 'a', clientSurface: 'copilot-vscode' }] },
      cloud: { recentRequests: [{ requestId: 'b', clientSurface: 'antigravity-ide' }] },
    });
    assert.deepEqual(Object.fromEntries(calls.map((call) => [call.requestId, call.isCopilot])), { a: true, b: false });
  });
});

describe('explaining a refused call', () => {
  const explain = (statusCode, message, category = '') =>
    describeProblem({
      statusCode,
      headers: { 'x-agy-block-category': category },
      body: JSON.stringify({ error: { message } }),
      modelName: 'Gemini 4 Neon',
    });
  const cases = [
    [403, 'COPILOT_DISABLED: off', '', true, /admin has turned off GitHub Copilot/],
    [403, 'NON_ANTIGRAVITY_CLIENT_BLOCKED: no', '', true, /only allows approved tools/],
    [403, 'USER_INACTIVE: Your account access has been revoked.', 'system', true, /does not let you use its models/],
    [403, 'TOOL_BLOCKED: bash', 'tool_policy', true, /blocked a tool that Copilot wants to use/],
    [403, 'no', 'model_policy', true, /cannot use Gemini 4 Neon right now/],
    [404, '', '', true, /cannot use Gemini 4 Neon right now/],
    [400, 'blocked', 'guardrail', true, /safety check stopped this message/],
    [503, 'scanner is down', 'guardrail', false, /safety check does not answer/],
    [400, 'REQUEST_COST_LIMIT_EXCEEDED: $3 > $1', 'budget', true, /costs more than your company allows/],
    [400, 'REQUEST_TOKEN_LIMIT_EXCEEDED: 90000', 'rate_limit', true, /chat is too long/],
    [413, 'too large', '', true, /chat is too long/],
    [400, 'Unknown field "x"', '', true, /could not use this request: Unknown field "x"$/],
    [429, 'RATE_LIMIT_RPM: limit exceeded (request_id=1)', 'rate_limit', false, /^Too many calls are running/],
    [429, '', 'rate_limit', false, /Too many calls/],
    [403, 'LOCAL_AUTH_DISABLED: use SSO', '', true, /You are signed out/],
    [400, 'litellm.ContextWindowExceededError: prompt is too long: 1000321 > 1000000', '', true, /chat is too long/],
    [400, 'litellm.BadRequestError: {"error":{"message":"bad"}}', '', true, /^The gateway could not use this request\.$/],
    [400, 'TOOL_SCHEMA_LIMIT_EXCEEDED: too many', '', true, /more tools switched on/],
    [502, 'Unable to obtain broker access token: getaddrinfo ENOTFOUND gw.invalid', '', false, /cannot be reached/],
    [502, 'Upstream gateway request failed: getaddrinfo ENOTFOUND gw.invalid', '', false, /cannot be reached/],
    [503, 'Enterprise AI budget service temporarily unavailable (fail-closed).', '', false, /gateway has a problem/],
    [503, 'MODEL_ARMOR_RATE_LIMITED: busy', '', false, /safety check does not answer/],
    [500, 'litellm.InternalServerError: {"code":500}', '', false, /^Gemini 4 Neon did not answer\./],
    [502, '', '', false, /connection to your company gateway was lost/],
  ];
  for (const [status, message, category, isFinal, expected] of cases) {
    it(`${status} ${category || message || 'without a message'}`, () => {
      const problem = explain(status, message, category);
      assert.equal(problem.isFinal, isFinal);
      assert.match(problem.text, expected);
    });
  }
  it('capitalizes the default model name and keeps raw details for logs', () => {
    const problem = describeProblem({ statusCode: 500, body: JSON.stringify({ error: { message: 'boom {raw}' } }) });
    assert.match(problem.text, /^The model did not answer\./);
    assert.equal(problem.details, 'boom {raw}');
    assert.equal(describeProblem({ statusCode: 403, body: JSON.stringify({ code: 'LOCAL_AUTH_DISABLED' }) }).listChanged, true);
  });
});

describe('model for chat titles and commit messages', () => {
  function makeSettings(globalValue, defaultValue = 'copilot') {
    const saved = { value: globalValue };
    const state = new Map();
    return {
      saved,
      memory: { get: (key) => state.get(key), update: async (key, value) => void state.set(key, value) },
      api: makeVscode({
        workspace: {
          getConfiguration: () => ({
            inspect: () => ({ defaultValue, globalValue: saved.value }),
            update: async (_key, value) => void (saved.value = value),
          }),
        },
      }),
    };
  }

  it('is set when the user has no value, and taken away again', async () => {
    const { api, memory, saved } = makeSettings(undefined);
    assert.equal(await useChosenModelForSmallTasks(api, memory), true);
    assert.equal(saved.value, 'mainAgent');
    await restoreSmallTasksModel(api, memory);
    assert.equal(saved.value, undefined);
  });

  it('leaves the choice of the user alone', async () => {
    const own = makeSettings('none');
    assert.equal(await useChosenModelForSmallTasks(own.api, own.memory), false);
    await restoreSmallTasksModel(own.api, own.memory);
    assert.equal(own.saved.value, 'none');

    const later = makeSettings(undefined);
    await useChosenModelForSmallTasks(later.api, later.memory);
    // VS Code clears the key when the user switches back to the default ("copilot").
    later.saved.value = undefined;
    assert.equal(await useChosenModelForSmallTasks(later.api, later.memory), false);
    assert.equal(later.saved.value, undefined);
    later.saved.value = 'copilot';
    await restoreSmallTasksModel(later.api, later.memory);
    assert.equal(later.saved.value, 'copilot');
  });

  it('clears its flag when writing the setting fails so a later sign-in can retry', async () => {
    const { api, memory, saved } = makeSettings(undefined);
    let shouldFail = true;
    api.workspace.getConfiguration = () => ({
      inspect: () => ({ defaultValue: 'copilot', globalValue: saved.value }),
      update: async (_k, value) => {
        if (shouldFail) throw new Error('unsaved');
        saved.value = value;
      },
    });
    await assert.rejects(useChosenModelForSmallTasks(api, memory), /unsaved/);
    shouldFail = false;
    assert.equal(await useChosenModelForSmallTasks(api, memory), true);
    assert.equal(saved.value, 'mainAgent');
  });

  it('does nothing in a VS Code without the setting', async () => {
    const { api, memory, saved } = makeSettings(undefined, null);
    api.workspace.getConfiguration = () => ({ inspect: () => undefined, update: () => assert.fail('no update') });
    assert.equal(await useChosenModelForSmallTasks(api, memory), false);
    assert.equal(saved.value, undefined);
  });
});

describe('Release 2 Copilot fixes (C3 pricing, C4 usedModels, C5 encrypted_content, C7/C9 admin models, C11 Live, C14a max_tokens)', () => {
  const servers = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((done) => {
      s.closeAllConnections();
      s.close(done);
    })));
  });

  it('C14a: raises max_tokens to at least 256 for tool-less requests below 256', () => {
    const messages = [user(text('Write a short title'))];
    assert.equal(build(messages, GEMINI, { modelOptions: { max_tokens: 32 } }).max_tokens, 256);
    assert.equal(build(messages, GEMINI, { modelOptions: { max_tokens: 255 } }).max_tokens, 256);
    assert.equal(build(messages, GEMINI, { modelOptions: { max_tokens: 300 } }).max_tokens, 300);
    assert.equal(
      build(messages, GEMINI, { tools: [{ name: 'view' }], modelOptions: { max_tokens: 32 } }).max_tokens,
      32,
    );
    assert.equal(
      'max_tokens' in build(messages, { ...GEMINI, maxOutputTokens: 128 }, { modelOptions: { max_tokens: 32 } }),
      false,
    );
  });

  it('C5: round-trips Claude thinking blocks via metadata.encrypted_content while keeping legacy fallback', () => {
    const reader = createAnswerReader('claude-opus-5-6');
    const chunk = (delta) => ({ json: { choices: [{ delta, finish_reason: null }] } });
    const steps = [
      ...reader.read(chunk({ reasoning_content: 'Plan', thinking_blocks: [{ index: 0, thinking: 'Plan' }] })),
      ...reader.read(chunk({ thinking_blocks: [{ index: 0, signature: 'sig-abc' }] })),
    ];
    const meta = steps.at(-1).metadata;
    assert.equal(typeof meta.encrypted_content, 'string');
    assert.equal('agyClaudeThinking' in meta, false);

    const chat = [
      user(text('Hi')),
      assistant(
        new LanguageModelThinkingPart('Plan', 't_0', meta),
        new LanguageModelToolCallPart('c1', 'view', { path: 'a' }),
      ),
      user(new LanguageModelToolResultPart('c1', [text('ok')])),
    ];
    assert.deepEqual(build(chat, CLAUDE).messages[1].thinking_blocks, [
      { type: 'thinking', thinking: 'Plan', signature: 'sig-abc' },
    ]);
    assert.equal('thinking_blocks' in build(chat, GEMINI).messages[1], false);

    // Malformed encrypted_content is safely ignored
    const broken = [
      user(text('Hi')),
      assistant(new LanguageModelThinkingPart('x', 't_0', { encrypted_content: '{bad json' }), text('ok')),
    ];
    assert.equal('thinking_blocks' in build(broken, CLAUDE).messages[1], false);
  });

  it('C3: preserves pricing field in readModel when supplied by /v1/models', () => {
    const pricing = { input_usd_per_1m: 4, output_usd_per_1m: 20, cached_input_usd_per_1m: 0.4 };
    const m = readModel({ id: 'claude-opus-5-6', display_name: 'GW Opus', pricing });
    assert.deepEqual(m.pricing, pricing);
    assert.equal('pricing' in readModel({ id: 'plain' }), false);
  });

  it('C4: keeps used models with (not available) suffix when removed, and clears on account change or sign-out', async () => {
    let list = [{ id: 'claude-opus-5-6', display_name: 'GW Opus' }];
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.url === '/v1/models') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: list }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      });
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    servers.push(server);

    const state = { connection: { port: server.address().port, localSecret: 's', account: 'dev-a' } };
    const provider = createCopilotProvider({
      vscodeApi: makeVscode(),
      getConnection: () => state.connection,
    });
    const [opus] = await provider.provideLanguageModelChatInformation({ silent: true });
    const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
    await provider.provideLanguageModelChatResponse(
      opus,
      [user(text('hi'))],
      { tools: [{ name: 'view' }], requestInitiator: 'core' },
      { report() {} },
      token,
    );

    // Admin removes Opus -> stays listed with "(not available)" so VS Code doesn't prompt GitHub sign-in
    list = [{ id: 'gemini-4-hydrogen', display_name: 'GW Hydrogen' }];
    await provider.refresh();
    const afterRemove = await provider.provideLanguageModelChatInformation({ silent: true });
    assert.deepEqual(
      afterRemove.map((m) => [m.id, m.name]),
      [
        ['gemini-4-hydrogen', 'GW Hydrogen'],
        ['claude-opus-5-6', 'GW Opus (not available)'],
      ],
    );

    // Switching account clears usedModels
    state.connection = { port: server.address().port, localSecret: 's2', account: 'dev-b' };
    await provider.refresh();
    const afterSwitch = await provider.provideLanguageModelChatInformation({ silent: true });
    assert.deepEqual(afterSwitch.map((m) => m.id), ['gemini-4-hydrogen']);

    // Use Hydrogen then leave() -> clears usedModels on sign-out
    await provider.provideLanguageModelChatResponse(
      afterSwitch[0],
      [user(text('hi'))],
      { tools: [{ name: 'view' }], requestInitiator: 'core' },
      { report() {} },
      token,
    );
    state.connection = null;
    provider.leave();
    assert.deepEqual(await provider.provideLanguageModelChatInformation({ silent: true }), []);
  });

  it('C7/C9: applies admin defaultModel and utilityModel settings when unset, respects user choices, and restores on sign-out', async () => {
    const store = new Map();
    const values = {
      defaultModel: undefined,
      utilityModel: undefined,
      utilitySmallModel: undefined,
      byokUtilityModelDefault: undefined,
    };
    const defaults = {
      defaultModel: '',
      utilityModel: '',
      utilitySmallModel: '',
      byokUtilityModelDefault: 'copilot',
    };
    const state = { get: (k) => store.get(k), update: async (k, v) => (v === undefined ? store.delete(k) : store.set(k, v)) };
    const api = makeVscode({
      workspace: {
        getConfiguration: () => ({
          inspect: (k) => (k in defaults ? { defaultValue: defaults[k], globalValue: values[k] } : undefined),
          update: async (k, v) => void (values[k] = v),
        }),
      },
    });
    const allowed = [{ id: 'gemini-4-neon' }, { id: 'gemini-4-hydrogen' }];

    // Ignores models not in the user's allowed list; falls back to byokUtilityModelDefault = mainAgent
    await applyAdminCopilotModels(api, state, {
      defaultModelId: 'not-allowed',
      smallTaskModelId: null,
      models: allowed,
    });
    assert.equal(values.defaultModel, undefined);
    assert.equal(values.byokUtilityModelDefault, 'mainAgent');

    // Sets defaultModel, utilityModel, utilitySmallModel when allowed, and clears mainAgent fallback
    await applyAdminCopilotModels(api, state, {
      defaultModelId: 'gemini-4-neon',
      smallTaskModelId: 'gemini-4-hydrogen',
      models: allowed,
    });
    assert.equal(values.defaultModel, 'agy-gateway/gemini-4-neon');
    assert.equal(values.utilityModel, 'agy-gateway/gemini-4-hydrogen');
    assert.equal(values.utilitySmallModel, 'agy-gateway/gemini-4-hydrogen');
    assert.equal(values.byokUtilityModelDefault, undefined);

    // User overrides defaultModel -> restore leaves user's choice untouched, restores only our values
    values.defaultModel = 'user/custom-model';
    await restoreAdminCopilotModels(api, state);
    assert.equal(values.defaultModel, 'user/custom-model');
    assert.equal(values.utilityModel, undefined);
    assert.equal(values.utilitySmallModel, undefined);

    // Re-applying respects pre-existing user defaultModel
    await applyAdminCopilotModels(api, state, {
      defaultModelId: 'gemini-4-neon',
      smallTaskModelId: 'gemini-4-hydrogen',
      models: allowed,
    });
    assert.equal(values.defaultModel, 'user/custom-model');
    assert.equal(values.utilityModel, 'agy-gateway/gemini-4-hydrogen');

    // restoreSmallTasksModel also restores admin-managed utility models
    await restoreSmallTasksModel(api, state);
    assert.equal(values.utilityModel, undefined);
    assert.equal(values.utilitySmallModel, undefined);
    assert.equal(values.defaultModel, 'user/custom-model');
  });

  it('C11: shows Live (not Check route) for Copilot-only users when Antigravity is missing and token is valid', () => {
    const html = renderUsageWebviewHtml(
      { cloud: null, localSession: null },
      {
        state: {
          connected: true,
          hasValidToken: true,
          routing: { status: 'extension_missing', extensionMissing: true, modelCount: 3 },
          copilot: { state: 'ready', modelCount: 3, minVersion: '1.147', hasChat: true, cli: 'none' },
        },
      },
    );
    assert.ok(html.includes('Live · 3 models'));
    assert.equal(html.includes('Check route'), false);
    assert.equal(html.includes('aria-label="Gateway routing action required"'), false);
    assert.ok(html.includes('Install Google Antigravity'));
  });

  it('B10 & B1: maps stopped project team error codes and org_monthly budget refusal without ask-for-more prompt', () => {
    const expectedTeam =
      'This repository charges a project team you cannot use any more. Ask the project owner, or remove .agy-project.';
    for (const code of ['TEAM_MEMBERSHIP_REQUIRED', 'COHORT_EXPIRED', 'TEAM_INACTIVE']) {
      const byHeader = describeProblem({
        statusCode: 403,
        headers: { 'x-agy-error-code': code },
        body: JSON.stringify({ error: { message: 'denied' } }),
      });
      assert.equal(byHeader.isFinal, true);
      assert.equal(byHeader.text, expectedTeam);

      const byPrefix = describeProblem({
        statusCode: 403,
        body: JSON.stringify({ error: { message: `${code}: expired or removed` } }),
      });
      assert.equal(byPrefix.isFinal, true);
      assert.equal(byPrefix.text, expectedTeam);
    }

    const orgStop = describeProblem({
      statusCode: 429,
      headers: {
        'x-agy-block-category': 'budget',
        'x-agy-triggered-scope': 'org_monthly',
      },
      body: JSON.stringify({
        error: { message: 'The company budget for this month is used up.' },
      }),
    });
    assert.equal(orgStop.isFinal, true);
    assert.ok(orgStop.text.includes('Your admins have been told.'));
    assert.equal(orgStop.text.includes('You can ask for more'), false);
  });

  it('C12: prepends Copilot downgrade notice at most once per conversation ID for SSE and JSON, bounded to 500 entries', async () => {
    let mode = 'sse';
    let responseHeaders = {
      'x-agy-budget-action': 'DOWNGRADE',
      'x-agy-requested-model': 'gemini-4-neon',
      'x-agy-served-model': 'gemini-4-hydrogen',
    };
    const gateway = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (mode === 'sse') {
          res.writeHead(200, { 'content-type': 'text/event-stream', ...responseHeaders });
          res.write(': keep-alive\n\n');
          res.write(
            `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Here is the fix.' }, finish_reason: null }] })}\n\n`,
          );
          res.end('data: [DONE]\n\n');
          return;
        }
        const payload = JSON.stringify({
          id: 'c2',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Non-stream reply.' }, finish_reason: 'stop' }],
        });
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)), ...responseHeaders });
        res.end(payload);
      });
    });
    await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${gateway.address().port}`;
    const keys = generateDeviceKeypair();
    const secret = 'copilot-c12-local-secret-123456';
    const proxy = createLoopbackProxy({
      port: 0,
      localSecret: secret,
      deviceId: 'dev-c12-vscode',
      privateJwk: keys.privateJwk,
      publicJwk: keys.publicJwk,
      brokerUrl: `${base}/api/v1/broker`,
      gatewayUrl: base,
      refreshToken: 'rt_1',
      accessToken: 'agy_bt_x.y.z',
      accessTokenExpiresAt: Date.now() + 600_000,
    });
    const { port } = await proxy.start();
    const expectedNotice = 'Your budget is nearly used up, so Gemini 4 Hydrogen answers.\n\n';
    const send = (extraHeaders = {}) =>
      fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agy-local-secret': secret,
          'x-agy-client-surface': 'copilot-vscode',
          ...extraHeaders,
        },
        body: '{}',
      });
    try {
      // 1. SSE: injected once for conv-1, parsed cleanly by createEventParser + createAnswerReader
      const r1 = await send({ 'x-agy-conversation-id': 'conv-1' });
      assert.equal(r1.status, 200);
      const t1 = await r1.text();
      const parser = createEventParser();
      const reader = createAnswerReader('gemini-4-hydrogen');
      const parts = [...parser.push(Buffer.from(t1)), ...parser.end()].flatMap((ev) => reader.read(ev));
      assert.equal(parts.filter((p) => p.type === 'text').map((p) => p.text).join(''), `${expectedNotice}Here is the fix.`);

      // 2. Second request in same conversation does NOT repeat the notice
      const r2 = await (await send({ 'x-agy-conversation-id': 'conv-1' })).text();
      assert.equal(r2.includes('Your budget is nearly used up'), false);

      // 3. Missing conversation ID -> never inject
      const rNoConv = await (await send()).text();
      assert.equal(rNoConv.includes('Your budget is nearly used up'), false);

      // 4. Same requested and served model -> never inject
      responseHeaders = {
        'x-agy-budget-action': 'DOWNGRADE',
        'x-agy-requested-model': 'gemini-4-hydrogen',
        'x-agy-served-model': 'gemini-4-hydrogen',
      };
      const rSame = await (await send({ 'x-agy-conversation-id': 'conv-same' })).text();
      assert.equal(rSame.includes('Your budget is nearly used up'), false);

      // 5. Non-Copilot surface -> never inject
      responseHeaders = {
        'x-agy-budget-action': 'DOWNGRADE',
        'x-agy-requested-model': 'gemini-4-neon',
        'x-agy-served-model': 'gemini-4-hydrogen',
      };
      const rAgy = await (
        await send({ 'x-agy-client-surface': 'antigravity-ide', 'x-agy-conversation-id': 'conv-agy' })
      ).text();
      assert.equal(rAgy.includes('Your budget is nearly used up'), false);

      // 6. Non-streaming JSON: prepends once per conversation ID
      mode = 'json';
      const j1 = await (await send({ 'x-agy-conversation-id': 'conv-json' })).json();
      assert.equal(j1.choices[0].message.content, `${expectedNotice}Non-stream reply.`);
      const j2 = await (await send({ 'x-agy-conversation-id': 'conv-json' })).json();
      assert.equal(j2.choices[0].message.content, 'Non-stream reply.');

      // 7. Bounded 500-entry Set evicts oldest entry ('conv-1') when full
      proxy._downgradeNotifiedConversations.clear();
      for (let i = 0; i < 500; i += 1) {
        proxy._downgradeNotifiedConversations.add(`seed-${i}`);
      }
      assert.equal(proxy._downgradeNotifiedConversations.size, 500);
      const jOverflow = await (await send({ 'x-agy-conversation-id': 'seed-500' })).json();
      assert.equal(jOverflow.choices[0].message.content, `${expectedNotice}Non-stream reply.`);
      assert.equal(proxy._downgradeNotifiedConversations.size, 500);
      assert.equal(proxy._downgradeNotifiedConversations.has('seed-0'), false);
    } finally {
      await proxy.stop();
      await new Promise((resolve) => gateway.close(resolve));
    }
  });
});
