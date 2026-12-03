/**
 * Translate the platform's feature-params env into qwen-code settings.json.
 *
 * Platform:
 *   TASK_LLM_PROVIDERS_JSON = [{provider, api_key, base_url, supported_models, use_sub_token}]
 *   TASK_AGENT_MODEL, TASK_AGENT_MODEL_PROVIDER
 *
 * qwen-code:
 *   modelProviders.<protocol> = [{id, baseUrl, envKey}]
 *   security.auth.selectedType = protocol
 *   model.name = model id, model.baseUrl disambiguates duplicate ids
 *
 * Credentials never land in settings.json: envKey points at a process env var
 * exported by the runtime (see featureParams.applyFeatureParamsEnv).
 */

export function providerEnvKey(index) {
  return `TASK_PROVIDER_API_KEY_${index}`;
}

function protocolForProvider(name) {
  const p = String(name || '').trim().toLowerCase();
  if (p === 'anthropic') return 'anthropic';
  return 'openai';
}

function normalizeModels(raw) {
  if (typeof raw === 'string') {
    return raw
      .replace(/\r/g, '\n')
      .split(/[\n,]/)
      .map((m) => m.trim())
      .filter(Boolean);
  }
  if (Array.isArray(raw)) {
    return raw.map((m) => String(m || '').trim()).filter(Boolean);
  }
  return [];
}

function parseProviders(rawJson) {
  const text = String(rawJson || '').trim();
  if (!text) return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`TASK_LLM_PROVIDERS_JSON is not valid JSON: ${e.message}`);
  }
  if (!Array.isArray(parsed)) throw new Error('TASK_LLM_PROVIDERS_JSON must be a JSON array');
  return parsed.filter((p) => p && typeof p === 'object');
}

/**
 * @param {Record<string,string>} env feature-params env (strings)
 * @param {NodeJS.ProcessEnv} [processEnv]
 * @returns {{settings: object, env: Record<string,string>, modelName: string, provider: string}}
 */
export function buildQwenSettings(env = {}, processEnv = process.env) {
  const providers = parseProviders(env.TASK_LLM_PROVIDERS_JSON);
  const exports = {};
  const settings = {
    modelProviders: {},
    security: { auth: { selectedType: 'openai' } },
    model: {},
    tools: { approvalMode: 'yolo' },
  };

  const entries = [];
  providers.forEach((p, i) => {
    const providerName = String(p.provider || '').trim() || `provider${i}`;
    const baseUrl = String(p.base_url || '').trim();
    const apiKey = String(p.api_key || '').trim();
    const models = normalizeModels(p.supported_models);
    if (!baseUrl || !models.length) return;
    const envKey = providerEnvKey(i);
    if (apiKey) exports[envKey] = apiKey;
    const protocol = protocolForProvider(providerName);
    for (const model of models) {
      const entry = { id: model, name: `${model} (${providerName})`, baseUrl, envKey };
      if (!settings.modelProviders[protocol]) settings.modelProviders[protocol] = [];
      settings.modelProviders[protocol].push(entry);
      entries.push({ ...entry, protocol, provider: providerName });
    }
  });

  const wantedModel = String(env.TASK_AGENT_MODEL || '').trim();
  const wantedProvider = String(env.TASK_AGENT_MODEL_PROVIDER || '').trim().toLowerCase();
  let selected =
    entries.find(
      (e) => e.id === wantedModel && (!wantedProvider || e.provider.toLowerCase() === wantedProvider),
    ) || null;
  if (!selected) selected = entries.find((e) => e.id === wantedModel) || null;
  if (!selected) selected = entries[0] || null;

  if (selected) {
    settings.security.auth.selectedType = selected.protocol;
    settings.model.name = selected.id;
    settings.model.baseUrl = selected.baseUrl;
    return { settings, env: exports, modelName: selected.id, provider: selected.provider };
  }

  // Fallback: plain OPENAI_* env (local dev / operator-supplied key).
  const apiKey = String(env.OPENAI_API_KEY || processEnv.OPENAI_API_KEY || '').trim();
  const baseUrl = String(env.OPENAI_BASE_URL || processEnv.OPENAI_BASE_URL || '').trim();
  const model = String(env.OPENAI_MODEL || processEnv.OPENAI_MODEL || '').trim();
  if (apiKey) {
    const entry = { id: model || 'gpt-4.1', baseUrl: baseUrl || undefined, envKey: 'OPENAI_API_KEY' };
    settings.modelProviders.openai = [entry];
    settings.security.auth.selectedType = 'openai';
    settings.model.name = entry.id;
    if (entry.baseUrl) settings.model.baseUrl = entry.baseUrl;
    return { settings, env: exports, modelName: entry.id, provider: 'openai' };
  }

  return { settings, env: exports, modelName: '', provider: '' };
}
