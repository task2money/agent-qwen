/**
 * Clone credential helpers.
 *
 * repo-clone-credentials response:
 *   { repo_clone_credentials: { "<repo_url>": {
 *       ephemeral_oauth_access_token, provider, git_http_username, https_clone_url } } }
 *
 * SSH URLs are rewritten to HTTPS when a token exists; the token is fed to git
 * through GIT_ASKPASS so it never appears in argv or logs.
 */

function stripGitSuffix(p) {
  return String(p || '').replace(/\/+$/, '').replace(/\.git$/i, '');
}

/** host/path key shared by ssh scp-style and https URLs. */
export function canonicalRepoUrlKey(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  let host = '';
  let p = '';
  const scp = text.match(/^(?:[^@/]+@)?([^:/]+):(.+)$/);
  if (scp && !text.includes('://')) {
    host = scp[1];
    p = scp[2];
  } else {
    try {
      const u = new URL(text);
      host = u.hostname;
      p = u.pathname;
    } catch {
      return '';
    }
  }
  host = String(host || '').toLowerCase();
  p = stripGitSuffix(p);
  return host && p ? `${host}${p.startsWith('/') ? '' : '/'}${p}`.toLowerCase() : '';
}

export function resolveRepoCloneCredential(credRoot, repoUrl) {
  if (!credRoot || typeof credRoot !== 'object') return null;
  const raw = String(repoUrl || '').trim();
  if (!raw) return null;
  if (credRoot[raw] && typeof credRoot[raw] === 'object') return credRoot[raw];
  const target = canonicalRepoUrlKey(raw);
  if (!target) return null;
  for (const [key, value] of Object.entries(credRoot)) {
    if (!value || typeof value !== 'object') continue;
    if (canonicalRepoUrlKey(key) === target) return value;
  }
  return null;
}

export function normalizeRepoUrlForHttpsClone(raw, opts = {}) {
  const explicit = String(opts.httpsCloneUrl || '').trim();
  if (explicit) return explicit;
  const text = String(raw || '').trim();
  if (!text) return '';
  if (/^https?:\/\//i.test(text)) return text;
  if (/^ssh:\/\//i.test(text)) {
    try {
      const u = new URL(text);
      return `https://${u.hostname}${u.pathname}${u.search}`;
    } catch {
      return text;
    }
  }
  const scp = text.match(/^(?:[^@/]+@)?([^:/]+):(.+)$/);
  if (scp) return `https://${scp[1]}/${scp[2]}`;
  return text;
}

function usernameFromRepoUrl(repoUrl) {
  const text = String(repoUrl || '').trim();
  if (!text) return '';
  const key = canonicalRepoUrlKey(text);
  const p = key.split('/').filter(Boolean);
  return p.length >= 2 ? p[0] : '';
}

function defaultGitHttpUsernameForProvider(provider) {
  const p = String(provider || '').trim().toLowerCase();
  if (p === 'gitlab') return 'oauth2';
  if (p === 'github') return 'x-access-token';
  return '';
}

export function buildHttpAuthFromRepoCredential(credential, repoUrl = '') {
  if (!credential || typeof credential !== 'object') return null;
  const password = String(credential.ephemeral_oauth_access_token || '').trim();
  if (!password) return null;
  let username = String(credential.git_http_username || '').trim();
  if (!username) username = defaultGitHttpUsernameForProvider(credential.provider);
  if (!username) username = usernameFromRepoUrl(repoUrl);
  if (!username) return null;
  return { username, password };
}

export function gitAskpassScript() {
  return [
    '#!/usr/bin/env sh',
    'prompt="$1"',
    'case "$prompt" in',
    '  *sername*) printf %s "$GIT_HTTP_USERNAME" ;;',
    '  *assword*) printf %s "$GIT_HTTP_PASSWORD" ;;',
    '  *) printf "" ;;',
    'esac',
    '',
  ].join('\n');
}
