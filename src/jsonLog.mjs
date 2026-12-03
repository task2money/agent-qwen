const REDACT_KEYS = /access_token|refresh_token|api_key|authorization|password|secret|token$/i;

export function redactValue(key, value) {
  if (REDACT_KEYS.test(String(key || ''))) {
    const s = String(value ?? '');
    return s ? `(redacted len=${s.length})` : '';
  }
  return value;
}

export function redactObject(obj, depth = 0) {
  if (depth > 4 || obj == null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map((v) => redactObject(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = typeof v === 'object' && v !== null ? redactObject(v, depth + 1) : redactValue(k, v);
  }
  return out;
}

export function logJson(level, event, fields = {}) {
  const line = {
    ts: new Date().toISOString(),
    level,
    event,
    ...redactObject(fields),
  };
  const text = JSON.stringify(line);
  if (level === 'error') console.error(text);
  else console.log(text);
}

export function logInfo(event, fields) {
  logJson('info', event, fields);
}

export function logWarn(event, fields) {
  logJson('warn', event, fields);
}

export function logError(event, fields) {
  logJson('error', event, fields);
}
