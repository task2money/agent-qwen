import { createJob, getJob } from './jobs.mjs';
import { bootstrapLayerId, getLayer } from './layers.mjs';
import { listGitWorkdirs, gitCommit, gitPush, gitStatusPorcelain, gitRemoteUrl } from './gitOps.mjs';
import { SaasClient } from './saasClient.mjs';
import { buildHttpAuthFromRepoCredential, gitAskpassScript, resolveRepoCloneCredential } from './gitCredential.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { logInfo, logWarn } from './jsonLog.mjs';

function composePrompt(detail) {
  const title = String(detail?.task?.title || '').trim();
  const description = String(detail?.task?.description || '').trim();
  const skill = String(process.env.IMAGE_SKILL || '').trim();
  const lines = [];
  if (title) lines.push(`# ${title}`);
  if (description) lines.push(description);
  if (skill) lines.push(`\nSkill: ${skill}`);
  lines.push('\n请完成上述任务，必要时修改代码并运行测试。');
  return lines.join('\n');
}

function askpassEnvFor(dir, remote, credRoot) {
  const credential = resolveRepoCloneCredential(credRoot, remote);
  const httpAuth = buildHttpAuthFromRepoCredential(credential, remote);
  if (!httpAuth) return { env: {}, cleanup: () => {} };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-push-'));
  const file = path.join(tmp, 'askpass.sh');
  fs.writeFileSync(file, gitAskpassScript(), { mode: 0o700 });
  return {
    env: {
      GIT_ASKPASS: file,
      GIT_ASKPASS_ALWAYS: '1',
      GIT_HTTP_USERNAME: httpAuth.username,
      GIT_HTTP_PASSWORD: httpAuth.password,
    },
    cleanup: () => {
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

async function deliver(client, detail) {
  const layerId = bootstrapLayerId();
  const layer = layerId ? getLayer(layerId) : null;
  if (!layer) return;
  let credRoot = {};
  try {
    const resp = await client.repoCloneCredentials();
    credRoot = resp && typeof resp.repo_clone_credentials === 'object' ? resp.repo_clone_credentials : {};
  } catch (e) {
    logWarn('auto_run_credentials_failed', { detail: String(e?.message || e).slice(0, 300) });
  }
  const targetBranch = String(detail?.task?.target_branch || '').trim();
  for (const repo of listGitWorkdirs(layer.dir)) {
    const status = await gitStatusPorcelain(repo.dir);
    if (!status.trim()) continue;
    const remote = await gitRemoteUrl(repo.dir);
    const commit = await gitCommit(repo.dir, `chore(qwen-agent): auto-run deliver ${new Date().toISOString()}`);
    if (commit.code !== 0) {
      logWarn('auto_run_commit_failed', { repo: remote, stderr: String(commit.stderr || '').slice(0, 300) });
      continue;
    }
    const auth = askpassEnvFor(repo.dir, remote, credRoot);
    try {
      const push = await gitPush(repo.dir, {
        branch: targetBranch ? `HEAD:${targetBranch}` : 'HEAD',
        env: auth.env,
      });
      if (push.code !== 0) {
        logWarn('auto_run_push_failed', { repo: remote, stderr: String(push.stderr || '').slice(0, 300) });
      } else {
        logInfo('auto_run_pushed', { repo: remote, branch: targetBranch || 'HEAD' });
      }
    } finally {
      auth.cleanup();
    }
  }
}

/**
 * Run the task title/description as the first agent instruction, then deliver
 * (commit + push) when the task asks for a target branch.
 */
export async function kickOffAutoRun(detail) {
  const layerId = bootstrapLayerId();
  if (!layerId) {
    logWarn('auto_run_skipped', { reason: 'no bootstrap layer' });
    return;
  }
  const prompt = composePrompt(detail);
  const job = createJob({
    command: prompt,
    command_kind: 'qwen',
    repo_layer_id: layerId,
    source: 'auto_run',
  });
  const client = new SaasClient(process.env);
  void client.runtimeEvent('AUTO_RUN_STARTED', { message: `job ${job.id}`, detail: { job_id: job.id } });
  const started = Date.now();
  const deadline = started + (Number(process.env.QWEN_AUTO_RUN_TIMEOUT_MS) || 60 * 60 * 1000);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    const current = getJob(job.id);
    if (!current) return;
    if (current.status === 'succeeded' || current.status === 'failed' || current.status === 'interrupted') {
      if (current.status === 'succeeded') {
        await deliver(client, detail);
        void client.runtimeEvent('AUTO_RUN_COMPLETED', { message: `job ${job.id} succeeded` });
      } else {
        void client.runtimeEvent('AUTO_RUN_FAILED', {
          level: 'error',
          message: `job ${job.id} ${current.status}: ${String(current.error || '').slice(0, 600)}`,
        });
      }
      return;
    }
  }
  logWarn('auto_run_timeout', { job_id: job.id });
}
