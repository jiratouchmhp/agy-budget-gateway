// Mock token broker and enterprise gateway in one HTTPS server. Loopback only, made-up data only.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// All names start with "GW " so they cannot be confused with Antigravity's own list.
const MODELS = [
  { modelId: 'gemini-4-hydrogen', displayName: 'GW Hydrogen', provider: 'google', tier: 'flash', supportsThinking: true },
  { modelId: 'gemini-4-neon', displayName: 'GW Neon', provider: 'google', tier: 'pro', supportsThinking: true },
  { modelId: 'claude-sonnet-5-5', displayName: 'GW Sonnet', provider: 'anthropic', tier: 'pro', supportsThinking: true },
];
const DEFAULTS = {
  allowedModels: MODELS,
  expiresIn: 900,
  // A replaced refresh token is accepted for this long. After that, using it signs the device out.
  graceMs: 60_000,
  copilotEnabled: true,
  claudeCodeEnabled: false,
  codexEnabled: false,
  budgetUsedUp: false,
};
const EFFORT_LEVELS = ['low', 'medium', 'high'];
const BUDGET_MESSAGE = 'You have used your $25.00 budget for today. It resets on January 1 at 00:00 (UTC).';

/** Asks for one tool call first, then answers with what the tool returned. */
function answerChat({ model, messages, tools = [] }) {
  const result = messages.findLast((m) => m.role === 'tool');
  const view = tools.find((tool) => tool.function.name === 'view');
  const folder = /(\/[^\s"'<>]*ws1|[A-Za-z]:\\[^\s"'<>]*ws1)/.exec(JSON.stringify(messages).replaceAll('\\\\', '\\'));
  if (!result && view && folder) {
    return {
      // Gemini signs its calls inside the ID, so it is long and has special letters.
      tool_calls: [{ index: 0, id: `call_1__thought__${'AY89a1+/Zz='.repeat(150)}`, type: 'function', function: { name: 'view', arguments: JSON.stringify({ path: folder[1] }) } }],
    };
  }
  return { content: `pong from gateway ${model}. The tool said: ${result ? String(result.content).slice(0, 80) : 'nothing'}` };
}

async function makeCertificate(dir) {
  const config = path.join(dir, 'openssl.cnf');
  const key = path.join(dir, 'server.key');
  const cert = path.join(dir, 'server.pem');
  fs.writeFileSync(
    config,
    '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=agy-connect e2e test\n' +
      '[ext]\nbasicConstraints=critical,CA:TRUE\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n',
  );
  const args = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', config, '-keyout', key, '-out', cert];
  const candidates = ['openssl'];
  if (process.platform === 'win32') candidates.push(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'usr', 'bin', 'openssl.exe'));
  for (const exe of candidates) {
    try {
      await run(exe, args);
      return { key, cert };
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  throw new Error('openssl was not found. It is needed to make the test certificate.');
}

export async function startBackend({ dir, logFile }) {
  const { key, cert } = await makeCertificate(dir);
  const requests = [];
  let options = { ...DEFAULTS };
  let tokens = { current: null, previous: null, replacedAt: 0, revoked: false };

  const record = (entry) => {
    const line = { t: Date.now(), ...entry };
    requests.push(line);
    fs.appendFileSync(logFile, `${JSON.stringify(line)}\n`);
  };

  const accessToken = () => {
    const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const exp = Math.floor(Date.now() / 1000) + 900;
    return `agy_bt_${part({ alg: 'none', typ: 'JWT' })}.${part({ exp })}.${crypto.randomBytes(8).toString('hex')}`;
  };
  const issue = () => ({
    deviceId: 'dev-e2e-1',
    accessToken: accessToken(),
    refreshToken: tokens.current,
    expiresIn: options.expiresIn,
    gatewayUrl: `https://127.0.0.1:${server.address().port}`,
    userEmail: 'dev@example.com',
    teamName: 'Test Team',
    allowedModels: options.allowedModels,
  });
  const newRefreshToken = () => `rt_${crypto.randomBytes(12).toString('hex')}`;

  function refresh(token) {
    if (tokens.revoked) return 'DEVICE_REVOKED';
    if (token !== tokens.current && token !== tokens.previous) return 'INVALID_REFRESH_TOKEN';
    if (token !== tokens.current && Date.now() - tokens.replacedAt > options.graceMs) {
      tokens.revoked = true;
      return 'TOKEN_REUSE_DETECTED';
    }
    tokens = { current: newRefreshToken(), previous: tokens.current, replacedAt: Date.now(), revoked: false };
    return null;
  }

  function handle(route, body, res, headers) {
    const send = (status, value, extra = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...extra });
      res.end(JSON.stringify(value));
    };
    const surface = headers['x-agy-client-surface'];
    if (surface?.startsWith('copilot-') && !options.copilotEnabled) {
      return send(403, { error: { message: 'COPILOT_DISABLED: Your admin has turned off GitHub Copilot for company models.' } });
    }
    if (surface?.startsWith('claude-code') && !options.claudeCodeEnabled) {
      return send(403, { error: { message: 'CLAUDE_CODE_DISABLED: Your admin has turned off Claude Code for company models.' } });
    }
    if (surface?.startsWith('codex') && !options.codexEnabled) {
      return send(403, { error: { message: 'CODEX_DISABLED: Your admin has turned off Codex for company models.' } });
    }
    if (route.endsWith('/device/complete-bootstrap')) {
      tokens = { current: newRefreshToken(), previous: null, replacedAt: 0, revoked: false };
      return send(200, issue());
    }
    if (route.endsWith('/token')) {
      const code = refresh(JSON.parse(body || '{}').refreshToken);
      record({ refresh: code || 'ok' });
      return code ? send(401, { error: code, code }) : send(200, issue());
    }
    if (route.endsWith('/revoke')) return send(200, { revoked: true });
    if (route.endsWith('/me/usage')) return send(200, { ok: true });
    if (route.endsWith('/v1beta/models')) {
      const models = options.allowedModels.map((m) => ({
        name: `models/${m.modelId}`,
        displayName: m.displayName,
        supportedGenerationMethods: ['generateContent'],
      }));
      return send(200, { models });
    }
    if (route.endsWith('/v1/models')) {
      const data = options.allowedModels.map((m) => ({
        id: m.modelId,
        object: 'model',
        display_name: m.displayName,
        context_window: 1_000_000,
        max_output_tokens: 65_536,
        supports_images: true,
        supports_tools: true,
        effort_levels: EFFORT_LEVELS,
        default_effort: 'medium',
      }));
      return send(200, { object: 'list', data });
    }
    if (route.endsWith('/v1/chat/completions')) {
      const request = JSON.parse(body);
      record({
        chat: request.model,
        surface,
        effort: request.reasoning_effort,
        tools: (request.tools || []).length,
        toolResults: request.messages.filter((m) => m.role === 'tool').map((m) => ({ id: m.tool_call_id, content: String(m.content).slice(0, 200) })),
      });
      if (options.budgetUsedUp) {
        return send(429, { error: { message: BUDGET_MESSAGE } }, { 'X-AGY-Block-Category': 'budget', 'X-AGY-Error-Code': 'BUDGET_EXCEEDED' });
      }
      const event = (value) => res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', model: request.model, ...value })}\n\n`);
      const delta = answerChat(request);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      event({ choices: [{ index: 0, delta: { reasoning_content: 'Thinking about it. ' } }] });
      event({ choices: [{ index: 0, delta }] });
      event({ choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] });
      event({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 } });
      return res.end('data: [DONE]\n\n');
    }
    const generate = /\/v1beta\/models\/([^:/]+):(generateContent|streamGenerateContent)$/.exec(route);
    if (generate) {
      const [, model, method] = generate;
      record({ generate: model });
      if (!options.allowedModels.some((m) => m.modelId === model)) {
        return send(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Model is not allowed by the mock gateway' } });
      }
      const reply = {
        candidates: [{ content: { role: 'model', parts: [{ text: `pong from gateway ${model}` }] }, finishReason: 'STOP', index: 0 }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 },
        modelVersion: model,
      };
      if (method === 'generateContent') return send(200, reply);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end(`data: ${JSON.stringify(reply)}\n\n`);
    }
    return send(404, { error: 'not found' });
  }

  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const route = new URL(req.url, 'https://127.0.0.1').pathname;
      record({ method: req.method, route });
      handle(route, Buffer.concat(chunks).toString('utf8'), res, req.headers);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    url: `https://127.0.0.1:${server.address().port}`,
    caFile: cert,
    since: (t) => requests.filter((r) => r.t >= t),
    configure: (changes) => Object.assign(options, changes),
    reset: () => {
      options = { ...DEFAULTS };
    },
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
