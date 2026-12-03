import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeRepoUrlForHttpsClone,
  resolveRepoCloneCredential,
  buildHttpAuthFromRepoCredential,
  gitAskpassScript,
} from '../src/gitCredential.mjs';

const creds = {
  'git@github.com:acme/app.git': {
    ephemeral_oauth_access_token: 'tok-1',
    provider: 'github',
    https_clone_url: 'https://github.com/acme/app.git',
  },
  'https://gitlab.example.com/team/svc.git': {
    ephemeral_oauth_access_token: 'tok-2',
    provider: 'gitlab',
  },
};

test('resolveRepoCloneCredential matches exact and canonical keys', () => {
  assert.equal(resolveRepoCloneCredential(creds, 'git@github.com:acme/app.git').provider, 'github');
  assert.equal(
    resolveRepoCloneCredential(creds, 'https://github.com/acme/app').ephemeral_oauth_access_token,
    'tok-1',
  );
  assert.equal(resolveRepoCloneCredential(creds, 'https://unknown.example/x/y.git'), null);
});

test('normalizeRepoUrlForHttpsClone converts scp-style ssh urls', () => {
  assert.equal(
    normalizeRepoUrlForHttpsClone('git@github.com:acme/app.git'),
    'https://github.com/acme/app.git',
  );
  assert.equal(
    normalizeRepoUrlForHttpsClone('ssh://git@gitlab.example.com/team/svc.git'),
    'https://gitlab.example.com/team/svc.git',
  );
  assert.equal(
    normalizeRepoUrlForHttpsClone('git@github.com:acme/app.git', { httpsCloneUrl: 'https://mirror.example/app.git' }),
    'https://mirror.example/app.git',
  );
});

test('buildHttpAuthFromRepoCredential picks provider username then url owner', () => {
  assert.deepEqual(
    buildHttpAuthFromRepoCredential(creds['git@github.com:acme/app.git'], 'git@github.com:acme/app.git'),
    { username: 'x-access-token', password: 'tok-1' },
  );
  assert.deepEqual(
    buildHttpAuthFromRepoCredential(creds['https://gitlab.example.com/team/svc.git']),
    { username: 'oauth2', password: 'tok-2' },
  );
  assert.equal(buildHttpAuthFromRepoCredential(null), null);
});

test('gitAskpassScript answers username and password prompts', () => {
  const script = gitAskpassScript();
  assert.match(script, /sername/);
  assert.match(script, /assword/);
  assert.match(script, /GIT_HTTP_USERNAME/);
  assert.match(script, /GIT_HTTP_PASSWORD/);
});
