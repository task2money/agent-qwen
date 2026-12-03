import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

function makeOriginRepo(root) {
  const dir = path.join(root, 'origin-repo');
  fs.mkdirSync(dir, { recursive: true });
  const run = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  run(['init', '-q', '-b', 'main']);
  run(['config', 'user.email', 'test@example.com']);
  run(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  run(['add', '-A']);
  run(['commit', '-qm', 'init']);
  return dir;
}

function startMockSaas(calls) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        calls.push({ path: req.url, body: raw ? JSON.parse(raw) : null });
        const send = (obj) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(obj));
        };
        if (req.url.includes('/exchange-refresh/')) return send({ refresh_token: 'refresh-1' });
        if (req.url.includes('/refresh-access/')) return send({ access_token: 'access-2' });
        if (req.url.includes('/register-reachability/')) return send({ ok: true });
        if (req.url.includes('/heartbeat/')) return send({ ok: true, seq: 1 });
        if (req.url.includes('/task-detail/')) {
          return send({
            company_id: 't1',
            workspace_id: 'w1',
            task_id: 'k1',
            task: { id: 'k1', title: 'Demo task', description: 'Do the thing', auto_run: false, target_branch: '' },
            project_repos: [{ git_repos: [globalThis.__QWEN_TEST_ORIGIN__] }],
            repo_git_identities: [],
            idle_recycle_minutes: 5,
          });
        }
        if (req.url.includes('/repo-clone-credentials/')) return send({ repo_clone_credentials: {} });
        if (req.url.includes('/feature-params-env/')) {
          return send({
            env: {
              TASK_AGENT_MODEL: 'qwen3-coder',
              TASK_AGENT_MODEL_PROVIDER: 'openai',
              TASK_LLM_PROVIDERS_JSON: JSON.stringify([
                { provider: 'openai', api_key: 'sk-test', base_url: 'https://api.example.com/v1', supported_models: ['qwen3-coder'] },
              ]),
              TASK_AGENT_MAX_STEPS: '50',
            },
          });
        }
        if (req.url.includes('/git-clone-progress/')) return send({ ok: true });
        if (req.url.includes('/boot-progress/')) return send({ ok: true });
        if (req.url.includes('/runtime-event/')) return send({ ok: true });
        if (req.url.includes('/layer-graph-push/')) return send({ ok: true });
        if (req.url.includes('/request-machine-release/')) return send({ ok: true });
        return send({ ok: true });
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const out = await fn();
        if (out) return resolve(out);
      } catch {
        /* keep waiting */
      }
      if (Date.now() - started > timeoutMs) return reject(new Error('timeout waiting for condition'));
      setTimeout(tick, interval);
    };
    void tick();
  });
}

test('bootstrap talks to SaaS, clones repos and applies feature params', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-qwen-it-'));
  const state = path.join(root, 'state');
  const layers = path.join(root, 'layers');
  const qwenHome = path.join(root, 'qwen-home');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(layers, { recursive: true });
  const origin = makeOriginRepo(root);
  globalThis.__QWEN_TEST_ORIGIN__ = origin;
  const calls = [];
  const saas = await startMockSaas(calls);
  const saasPort = saas.address().port;
  const port = 19000 + Math.floor(Math.random() * 500);
  const prefix = `http://127.0.0.1:${saasPort}/api/tenant/t1/workspace/w1/task/k1/comment/c1/cloud`;
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      ACCESS_TOKEN: 'tok-1',
      COMMENT_ID: 'c1',
      CONTAINER_NAME: 'box1',
      TaskApiEndPoint: prefix,
      PUBLIC_IP: '127.0.0.1',
      STATE_ROOT: state,
      LAYERS_ROOT: layers,
      QWEN_HOME: qwenHome,
      QWEN_SKIP_LAYER_GRAPH_PUSH: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (d) => (stdout += d.toString()));
  child.stderr.on('data', (d) => (stdout += d.toString()));

  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      child.on('exit', resolve);
      setTimeout(resolve, 2000);
    });
    saas.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const health = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    const body = await res.json();
    return body.clone_done ? body : null;
  }, 30000);
  assert.equal(health.phase, 'done');

  const paths = calls.map((c) => c.path);
  assert.ok(paths.some((p) => p.includes('/exchange-refresh/')), 'exchange-refresh called');
  assert.ok(paths.some((p) => p.includes('/refresh-access/')), 'refresh-access called');
  assert.ok(paths.some((p) => p.includes('/register-reachability/')), 'reachability called');
  assert.ok(paths.some((p) => p.includes('/task-detail/')), 'task-detail called');
  assert.ok(paths.some((p) => p.includes('/form') === false && p.includes('/feature-params-env/')), 'feature-params called');

  const layersRes = await fetch(`http://127.0.0.1:${port}/api/layers?access_token=access-2`);
  const layersBody = await layersRes.json();
  assert.equal(layersBody.layers.length, 1);
  assert.ok(layersBody.bootstrap_layer_id);
  const bootstrap = layersBody.layers[0];
  assert.equal(bootstrap.layer_id, layersBody.bootstrap_layer_id);

  const cloned = path.join(layers, bootstrap.layer_id, 'origin-repo', 'README.md');
  assert.ok(fs.existsSync(cloned), 'repo cloned into bootstrap layer');

  const settings = JSON.parse(fs.readFileSync(path.join(qwenHome, 'settings.json'), 'utf8'));
  assert.equal(settings.model.name, 'qwen3-coder');
  assert.equal(settings.security.auth.selectedType, 'openai');
  assert.equal(settings.modelProviders.openai[0].envKey, 'TASK_PROVIDER_API_KEY_0');

  const heartbeat = await waitFor(() => calls.find((c) => c.path.includes('/heartbeat/')), 8000);
  assert.equal(heartbeat.body.comment_id, 'c1');
  assert.equal(heartbeat.body.container_name, 'box1');

  const gate = await (await fetch(`http://127.0.0.1:${port}/api/requirements/task-gate?access_token=access-2`)).json();
  assert.equal(gate.clone_done, true);

  // job creation is gated by parent/repo layer selection
  const bad = await fetch(`http://127.0.0.1:${port}/api/jobs?access_token=access-2`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: 'x' }),
  });
  assert.equal(bad.status, 400);
  assert.match(stdout, /bootstrap_complete/);
});
