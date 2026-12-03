import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { runQwenJob, runShellJob } from './agent.mjs';
import {
  bootstrapLayerId,
  createLayer,
  deleteLayerTree,
  getLayer,
  listLayerRows,
  gitRemoteSnapshot,
  gitWorktreeDirty,
} from './layers.mjs';
import { runtimeDir } from './paths.mjs';
import { logInfo, logWarn } from './jsonLog.mjs';

const JOBS_FILE = 'jobs.json';
const STEPS_DIR = 'job_steps';

const jobs = new Map();
const childrenByJob = new Map();
const listeners = new Set();
let loaded = false;

function jobsFile() {
  return path.join(runtimeDir(), JOBS_FILE);
}

function stepsDir() {
  const d = path.join(runtimeDir(), STEPS_DIR);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function stepsFile(jobId) {
  return path.join(stepsDir(), `${jobId}.jsonl`);
}

export function onJobEvent(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(event) {
  for (const fn of listeners) {
    try {
      fn(event);
    } catch (e) {
      logWarn('job_event_listener_failed', { detail: String(e?.message || e) });
    }
  }
}

function persistJobs() {
  try {
    const rows = [...jobs.values()].map((job) => {
      const { _child, env, ...rest } = job;
      return rest;
    });
    fs.writeFileSync(jobsFile(), `${JSON.stringify({ jobs: rows }, null, 2)}\n`);
  } catch (e) {
    logWarn('jobs_persist_failed', { detail: String(e?.message || e) });
  }
}

function loadJobs() {
  if (loaded) return;
  loaded = true;
  try {
    if (!fs.existsSync(jobsFile())) return;
    const data = JSON.parse(fs.readFileSync(jobsFile(), 'utf8'));
    for (const job of data.jobs || []) {
      const restored = { ...job };
      if (restored.status === 'running' || restored.status === 'pending') {
        restored.status = 'interrupted';
        restored.error = restored.error || 'container restarted';
      }
      jobs.set(restored.id, restored);
    }
  } catch {
    /* ignore corrupt state */
  }
}

function appendStep(jobId, step) {
  try {
    fs.appendFileSync(stepsFile(jobId), `${JSON.stringify(step)}\n`);
  } catch {
    /* best effort */
  }
}

export function createJob({ command, command_kind = 'qwen', parent_job_id = '', repo_layer_id = '', env = {}, source = 'api' }) {
  loadJobs();
  const text = String(command || '').trim();
  if (!text) {
    const err = new Error('command 必填');
    err.status = 400;
    throw err;
  }
  const kind = ['qwen', 'trae', 'shell'].includes(String(command_kind)) ? String(command_kind) : 'qwen';
  const parentId = String(parent_job_id || '').trim();
  const repoLayerId = String(repo_layer_id || '').trim();
  if (!!parentId === !!repoLayerId) {
    const err = new Error('必须且只能提供 parent_job_id 或 repo_layer_id 之一');
    err.status = 400;
    throw err;
  }

  let layer = null;
  const layerCreated = true;
  if (parentId) {
    const parent = jobs.get(parentId);
    if (!parent) {
      const err = new Error('parent job not found');
      err.status = 404;
      throw err;
    }
    layer = createLayer({ parentId: parent.layer_id, name: text.slice(0, 80), kind: 'job' });
  } else {
    const parentLayer = getLayer(repoLayerId);
    if (!parentLayer) {
      const err = new Error('repo layer not found');
      err.status = 404;
      throw err;
    }
    // Match onlineServiceJS: every instruction stacks a new writable layer on
    // top of the selected layer so it can be deleted/rolled back independently.
    layer = createLayer({ parentId: parentLayer.layer_id, name: text.slice(0, 80), kind: 'job' });
  }

  const job = {
    id: `job_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`,
    command: text,
    command_kind: kind,
    parent_job_id: parentId || null,
    repo_layer_id: repoLayerId || null,
    layer_id: layer.layer_id,
    layer_created: layerCreated,
    status: 'pending',
    source,
    created_at: new Date().toISOString(),
    started_at: null,
    ended_at: null,
    exit_code: null,
    error: '',
    output: '',
    session_id: '',
    model: '',
    duration_ms: 0,
    env: { ...(env || {}) },
  };
  jobs.set(job.id, job);
  if (parentId) {
    const arr = childrenByJob.get(parentId) || [];
    arr.push(job.id);
    childrenByJob.set(parentId, arr);
  }
  persistJobs();
  emit({ type: 'job_created', job: publicJob(job) });
  logInfo('job_created', { job_id: job.id, layer_id: job.layer_id, kind });

  queueMicrotask(() => runJob(job.id));
  return publicJob(job);
}

function updateJob(job, patch) {
  Object.assign(job, patch);
  persistJobs();
  emit({ type: 'job_updated', job: publicJob(job) });
}

async function runJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;
  if (job.status !== 'pending') return;
  const layer = getLayer(job.layer_id);
  if (!layer) {
    updateJob(job, { status: 'failed', error: 'layer missing', ended_at: new Date().toISOString() });
    return;
  }
  job.status = 'running';
  job.started_at = new Date().toISOString();
  persistJobs();
  emit({ type: 'job_updated', job: publicJob(job) });

  const childEnv = {
    ...job.env,
    HOME: process.env.HOME || '/root',
    QWEN_HOME: process.env.QWEN_HOME || '/app/qwen-home',
  };

  if (job.command_kind === 'shell') {
    const runner = runShellJob({ command: job.command, cwd: layer.dir });
    job._child = runner.child;
    const result = await runner.done;
    const step = runner.step();
    step.status = result.exitCode === 0 ? 'completed' : 'error';
    appendStep(job.id, step);
    emit({ type: 'job_step', job_id: job.id, step });
    job.output = `${result.stdout}${result.stderr}`.slice(-200000);
    if (job.status === 'interrupted') {
      delete job._child;
      persistJobs();
      return;
    }
    finish(job, result.exitCode, result.durationMs, result.exitCode === 0 ? '' : `exit ${result.exitCode}`);
    return;
  }

  const runner = runQwenJob({
    prompt: job.command,
    cwd: layer.dir,
    env: childEnv,
    onStep: (step) => {
      appendStep(job.id, step);
      emit({ type: 'job_step', job_id: job.id, step });
    },
    onStderr: (chunk) => {
      emit({ type: 'job_stderr', job_id: job.id, text: String(chunk).slice(-4000) });
    },
  });
  job._child = runner.child;
  const result = await runner.done;
  const parser = result.parser;
  job.session_id = parser.sessionId;
  job.model = parser.model;
  job.output = (parser.result || parser.assistantText()).slice(-200000);
  if (job.status === 'interrupted') {
    delete job._child;
    persistJobs();
    return;
  }
  const failed = parser.isError || result.exitCode !== 0;
  finish(job, result.exitCode, result.durationMs, failed ? parser.errorMessage || `exit ${result.exitCode}` : '');
}

function finish(job, exitCode, durationMs, error) {
  job.ended_at = new Date().toISOString();
  job.exit_code = exitCode;
  job.duration_ms = durationMs;
  job.status = error ? 'failed' : 'succeeded';
  job.error = String(error || '').slice(0, 4000);
  delete job._child;
  persistJobs();
  emit({ type: 'job_updated', job: publicJob(job) });
  logInfo('job_finished', { job_id: job.id, status: job.status, exit_code: exitCode, duration_ms: durationMs });
}

export function publicJob(job) {
  const { _child, env, ...rest } = job;
  return { ...rest };
}

export function listJobs() {
  loadJobs();
  return [...jobs.values()].map(publicJob);
}

export function getJob(jobId) {
  loadJobs();
  const job = jobs.get(String(jobId || ''));
  return job ? publicJob(job) : null;
}

export function getParentJob(jobId) {
  const job = getJob(jobId);
  if (!job || !job.parent_job_id) return null;
  return getJob(job.parent_job_id);
}

export function readSteps(jobId, { after_step = 0, limit = 0 } = {}) {
  const file = stepsFile(jobId);
  const all = [];
  try {
    if (!fs.existsSync(file)) return { steps: [], total_steps: 0 };
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        all.push(JSON.parse(line));
      } catch {
        /* skip corrupt line */
      }
    }
  } catch {
    /* ignore */
  }
  const after = Math.max(0, Number(after_step) || 0);
  let filtered = all.filter((s) => Number(s.step_number) > after);
  const lim = Number(limit) > 0 ? Math.max(1, Math.min(50, Number(limit))) : 0;
  let hasMore = false;
  if (lim && filtered.length > lim) {
    filtered = filtered.slice(0, lim);
    hasMore = true;
  }
  return {
    steps: filtered,
    total_steps: all.length,
    has_more: hasMore,
    after_step: after,
    next_after_step: filtered.length ? filtered[filtered.length - 1].step_number : null,
  };
}

export async function interruptJob(jobId) {
  const job = jobs.get(String(jobId || ''));
  if (!job) {
    const err = new Error('job not found');
    err.status = 404;
    throw err;
  }
  if (job._child && job.status === 'running') {
    try {
      job._child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
    updateJob(job, { status: 'interrupted', error: 'interrupted by user', ended_at: new Date().toISOString() });
  }
  return publicJob(job);
}

export async function deleteJob(jobId) {
  const id = String(jobId || '');
  const job = jobs.get(id);
  if (!job) {
    const err = new Error('job not found');
    err.status = 404;
    throw err;
  }
  await interruptJob(id);
  for (const child of childrenByJob.get(id) || []) {
    await deleteJob(child);
  }
  childrenByJob.delete(id);
  if (job.layer_created && job.layer_id) {
    try {
      deleteLayerTree(job.layer_id);
    } catch {
      /* already gone */
    }
  }
  jobs.delete(id);
  try {
    fs.rmSync(stepsFile(id), { force: true });
  } catch {
    /* ignore */
  }
  persistJobs();
  emit({ type: 'job_deleted', job_id: id });
  return { ok: true, job_id: id };
}

export async function resetJobs() {
  const ids = [...jobs.keys()];
  let layersRemoved = 0;
  for (const id of ids) {
    const job = jobs.get(id);
    if (job?._child) {
      try {
        job._child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    }
  }
  for (const row of listLayerRows()) {
    try {
      await deleteLayerTree(row.layer_id);
      layersRemoved += 1;
    } catch {
      /* ignore */
    }
  }
  jobs.clear();
  childrenByJob.clear();
  try {
    fs.rmSync(stepsDir(), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  persistJobs();
  emit({ type: 'jobs_reset' });
  return { jobs_cleared: ids.length, layers_removed: layersRemoved };
}

export async function buildLayersSnapshot() {
  const rows = listLayerRows();
  const jobByLayer = new Map();
  for (const job of jobs.values()) jobByLayer.set(job.layer_id, job);
  const layers = [];
  for (const row of rows) {
    const job = jobByLayer.get(row.layer_id) || null;
    layers.push({
      layer_id: row.layer_id,
      created_at: row.created_at,
      command: job ? job.command.slice(0, 120) : '',
      parent_layer_id: row.parent_layer_id,
      job_id: job ? job.id : null,
      job_status: job ? job.status : null,
      queue_depth: 0,
      queue_items: [],
      mind_state: job && ['running', 'pending'].includes(job.status) ? 'running' : 'idle_done',
      git_worktree_dirty: await gitWorktreeDirty(row.layer_id),
      git_remote: await gitRemoteSnapshot(row.layer_id),
      meta_kind: row.kind === 'empty' ? 'empty' : null,
    });
  }
  const bs = bootstrapLayerId();
  const idx = layers.findIndex((x) => x.layer_id === bs);
  if (idx > 0) {
    const [entry] = layers.splice(idx, 1);
    layers.unshift(entry);
  }
  return {
    layers,
    jobs: [...jobs.values()].map(publicJob),
    layers_root: process.env.LAYERS_ROOT || '/app/onlineProject/layers',
    bootstrap_layer_id: bs || null,
  };
}
