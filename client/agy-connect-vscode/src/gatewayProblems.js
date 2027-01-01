'use strict';

const { BRAND_NAME } = require('./brand');

/**
 * Turns an answer in which the Gateway refuses a call into words for a developer.
 */

const TEXT = {
  signedOut: `You are signed out. Sign in again in the ${BRAND_NAME} panel, then send your message once more.`,
  off: 'Your admin has turned off GitHub Copilot for company models.',
  claudeCodeOff: 'Your admin has turned off Claude Code for company models.',
  codexOff: 'Your admin has turned off Codex for company models.',
  notApproved: 'Your company only allows approved tools for its models. Ask your admin about GitHub Copilot.',
  noAccess: 'Your company does not let you use its models right now. Ask your admin.',
  projectTeamUnavailable:
    'This repository charges a project team you cannot use any more. Ask the project owner, or remove .agy-project.',
  budget: 'You have used your allowance.',
  askForMore: `You can ask for more in the ${BRAND_NAME} panel.`,
  tooExpensive:
    'This request costs more than your company allows for one request. Start a new chat or pick a cheaper model.',
  chatTooLong: 'This chat is too long for one request. Start a new chat.',
  toolBlocked: 'Your company has blocked a tool that Copilot wants to use. Ask your admin about it.',
  tooManyTools: 'Copilot has more tools switched on than your company allows. Turn some of them off in the chat.',
  promptStopped:
    'A safety check stopped this message. It may hold a password, personal data, or text that looks like an attack. Change it and try again.',
  answerStopped: 'A safety check stopped this answer. Try to ask in a different way.',
  checkDown: 'The safety check does not answer right now. Try again in a moment.',
  gatewayDown: 'Your company gateway has a problem right now. Try again in a moment.',
  update: `This version of ${BRAND_NAME} is too old. Update it in the ${BRAND_NAME} panel.`,
  busy: 'Too many calls are running at once. Try again in a few seconds.',
  unreachable: 'Your company gateway cannot be reached. Check your network or VPN, then try again.',
  lost: 'The connection to your company gateway was lost. Try again.',
};
const MAX_MESSAGE_LENGTH = 300;
const MAX_DETAILS_LENGTH = 1000;
/** How the local proxy reports that it did not get through. */
const PROXY_FAILURE = /^(Unable to obtain broker access token|Upstream gateway request failed):/;
const TOO_LONG =
  /ContextWindowExceeded|(prompt|input) is too long|maximum context length|input token count.*exceeds|exceeds the maximum number of tokens/i;
/** Codes, class names, JSON and markup are meant for logs. */
const TECHNICAL = /^[A-Z][A-Z0-9_]{3,}:|litellm|[{}<>]|\w(Error|Exception)\b/;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Reads JSON, or the JSON in the first event when the Gateway had already started to stream. */
function parseBody(text) {
  const event = /^data:\s*(.+)$/m.exec(text);
  for (const candidate of [text, event && event[1]]) {
    try {
      return JSON.parse(candidate);
    } catch {
      // Not JSON. The next one may be.
    }
  }
  return null;
}

function readErrorMessage(json) {
  if (!isObject(json)) return '';
  const detailObj = isObject(json.detail) ? json.detail : null;
  const detailErr = detailObj && isObject(detailObj.error) ? detailObj.error : null;
  const candidates = [
    isObject(json.error) ? json.error.message : json.error,
    detailErr ? detailErr.message : detailObj ? detailObj.error : null,
    detailObj ? detailObj.message : json.detail,
    json.message,
  ];
  return String(candidates.find((value) => typeof value === 'string' && value.trim()) || '').trim();
}

function plainMessage(message) {
  if (TECHNICAL.test(message)) return '';
  return message.length > MAX_MESSAGE_LENGTH ? `${message.slice(0, MAX_MESSAGE_LENGTH)}…` : message;
}

/**
 * Copilot repeats a failed request five times without a word, so `isFinal` marks the reasons that
 * another try cannot change. Those are shown as an answer instead.
 *
 * @param {{ statusCode: number, headers?: Record<string, any>, body?: string, modelName?: string, toolLabel?: string }} input
 * @returns {{ isFinal: boolean, text: string, details: string, listChanged?: boolean }}
 *   `text` is for the developer and `details` for the log.
 */
function describeProblem(input) {
  const json = parseBody(input.body || '');
  const message = readErrorMessage(json);
  return { ...explain(input, json, message), details: message.slice(0, MAX_DETAILS_LENGTH) };
}

function explain({ statusCode, headers = {}, modelName = 'this model', toolLabel }, json, message) {
  const plain = plainMessage(message);
  const category = String(headers['x-agy-block-category'] || '').toLowerCase();
  const detailObj = isObject(json?.detail) ? json.detail : null;
  const detailErr = detailObj && isObject(detailObj.error) ? detailObj.error : null;
  const code = String(
    headers['x-agy-error-code'] ||
      json?.code ||
      json?.error?.code ||
      detailObj?.code ||
      detailErr?.code ||
      '',
  ).toUpperCase();
  const customTool = typeof toolLabel === 'string' && toolLabel.trim() ? toolLabel.trim() : '';
  const is = (name) => code === name || message.startsWith(name);
  const final = (text, extra = {}) => ({ isFinal: true, text, ...extra });

  if (is('COPILOT_DISABLED')) return final(TEXT.off, { listChanged: true });
  if (is('CLAUDE_CODE_DISABLED')) return final(TEXT.claudeCodeOff, { listChanged: true });
  if (is('CODEX_DISABLED')) return final(TEXT.codexOff, { listChanged: true });
  if (is('NON_ANTIGRAVITY_CLIENT_BLOCKED')) {
    return final(
      customTool
        ? `Your company only allows approved tools for its models. Ask your admin about ${customTool}.`
        : TEXT.notApproved,
    );
  }
  if (statusCode === 426 || is('CLIENT_VERSION_UNSUPPORTED') || is('CLIENT_UPGRADE_REQUIRED')) {
    return final(TEXT.update);
  }
  if (statusCode === 401 || is('LOCAL_AUTH_DISABLED')) {
    return final(TEXT.signedOut, { listChanged: true });
  }
  if (is('TEAM_MEMBERSHIP_REQUIRED') || is('COHORT_EXPIRED') || is('TEAM_INACTIVE')) {
    return final(TEXT.projectTeamUnavailable);
  }
  if (is('MODEL_ARMOR_RESPONSE_BLOCKED')) return final(TEXT.answerStopped);
  if (
    is('MODEL_ARMOR_UNAVAILABLE') ||
    is('MODEL_ARMOR_RATE_LIMITED') ||
    /Model Armor .*temporarily/.test(message) ||
    (category === 'guardrail' && statusCode >= 500)
  ) {
    return { isFinal: false, text: TEXT.checkDown };
  }
  if (category === 'guardrail') return final(TEXT.promptStopped);
  if (is('REQUEST_COST_LIMIT_EXCEEDED')) return final(TEXT.tooExpensive);
  if (is('REQUEST_TOKEN_LIMIT_EXCEEDED') || statusCode === 413 || TOO_LONG.test(message)) {
    return final(TEXT.chatTooLong);
  }
  if (category === 'budget') {
    const scope = String(headers['x-agy-triggered-scope'] || '').toLowerCase();
    if (scope === 'org_monthly') {
      const base = plain || 'The company budget for this month is used up.';
      return final(/admins have been told/i.test(base) ? base : `${base} Your admins have been told.`);
    }
    return final(`${plain || TEXT.budget} ${TEXT.askForMore}`);
  }
  if (is('TOOL_SCHEMA_LIMIT_EXCEEDED')) {
    return final(
      customTool
        ? `${customTool} has more tools switched on than your company allows. Turn some of them off in the chat.`
        : TEXT.tooManyTools,
    );
  }
  if (category === 'tool_policy') {
    return final(
      customTool
        ? `Your company has blocked a tool that ${customTool} wants to use. Ask your admin about it.`
        : TEXT.toolBlocked,
    );
  }
  if (category === 'model_policy' || statusCode === 404) {
    return final(`You cannot use ${modelName} right now. Pick another model.`, { listChanged: true });
  }
  if (statusCode === 403) return final(TEXT.noAccess, { listChanged: true });
  if (statusCode === 429) return { isFinal: false, text: plain || TEXT.busy };
  if (statusCode >= 400 && statusCode < 500 && statusCode !== 408 && statusCode !== 409) {
    return final(`The gateway could not use this request${plain ? `: ${plain}` : '.'}`);
  }
  if (PROXY_FAILURE.test(message)) return { isFinal: false, text: TEXT.unreachable };
  if (/fail-closed|POLICIES_NOT_READY/.test(message)) return { isFinal: false, text: TEXT.gatewayDown };
  // The gateway answered, so it is the model behind it that failed.
  if (message) {
    const subject = modelName === 'this model' ? 'The model' : modelName;
    return { isFinal: false, text: `${subject} did not answer. Try again, or pick another model.` };
  }
  return { isFinal: false, text: TEXT.lost };
}

module.exports = { TEXT, describeProblem, readErrorMessage };
