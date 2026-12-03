import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

import {
  createJob,
  listJobs,
  getJob,
  getParentJob,
  readSteps,
  interruptJob,
  deleteJob,
  resetJobs,
  buildLayersSnapshot,
  onJobEvent,
} from './jobs.mjs';
import {
  createLayer,
  deleteLayerTree,
  emptyLayerId,
  getLayer,
  listLayerRows,
  listLayerFiles,
  listLayerChildren,
  readLayerFile,
  diffParentFiles,
  diffParentFile,
  hasAnyGitLayer,
} from './layers.mjs';
import {
  gitClone,
  gitLogText,
  gitCurrentBranch,
  gitCommit,
  gitPush,
  gitMerge,
  gitAddPath,
  gitUnstagePath,
  gitDiffText,
  gitRepoIdentities,
  listGitWorkdirs,
  repoMatchKeyFromUrl,
  runGit,
} from './gitOps.mjs';
import {
  buildHttpAuthFromRepoCredential,
  gitAskpassScript,
  resolveRepoCloneCredential,
} from './gitCredential.mjs';
import { repositoryDirName } from './repoNaming.mjs';
import { SaasClient } from './saasClient.mjs';
import { bootstrapState } from './bootstrap.mjs';
import { persistServiceConfig, serviceConfigYaml } from './featureParams.mjs';
import { stateRoot } from './paths.mjs';
import { addSseClient, broadcast } from './sse.mjs';
import { logInfo, logWarn } from './jsonLog.mjs';
import YAML from 'yaml';
import os from 'node:os';

const cloneJobs = new Map();
const cloneLogs = new Map();

function cloneLog(layerId) {
  return cloneLogs.get(String(layerId || '')) || '';
}

function appendCloneLog(layerId, text) {
  const prev = cloneLogs.get(layerId) || '';
  cloneLogs.set(layerId, `${prev}${text}`.slice(-2_000_000));
}

function badRequest(res, detail) {
  return res.status(400).json({ detail });
}

function apiError(res, err) {
  const status = Number(err?.status) || 500;
  return res.status(status).json({ detail: String(err?.message || err).slice(0, 2000) });
}

function findRepoForPath(layer, relPath) {
  const workdirs = listGitWorkdirs(layer.dir);
  if (!workdirs.length) return null;
  if (relPath) {
    const firstSeg = String(relPath).split('/')[0];
    const match = workdirs.find((w) => w.rel_prefix === firstSeg);
    if (match) return match;
  }
  return workdirs[0];
}

async function pushWithCredentials(dir, remoteUrl, branch, credRoot) {
  const credential = resolveRepoCloneCredential(credRoot, remoteUrl);
  const httpAuth = buildHttpAuthFromRepoCredential(credential, remoteUrl);
  let askpass = null;
  const env = {};
  if (httpAuth) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-push-'));
    const file = path.join(tmp, 'askpass.sh');
    fs.writeFileSync(file, gitAskpassScript(), { mode: 0o700 });
    Object.assign(env, {
      GIT_ASKPASS: file,
      GIT_ASKPASS_ALWAYS: '1',
      GIT_HTTP_USERNAME: httpAuth.username,
      GIT_HTTP_PASSWORD: httpAuth.password,
    });
    askpass = tmp;
  }
  try {
    return await gitPush(dir, { branch, env });
  } finally {
    if (askpass) {
      try {
        fs.rmSync(askpass, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

export function registerRoutes(app, { upload }) {
  const api = express.Router();

  // ── config ─────────────────────────────────────────────────────────────────
  api.get('/config', (req, res) => {
    const local = path.join(stateRoot(), 'service_config.yaml');
    if (fs.existsSync(local)) {
      return res.json({ path: local, yaml: fs.readFileSync(local, 'utf8'), source: 'local' });
    }
    return res.json({ path: '', yaml: serviceConfigYaml({}), source: 'generated' });
  });

  api.post('/config', upload?.single('file') || ((req, res, next) => next()), (req, res) => {
    try {
      let yamlText = '';
      if (req.file && req.file.buffer) yamlText = req.file.buffer.toString('utf8');
      else if (req.body && typeof req.body.yaml === 'string') yamlText = req.body.yaml;
      else if (typeof req.body === 'string') yamlText = req.body;
      if (!yamlText.trim()) return badRequest(res, 'yaml/file 必填');
      YAML.parse(yamlText);
      const file = path.join(stateRoot(), 'service_config.yaml');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, yamlText);
      return res.json({ ok: true, path: file, source: 'local' });
    } catch (e) {
      return apiError(res, e);
    }
  });

  api.post('/config/raw', (req, res) => {
    const yamlText = String(req.query.yaml || '');
    if (!yamlText.trim()) return badRequest(res, 'yaml 必填');
    try {
      YAML.parse(yamlText);
      const file = path.join(stateRoot(), 'service_config.yaml');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, yamlText);
      return res.json({ ok: true, path: file, source: 'local' });
    } catch (e) {
      return apiError(res, e);
    }
  });

  // ── repos ──────────────────────────────────────────────────────────────────
  api.post('/repos/clone', (req, res) => {
    const url = String(req.body?.url || '').trim();
    if (!url) return badRequest(res, 'url 必填');
    let parentId = String(req.body?.parent_layer_id || '').trim() || emptyLayerId();
    if (!getLayer(parentId)) return res.status(404).json({ detail: 'parent layer not found' });
    let layer;
    try {
      layer = createLayer({ parentId, name: `clone ${repositoryDirName(url)}`, kind: 'clone' });
    } catch (e) {
      return apiError(res, e);
    }
    const branch = String(req.body?.branch || '').trim() || undefined;
    const depth = Number(req.body?.depth) || undefined;
    cloneJobs.set(layer.layer_id, { status: 'queued', error: '', started_at: new Date().toISOString() });
    appendCloneLog(layer.layer_id, `[qwen-agent] 开始克隆 ${url}\n`);
    void (async () => {
      try {
        cloneJobs.set(layer.layer_id, { ...cloneJobs.get(layer.layer_id), status: 'running' });
        const target = path.join(layer.dir, repositoryDirName(url));
        let credRoot = {};
        try {
          const resp = await new SaasClient(process.env).repoCloneCredentials();
          credRoot = resp?.repo_clone_credentials || {};
        } catch {
          /* local mode */
        }
        await gitClone({
          url,
          dir: target,
          branch,
          depth,
          credRoot,
          onProgress: (pct) => appendCloneLog(layer.layer_id, `\r${pct}%`),
        });
        appendCloneLog(layer.layer_id, `\n[qwen-agent] 克隆完成 ${url}\n`);
        cloneJobs.set(layer.layer_id, { status: 'done', error: '', finished_at: new Date().toISOString() });
        broadcast({ type: 'layer_graph_changed' });
      } catch (e) {
        appendCloneLog(layer.layer_id, `\n[qwen-agent] 克隆失败: ${String(e?.message || e).slice(0, 1200)}\n`);
        cloneJobs.set(layer.layer_id, {
          status: 'failed',
          error: String(e?.message || e).slice(0, 1200),
          finished_at: new Date().toISOString(),
        });
      }
    })();
    return res.status(202).json({
      accepted: true,
      status: 'queued',
      layer_id: layer.layer_id,
      layer_path: layer.dir,
      queue_position: 0,
    });
  });

  api.get('/repos/clone-status/:layer_id', (req, res) => {
    const id = String(req.params.layer_id || '');
    const state = cloneJobs.get(id) || { status: getLayer(id) ? 'unknown' : 'not_found' };
    return res.json({ layer_id: id, ...state });
  });

  api.get('/repos/clone-log/:layer_id', (req, res) => {
    const id = String(req.params.layer_id || '');
    return res.json({ layer_id: id, text: cloneLog(id) });
  });

  api.get('/repos/bootstrap-clone-log', (req, res) => {
    return res.json({
      text: bootstrapState.clone_log,
      segments: bootstrapState.repos.map((url) => ({ repo_url: url, text: '' })),
    });
  });

  api.post('/repos/reclone', (req, res) => {
    const repoUrl = String(req.body?.repo_url || '').trim();
    if (!repoUrl) return badRequest(res, 'repo_url 必填');
    const layerId = String(req.body?.layer_id || '').trim() || bootstrapState.bootstrap_layer_id;
    const layer = getLayer(layerId);
    if (!layer) return res.status(404).json({ detail: 'layer not found' });
    const alias = String(req.body?.clone_alias || '').trim() || repositoryDirName(repoUrl);
    void (async () => {
      try {
        const resp = await new SaasClient(process.env).repoCloneCredentials();
        await gitClone({
          url: repoUrl,
          dir: path.join(layer.dir, alias),
          credRoot: resp?.repo_clone_credentials || {},
        });
        appendCloneLog(layer.layer_id, `[qwen-agent] reclone 完成 ${repoUrl}\n`);
      } catch (e) {
        appendCloneLog(layer.layer_id, `[qwen-agent] reclone 失败 ${repoUrl}: ${String(e?.message || e)}\n`);
      }
    })();
    return res.status(202).json({ accepted: true, layer_id: layer.layer_id, clone_alias: alias });
  });

  // ── layers ─────────────────────────────────────────────────────────────────
  api.get('/layers/empty-root', (req, res) => res.json({ layer_id: emptyLayerId() }));

  api.get('/layers', async (req, res) => {
    try {
      const snap = await buildLayersSnapshot();
      return res.json({ layers: snap.layers, layers_root: snap.layers_root, bootstrap_layer_id: snap.bootstrap_layer_id });
    } catch (e) {
      return apiError(res, e);
    }
  });

  api.post('/layers', (req, res) => {
    const parentLayerId = String(req.body?.parent_layer_id || '').trim();
    if (!parentLayerId) return badRequest(res, 'parent_layer_id 必填');
    try {
      const layer = createLayer({
        parentId: parentLayerId,
        name: String(req.body?.name || ''),
        kind: String(req.body?.layer_kind || 'job'),
      });
      broadcast({ type: 'layer_graph_changed' });
      return res.json({ layer_id: layer.layer_id, layer_path: layer.dir, parent_layer_id: layer.parent_layer_id });
    } catch (e) {
      return apiError(res, e);
    }
  });

  api.delete('/layers/:layer_id', (req, res) => {
    try {
      const removed = deleteLayerTree(req.params.layer_id);
      broadcast({ type: 'layer_graph_changed' });
      return res.json({ ok: true, removed });
    } catch (e) {
      return apiError(res, e);
    }
  });

  api.get('/layers/:layer_id/files', (req, res) => {
    try {
      const out = listLayerFiles(req.params.layer_id, req.query.max_files);
      return res.json(out);
    } catch (e) {
      return apiError(res, e);
    }
  });

  api.get('/layers/:layer_id/files/*', (req, res) => {
    try {
      const rel = Array.isArray(req.params[0]) ? req.params[0].join('/') : req.params[0];
      const out = readLayerFile(req.params.layer_id, rel, { maxBytes: req.query.max_bytes });
      return res.json(out);
    } catch (e) {
      return apiError(res, e);
    }
  });

  api.get('/layers/:layer_id/children', (req, res) => {
    try {
      return res.json(
        listLayerChildren(req.params.layer_id, {
          dir: req.query.dir || '',
          offset: req.query.offset,
          limit: req.query.limit,
        }),
      );
    } catch (e) {
      return apiError(res, e);
    }
  });

  api.get('/layers/:layer_id/diff/parent/files', (req, res) => {
    try {
      return res.json(diffParentFiles(req.params.layer_id, { offset: req.query.offset, limit: req.query.limit }));
    } catch (e) {
      return apiError(res, e);
    }
  });

  api.get('/layers/:layer_id/diff/parent/file', (req, res) => {
    const p = String(req.query.path || '').trim();
    if (!p) return badRequest(res, 'path 必填');
    try {
      return res.json(diffParentFile(req.params.layer_id, p));
    } catch (e) {
      return apiError(res, e);
    }
  });

  api.get('/layers/:layer_id/git/log', async (req, res) => {
    const layer = getLayer(req.params.layer_id);
    if (!layer) return res.status(404).json({ detail: 'layer not found' });
    const relPath = String(req.query.path || '');
    const repo = findRepoForPath(layer, relPath);
    if (!repo) return res.json({ text: '', commits: [], is_repo_root: false });
    const limit = Number(req.query.limit) || 20;
    const text = await gitLogText(repo.dir, { filePath: relPath && repo.rel_prefix ? relPath.slice(repo.rel_prefix.length + 1) : relPath, limit });
    return res.json({
      text,
      commits: [],
      is_repo_root: !relPath,
      current_branch: await gitCurrentBranch(repo.dir),
    });
  });

  api.post('/layers/:layer_id/git/commit', async (req, res) => {
    const layer = getLayer(req.params.layer_id);
    if (!layer) return res.status(404).json({ detail: 'layer not found' });
    const repos = listGitWorkdirs(layer.dir);
    if (!repos.length) return badRequest(res, '层内没有 git 仓库');
    const results = [];
    for (const repo of repos) {
      try {
        const r = await gitCommit(repo.dir, req.body?.message);
        results.push({ rel_prefix: repo.rel_prefix, ok: r.code === 0, stdout: r.stdout.slice(-4000), stderr: r.stderr.slice(-4000) });
      } catch (e) {
        results.push({ rel_prefix: repo.rel_prefix, ok: false, detail: String(e?.message || e) });
      }
    }
    broadcast({ type: 'layer_graph_changed' });
    return res.json({ ok: results.every((r) => r.ok), results });
  });

  api.post('/layers/:layer_id/git/push', async (req, res) => {
    const layer = getLayer(req.params.layer_id);
    if (!layer) return res.status(404).json({ detail: 'layer not found' });
    const repos = listGitWorkdirs(layer.dir);
    if (!repos.length) return badRequest(res, '层内没有 git 仓库');
    let credRoot = {};
    try {
      const resp = await new SaasClient(process.env).repoCloneCredentials();
      credRoot = resp?.repo_clone_credentials || {};
    } catch {
      /* local mode: rely on ambient git auth */
    }
    const targetBranch = String(req.body?.target_branch || '').trim();
    const results = [];
    for (const repo of repos) {
      const remoteRes = await runGit(['config', '--get', 'remote.origin.url'], { cwd: repo.dir });
      const remote = remoteRes.code === 0 ? remoteRes.stdout.trim() : '';
      const branch = targetBranch ? `HEAD:${targetBranch}` : (await gitCurrentBranch(repo.dir)) || 'HEAD';
      const r = await pushWithCredentials(repo.dir, remote, branch, credRoot);
      results.push({ rel_prefix: repo.rel_prefix, ok: r.code === 0, branch, stderr: r.stderr.slice(-4000) });
    }
    return res.json({ ok: results.every((r) => r.ok), results });
  });

  api.post('/layers/:layer_id/git/merge', async (req, res) => {
    const layer = getLayer(req.params.layer_id);
    if (!layer) return res.status(404).json({ detail: 'layer not found' });
    const targetBranch = String(req.body?.target_branch || '').trim();
    if (!targetBranch) return badRequest(res, 'target_branch 必填');
    const repos = listGitWorkdirs(layer.dir);
    if (repos.length !== 1) return badRequest(res, 'merge 仅支持单仓层');
    try {
      const out = await gitMerge(repos[0].dir, {
        targetBranch,
        sourceRef: String(req.body?.source_ref || 'HEAD'),
      });
      return res.json({ ok: true, stdout: out });
    } catch (e) {
      return res.status(e?.conflict ? 409 : 500).json({ detail: String(e?.message || e).slice(0, 4000) });
    }
  });

  api.post('/layers/:layer_id/git/add', async (req, res) => {
    const layer = getLayer(req.params.layer_id);
    if (!layer) return res.status(404).json({ detail: 'layer not found' });
    const rel = String(req.body?.path || '');
    if (!rel) return badRequest(res, 'path 必填');
    const repo = findRepoForPath(layer, rel);
    if (!repo) return badRequest(res, '层内没有 git 仓库');
    const r = await gitAddPath(repo.dir, repo.rel_prefix ? rel.slice(repo.rel_prefix.length + 1) : rel);
    return res.json({ ok: r.code === 0, stdout: r.stdout, stderr: r.stderr });
  });

  api.post('/layers/:layer_id/git/unstage', async (req, res) => {
    const layer = getLayer(req.params.layer_id);
    if (!layer) return res.status(404).json({ detail: 'layer not found' });
    const rel = String(req.body?.path || '');
    if (!rel) return badRequest(res, 'path 必填');
    const repo = findRepoForPath(layer, rel);
    if (!repo) return badRequest(res, '层内没有 git 仓库');
    const r = await gitUnstagePath(repo.dir, repo.rel_prefix ? rel.slice(repo.rel_prefix.length + 1) : rel);
    return res.json({ ok: r.code === 0, stdout: r.stdout, stderr: r.stderr });
  });

  api.post('/layers/:layer_id/git/diff-log', async (req, res) => {
    const layer = getLayer(req.params.layer_id);
    if (!layer) return res.status(404).json({ detail: 'layer not found' });
    const files = Array.isArray(req.body?.files)
      ? req.body.files.map(String)
      : String(req.body?.path || '').trim()
        ? [String(req.body.path)]
        : [];
    if (!files.length) return badRequest(res, 'files 必填');
    const repo = findRepoForPath(layer, files[0]);
    if (!repo) return badRequest(res, '层内没有 git 仓库');
    const out = [];
    for (const f of files) {
      const rel = repo.rel_prefix && f.startsWith(`${repo.rel_prefix}/`) ? f.slice(repo.rel_prefix.length + 1) : f;
      const diff = await gitDiffText(repo.dir, rel, {
        staged: Boolean(req.body?.staged),
        contextLines: req.body?.context_lines,
      });
      out.push({ path: f, diff });
    }
    return res.json({
      files: out,
      log: out.map((f) => f.diff).join('\n'),
      summary: `changed_files=${out.length}`,
      changed_files_count: out.length,
    });
  });

  api.get('/layers/:layer_id/git/repo-identities', async (req, res) => {
    const layer = getLayer(req.params.layer_id);
    if (!layer) return res.status(404).json({ detail: 'layer not found' });
    const repos = await gitRepoIdentities(layer.dir);
    return res.json({ layer_id: layer.layer_id, repos });
  });

  api.post('/layers/:layer_id/git/repo-identities/sync', async (req, res) => {
    const layer = getLayer(req.params.layer_id);
    if (!layer) return res.status(404).json({ detail: 'layer not found' });
    const repos = Array.isArray(req.body?.repos) ? req.body.repos : [];
    if (!repos.length) return badRequest(res, 'repos 必填');
    const workdirs = listGitWorkdirs(layer.dir);
    const results = [];
    for (const entry of workdirs) {
      const remoteRes = await runGit(['config', '--get', 'remote.origin.url'], { cwd: entry.dir });
      const key = remoteRes.code === 0 ? repoMatchKeyFromUrl(remoteRes.stdout.trim()) : '';
      const match = repos.find((r) => String(r.repo_match_key || '') === key);
      if (!match) continue;
      let ok = true;
      if (match.user_name) {
        const r = await runGit(['config', '--local', 'user.name', String(match.user_name)], { cwd: entry.dir });
        ok = ok && r.code === 0;
      }
      if (match.user_email) {
        const r = await runGit(['config', '--local', 'user.email', String(match.user_email)], { cwd: entry.dir });
        ok = ok && r.code === 0;
      }
      results.push({ repo_match_key: key, rel_prefix: entry.rel_prefix, ok });
    }
    const applied = results.filter((r) => r.ok).length;
    return res.status(applied === results.length ? 200 : 207).json({
      ok: applied === results.length,
      layer_id: layer.layer_id,
      applied_count: applied,
      results,
    });
  });

  // ── jobs ───────────────────────────────────────────────────────────────────
  api.get('/jobs', (req, res) => res.json({ jobs: listJobs() }));

  api.post('/jobs', (req, res) => {
    try {
      const job = createJob({
        command: req.body?.command,
        command_kind: req.body?.command_kind,
        parent_job_id: req.body?.parent_job_id,
        repo_layer_id: req.body?.repo_layer_id,
        env: req.body?.env,
      });
      broadcast({ type: 'layer_graph_changed' });
      return res.json(job);
    } catch (e) {
      return apiError(res, e);
    }
  });

  api.get('/jobs/:job_id', (req, res) => {
    const job = getJob(req.params.job_id);
    if (!job) return res.status(404).json({ detail: 'job not found' });
    return res.json(job);
  });

  api.get('/jobs/:job_id/parent', (req, res) => {
    return res.json({ parent: getParentJob(req.params.job_id) });
  });

  api.get('/jobs/:job_id/steps', (req, res) => {
    const job = getJob(req.params.job_id);
    if (!job) return res.status(404).json({ detail: 'job not found' });
    const out = readSteps(req.params.job_id, {
      after_step: req.query.after_step,
      limit: req.query.limit,
    });
    return res.json({ ...out, note: null, trajectory_file: null, task: job });
  });

  api.post('/jobs/:job_id/interrupt', async (req, res) => {
    try {
      const job = await interruptJob(req.params.job_id);
      return res.json(job);
    } catch (e) {
      return apiError(res, e);
    }
  });

  api.delete('/jobs/:job_id', async (req, res) => {
    try {
      const out = await deleteJob(req.params.job_id);
      broadcast({ type: 'layer_graph_changed' });
      return res.json(out);
    } catch (e) {
      return apiError(res, e);
    }
  });

  api.post('/jobs/reset', async (req, res) => {
    try {
      const out = await resetJobs();
      broadcast({ type: 'layer_graph_changed' });
      return res.json(out);
    } catch (e) {
      return apiError(res, e);
    }
  });

  api.post('/jobs/:job_id/redo', (req, res) =>
    res.status(501).json({ detail: 'redo 未实现：请基于父任务重新创建任务' }),
  );
  api.post('/jobs/:job_id/continue', (req, res) =>
    res.status(501).json({ detail: 'continue 未实现：请创建新任务并传入 prior 上下文' }),
  );

  // ── lifecycle / misc ───────────────────────────────────────────────────────
  api.post('/task-lifecycle/shutdown', async (req, res) => {
    res.status(202).json({ accepted: true });
    void (async () => {
      try {
        const client = new SaasClient(process.env);
        await resetJobs().catch(() => {});
        const snap = await buildLayersSnapshot().catch(() => null);
        if (snap) await client.layerGraphPush(snap).catch(() => {});
        await client.requestMachineRelease({ terminal_kind: 'cancelled', reason: 'task_lifecycle_shutdown' });
      } finally {
        setTimeout(() => process.exit(0), 300);
      }
    })();
  });

  api.post('/task-lifecycle/closing-soon', (req, res) => {
    const minutes = Number(req.body?.minutes_remaining) || 0;
    logInfo('closing_soon', { minutes });
    return res.status(202).json({ accepted: true, minutes_remaining: minutes });
  });

  api.get('/requirements/task-gate', (req, res) => res.json({ clone_done: hasAnyGitLayer() }));

  api.post('/project/view', (req, res) => {
    const layerId = String(req.body?.layer_id || '');
    return res.json({ status: 'ok', active_tip_layer_id: layerId });
  });

  api.get('/project/active', (req, res) =>
    res.json({ active_tip_layer_id: bootstrapState.bootstrap_layer_id, note: 'qwen-agent' }),
  );

  api.get('/auto-run-steps', (req, res) => {
    try {
      const file = process.env.AUTO_RUN_STEPS_FILE || '/app/autoRunStep.md';
      return res.json({ text: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '' });
    } catch {
      return res.json({ text: '' });
    }
  });

  api.get('/ui/agent-render-hints', (req, res) =>
    res.json({
      fields: {
        assistant_text: { mode: 'text' },
        tool_call: { mode: 'text', input: 'json', output: 'text' },
        shell: { mode: 'text' },
      },
      rich_text_editor: { html_allowlist: { tags: ['p', 'pre', 'code', 'strong', 'em', 'ul', 'ol', 'li', 'a', 'br'] } },
    }),
  );

  api.get('/dev/service-repo-git-push', (req, res) => res.json({ count: 0, placeholder: true }));

  api.get('/events/stream', (req, res) => {
    addSseClient(res);
  });

  // ── health / skill ─────────────────────────────────────────────────────────
  app.get('/healthz', (req, res) => {
    const phase = bootstrapState.phase;
    const ok = phase !== 'failed';
    res.status(ok ? 200 : 200).json({
      status: ok ? 'ok' : 'degraded',
      token_bootstrap: phase === 'failed' ? 'failed' : 'ok',
      phase,
      clone_done: bootstrapState.clone_done,
      bootstrap_layer_id: bootstrapState.bootstrap_layer_id,
      error: bootstrapState.error || '',
    });
  });

  app.get('/skill.md', (req, res) => {
    res.type('text/markdown; charset=utf-8').send(req.app.locals.skillMarkdown || '');
  });

  app.get('/', (req, res) => res.redirect('/healthz'));

  // console UI
  app.get('/ui/:token', (req, res) => {
    if (req.params.token !== String(process.env.ACCESS_TOKEN || 'dev-local-token')) {
      return res.status(401).send('unauthorized');
    }
    res.type('text/html; charset=utf-8').send(consoleHtml(req.params.token));
  });

  app.use('/api', api);

  // Broadcast job/step events to SSE clients.
  onJobEvent((event) => broadcast(event));
}

function consoleHtml(token) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Qwen Agent</title>
<style>body{font-family:ui-sans-serif,system-ui;margin:2rem;background:#0b1020;color:#d8e0ff}
pre{background:#141a30;padding:1rem;border-radius:8px;overflow:auto;max-height:60vh}
h1{font-size:1.2rem}code{color:#8fe3c0}</style></head><body>
<h1>Qwen Agent 控制台</h1><p>scoped token console</p>
<pre id="layers">loading layers…</pre>
<pre id="jobs">loading jobs…</pre>
<script>
const base = location.pathname.replace(/^\\/ui\\/.*$/, '');
const token = ${JSON.stringify(token)};
async function refresh(){
  try {
    const l = await (await fetch(base + '/api/layers?access_token=' + encodeURIComponent(token))).json();
    document.getElementById('layers').textContent = JSON.stringify(l, null, 2);
    const j = await (await fetch(base + '/api/jobs?access_token=' + encodeURIComponent(token))).json();
    document.getElementById('jobs').textContent = JSON.stringify(j, null, 2);
  } catch(e) { document.getElementById('jobs').textContent = String(e); }
}
refresh();
const es = new EventSource(base + '/api/events/stream?access_token=' + encodeURIComponent(token));
es.onmessage = () => refresh();
const refreshTimer = setInterval(refresh, 15000);
window.addEventListener('pagehide', () => clearInterval(refreshTimer));
</script></body></html>`;
}
