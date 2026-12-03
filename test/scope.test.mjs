import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseTaskApiEndpoint,
  buildTaskCloudPrefix,
  parseScopedApiPath,
  scopeFields,
} from '../src/scope.mjs';

const BASE = 'https://api.example.com/api/tenant/t1/workspace/w1/task/task1/comment/c1/cloud';

test('parseTaskApiEndpoint parses canonical cloud prefix', () => {
  const s = parseTaskApiEndpoint(BASE);
  assert.equal(s.origin, 'https://api.example.com');
  assert.equal(s.tenantId, 't1');
  assert.equal(s.workspaceId, 'w1');
  assert.equal(s.taskId, 'task1');
  assert.equal(s.commentId, 'c1');
  assert.equal(s.prefix, BASE);
});

test('parseTaskApiEndpoint rebuilds prefix from origin+scope env', () => {
  const s = parseTaskApiEndpoint('https://api.example.com', {
    tenantId: 't9',
    workspaceId: 'w9',
    taskId: 'k9',
    commentId: 'c9',
  });
  assert.equal(s.prefix, 'https://api.example.com/api/tenant/t9/workspace/w9/task/k9/comment/c9/cloud');
});

test('parseTaskApiEndpoint tolerates task-detail page URL', () => {
  const s = parseTaskApiEndpoint(
    'https://app.example.com/api/tenant/t1/workspace/w1/task-detail/task1/',
    { commentId: 'c1' },
  );
  assert.equal(s.tenantId, 't1');
  assert.equal(s.workspaceId, 'w1');
  assert.equal(s.taskId, 'task1');
  assert.equal(s.commentId, 'c1');
  assert.equal(s.prefix, 'https://app.example.com/api/tenant/t1/workspace/w1/task/task1/comment/c1/cloud');
});

test('parseTaskApiEndpoint keeps non-api prefix paths', () => {
  const s = parseTaskApiEndpoint('https://gw.example.com/prefix/api/tenant/t/workspace/w/task/k/comment/c/cloud');
  assert.equal(s.prefix, 'https://gw.example.com/prefix/api/tenant/t/workspace/w/task/k/comment/c/cloud');
});

test('buildTaskCloudPrefix requires scope', () => {
  assert.throws(() => buildTaskCloudPrefix('https://x.example.com', {}), /missing/i);
});

test('parseScopedApiPath rewrites gateway scoped paths', () => {
  assert.equal(
    parseScopedApiPath('/api/tenant/t1/workspace/w1/task/k1/layers/abc/files'),
    '/api/layers/abc/files',
  );
  assert.equal(
    parseScopedApiPath('/api/tenant/t1/workspace/w1/task/k1/cloud/compute/container-layers-empty-root'),
    '/api/tenant/t1/workspace/w1/task/k1/cloud/compute/container-layers-empty-root',
  );
  assert.equal(parseScopedApiPath('/api/jobs'), '/api/jobs');
  assert.equal(parseScopedApiPath('/api/tenant/t1'), '/api/tenant/t1');
});

test('scopeFields includes comment and container when set', () => {
  const f = scopeFields({ COMMENT_ID: 'c1', CONTAINER_NAME: 'box' });
  assert.deepEqual(f, { comment_id: 'c1', container_name: 'box' });
  assert.deepEqual(scopeFields({}), {});
});
