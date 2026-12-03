import test from 'node:test';
import assert from 'node:assert/strict';

import { buildQwenSettings, providerEnvKey } from '../src/qwenSettings.mjs';

const providers = [
  {
    provider: 'deepseek',
    api_key: 'sk-aaa',
    base_url: 'https://api.deepseek.com/v1',
    supported_models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    provider: 'openai',
    api_key: 'sk-bbb',
    base_url: 'https://api.openai.com/v1',
    supported_models: 'gpt-4.1, gpt-4.1-mini',
  },
];

test('providerEnvKey is stable and filesystem/environment safe', () => {
  assert.equal(providerEnvKey(0), 'TASK_PROVIDER_API_KEY_0');
  assert.equal(providerEnvKey(3), 'TASK_PROVIDER_API_KEY_3');
});

test('buildQwenSettings maps providers and selects agent model', () => {
  const { settings, env, modelName } = buildQwenSettings({
    TASK_LLM_PROVIDERS_JSON: JSON.stringify(providers),
    TASK_AGENT_MODEL: 'deepseek-chat',
    TASK_AGENT_MODEL_PROVIDER: 'deepseek',
  });
  assert.equal(modelName, 'deepseek-chat');
  assert.equal(env.TASK_PROVIDER_API_KEY_0, 'sk-aaa');
  assert.equal(env.TASK_PROVIDER_API_KEY_1, 'sk-bbb');
  const openai = settings.modelProviders.openai;
  assert.equal(openai.length, 4);
  const ds = openai.find((m) => m.id === 'deepseek-chat');
  assert.equal(ds.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(ds.envKey, 'TASK_PROVIDER_API_KEY_0');
  assert.equal(settings.model.name, 'deepseek-chat');
  assert.equal(settings.model.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(settings.security.auth.selectedType, 'openai');
});

test('buildQwenSettings falls back to env OPENAI_*', () => {
  const { settings, modelName } = buildQwenSettings(
    {},
    { OPENAI_API_KEY: 'sk-local', OPENAI_BASE_URL: 'http://host.docker.internal:11434/v1', OPENAI_MODEL: 'qwen3-coder' },
  );
  assert.equal(modelName, 'qwen3-coder');
  assert.equal(settings.modelProviders.openai[0].id, 'qwen3-coder');
  assert.equal(settings.modelProviders.openai[0].baseUrl, 'http://host.docker.internal:11434/v1');
  assert.equal(settings.modelProviders.openai[0].envKey, 'OPENAI_API_KEY');
});

test('buildQwenSettings keeps anthropic protocol for anthropic providers', () => {
  const { settings } = buildQwenSettings({
    TASK_LLM_PROVIDERS_JSON: JSON.stringify([
      { provider: 'anthropic', api_key: 'sk-ant', base_url: 'https://api.anthropic.com', supported_models: ['claude-x'] },
    ]),
    TASK_AGENT_MODEL: 'claude-x',
    TASK_AGENT_MODEL_PROVIDER: 'anthropic',
  });
  assert.equal(settings.modelProviders.anthropic.length, 1);
  assert.equal(settings.modelProviders.anthropic[0].id, 'claude-x');
  assert.equal(settings.security.auth.selectedType, 'anthropic');
});

test('buildQwenSettings rejects invalid providers json', () => {
  assert.throws(() =>
    buildQwenSettings({ TASK_LLM_PROVIDERS_JSON: '{oops' }),
  );
});
