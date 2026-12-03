/**
 * Pure builders for outbound SaaS payloads. Every request carries access_token
 * and the inbound scope (comment_id / container_name) when the platform
 * injected them.
 */
import { scopeFields } from './scope.mjs';

function clamp(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function reachabilityBody(env, { serverUrl, businessApiEndpoint, publicIp, vscodeUrl }) {
  const body = {
    access_token: String(env.ACCESS_TOKEN || '').trim(),
    server_url: String(serverUrl || '').trim(),
    business_api_endpoint: String(businessApiEndpoint || '').trim(),
    ...scopeFields(env),
  };
  const pip = String(publicIp || '').trim();
  if (pip) body.public_ip = pip;
  const vs = String(vscodeUrl || '').trim();
  if (vs) body.container_vscode_url = vs;
  return body;
}

export function heartbeatBody(env, { seq, ack, message, instructionIdle } = {}) {
  const body = {
    access_token: String(env.ACCESS_TOKEN || '').trim(),
    ...(Number.isFinite(seq) ? { seq } : {}),
    ...(Number.isFinite(ack) && ack > 0 ? { ack } : {}),
    ...scopeFields(env),
  };
  const msg = clamp(message, 500);
  if (msg) body.message = msg;
  if (typeof instructionIdle === 'boolean') body.instruction_idle = instructionIdle;
  return body;
}

export function cloneProgressBody(env, { progress, message, repoUrl, segment } = {}) {
  const body = {
    access_token: String(env.ACCESS_TOKEN || '').trim(),
    progress: Math.max(0, Math.min(100, Number(progress) || 0)),
    message: clamp(message, 800),
    ...scopeFields(env),
  };
  const url = String(repoUrl || '').trim();
  if (url) body.repo_url = url;
  if (segment && typeof segment === 'object') body.segment = segment;
  return body;
}

export function runtimeEventBody(env, { event, level, message, phase, detail } = {}) {
  const body = {
    access_token: String(env.ACCESS_TOKEN || '').trim(),
    event: String(event || 'RUNTIME_EVENT'),
    level: String(level || 'info'),
    message: clamp(message, 800),
    ...scopeFields(env),
  };
  const ph = String(phase || '').trim();
  if (ph) body.phase = ph;
  if (detail && typeof detail === 'object') body.detail = detail;
  return body;
}

export function layerGraphBody(env, snapshot) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const body = {
    access_token: String(env.ACCESS_TOKEN || '').trim(),
    layers: Array.isArray(snap.layers) ? snap.layers : [],
    jobs: Array.isArray(snap.jobs) ? snap.jobs : [],
  };
  if (typeof snap.layers_root === 'string' && snap.layers_root.trim()) {
    body.layers_root = snap.layers_root.trim();
  }
  if (snap.bootstrap_layer_id != null && String(snap.bootstrap_layer_id).trim()) {
    body.bootstrap_layer_id = String(snap.bootstrap_layer_id).trim();
  }
  return body;
}

export function releaseBody(env, { terminalKind, reason } = {}) {
  const kind = String(terminalKind || '').trim() || 'cancelled';
  return {
    access_token: String(env.ACCESS_TOKEN || '').trim(),
    terminal_kind: kind,
    reason: String(reason || `task_status_${kind}`).trim(),
  };
}
