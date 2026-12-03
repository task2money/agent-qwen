import path from 'node:path';

const HIDDEN = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.next', 'dist', 'build']);

/** Normalize to a posix relative path and reject escapes. */
export function safeRelPath(raw) {
  let p = String(raw ?? '').trim().replaceAll('\\', '/');
  if (!p) throw new Error('empty path');
  if (p.startsWith('/')) throw new Error('absolute path not allowed');
  p = p.replace(/^\.\//, '');
  const parts = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') throw new Error('path traversal not allowed');
    parts.push(seg);
  }
  if (!parts.length) throw new Error('empty path');
  return parts.join('/');
}

export function joinInside(root, rel) {
  const relSafe = safeRelPath(rel);
  const abs = path.resolve(root, relSafe);
  const rootAbs = path.resolve(root);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) {
    throw new Error('path escapes root');
  }
  return abs;
}

export function isHiddenEntry(name) {
  return HIDDEN.has(String(name || ''));
}

export const SKIP_DIR_NAMES = HIDDEN;
