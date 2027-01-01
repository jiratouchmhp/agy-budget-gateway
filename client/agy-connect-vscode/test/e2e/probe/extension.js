'use strict';
// Runs inside each test window. Asks that window's Antigravity server which models it has, logs every
// change, and runs commands the harness drops into the control folder. It never logs keys or tokens.
const vscode = require('vscode');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const LOG = process.env.AGY_E2E_PROBE_LOG;
const CONTROL_DIR = process.env.AGY_E2E_CONTROL_DIR;
const GATEWAY_LABEL = /^GW /; // the mock gateway names all its models "GW ..."

function windowName() {
  const folders = vscode.workspace.workspaceFolders;
  return folders && folders[0] ? path.basename(folders[0].uri.fsPath) : 'none';
}

function log(entry) {
  fs.appendFileSync(LOG, `${JSON.stringify({ t: Date.now(), win: windowName(), pid: process.pid, ...entry })}\n`);
}

function readConfig() {
  try {
    const file = path.join(os.homedir(), '.gemini', 'config', 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!cfg.gateway) return { mode: 'native' };
    const key = (cfg.gateway.customHeaders || cfg.gateway.headers || {})['X-AGY-Local-Secret'];
    return {
      mode: 'gateway',
      url: cfg.gateway.url,
      keyHash: key ? crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 8) : null,
      models: cfg.models && cfg.models.list ? cfg.models.list.length : 0,
    };
  } catch (err) {
    return { mode: err.code === 'ENOENT' ? 'native' : `unreadable (${err.message})` };
  }
}

function callServer({ port, csrfToken }, method, body = {}) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        timeout: 20000,
        path: `/exa.language_server_pb.LanguageServerService/${method}`,
        headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': csrfToken },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode, json: JSON.parse(text), text });
          } catch {
            resolve({ status: res.statusCode, json: {}, text });
          }
        });
      },
    );
    req.on('error', (err) => resolve({ error: err.code || err.message }));
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(JSON.stringify(body));
  });
}

function antigravityServer() {
  const ext = vscode.extensions.getExtension('google.google-antigravity');
  return ext && ext.isActive && ext.exports && ext.exports.port ? ext.exports : null;
}

async function listModels(server) {
  const res = await callServer(server, 'GetCascadeModelConfigData');
  if (res.error || res.status !== 200) return { error: res.error || `HTTP ${res.status}` };
  return { models: res.json.clientModelConfigs || [] };
}

// One real model request, sent by the Antigravity server itself.
async function ask() {
  const server = antigravityServer();
  if (!server) return { error: 'the Antigravity server is not running' };
  const { models, error } = await listModels(server);
  if (error) return { error };
  const model = models.find((m) => GATEWAY_LABEL.test(m.label)) || models.find((m) => m.modelOrAlias && m.modelOrAlias.model);
  if (!model) return { error: 'the Antigravity server lists no models' };
  const res = await callServer(server, 'GetModelResponse', { prompt: 'ping', model: model.modelOrAlias.model });
  return { label: model.label, status: res.status, error: res.error, body: String(res.text || '').slice(0, 300) };
}

// Listing is open to every extension. Using a model of ours is not.
async function copilotModels() {
  const models = await vscode.lm.selectChatModels({ vendor: 'agy-gateway' });
  let refused = null;
  if (models[0]) {
    try {
      const reply = await models[0].sendRequest([vscode.LanguageModelChatMessage.User('hi')]);
      for await (const _ of reply.text) refused = false;
    } catch (err) {
      refused = String(err && err.message);
    }
  }
  return { ids: models.map((m) => m.id), names: models.map((m) => m.name), refused, smallTasks: vscode.workspace.getConfiguration('chat').get('byokUtilityModelDefault') };
}

let last = '';
async function report() {
  const connect = vscode.extensions.getExtension('antigravity-gateway.agy-connect');
  const state = { connect: connect && connect.isActive ? connect.packageJSON.version : null, config: readConfig() };
  const server = antigravityServer();
  if (server) {
    const { models, error } = await listModels(server);
    state.port = server.port;
    if (error) {
      state.server = `error: ${error}`;
    } else {
      // Signed out of Google, Antigravity's own list is empty. Built-in names mean "gateway without a list".
      state.server = models.some((m) => GATEWAY_LABEL.test(m.label)) ? 'gateway' : models.length ? 'built-in names' : 'native';
      state.models = models.slice(0, 4).map((m) => m.label);
    }
  }
  const key = JSON.stringify(state);
  if (key === last) return;
  last = key;
  log({ state });
}

function runCommand() {
  const file = path.join(CONTROL_DIR, `${windowName()}.json`);
  let request;
  try {
    request = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.unlinkSync(file);
  } catch {
    return;
  }
  const { id, command, args = [] } = request;
  const own = { 'e2e.ask': ask, 'e2e.copilotModels': copilotModels }[command];
  const run = own ? own() : Promise.resolve(vscode.commands.executeCommand(command, ...args));
  log({ started: id, command });
  run.then(
    (result) => log({ done: id, command, result: own ? result : undefined }),
    (err) => log({ done: id, command, error: String(err && err.message) }),
  );
}

exports.activate = (context) => {
  if (!LOG || !CONTROL_DIR) return;
  let busy = false;
  const timer = setInterval(async () => {
    runCommand();
    if (busy) return;
    busy = true;
    try {
      await report();
    } catch (err) {
      log({ probeError: String(err && err.message) });
    } finally {
      busy = false;
    }
  }, 250);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
};
