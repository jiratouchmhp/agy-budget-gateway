'use strict';

const crypto = require('node:crypto');

/**
 * Translates between VS Code's language model messages and the Gateway's `/v1/chat/completions`
 * format, which every model behind the Gateway understands.
 *
 * Gemini puts its thought signature inside the tool call ID, so IDs must go back exactly as they
 * came. Claude signs its thinking blocks together with everything before them, so they must go back
 * complete and in the place where they were written.
 */

const ROLE_ASSISTANT = 2;
const ROLE_SYSTEM = 3;
const TOOL_MODE_REQUIRED = 2;

const STOPPED_STEP = 'This step was stopped before it finished.';
const NO_OUTPUT = '(no output)';
const PICTURE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
/** Copilot stores one thinking part per answer, with the metadata it got last. */
const CLAUDE_THINKING_KEY = 'agyClaudeThinking';
// VS Code adds these for its own bookkeeping.
const INTERNAL_DATA_TYPES = new Set(['stateful_marker', 'cache_control', 'usage']);

const isGemini = (modelId) => /gemini/i.test(modelId);
const isClaude = (modelId) => /claude/i.test(modelId);
/** Counted like LiteLLM does it, where an emoji is one character and not two. */
const countCharacters = (text) => Array.from(text).length;

function isPart(vscodeApi, className, part) {
  return typeof vscodeApi[className] === 'function' && part instanceof vscodeApi[className];
}

function toJsonText(value) {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function dataToPart(part, { modelId, supportsImages }) {
  const type = String(part.mimeType || '').toLowerCase().replace(/^image\/jpg$/, 'image/jpeg');
  if (INTERNAL_DATA_TYPES.has(type)) return null;
  if (!type.startsWith('image/')) {
    return /^text\/|json|xml/.test(type)
      ? { type: 'text', text: Buffer.from(part.data).toString('utf8') }
      : { type: 'text', text: `[A file of type ${type || 'unknown'} was left out.]` };
  }
  if (!supportsImages) {
    return { type: 'text', text: '[A picture was left out because this model cannot read pictures.]' };
  }
  if (!PICTURE_TYPES.has(type) && !(type === 'image/gif' && !isGemini(modelId))) {
    return { type: 'text', text: `[A picture was left out because this model cannot read ${type}.]` };
  }
  return {
    type: 'image_url',
    image_url: { url: `data:${type};base64,${Buffer.from(part.data).toString('base64')}` },
  };
}

function readToolResult(part, context) {
  const texts = [];
  const pictures = [];
  for (const item of Array.isArray(part.content) ? part.content : []) {
    if (typeof item === 'string') {
      texts.push(item);
    } else if (isPart(context.vscodeApi, 'LanguageModelTextPart', item)) {
      texts.push(item.value);
    } else if (isPart(context.vscodeApi, 'LanguageModelDataPart', item)) {
      const converted = dataToPart(item, context);
      if (converted && converted.type === 'image_url') pictures.push(converted);
      else if (converted) texts.push(converted.text);
    } else if (item !== null && item !== undefined) {
      texts.push(toJsonText('value' in Object(item) ? item.value : item));
    }
  }
  const text = texts.join('');
  return {
    kind: 'result',
    id: String(part.callId),
    text: part.isError && !/^\s*error/i.test(text) ? `Error: ${text}` : text,
    pictures,
  };
}

function readAssistant(parts, context) {
  const item = { kind: 'assistant', text: '', calls: [], thinking: [] };
  for (const part of parts) {
    if (isPart(context.vscodeApi, 'LanguageModelTextPart', part)) {
      item.text += part.value;
    } else if (isPart(context.vscodeApi, 'LanguageModelToolCallPart', part)) {
      item.calls.push({
        id: String(part.callId),
        name: part.name,
        arguments: toJsonText(part.input ?? {}) || '{}',
      });
    } else if (isPart(context.vscodeApi, 'LanguageModelThinkingPart', part)) {
      let saved = part.metadata && part.metadata[CLAUDE_THINKING_KEY];
      if (!saved && part.metadata && typeof part.metadata.encrypted_content === 'string') {
        try {
          const parsed = JSON.parse(part.metadata.encrypted_content);
          saved = parsed && typeof parsed === 'object' ? parsed[CLAUDE_THINKING_KEY] : null;
        } catch {
          saved = null;
        }
      }
      if (
        saved &&
        saved.modelId === context.modelId &&
        Array.isArray(saved.blocks) &&
        saved.blocks.length >= item.thinking.length
      ) {
        item.thinking = saved.blocks.map((block) => ({ ...block }));
      }
    }
  }
  return item;
}

/** Splits VS Code's messages into single items, so that tool results can move next to their call. */
function readMessages(messages, context) {
  const items = [];
  for (const message of messages) {
    const parts = typeof message.content === 'string'
      ? [new context.vscodeApi.LanguageModelTextPart(message.content)]
      : Array.from(message.content || []);
    if (message.role === ROLE_ASSISTANT) {
      items.push(readAssistant(parts, context));
      continue;
    }
    const content = [];
    for (const part of parts) {
      if (isPart(context.vscodeApi, 'LanguageModelToolResultPart', part)) {
        items.push(readToolResult(part, context));
      } else if (isPart(context.vscodeApi, 'LanguageModelTextPart', part)) {
        if (part.value) content.push({ type: 'text', text: part.value });
      } else if (isPart(context.vscodeApi, 'LanguageModelDataPart', part)) {
        const converted = dataToPart(part, context);
        if (converted) content.push(converted);
      }
    }
    if (content.length > 0) {
      items.push({ kind: message.role === ROLE_SYSTEM ? 'system' : 'user', content });
    }
  }
  return items;
}

function joinContent(content) {
  return content.every((part) => part.type === 'text')
    ? content.map((part) => part.text).join('\n')
    : content;
}

function toAssistantMessage(item) {
  return {
    role: 'assistant',
    content: item.text || null,
    ...(item.calls.length > 0
      ? {
          tool_calls: item.calls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.arguments },
          })),
        }
      : {}),
    ...(item.thinking.length > 0 ? { thinking_blocks: item.thinking } : {}),
  };
}

/**
 * Models refuse a history in which a tool call has no answer, or an answer does not directly follow
 * its call. That happens when a user stops a step or switches models, so this puts them in order.
 */
function toChatMessages(messages, context) {
  const items = readMessages(messages, context);
  const out = [];
  const placed = new Set();

  items.forEach((item, index) => {
    if (item.kind === 'system' || item.kind === 'user') {
      out.push({ role: item.kind, content: joinContent(item.content) });
      return;
    }
    if (item.kind === 'result') {
      if (placed.has(item)) return;
      out.push({
        role: 'user',
        content: joinContent([
          { type: 'text', text: `Result of an earlier step:\n${item.text || NO_OUTPUT}` },
          ...item.pictures,
        ]),
      });
      return;
    }
    if (!item.text && item.calls.length === 0) return;
    out.push(toAssistantMessage(item));
    if (item.calls.length === 0) return;

    const answers = new Map();
    for (const later of items.slice(index + 1)) {
      if (later.kind === 'assistant') break;
      const isAnswer = later.kind === 'result' && item.calls.some((call) => call.id === later.id);
      if (isAnswer && !placed.has(later) && !answers.has(later.id)) {
        answers.set(later.id, later);
        placed.add(later);
      }
    }
    const pictures = [];
    for (const call of item.calls) {
      const answer = answers.get(call.id);
      out.push({
        role: 'tool',
        tool_call_id: call.id,
        content: answer ? answer.text || NO_OUTPUT : STOPPED_STEP,
      });
      if (answer && answer.pictures.length > 0) {
        pictures.push({ type: 'text', text: `Picture from ${call.name}:` }, ...answer.pictures);
      }
    }
    // Tool messages may only hold text, so pictures follow after the last one.
    if (pictures.length > 0) out.push({ role: 'user', content: pictures });
  });
  return out;
}

/**
 * Builds the request body for one chat call.
 *
 * @param {{
 *   vscodeApi: any,
 *   model: { id: string, maxOutputTokens: number, supportsImages: boolean, effortLevels: string[], defaultEffort: string | null },
 *   messages: readonly any[],
 *   options: any,
 * }} input
 */
function buildChatRequest({ vscodeApi, model, messages, options }) {
  const tools = Array.from(options.tools || []);
  const configuration = options.modelConfiguration || options.configuration || {};
  const chosen = model.effortLevels.includes(configuration.reasoningEffort)
    ? configuration.reasoningEffort
    : model.defaultEffort;
  // Without tools it is a chat title or a commit message. The lowest level is enough for those.
  const effort = tools.length > 0 ? chosen : model.effortLevels[0];
  const rawWantedOutput = Number(options.modelOptions && options.modelOptions.max_tokens);
  // Thinking models need headroom beyond Copilot's 32-token title limit so short outputs are not cut off.
  const wantedOutput =
    tools.length === 0 && rawWantedOutput > 0 && rawWantedOutput < 256
      ? Math.min(256, model.maxOutputTokens > 0 ? model.maxOutputTokens : 256)
      : rawWantedOutput;

  return {
    model: model.id,
    messages: toChatMessages(messages, {
      vscodeApi,
      modelId: model.id,
      supportsImages: model.supportsImages,
    }),
    stream: true,
    stream_options: { include_usage: true },
    ...(tools.length > 0
      ? {
          tools: tools.map((tool) => ({
            type: 'function',
            function: {
              name: tool.name,
              description: tool.description || '',
              parameters: tool.inputSchema || { type: 'object', properties: {} },
            },
          })),
          tool_choice: options.toolMode === TOOL_MODE_REQUIRED ? 'required' : 'auto',
        }
      : {}),
    ...(effort ? { reasoning_effort: effort } : {}),
    // Copilot always asks for the longest answer. The Gateway would hold the money for all of it.
    ...(wantedOutput > 0 && wantedOutput < model.maxOutputTokens ? { max_tokens: wantedOutput } : {}),
  };
}

/** Splits a server-sent event stream into its JSON messages. */
function createEventParser() {
  const decoder = new TextDecoder();
  let buffer = '';

  function takeEvents(flush) {
    const events = [];
    for (;;) {
      const end = /\r?\n\r?\n/.exec(buffer);
      if (!end && !(flush && buffer.trim())) return events;
      const event = end ? buffer.slice(0, end.index) : buffer;
      buffer = end ? buffer.slice(end.index + end[0].length) : '';
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (data === '[DONE]') {
        events.push({ done: true });
      } else if (data) {
        try {
          events.push({ json: JSON.parse(data) });
        } catch {
          // An event that was cut off. The missing end of the stream reports the problem.
        }
      }
    }
  }

  return {
    push(chunk) {
      buffer += decoder.decode(chunk, { stream: true });
      return takeEvents(false);
    },
    end() {
      buffer += decoder.decode();
      return takeEvents(true);
    },
  };
}

/** Collects the pieces of one answer and turns them into complete steps for VS Code. */
function createAnswerReader(modelId) {
  // VS Code joins thinking parts that share an ID, so every answer needs its own.
  const thinkingId = `thinking_${crypto.randomBytes(6).toString('hex')}`;
  const calls = [];
  const thoughts = [];
  let writtenCharacters = 0;
  let finishReason = null;
  let ended = false;
  let usage = null;

  function readThought(piece) {
    const index = piece.index ?? 0;
    const explicitOffset =
      Number.isInteger(piece.text_offset) && piece.text_offset > 0 ? piece.text_offset : 0;
    const offset = explicitOffset || writtenCharacters;
    // `text_offset` tells LiteLLM how much of the answer was written before this block.
    thoughts[index] ||= {
      ...(piece.type === 'redacted_thinking'
        ? { type: 'redacted_thinking', data: '' }
        : { type: 'thinking', thinking: '', signature: '' }),
      ...(offset > 0 ? { text_offset: offset } : {}),
    };
    const thought = thoughts[index];
    if (explicitOffset > 0) thought.text_offset = explicitOffset;
    for (const field of ['thinking', 'signature', 'data']) {
      if (field in thought && typeof piece[field] === 'string') thought[field] += piece[field];
    }
  }

  function readThinking(delta) {
    const steps = [];
    const pieces = Array.isArray(delta.thinking_blocks) ? delta.thinking_blocks : [];
    const id = `${thinkingId}_${pieces[0]?.index ?? 0}`;
    const text = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '';
    if (text) steps.push({ type: 'thinking', id, text });
    if (!isClaude(modelId)) return steps;

    pieces.forEach(readThought);
    if (pieces.some((piece) => piece.signature || piece.data)) {
      const blocks = thoughts.filter((thought) => thought && (thought.signature || thought.data));
      const metadata = { encrypted_content: JSON.stringify({ [CLAUDE_THINKING_KEY]: { modelId, blocks } }) };
      steps.push({ type: 'thinking', id, text: '', metadata });
    }
    return steps;
  }

  function readToolCall(piece) {
    // Without an index, a piece belongs to the call before it unless it brings its own ID.
    const last = calls.length - 1;
    const index = piece.index ?? (last < 0 || (piece.id && piece.id !== calls[last].id) ? last + 1 : last);
    calls[index] ||= { id: '', name: '', arguments: '' };
    if (piece.id) calls[index].id = piece.id;
    const fn = piece.function || {};
    if (fn.name) calls[index].name = fn.name;
    if (fn.arguments) calls[index].arguments += fn.arguments;
  }

  return {
    read({ json, done }) {
      if (done) {
        ended = true;
        return [];
      }
      if (json.error) return [{ type: 'error', error: json.error }];
      if (json.usage) usage = json.usage;
      const choice = Array.isArray(json.choices) ? json.choices[0] : null;
      if (!choice) return [];
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta || {};
      const steps = readThinking(delta);
      if (typeof delta.content === 'string' && delta.content) {
        writtenCharacters += countCharacters(delta.content);
        steps.push({ type: 'text', text: delta.content });
      }
      if (Array.isArray(delta.tool_calls)) delta.tool_calls.forEach(readToolCall);
      return steps;
    },

    /** What is left when the stream has ended. */
    finish() {
      const steps = [];
      for (const call of calls.filter((entry) => entry && entry.name)) {
        let input;
        try {
          input = call.arguments.trim() ? JSON.parse(call.arguments) : {};
        } catch {
          return { complete: false, finishReason, usage, steps: [] };
        }
        steps.push({ type: 'toolCall', id: call.id || `call_${crypto.randomUUID()}`, name: call.name, input });
      }
      return { complete: ended || finishReason !== null, finishReason, usage, steps };
    },
  };
}

module.exports = {
  buildChatRequest,
  createAnswerReader,
  createEventParser,
  toChatMessages,
};
