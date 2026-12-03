import test from 'node:test';
import assert from 'node:assert/strict';

import {
  heartbeatBody,
  cloneProgressBody,
  runtimeEventBody,
  layerGraphBody,
  releaseBody,
  reachabilityBody,
} from '../src/saasPayloads.mjs';

const env = { ACCESS_TOKEN: 'tok', COMMENT_ID: 'cmt', CONTAINER_NAME: 'box' };

test('heartbeatBody includes seq, ack and scope', () => {
  const b = heartbeatBody(env, { seq: 3, ack: 2, message: 'alive' });
  assert.deepEqual(b, {
    access_token: 'tok',
    seq: 3,
    ack: 2,
    message: 'alive',
    comment_id: 'cmt',
    container_name: 'box',
  });
});

test('cloneProgressBody carries segment and repo url', () => {
  const b = cloneProgressBody(env, { progress: 42, message: 'cloning', repoUrl: 'git@x:a/b.git', segment: { phase: 'bootstrap', index: 1, total: 2 } });
  assert.equal(b.progress, 42);
  assert.equal(b.repo_url, 'git@x:a/b.git');
  assert.deepEqual(b.segment, { phase: 'bootstrap', index: 1, total: 2 });
  assert.equal(b.comment_id, 'cmt');
});

test('runtimeEventBody clamps long message', () => {
  const b = runtimeEventBody(env, { event: 'BOOTSTRAP_PHASE', level: 'info', message: 'x'.repeat(2000) });
  assert.equal(b.event, 'BOOTSTRAP_PHASE');
  assert.ok(b.message.length <= 800);
});

test('layerGraphBody normalizes arrays', () => {
  const b = layerGraphBody(env, null);
  assert.deepEqual(b.layers, []);
  assert.deepEqual(b.jobs, []);
  assert.equal(b.access_token, 'tok');
});

test('releaseBody defaults terminal kind', () => {
  const b = releaseBody(env, {});
  assert.equal(b.terminal_kind, 'cancelled');
  assert.equal(b.reason, 'task_status_cancelled');
});

test('reachabilityBody computes urls and scope', () => {
  const b = reachabilityBody(env, {
    serverUrl: 'http://1.2.3.4:8765',
    businessApiEndpoint: 'http://1.2.3.4:8765/api',
    publicIp: '1.2.3.4',
  });
  assert.equal(b.server_url, 'http://1.2.3.4:8765');
  assert.equal(b.public_ip, '1.2.3.4');
  assert.equal(b.comment_id, 'cmt');
});
