import { parseTaskApiEndpoint } from './scope.mjs';

export function envStr(name, fallback = '') {
  const v = process.env[name];
  return v == null || String(v).trim() === '' ? fallback : String(v).trim();
}

export function envInt(name, fallback) {
  const raw = envStr(name);
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

export function envBool(name, fallback = false) {
  const raw = envStr(name).toLowerCase();
  if (!raw) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw);
}

export function port() {
  return envInt('PORT', 8765);
}

export function accessToken() {
  return envStr('ACCESS_TOKEN');
}

export function commentId() {
  return envStr('COMMENT_ID');
}

export function containerName() {
  return envStr('CONTAINER_NAME');
}

export function publicIp() {
  return (
    envStr('PUBLIC_IP') ||
    envStr('TASKAPP_PUBLIC_IP') ||
    envStr('TRAE_PUBLIC_IP') ||
    envStr('QWEN_PUBLIC_IP')
  );
}

export function hostHttpPort() {
  return envInt('HOST_HTTP_PORT', envInt('TRAE_HOST_HTTP_PORT', port()));
}

export function businessApiEndpointRaw() {
  return envStr('BusinessApiEndPoint') || envStr('BUSINESS_API_ENDPOINT');
}

export function taskApiEndpointRaw() {
  return envStr('TaskApiEndPoint') || envStr('TASK_API_ENDPOINT');
}

/** @returns {{origin:string,prefix:string,tenantId:string,workspaceId:string,taskId:string,commentId:string}} */
export function loadScope() {
  const raw = taskApiEndpointRaw();
  if (!raw) throw new Error('TaskApiEndPoint/TASK_API_ENDPOINT empty');
  return parseTaskApiEndpoint(raw, process.env);
}

export function bootstrapTimeoutSec() {
  return envInt('TASK_API_BOOTSTRAP_TIMEOUT_SEC', 15);
}

export function heartbeatIntervalSec() {
  return Math.max(5, envInt('QWEN_AGENT_HEARTBEAT_INTERVAL_SEC', 20));
}

export function layerGraphPushIntervalSec() {
  return Math.max(10, envInt('QWEN_AGENT_LAYER_GRAPH_PUSH_INTERVAL_SEC', 30));
}

export function qwenCodeBin() {
  return envStr('QWEN_CODE_BIN', 'qwen');
}

export function qwenMaxWallTime() {
  return envStr('QWEN_MAX_WALL_TIME', '');
}

export function taskAgentMaxSteps() {
  return envInt('TASK_AGENT_MAX_STEPS', 200);
}
