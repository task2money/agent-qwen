import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

import { buildQwenSettings } from './qwenSettings.mjs';
import { logInfo, logWarn } from './jsonLog.mjs';
import { stateRoot } from './paths.mjs';

export function qwenHome() {
  return process.env.QWEN_HOME || '/app/qwen-home';
}

/** Write env values into process.env so spawned qwen processes inherit them. */
export function applyFeatureParamsEnv(envMap, target = process.env) {
  const applied = [];
  if (envMap == null || typeof envMap !== 'object') return applied;
  for (const [rawKey, value] of Object.entries(envMap)) {
    const key = String(rawKey || '').trim();
    if (!key) continue;
    target[key] = String(value ?? '');
    applied.push(key);
  }
  return applied.sort();
}

function readJsonFile(file) {
  try {
    if (!fs.existsSync(file)) return {};
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
}

/**
 * Build ~/.qwen/settings.json from feature params and persist it.
 * Secrets are exported to process.env only; the file keeps envKey references.
 */
export function persistQwenSettings(envMap = {}, { home = qwenHome(), processEnv = process.env } = {}) {
  const { settings, env: secretEnv, modelName, provider } = buildQwenSettings(envMap, processEnv);
  for (const [k, v] of Object.entries(secretEnv)) processEnv[k] = v;

  const file = path.join(home, 'settings.json');
  fs.mkdirSync(home, { recursive: true });
  const existing = readJsonFile(file);
  const merged = {
    ...existing,
    modelProviders: { ...(existing.modelProviders || {}), ...settings.modelProviders },
    security: {
      ...(existing.security || {}),
      auth: { ...((existing.security || {}).auth || {}), ...settings.security.auth },
    },
    model: { ...(existing.model || {}), ...settings.model },
    tools: { ...(existing.tools || {}), ...settings.tools },
  };
  fs.writeFileSync(file, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  logInfo('qwen_settings_written', { file, model: modelName, provider });
  return { file, settings: merged, modelName, provider, envKeys: Object.keys(secretEnv) };
}

function providersForDisplay(envMap) {
  const text = String(envMap.TASK_LLM_PROVIDERS_JSON || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((p) => ({
      provider: String(p?.provider || ''),
      base_url: String(p?.base_url || ''),
      models: Array.isArray(p?.supported_models)
        ? p.supported_models.map(String)
        : String(p?.supported_models || '')
            .split(/[\n,]/)
            .map((x) => x.trim())
            .filter(Boolean),
    }));
  } catch {
    return [];
  }
}

export function serviceConfigYaml(envMap = {}) {
  const doc = {
    runtime: 'qwen-agent',
    model: {
      name: String(envMap.TASK_AGENT_MODEL || ''),
      provider: String(envMap.TASK_AGENT_MODEL_PROVIDER || ''),
      max_steps: String(envMap.TASK_AGENT_MAX_STEPS || ''),
    },
    providers: providersForDisplay(envMap),
  };
  return YAML.stringify(doc);
}

export function persistServiceConfig(envMap = {}) {
  try {
    const file = path.join(stateRoot(), 'service_config.yaml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, serviceConfigYaml(envMap));
    return file;
  } catch (e) {
    logWarn('service_config_write_failed', { detail: String(e?.message || e) });
    return '';
  }
}
