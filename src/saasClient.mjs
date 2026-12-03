import fs from 'node:fs';
import path from 'node:path';

import { postJson } from './saasPost.mjs';
import {
  accessToken,
  businessApiEndpointRaw,
  heartbeatIntervalSec,
  loadScope,
  bootstrapTimeoutSec,
} from './config.mjs';
import { runtimeDir } from './paths.mjs';
import { logInfo, logWarn } from './jsonLog.mjs';
import {
  heartbeatBody,
  cloneProgressBody,
  runtimeEventBody,
  layerGraphBody,
  releaseBody,
  reachabilityBody,
} from './saasPayloads.mjs';

const TOKEN_STORE = 'container_refresh_token.json';

function tokenStorePath() {
  return path.join(runtimeDir(), TOKEN_STORE);
}

export function readTokenStore() {
  try {
    if (!fs.existsSync(tokenStorePath())) return {};
    return JSON.parse(fs.readFileSync(tokenStorePath(), 'utf8')) || {};
  } catch {
    return {};
  }
}

export function writeTokenStore(patch) {
  const prev = readTokenStore();
  const next = { ...prev, ...patch, updated_at: new Date().toISOString() };
  try {
    fs.writeFileSync(tokenStorePath(), JSON.stringify(next, null, 2), { mode: 0o600 });
  } catch (e) {
    logWarn('token_store_write_failed', { detail: String(e?.message || e) });
  }
  return next;
}

export class SaasClient {
  constructor(env = process.env) {
    this.env = env;
    this._prefix = '';
    this._heartbeatSeq = 0;
    this._saasAck = 0;
    this._heartbeatTimer = null;
    this._lastHeartbeatOk = null;
  }

  prefix() {
    if (this._prefix) return this._prefix;
    const scope = loadScope();
    this._prefix = scope.prefix;
    return this._prefix;
  }

  scope() {
    return loadScope();
  }

  async post(action, body, timeoutSec = bootstrapTimeoutSec()) {
    const url = `${this.prefix().replace(/\/$/, '')}/server-container-token/${action}/`;
    return postJson(url, body, timeoutSec, { tag: action });
  }

  // ── token lifecycle ────────────────────────────────────────────────────────

  async exchangeRefresh(accessTokenValue) {
    const body = {
      access_token: accessTokenValue,
      ...this._scopeFields(),
    };
    const biz = businessApiEndpointRaw();
    if (biz) body.business_api_endpoint = biz;
    const data = await this.post('exchange-refresh', body);
    const refresh = data && data.refresh_token;
    if (!refresh) throw new Error('exchange-refresh missing refresh_token');
    writeTokenStore({ task_id: loadScope().taskId, refresh_token: refresh });
    return String(refresh);
  }

  async refreshAccess(refreshToken) {
    const data = await this.post('refresh-access', {
      refresh_token: refreshToken,
      ...this._scopeFields(),
    });
    const at = data && data.access_token;
    if (!at) throw new Error('refresh-access missing access_token');
    this.env.ACCESS_TOKEN = String(at);
    writeTokenStore({
      task_id: loadScope().taskId,
      access_token: String(at),
      expires_at: String(data.expires_at || ''),
    });
    return String(at);
  }

  _scopeFields() {
    const out = {};
    if (this.env.COMMENT_ID) out.comment_id = String(this.env.COMMENT_ID);
    if (this.env.CONTAINER_NAME) out.container_name = String(this.env.CONTAINER_NAME);
    return out;
  }

  // ── bootstrap reads ────────────────────────────────────────────────────────

  async taskDetail() {
    return this.post('task-detail', { access_token: accessToken(), ...this._scopeFields() });
  }

  async repoCloneCredentials() {
    return this.post('repo-clone-credentials', { access_token: accessToken(), ...this._scopeFields() });
  }

  async featureParamsEnv() {
    return this.post('feature-params-env', { access_token: accessToken(), ...this._scopeFields() });
  }

  // ── progress / lifecycle ───────────────────────────────────────────────────

  async registerReachability({ serverUrl, businessApiEndpoint, publicIp, vscodeUrl }) {
    const body = reachabilityBody(this.env, { serverUrl, businessApiEndpoint, publicIp, vscodeUrl });
    if (!body.server_url || !body.business_api_endpoint) {
      throw new Error('register-reachability requires server_url and business_api_endpoint');
    }
    return this.post('register-reachability', body);
  }

  async bootProgress(progress, message, status = 'processing') {
    return this.post('boot-progress', {
      access_token: accessToken(),
      progress: Math.max(0, Math.min(99, Number(progress) || 0)),
      message: String(message || '').slice(0, 800),
      status,
      ...this._scopeFields(),
    });
  }

  async cloneProgress(progress, message, repoUrl, segment) {
    const body = cloneProgressBody(this.env, { progress, message, repoUrl, segment });
    return this.post('git-clone-progress', body);
  }

  async runtimeEvent(event, { level, message, phase, detail } = {}) {
    const body = runtimeEventBody(this.env, { event, level, message, phase, detail });
    try {
      return await this.post('runtime-event', body, 8);
    } catch {
      return null; // runtime events are soft-fail
    }
  }

  async layerGraphPush(snapshot) {
    const body = layerGraphBody(this.env, snapshot);
    try {
      return await this.post('layer-graph-push', body, 15);
    } catch {
      return null;
    }
  }

  async requestMachineRelease(opts = {}) {
    const body = releaseBody(this.env, opts);
    try {
      return await this.post('request-machine-release', body, 20);
    } catch {
      return null;
    }
  }

  // ── heartbeat loop ─────────────────────────────────────────────────────────

  heartbeatOnce(message = 'agent-qwen') {
    const body = heartbeatBody(this.env, {
      seq: ++this._heartbeatSeq,
      ack: this._saasAck,
      message,
    });
    return this.post('heartbeat', body, 14)
      .then((data) => {
        const seq = Number(data?.seq);
        if (Number.isFinite(seq) && seq >= 0) this._saasAck = Math.floor(seq);
        this._lastHeartbeatOk = true;
        return true;
      })
      .catch((e) => {
        this._lastHeartbeatOk = false;
        logWarn('heartbeat_failed', { detail: String(e?.message || e).slice(0, 300) });
        return false;
      });
  }

  startHeartbeatLoop() {
    if (['1', 'true', 'yes', 'on'].includes(String(this.env.QWEN_SKIP_SAAS_HEARTBEAT || '').toLowerCase())) {
      return () => {};
    }
    const sec = heartbeatIntervalSec();
    let failures = 0;
    const tick = () => {
      void this.heartbeatOnce('agent-qwen').then((ok) => {
        if (ok) {
          failures = 0;
          return;
        }
        failures += 1;
        if (failures === 1 || failures % 3 === 0) {
          logWarn('heartbeat_consecutive_failures', { failures });
        }
      });
    };
    const initial = setTimeout(() => {
      tick();
      this._heartbeatTimer = setInterval(tick, sec * 1000);
    }, 3000);
    logInfo('heartbeat_loop_started', { interval_sec: sec });
    return () => {
      clearTimeout(initial);
      if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    };
  }
}
