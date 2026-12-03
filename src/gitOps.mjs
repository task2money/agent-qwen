import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildHttpAuthFromRepoCredential,
  canonicalRepoUrlKey,
  gitAskpassScript,
  normalizeRepoUrlForHttpsClone,
  resolveRepoCloneCredential,
} from './gitCredential.mjs';

export function runCmd(cmd, args, { cwd, env, timeoutMs = 0 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...(env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (!done) {
              child.kill('SIGTERM');
            }
          }, timeoutMs)
        : null;
    child.stdout.on('data', (buf) => {
      const s = buf.toString('utf8');
      stdout += s;
      if (stdout.length > 8 * 1024 * 1024) stdout = stdout.slice(-4 * 1024 * 1024);
    });
    child.stderr.on('data', (buf) => {
      const s = buf.toString('utf8');
      stderr += s;
      if (stderr.length > 8 * 1024 * 1024) stderr = stderr.slice(-4 * 1024 * 1024);
    });
    child.on('error', (e) => {
      done = true;
      if (timer) clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${String(e?.message || e)}` });
    });
    child.on('close', (code) => {
      done = true;
      if (timer) clearTimeout(timer);
      resolve({ code: code == null ? -1 : code, stdout, stderr });
    });
  });
}

export async function runGit(args, opts = {}) {
  return runCmd('git', args, opts);
}

function createAskpass(httpAuth) {
  if (!httpAuth) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-askpass-'));
  const file = path.join(dir, 'askpass.sh');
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
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

function parseProgress(stderr) {
  const pct = [...String(stderr || '').matchAll(/(\d{1,3})%/g)].map((m) => Number(m[1]));
  if (!pct.length) return null;
  return Math.max(...pct.filter((n) => n >= 0 && n <= 100));
}

/**
 * Clone a repository into dir, using ephemeral HTTPS credentials when available.
 * @param {{url:string, dir:string, branch?:string, credRoot?:object, onProgress?:(pct:number, stderr:string)=>void, depth?:number}} opts
 */
export async function gitClone({ url, dir, branch, credRoot, onProgress, depth }) {
  const credential = resolveRepoCloneCredential(credRoot, url);
  const httpAuth = buildHttpAuthFromRepoCredential(credential, url);
  let remote = url;
  if (httpAuth) {
    remote = normalizeRepoUrlForHttpsClone(url, {
      httpsCloneUrl: credential && credential.https_clone_url,
    });
  }
  const askpass = createAskpass(httpAuth);
  const args = ['clone', '--progress'];
  if (depth) args.push('--depth', String(depth));
  if (branch) args.push('--branch', String(branch));
  args.push(remote, dir);
  const env = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/true',
    ...(askpass ? askpass.env : {}),
  };
  try {
    let lastPct = -1;
    const result = await new Promise((resolve) => {
      const child = spawn('git', args, { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (buf) => {
        const s = buf.toString('utf8');
        stderr += s;
        if (stderr.length > 2 * 1024 * 1024) stderr = stderr.slice(-1024 * 1024);
        const pct = parseProgress(stderr);
        if (pct != null && pct !== lastPct && typeof onProgress === 'function') {
          lastPct = pct;
          try {
            onProgress(pct, stderr);
          } catch {
            /* progress callback never breaks the clone */
          }
        }
      });
      child.on('error', (e) => resolve({ code: -1, stderr: `${stderr}\n${e.message}` }));
      child.on('close', (code) => resolve({ code: code == null ? -1 : code, stderr }));
    });
    if (result.code !== 0) {
      const err = new Error(`git clone failed (${result.code}): ${String(result.stderr).slice(-1200)}`);
      err.exitCode = result.code;
      err.stderr = result.stderr;
      throw err;
    }
    return { remote, stderr: result.stderr };
  } finally {
    if (askpass) askpass.cleanup();
  }
}

export async function gitCurrentBranch(dir) {
  const r = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir });
  return r.code === 0 ? r.stdout.trim() : '';
}

export async function gitStatusPorcelain(dir) {
  const r = await runGit(['status', '--porcelain'], { cwd: dir });
  return r.code === 0 ? r.stdout : '';
}

export async function gitLogText(dir, { filePath = '', limit = 20 } = {}) {
  const args = ['log', `-${Math.max(1, Math.min(100, Number(limit) || 20))}`, '--stat', '--oneline'];
  if (filePath) args.push('--', filePath);
  const r = await runGit(args, { cwd: dir });
  return r.code === 0 ? r.stdout : '';
}

export async function gitCommit(dir, message) {
  const add = await runGit(['add', '-A'], { cwd: dir });
  if (add.code !== 0) throw new Error(add.stderr || 'git add failed');
  const msg = String(message || '').trim() || `chore(qwen-agent): checkpoint ${new Date().toISOString()}`;
  const name = await runGit(['config', '--get', 'user.name'], { cwd: dir });
  const email = await runGit(['config', '--get', 'user.email'], { cwd: dir });
  const args = [];
  if (name.code !== 0 || !name.stdout.trim()) args.push('-c', 'user.name=qwen-agent');
  if (email.code !== 0 || !email.stdout.trim()) args.push('-c', 'user.email=qwen-agent@localhost');
  args.push('commit', '-m', msg);
  const r = await runGit(args, { cwd: dir });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}

export async function gitPush(dir, { remote = 'origin', branch = '', env = {} } = {}) {
  const args = ['push', remote];
  if (branch) args.push(branch);
  const r = await runGit(args, { cwd: dir, env });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}

export async function gitMerge(dir, { targetBranch, sourceRef = 'HEAD' }) {
  const checkout = await runGit(['checkout', targetBranch], { cwd: dir });
  if (checkout.code !== 0) throw new Error(checkout.stderr || `cannot checkout ${targetBranch}`);
  const r = await runGit(['merge', '--no-edit', sourceRef], { cwd: dir });
  if (r.code !== 0) {
    await runGit(['merge', '--abort'], { cwd: dir });
    const err = new Error(r.stderr || 'git merge failed');
    err.conflict = true;
    throw err;
  }
  return r.stdout;
}

export async function gitAddPath(dir, relPath) {
  return runGit(['add', '--', relPath], { cwd: dir });
}

export async function gitUnstagePath(dir, relPath) {
  return runGit(['reset', 'HEAD', '--', relPath], { cwd: dir });
}

export async function gitRemoteUrl(dir) {
  const r = await runGit(['config', '--get', 'remote.origin.url'], { cwd: dir });
  return r.code === 0 ? r.stdout.trim() : '';
}

export async function gitConfigUser(dir) {
  const name = await runGit(['config', '--get', 'user.name'], { cwd: dir });
  const email = await runGit(['config', '--get', 'user.email'], { cwd: dir });
  return {
    user_name: name.code === 0 ? name.stdout.trim() : '',
    user_email: email.code === 0 ? email.stdout.trim() : '',
  };
}

/** List git working roots directly under dir (each top-level entry with .git). */
export function listGitWorkdirs(rootDir) {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const full = path.join(rootDir, ent.name);
    if (fs.existsSync(path.join(full, '.git'))) out.push({ rel_prefix: ent.name, dir: full });
  }
  if (fs.existsSync(path.join(rootDir, '.git'))) out.push({ rel_prefix: '', dir: rootDir });
  return out;
}

export function repoMatchKeyFromUrl(url) {
  return canonicalRepoUrlKey(url);
}

export async function gitRepoIdentities(layerPath) {
  const repos = listGitWorkdirs(layerPath);
  const out = [];
  for (const repo of repos) {
    const origin_url = await gitRemoteUrl(repo.dir);
    const ident = await gitConfigUser(repo.dir);
    out.push({
      rel_prefix: repo.rel_prefix,
      origin_url,
      repo_match_key: repoMatchKeyFromUrl(origin_url),
      user_name: ident.user_name,
      user_email: ident.user_email,
    });
  }
  return out;
}

export async function gitDiffText(dir, relPath, { staged = false, contextLines = 3 } = {}) {
  const args = ['diff', `-U${Math.max(0, Math.min(20, Number(contextLines) || 3))}`];
  if (staged) args.push('--staged');
  args.push('--', relPath);
  const r = await runGit(args, { cwd: dir });
  return r.code === 0 ? r.stdout : '';
}
