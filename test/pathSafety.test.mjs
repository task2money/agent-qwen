import test from 'node:test';
import assert from 'node:assert/strict';

import { safeRelPath, joinInside, isHiddenEntry } from '../src/pathSafety.mjs';

test('safeRelPath accepts nested posix paths', () => {
  assert.equal(safeRelPath('src/a.js'), 'src/a.js');
  assert.equal(safeRelPath('./src/a.js'), 'src/a.js');
  assert.equal(safeRelPath('src\\a.js'), 'src/a.js');
});

test('safeRelPath rejects traversal and absolute paths', () => {
  assert.throws(() => safeRelPath('../etc/passwd'));
  assert.throws(() => safeRelPath('a/../../b'));
  assert.throws(() => safeRelPath('/etc/passwd'));
  assert.throws(() => safeRelPath(''));
});

test('joinInside stays inside root', () => {
  assert.equal(joinInside('/root', 'a/b'), '/root/a/b');
  assert.throws(() => joinInside('/root', '../x'));
});

test('isHiddenEntry skips heavy dirs', () => {
  assert.equal(isHiddenEntry('node_modules'), true);
  assert.equal(isHiddenEntry('.git'), true);
  assert.equal(isHiddenEntry('src'), false);
});
