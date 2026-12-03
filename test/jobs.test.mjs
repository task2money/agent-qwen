import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-jobs-'));
process.env.STATE_ROOT = path.join(root, 'state');
process.env.LAYERS_ROOT = path.join(root, 'layers');
fs.mkdirSync(process.env.STATE_ROOT, { recursive: true });
fs.mkdirSync(process.env.LAYERS_ROOT, { recursive: true });

const { initLayerStore, emptyLayerId, createLayer, getLayer, listLayerRows, deleteLayerTree } = await import('../src/layers.mjs');
const { createJob, getJob, readSteps } = await import('../src/jobs.mjs');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function waitJob(id, timeoutMs = 10000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const job = getJob(id);
      if (job && ['succeeded', 'failed', 'interrupted'].includes(job.status)) return resolve(job);
      if (Date.now() - started > timeoutMs) return reject(new Error('job timeout'));
      setTimeout(tick, 50);
    };
    tick();
  });
}

test('createJob requires exactly one of parent_job_id / repo_layer_id', () => {
  initLayerStore();
  assert.throws(() => createJob({ command: 'x' }), /parent_job_id 或 repo_layer_id/);
  assert.throws(() => createJob({ command: 'x', parent_job_id: 'a', repo_layer_id: 'b' }), /parent_job_id 或 repo_layer_id/);
  assert.throws(() => createJob({ command: '' }), /command/);
});

test('parent job stacks a child layer and isolates writes', async () => {
  initLayerStore();
  const empty = emptyLayerId();
  const base = createLayer({ parentId: empty, name: 'base', kind: 'bootstrap' });
  fs.writeFileSync(path.join(base.dir, 'base.txt'), 'base\n');

  const parent = createJob({
    command: 'echo parent > parent.txt',
    command_kind: 'shell',
    repo_layer_id: base.layer_id,
  });
  const parentDone = await waitJob(parent.id);
  assert.equal(parentDone.status, 'succeeded');
  assert.ok(parent.layer_id !== base.layer_id, 'instruction stacks a new layer on repo_layer_id');
  const parentDir = getLayer(parent.layer_id).dir;
  assert.ok(fs.existsSync(path.join(parentDir, 'parent.txt')), 'write lands in the stacked job layer');
  assert.ok(fs.existsSync(path.join(parentDir, 'base.txt')), 'stacked layer copies the selected layer');
  assert.ok(!fs.existsSync(path.join(base.dir, 'parent.txt')), 'selected layer is not mutated');

  const child = createJob({
    command: 'echo child > child.txt',
    command_kind: 'shell',
    parent_job_id: parent.id,
  });
  const childDone = await waitJob(child.id);
  assert.equal(childDone.status, 'succeeded');
  assert.ok(child.layer_id !== parent.layer_id, 'child job gets a new layer');
  const childDir = getLayer(child.layer_id).dir;
  assert.ok(fs.existsSync(path.join(childDir, 'base.txt')), 'child layer copies parent content');
  assert.ok(fs.existsSync(path.join(childDir, 'child.txt')));
  assert.ok(!fs.existsSync(path.join(parentDir, 'child.txt')), 'child writes do not leak to parent');

  const steps = readSteps(child.id, {});
  assert.equal(steps.total_steps, 1);
  assert.equal(steps.steps[0].step_number, 1);
  assert.equal(steps.steps[0].status, 'completed');
  assert.match(fs.readFileSync(path.join(childDir, 'child.txt'), 'utf8'), /child/);

  const parentOfChild = getJob(child.id).parent_job_id;
  assert.equal(parentOfChild, parent.id);

  const deleted = deleteLayerTree(child.layer_id);
  assert.deepEqual(deleted, [child.layer_id]);
  assert.equal(listLayerRows().some((r) => r.layer_id === child.layer_id), false);
});

test('job failure records non-zero exit', async () => {
  initLayerStore();
  const empty = emptyLayerId();
  const layer = createLayer({ parentId: empty });
  const job = createJob({ command: 'exit 3', command_kind: 'shell', repo_layer_id: layer.layer_id });
  const done = await waitJob(job.id);
  assert.equal(done.status, 'failed');
  assert.equal(done.exit_code, 3);
});
