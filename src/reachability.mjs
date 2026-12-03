import {
  businessApiEndpointRaw,
  hostHttpPort,
  publicIp,
  taskApiEndpointRaw,
  envBool,
} from './config.mjs';
import { logInfo } from './jsonLog.mjs';

function isLoopback(host) {
  const h = String(host || '').trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '0.0.0.0';
}

function baseNoApi(raw) {
  const u = new URL(raw);
  let p = String(u.pathname || '').replace(/\/+$/, '');
  if (p.toLowerCase().endsWith('/api')) p = p.slice(0, -4);
  return `${u.origin}${p}`;
}

/**
 * Resolve the addresses the platform should use to reach this container.
 * Public IP is only taken from injected env / a non-loopback business endpoint;
 * never probed from the network.
 */
export function computeReachability(env = process.env) {
  const port = hostHttpPort();
  const bizRaw = businessApiEndpointRaw();
  let publicIpValue = publicIp() || null;
  let serverUrl = '';
  let businessApiEndpoint = '';

  if (bizRaw) {
    try {
      const u = new URL(/^[a-z]+:\/\//i.test(bizRaw) ? bizRaw : `http://${bizRaw}`);
      if (!u.port) u.port = String(port);
      const host = String(u.hostname || '').toLowerCase();
      if (!publicIpValue && !isLoopback(host) && (u.hostname.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(host))) {
        publicIpValue = host;
      }
      if (!isLoopback(host)) {
        serverUrl = baseNoApi(u.href);
        businessApiEndpoint = `${serverUrl}/api`;
      }
    } catch {
      /* ignore malformed business endpoint; fall through */
    }
  }

  if (!serverUrl) {
    const ip = publicIpValue;
    if (!ip) return null;
    const auth = ip.includes(':') && !ip.startsWith('[') ? `[${ip}]` : ip;
    serverUrl = `http://${auth}:${port}`;
    businessApiEndpoint = `${serverUrl}/api`;
  }

  // When SaaS runs on the same host, probes go through loopback.
  const taskApi = taskApiEndpointRaw();
  let colocated = envBool('QWEN_AGENT_SAAS_COLOCATED', envBool('TRAE_SAAS_COLOCATED', false));
  if (!colocated && taskApi) {
    try {
      const u = new URL(/^[a-z]+:\/\//i.test(taskApi) ? taskApi : `http://${taskApi}`);
      colocated = isLoopback(u.hostname);
    } catch {
      /* not loopback */
    }
  }
  if (colocated) {
    serverUrl = `http://127.0.0.1:${port}`;
    businessApiEndpoint = `${serverUrl}/api`;
  }

  let vscodeUrl = '';
  if (envBool('CODE_SERVER_ENABLED', false) && publicIpValue) {
    const vport = parseInt(env.CODE_SERVER_PORT || env.TRAE_HOST_VSCODE_PORT || '8888', 10) || 8888;
    const auth = publicIpValue.includes(':') && !publicIpValue.startsWith('[') ? `[${publicIpValue}]` : publicIpValue;
    vscodeUrl = `http://${auth}:${vport}`;
  }

  logInfo('reachability_resolved', { serverUrl, businessApiEndpoint, publicIp: publicIpValue, colocated });
  return { serverUrl, businessApiEndpoint, publicIp: publicIpValue, vscodeUrl };
}
