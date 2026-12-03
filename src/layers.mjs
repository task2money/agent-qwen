import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { ensureLayersRoot, layerDir, runtimeDir } from './paths.mjs';
import { isHiddenEntry, joinInside, safeRelPath } from './pathSafety.mjs';
import { runGit, gitCurrentBranch, gitStatusPorcelain, listGitWorkdirs } from './gitOps.mjs';

const REGISTRY = 'layers.json';

function registryPath() {
  return path.join(runtimeDir(), REGISTRY);
}

function readRegistry() {
  try {
    if (!fs.existsSync(registryPath())) return { layers: {}, empty_layer_id: '', bootstrap_layer_id: '' };
    const data = JSON.parse(fs.readFileSync(registryPath(), 'utf8'));
    return {
      layers: data.layers && typeof data.layers === 'object' ? data.layers : {},
      empty_layer_id: String(data.empty_layer_id || ''),
      bootstrap_layer_id: String(data.bootstrap_layer_id || ''),
    };
  } catch {
    return { layers: {}, empty_layer_id: '', bootstrap_layer_id: '' };
  }
}

function writeRegistry(reg) {
  fs.mkdirSync(path.dirname(registryPath()), { recursive: true });
  fs.writeFileSync(registryPath(), `${JSON.stringify(reg, null, 2)}\n`);
}

export function newLayerId() {
  return `ly_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
}

export function initLayerStore() {
  ensureLayersRoot();
  const reg = readRegistry();
  if (!reg.empty_layer_id || !reg.layers[reg.empty_layer_id]) {
    const id = newLayerId();
    fs.mkdirSync(layerDir(id), { recursive: true });
    reg.layers[id] = {
      layer_id: id,
      parent_layer_id: null,
      name: 'empty-root',
      kind: 'empty',
      created_at: new Date().toISOString(),
    };
    reg.empty_layer_id = id;
    writeRegistry(reg);
  }
  return reg;
}

export function emptyLayerId() {
  return initLayerStore().empty_layer_id;
}

export function bootstrapLayerId() {
  const reg = readRegistry();
  return reg.bootstrap_layer_id && reg.layers[reg.bootstrap_layer_id] ? reg.bootstrap_layer_id : '';
}

export function setBootstrapLayerId(id) {
  const reg = readRegistry();
  reg.bootstrap_layer_id = String(id || '');
  writeRegistry(reg);
}

export function getLayer(id) {
  const reg = readRegistry();
  const row = reg.layers[String(id || '')];
  if (!row) return null;
  return { ...row, dir: layerDir(row.layer_id) };
}

export function listLayerRows({ includeEmpty = false } = {}) {
  const reg = readRegistry();
  return Object.values(reg.layers)
    .filter((row) => includeEmpty || row.kind !== 'empty')
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

function copyDir(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const r = spawnSync('cp', ['-a', `${src}/.`, dest], { stdio: 'ignore' });
  if (r.status !== 0) {
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(src, dest, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  }
}

export function createLayer({ parentId, name = '', kind = 'job' }) {
  const reg = initLayerStore();
  const parent = reg.layers[String(parentId || '')];
  if (!parent) {
    const err = new Error('parent layer not found');
    err.status = 404;
    throw err;
  }
  const id = newLayerId();
  const dir = layerDir(id);
  copyDir(layerDir(parent.layer_id), dir);
  reg.layers[id] = {
    layer_id: id,
    parent_layer_id: parent.layer_id,
    name: String(name || ''),
    kind: String(kind || 'job'),
    created_at: new Date().toISOString(),
  };
  writeRegistry(reg);
  return { ...reg.layers[id], dir };
}

export function deleteLayerTree(id) {
  const reg = readRegistry();
  const target = String(id || '');
  if (!reg.layers[target]) {
    const err = new Error('layer not found');
    err.status = 404;
    throw err;
  }
  if (target === reg.empty_layer_id) throw new Error('cannot delete empty root layer');
  const toDelete = new Set([target]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of Object.values(reg.layers)) {
      if (toDelete.has(row.parent_layer_id) && !toDelete.has(row.layer_id)) {
        toDelete.add(row.layer_id);
        changed = true;
      }
    }
  }
  for (const lid of toDelete) {
    try {
      fs.rmSync(layerDir(lid), { recursive: true, force: true });
    } catch {
      /* keep going: registry entry removal still wins */
    }
    delete reg.layers[lid];
  }
  if (toDelete.has(reg.bootstrap_layer_id)) reg.bootstrap_layer_id = '';
  writeRegistry(reg);
  return [...toDelete];
}

function listFilesBFS(root, maxFiles) {
  const files = [];
  const queue = [{ abs: root, rel: '' }];
  while (queue.length && files.length < maxFiles) {
    const { abs, rel } = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const ent of entries) {
      if (files.length >= maxFiles) break;
      if (isHiddenEntry(ent.name)) continue;
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      const childAbs = path.join(abs, ent.name);
      if (ent.isDirectory()) {
        queue.push({ abs: childAbs, rel: childRel });
        files.push(`${childRel}/`);
      } else if (ent.isFile()) {
        files.push(childRel);
      }
    }
  }
  return files;
}

export function listLayerFiles(layerId, maxFiles = 3000) {
  const layer = getLayer(layerId);
  if (!layer) {
    const err = new Error('layer not found');
    err.status = 404;
    throw err;
  }
  const cap = Math.max(1, Math.min(5000, Number(maxFiles) || 3000));
  const all = [];
  for (const workdir of listWorkdirsForListing(layer.dir)) {
    const prefix = workdir.rel_prefix ? `${workdir.rel_prefix}/` : '';
    const items = listFilesBFS(workdir.dir, cap - all.length);
    for (const item of items) all.push(`${prefix}${item}`);
    if (all.length >= cap) break;
  }
  return { files: all.slice(0, cap), truncated: all.length >= cap, max_files: cap };
}

function listWorkdirsForListing(dir) {
  const repos = listGitWorkdirs(dir);
  if (repos.length) return repos;
  return [{ rel_prefix: '', dir }];
}

export function listLayerChildren(layerId, { dir = '', offset = 0, limit = 200 } = {}) {
  const layer = getLayer(layerId);
  if (!layer) {
    const err = new Error('layer not found');
    err.status = 404;
    throw err;
  }
  const base = dir ? joinInside(layer.dir, safeRelPath(dir)) : layer.dir;
  const off = Math.max(0, Number(offset) || 0);
  const lim = Math.max(1, Math.min(1000, Number(limit) || 200));
  let entries = [];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const items = entries
    .filter((e) => String(e.name) !== '.git' && !isHiddenEntry(e.name))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    .map((e) => {
      const rel = dir ? `${safeRelPath(dir)}/${e.name}` : e.name;
      return {
        name: e.name,
        path: rel,
        type: e.isDirectory() ? 'dir' : 'file',
      };
    });
  return {
    children: items.slice(off, off + lim),
    offset: off,
    limit: lim,
    total: items.length,
  };
}

export function readLayerFile(layerId, relPath, { maxBytes = 1024 * 1024 } = {}) {
  const layer = getLayer(layerId);
  if (!layer) {
    const err = new Error('layer not found');
    err.status = 404;
    throw err;
  }
  const abs = joinInside(layer.dir, relPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    const err = new Error('file not found');
    err.status = 404;
    throw err;
  }
  const stat = fs.statSync(abs);
  const max = Math.max(1, Number(maxBytes) || 1024 * 1024);
  const buf = fs.readFileSync(abs);
  const slice = buf.subarray(0, max);
  const binary = slice.includes(0);
  return {
    path: safeRelPath(relPath),
    size: stat.size,
    truncated: buf.length > slice.length,
    binary,
    content: binary ? '' : slice.toString('utf8'),
  };
}

const DIFF_SKIP = new Set(['.git', 'node_modules', '.venv', '__pycache__', 'dist', 'build']);

function walkFiles(root) {
  const out = new Map();
  const queue = [{ abs: root, rel: '' }];
  while (queue.length) {
    const { abs, rel } = queue.shift();
    let entries = [];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (DIFF_SKIP.has(ent.name)) continue;
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      const childAbs = path.join(abs, ent.name);
      if (ent.isDirectory()) queue.push({ abs: childAbs, rel: childRel });
      else if (ent.isFile()) {
        let stat = null;
        try {
          stat = fs.statSync(childAbs);
        } catch {
          continue;
        }
        out.set(childRel, { size: stat.size, mtimeMs: Math.round(stat.mtimeMs) });
      }
    }
  }
  return out;
}

function sameFile(a, b) {
  if (!a || !b) return false;
  return a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) <= 1500;
}

export function diffParentFiles(layerId, { offset = 0, limit = 0 } = {}) {
  const layer = getLayer(layerId);
  if (!layer) {
    const err = new Error('layer not found');
    err.status = 404;
    throw err;
  }
  if (!layer.parent_layer_id) {
    return { changes: [], change_count: 0, truncated: false, detail: 'layer has no parent' };
  }
  const parent = getLayer(layer.parent_layer_id);
  const childFiles = walkFiles(layer.dir);
  const parentFiles = parent ? walkFiles(parent.dir) : new Map();
  const changes = [];
  for (const [rel, meta] of childFiles) {
    const pm = parentFiles.get(rel);
    if (!pm) changes.push({ path: rel, status: 'added' });
    else if (!sameFile(pm, meta)) changes.push({ path: rel, status: 'modified' });
  }
  for (const rel of parentFiles.keys()) {
    if (!childFiles.has(rel)) changes.push({ path: rel, status: 'removed' });
  }
  changes.sort((a, b) => a.path.localeCompare(b.path));
  const off = Math.max(0, Number(offset) || 0);
  const lim = Number(limit) > 0 ? Math.max(1, Math.min(500, Number(limit))) : changes.length;
  return {
    changes: changes.slice(off, off + lim),
    change_count: changes.length,
    truncated: off + lim < changes.length,
    next_offset: off + lim < changes.length ? off + lim : null,
    has_more: off + lim < changes.length,
  };
}

export function diffParentFile(layerId, relPath) {
  const layer = getLayer(layerId);
  if (!layer) {
    const err = new Error('layer not found');
    err.status = 404;
    throw err;
  }
  if (!layer.parent_layer_id) {
    const err = new Error('layer has no parent');
    err.status = 400;
    throw err;
  }
  const parent = getLayer(layer.parent_layer_id);
  const rel = safeRelPath(relPath);
  const childAbs = joinInside(layer.dir, rel);
  const parentAbs = parent ? joinInside(parent.dir, rel) : '';
  const a = parentAbs && fs.existsSync(parentAbs) ? parentAbs : '/dev/null';
  const b = fs.existsSync(childAbs) ? childAbs : '/dev/null';
  const r = spawnSync('diff', ['-u', '--label', `parent/${rel}`, '--label', `layer/${rel}`, a, b], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  return { path: rel, diff: r.stdout || '', truncated: Boolean(r.error) };
}

export async function gitWorktreeDirty(layerId) {
  const layer = getLayer(layerId);
  if (!layer) return false;
  for (const repo of listGitWorkdirs(layer.dir)) {
    const text = await gitStatusPorcelain(repo.dir);
    if (text.trim()) return true;
  }
  return false;
}

export async function gitRemoteSnapshot(layerId) {
  const layer = getLayer(layerId);
  if (!layer) return { is_git: false };
  const repos = listGitWorkdirs(layer.dir);
  if (!repos.length) return { is_git: false };
  const repo = repos[0].dir;
  const branch = await gitCurrentBranch(repo);
  const upstreamRes = await runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { cwd: repo });
  const upstream = upstreamRes.code === 0 ? upstreamRes.stdout.trim() : '';
  let ahead = 0;
  if (upstream) {
    const aheadRes = await runGit(['rev-list', '--count', `${upstream}..HEAD`], { cwd: repo });
    if (aheadRes.code === 0) ahead = parseInt(aheadRes.stdout.trim(), 10) || 0;
  }
  return {
    is_git: true,
    current_branch: branch,
    upstream,
    ahead,
    no_upstream: !upstream,
  };
}

export function hasAnyGitLayer() {
  for (const row of listLayerRows()) {
    if (listGitWorkdirs(layerDir(row.layer_id)).length) return true;
  }
  return false;
}
