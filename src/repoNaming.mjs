/** Derive a safe directory name from a repository URL. */
export function repositoryDirName(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return 'repo';
  let pathPart = '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      pathPart = new URL(raw).pathname;
    } catch {
      pathPart = raw;
    }
  } else {
    const scp = raw.match(/^(?:[^@/]+@)?[^:/]+:(.+)$/);
    pathPart = scp ? scp[1] : raw;
  }
  const last = String(pathPart)
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean)
    .pop() || 'repo';
  const name = last.replace(/\.git$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return name || 'repo';
}
