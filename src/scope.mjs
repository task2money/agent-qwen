/**
 * Task scope parsing.
 *
 * Canonical TaskApiEndPoint (injected by the platform UserData):
 *   <origin>[/prefix]/api/tenant/{tid}/workspace/{wid}/task/{taskId}/comment/{cid}/cloud
 *
 * The gateway forwards browser compute calls to the container with the same
 * scoped path in front of the service path, e.g.
 *   /api/tenant/t/workspace/w/task/k/layers/...
 * parseScopedApiPath() rewrites that back to /api/layers/... so one router
 * serves both scoped and unscoped calls.
 */

const CLOUD_RE = /^(.*)\/api\/tenant\/([^/]+)\/workspace\/([^/]+)\/task\/([^/]+)\/comment\/([^/]+)\/cloud\/?$/;
const TASK_DETAIL_RE = /^(.*)\/api\/tenant\/([^/]+)\/workspace\/([^/]+)\/task-detail\/([^/]+)\/?/;
const SCOPED_API_RE = /^\/api\/tenant\/([^/]+)\/workspace\/([^/]+)\/task\/([^/]+)(\/.*)$/;

export function scopeFields(env = process.env) {
  const out = {};
  const commentId = String(env.COMMENT_ID || '').trim();
  const containerName = String(env.CONTAINER_NAME || '').trim();
  if (commentId) out.comment_id = commentId;
  if (containerName) out.container_name = containerName;
  return out;
}

function normalizeOrigin(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text) ? text : `http://${text}`;
  const u = new URL(withScheme);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`unsupported protocol: ${u.protocol}`);
  }
  return u;
}

function baseUrlOf(origin) {
  const u = normalizeOrigin(origin);
  const path = String(u.pathname || '').replace(/\/+$/, '');
  return `${u.origin}${path}`;
}

export function buildTaskCloudPrefix(origin, scope) {
  const base = baseUrlOf(origin);
  const tenantId = String(scope.tenantId || '').trim();
  const workspaceId = String(scope.workspaceId || '').trim();
  const taskId = String(scope.taskId || '').trim();
  const commentId = String(scope.commentId || '').trim();
  if (!tenantId || !workspaceId || !taskId || !commentId) {
    throw new Error('buildTaskCloudPrefix: missing tenantId/workspaceId/taskId/commentId');
  }
  return (
    `${base}/api/tenant/${encodeURIComponent(tenantId)}` +
    `/workspace/${encodeURIComponent(workspaceId)}` +
    `/task/${encodeURIComponent(taskId)}` +
    `/comment/${encodeURIComponent(commentId)}/cloud`
  );
}

/**
 * @param {string} raw TaskApiEndPoint or task-detail page URL or plain origin
 * @param {Record<string,string>} [fallback] env bag (tenantId/workspaceId/taskId/COMMENT_ID)
 */
export function parseTaskApiEndpoint(raw, fallback = {}) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('TaskApiEndPoint empty');
  const m = text.match(CLOUD_RE);
  if (m) {
    const [, root, tenantId, workspaceId, taskId, commentId] = m;
    const origin = baseUrlOf(root);
    const prefix = buildTaskCloudPrefix(root, { tenantId, workspaceId, taskId, commentId });
    return { origin, prefix, tenantId, workspaceId, taskId, commentId };
  }
  const d = text.match(TASK_DETAIL_RE);
  if (d) {
    const [, root, tenantId, workspaceId, taskId] = d;
    const origin = baseUrlOf(root);
    const commentId = String(fallback.commentId || fallback.COMMENT_ID || '').trim();
    const prefix = buildTaskCloudPrefix(root, { tenantId, workspaceId, taskId, commentId });
    return { origin, prefix, tenantId, workspaceId, taskId, commentId };
  }
  const fallbackScope = {
    tenantId: String(fallback.tenantId || fallback.TENANT_ID || '').trim(),
    workspaceId: String(fallback.workspaceId || fallback.WORKSPACE_ID || '').trim(),
    taskId: String(fallback.taskId || fallback.TASK_ID || '').trim(),
    commentId: String(fallback.commentId || fallback.COMMENT_ID || '').trim(),
  };
  const origin = normalizeOrigin(text).origin;
  const prefix = buildTaskCloudPrefix(origin, fallbackScope);
  return { origin, prefix, ...fallbackScope };
}

/**
 * Strip the gateway's scoped prefix from an inbound API path.
 * Non-scoped paths (and cloud/compute paths) are returned unchanged.
 */
export function parseScopedApiPath(rawPath) {
  const p = String(rawPath || '');
  const m = p.match(SCOPED_API_RE);
  if (!m) return p;
  const rest = m[4] || '';
  if (rest.startsWith('/cloud/') || rest === '/cloud') return p;
  return `/api${rest}`;
}
