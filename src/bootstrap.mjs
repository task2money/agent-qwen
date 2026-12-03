import fs from 'node:fs';
import path from 'node:path';

import { SaasClient, readTokenStore, writeTokenStore } from './saasClient.mjs';
import {
  accessToken,
  bootstrapTimeoutSec,
  loadScope,
  taskApiEndpointRaw,
  envBool,
} from './config.mjs';
import { computeReachability } from './reachability.mjs';
import { applyFeatureParamsEnv, persistQwenSettings, persistServiceConfig } from './featureParams.mjs';
import { gitClone, runGit, listGitWorkdirs } from './gitOps.mjs';
import { createLayer, emptyLayerId, initLayerStore, setBootstrapLayerId, getLayer } from './layers.mjs';
import { logError, logInfo, logWarn } from './jsonLog.mjs';
import { stateRoot } from './paths.mjs';
import { repositoryDirName } from './repoNaming.mjs';
import { safeRelPath } from './pathSafety.mjs';

export const bootstrapState = {
  phase: 'init',
  ready: false,
  clone_done: false,
  bootstrap_layer_id: '',
  error: '',
  task_title: '',
  task_description: '',
  auto_run: false,
  repos: [],
  clone_log: '',
  started_at: null,
  finished_at: null,
};

export function appendBootstrapLog(text) {
  const line = String(text || '');
  bootstrapState.clone_log += line;
  if (bootstrapState.clone_log.length > 2_000_000) {
    bootstrapState.clone_log = bootstrapState.clone_log.slice(-1_000_000);
  }
  process.stdout.write(line);
}

function api() {
  return new SaasClient(process.env);
}

export async function exchangeTokens(client) {
  const initial = accessToken();
  if (!initial) throw new Error('ACCESS_TOKEN empty');
  const persisted = readTokenStore();
  try {
    const refresh = await client.exchangeRefresh(initial);
    logInfo('token_exchange_ok', { via: 'exchange-refresh' });
    const newAccess = await client.refreshAccess(refresh);
    writeTokenStore({ task_id: client.scope().taskId, access_token: newAccess });
    logInfo('token_refresh_ok', {});
    return { accessToken: newAccess };
  } catch (e) {
    const status = Number(e?.status || 0);
    const refreshToken = String(persisted.refresh_token || '').trim() || String(process.env.CONTAINER_REFRESH_TOKEN || '').trim();
    if ((status === 401 || status === 403) && refreshToken) {
      logWarn('token_exchange_fallback_refresh', { status });
      const newAccess = await client.refreshAccess(refreshToken);
      return { accessToken: newAccess };
    }
    throw e;
  }
}

function credMap(credResp) {
  return credResp && typeof credResp.repo_clone_credentials === 'object' ? credResp.repo_clone_credentials : {};
}

function collectRepoJobs(detail) {
  const out = [];
  const seen = new Set();
  const add = (url, alias, parent) => {
    const u = String(url || '').trim();
    if (!u || seen.has(u)) return;
    seen.add(u);
    out.push({ url: u, alias: String(alias || '').trim(), parent: String(parent || '').trim() });
  };
  for (const repo of Array.isArray(detail?.project_repos) ? detail.project_repos : []) {
    const allowNested = repo.auto_clone_nested_repos !== false;
    if (Array.isArray(repo.git_repo_entries) && repo.git_repo_entries.length) {
      for (const e of repo.git_repo_entries) {
        if (!e || typeof e !== 'object') continue;
        if (!allowNested && e.parent_repo_url) continue;
        add(e.url || e.repo_url || e.git_repo, e.clone_alias, e.parent_repo_url);
      }
    } else if (Array.isArray(repo.git_repos)) {
      for (const url of repo.git_repos) add(url, '', '');
    }
  }
  for (const key of ['git_repo_entries', 'git_repos']) {
    const value = detail?.[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') add(item, '', '');
        else if (item && typeof item === 'object') add(item.url || item.repo_url || item.git_repo, item.clone_alias, item.parent_repo_url);
      }
    }
  }
  return out;
}

async function applyIdentityToRepos(layerDir, identities) {
  if (!Array.isArray(identities) || !identities.length) return;
  for (const repo of listGitWorkdirs(layerDir)) {
    const remoteRes = await runGit(['config', '--get', 'remote.origin.url'], { cwd: repo.dir });
    const remote = remoteRes.code === 0 ? remoteRes.stdout.trim().toLowerCase() : '';
    if (!remote) continue;
    const match = identities.find((i) => {
      const a = String(i.repo_url || '').toLowerCase();
      if (!a) return false;
      return remote === a || remote.endsWith(a.split('/').slice(-2).join('/'));
    });
    if (!match) continue;
    if (match.user_name) await runGit(['config', '--local', 'user.name', match.user_name], { cwd: repo.dir });
    if (match.user_email) await runGit(['config', '--local', 'user.email', match.user_email], { cwd: repo.dir });
  }
}

async function cloneRepos(client, detail, layerDir) {
  const jobs = collectRepoJobs(detail);
  bootstrapState.repos = jobs.map((j) => j.url);
  if (!jobs.length) return [];
  appendBootstrapLog(`[qwen-agent] 关联仓库 ${jobs.length} 个，开始克隆…\n`);
  let credRoot = {};
  try {
    const credResp = await client.repoCloneCredentials();
    credRoot = credMap(credResp);
  } catch (e) {
    appendBootstrapLog(`[qwen-agent] 拉取克隆凭证失败：${String(e?.message || e).slice(0, 400)}\n`);
  }

  const results = [];
  const total = jobs.length;
  const staging = path.join(stateRoot(), 'runtime', 'bootstrap-staging');
  fs.mkdirSync(staging, { recursive: true });

  for (let i = 0; i < jobs.length; i += 1) {
    const job = jobs[i];
    const targetRel = job.alias ? safeRelPath(job.alias) : repositoryDirName(job.url);
    const isNested = Boolean(job.parent);
    const cloneDir = isNested
      ? path.join(staging, `${i}-${repositoryDirName(job.url)}`)
      : path.join(layerDir, targetRel);
    fs.mkdirSync(path.dirname(cloneDir), { recursive: true });
    appendBootstrapLog(`[qwen-agent] (${i + 1}/${total}) 克隆 ${job.url} → ${isNested ? `staging/${path.basename(cloneDir)}` : targetRel}\n`);
    try {
      await gitClone({
        url: job.url,
        dir: cloneDir,
        credRoot,
        onProgress: (pct) => {
          void client
            .cloneProgress(pct, `【项目克隆】(${i + 1}/${total}) ${repositoryDirName(job.url)} … ${pct}%`, job.url, {
              phase: 'bootstrap',
              index: i + 1,
              total,
            })
            .catch(() => {});
        },
      });
      results.push({ url: job.url, ok: true, dir: cloneDir });
      appendBootstrapLog(`[qwen-agent] (${i + 1}/${total}) 完成 ${repositoryDirName(job.url)}\n`);
      void client
        .cloneProgress(100, `项目克隆 (${i + 1}/${total}) 完成 ${repositoryDirName(job.url)}`, job.url, {
          phase: 'bootstrap',
          index: i + 1,
          total,
        })
        .catch(() => {});
    } catch (e) {
      results.push({ url: job.url, ok: false, error: String(e?.message || e) });
      appendBootstrapLog(`[qwen-agent] (${i + 1}/${total}) 失败 ${repositoryDirName(job.url)}: ${String(e?.message || e).slice(0, 500)}\n`);
    }
  }

  // Move nested clones under their parent repo working tree.
  const byUrl = new Map(jobs.map((j) => [j.url, j]));
  for (let i = 0; i < jobs.length; i += 1) {
    const job = jobs[i];
    if (!job.parent) continue;
    const parent = byUrl.get(job.parent);
    if (!parent) continue;
    const parentDir = path.join(layerDir, parent.alias ? safeRelPath(parent.alias) : repositoryDirName(parent.url));
    const src = path.join(staging, `${i}-${repositoryDirName(job.url)}`);
    if (!fs.existsSync(src) || !fs.existsSync(parentDir)) continue;
    const destRel = job.alias ? safeRelPath(job.alias) : repositoryDirName(job.url);
    const dest = path.join(parentDir, destRel);
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.rmSync(dest, { recursive: true, force: true });
      fs.renameSync(src, dest);
      appendBootstrapLog(`[qwen-agent] 子仓 ${job.url} 已移入 ${path.relative(layerDir, dest)}\n`);
    } catch (e) {
      appendBootstrapLog(`[qwen-agent] 子仓移入失败 ${job.url}: ${String(e?.message || e)}\n`);
    }
  }
  return results;
}

function writeBootstrapMarker(layerId) {
  try {
    const file = path.join(stateRoot(), 'runtime', 'bootstrap.json');
    fs.writeFileSync(
      file,
      `${JSON.stringify({ layer_id: layerId, at: new Date().toISOString(), ok: bootstrapState.clone_done }, null, 2)}\n`,
    );
  } catch {
    /* ignore */
  }
}

export async function registerReachability(client) {
  const r = computeReachability(process.env);
  if (!r) {
    logWarn('reachability_skipped', { reason: 'no public ip / non-loopback BUSINESS_API_ENDPOINT' });
    return false;
  }
  try {
    await client.registerReachability(r);
    logInfo('reachability_registered', { server_url: r.serverUrl });
    return true;
  } catch (e) {
    logWarn('reachability_register_failed', { detail: String(e?.message || e).slice(0, 400) });
    return false;
  }
}

export async function runBootstrap(client = api()) {
  if (bootstrapState.started_at) return bootstrapState;
  bootstrapState.started_at = new Date().toISOString();
  bootstrapState.phase = 'preflight';
  const raw = taskApiEndpointRaw();
  if (!raw) {
    bootstrapState.phase = 'local';
    bootstrapState.ready = true;
    logInfo('bootstrap_skipped_local_mode', {});
    return bootstrapState;
  }

  try {
    initLayerStore();
    bootstrapState.phase = 'token';
    await exchangeTokens(client);
    client.startHeartbeatLoop();
    bootstrapState.phase = 'reachability';
    await registerReachability(client);
    void client.bootProgress(5, '容器已启动，正在拉取任务详情…');

    bootstrapState.phase = 'task_detail';
    let detail = null;
    try {
      detail = await client.taskDetail();
    } catch (e) {
      bootstrapState.error = String(e?.message || e).slice(0, 1000);
      logWarn('task_detail_failed', { detail: bootstrapState.error });
      await client.runtimeEvent('BOOTSTRAP_FAILED', {
        level: 'error',
        phase: 'task_detail',
        message: bootstrapState.error,
      });
      throw e;
    }
    bootstrapState.task_title = String(detail?.task?.title || '');
    bootstrapState.task_description = String(detail?.task?.description || '');
    bootstrapState.auto_run = Boolean(detail?.task?.auto_run);

    bootstrapState.phase = 'feature_params';
    let envMap = {};
    try {
      const fp = await client.featureParamsEnv();
      envMap = (fp && fp.env) || {};
      const applied = applyFeatureParamsEnv(envMap);
      persistQwenSettings(envMap);
      persistServiceConfig(envMap);
      logInfo('feature_params_applied', { keys: applied.length });
    } catch (e) {
      logWarn('feature_params_failed', { detail: String(e?.message || e).slice(0, 400) });
    }

    bootstrapState.phase = 'clone';
    void client.bootProgress(15, '正在克隆任务关联仓库…');
    const emptyId = emptyLayerId();
    const layer = createLayer({ parentId: emptyId, name: 'bootstrap', kind: 'bootstrap' });
    bootstrapState.bootstrap_layer_id = layer.layer_id;
    setBootstrapLayerId(layer.layer_id);
    const results = await cloneRepos(client, detail, layer.dir);
    bootstrapState.clone_done = results.some((r) => r.ok);
    bootstrapState.ready = true;
    writeBootstrapMarker(layer.layer_id);
    appendBootstrapLog(
      `[qwen-agent] 引导克隆完成：成功 ${results.filter((r) => r.ok).length}/${results.length}` +
        (results.some((r) => !r.ok) ? '（失败仓库可稍后重试）' : '') +
        '\n',
    );

    try {
      await applyIdentityToRepos(layer.dir, detail?.repo_git_identities);
    } catch (e) {
      logWarn('git_identity_apply_failed', { detail: String(e?.message || e).slice(0, 300) });
    }

    bootstrapState.phase = 'done';
    bootstrapState.finished_at = new Date().toISOString();
    void client.bootProgress(90, '引导完成，容器就绪');
    await client.runtimeEvent('BOOTSTRAP_COMPLETE', {
      message: `bootstrap layer ${layer.layer_id} ready`,
      detail: { repos: results.length, ok: results.filter((r) => r.ok).length },
    });
    logInfo('bootstrap_complete', { layer_id: layer.layer_id, repos: results.length });

    if (bootstrapState.auto_run) {
      const { kickOffAutoRun } = await import('./autoRun.mjs');
      void kickOffAutoRun(detail).catch((e) =>
        logWarn('auto_run_failed', { detail: String(e?.message || e).slice(0, 400) }),
      );
    }
    return bootstrapState;
  } catch (e) {
    bootstrapState.phase = 'failed';
    bootstrapState.error = bootstrapState.error || String(e?.message || e).slice(0, 1000);
    bootstrapState.ready = true;
    bootstrapState.finished_at = new Date().toISOString();
    logError('bootstrap_failed', { detail: bootstrapState.error });
    return bootstrapState;
  }
}

export function getLayerDirSafe(layerId) {
  const layer = getLayer(layerId);
  return layer ? layer.dir : '';
}
