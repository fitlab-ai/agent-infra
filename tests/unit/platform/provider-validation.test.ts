import test from 'node:test';
import assert from 'node:assert/strict';

import { validatePlatformProvider } from '../../../lib/platform/provider-contract.ts';
import { invokeProviderOperation, providerErrorRetryable, wrapProviderOperations } from '../../../lib/platform/provider-validation.ts';
import { serializeResourceIdentity } from '../../../lib/platform/resource-identity.ts';

void test('provider invocation maps throws and malformed envelopes to stable failures', async () => {
  const thrown = await invokeProviderOperation('trae', 'issues.inspect', () => { return Promise.reject(new Error('secret token')); }, (value) => value as never);
  assert.equal(thrown.ok, false);
  if (!thrown.ok) {
    assert.equal(thrown.error.code, 'PLATFORM_PROVIDER_OPERATION_FAILED');
    assert.equal(thrown.error.providerType, 'trae');
    assert.equal(thrown.error.phase, 'issues.inspect');
    assert.doesNotMatch(thrown.error.message, /secret token/);
  }

  const envelope = await invokeProviderOperation('trae', 'issues.inspect', () => (Promise.resolve({ ok: true, value: null })), () => { throw new Error('invalid snapshot'); });
  assert.equal(envelope.ok, false);
  if (!envelope.ok) assert.equal(envelope.error.code, 'PLATFORM_PROVIDER_RESULT_INVALID');
});

void test('provider invocation rejects extra fields in result and error envelopes', async () => {
  const success = await invokeProviderOperation('trae', 'issues.inspect', () => (Promise.resolve({
    ok: true, value: { id: 'issue-1' }, extra: true
  })), (value) => value as never);
  assert.equal(success.ok, false);
  if (!success.ok) assert.equal(success.error.code, 'PLATFORM_PROVIDER_RESULT_INVALID');

  const failure = await invokeProviderOperation('trae', 'issues.inspect', () => (Promise.resolve({
    ok: false, error: { code: 'REMOTE_BUSY', message: 'try later', detail: 'unexpected' }
  })), (value) => value as never);
  assert.equal(failure.ok, false);
  if (!failure.ok) assert.equal(failure.error.code, 'PLATFORM_PROVIDER_RESULT_INVALID');
});

void test('provider errors expose code and message while request retry policy stays internal', async () => {
  const result = await invokeProviderOperation('trae', 'issues.inspect', () => (Promise.resolve({ ok: false, error: { code: 'REMOTE_BUSY', message: 'try later' } })), (value) => value as never);
  assert.deepEqual(result, { ok: false, error: { code: 'REMOTE_BUSY', message: 'Platform provider is temporarily busy', retryable: true, providerType: 'trae', phase: 'issues.inspect' } });
  assert.equal(providerErrorRetryable('REMOTE_BUSY'), true);
  assert.equal(providerErrorRetryable('PERMISSION_DENIED'), false);
});

void test('provider metadata is sorted by identity and rejects duplicate identities', async () => {
  const metadata = {
    repository: { identity: { kind: 'id', value: 'repo' }, name: 'project', url: null },
    labels: [
      { identity: { kind: 'key', value: 'b' }, name: 'B' },
      { identity: { kind: 'key', value: 'a' }, name: 'A' }
    ],
    milestones: [], issueTypes: [], fields: []
  };
  const provider = wrapProviderOperations({
    type: 'trae', contractVersion: 2, identity: { issue: 'id' },
    context: { resolve() { return Promise.resolve({ ok: true, value: { type: 'trae', scope: { id: 'scope' }, currentUser: null, capabilities: { authenticated: true, comment: false, triage: false, push: false, admin: false }, authenticated: true } }); } },
    issues: {
      describeRepository() { return Promise.resolve({ ok: true, value: metadata }); },
      inspect() { return Promise.resolve({ ok: false, error: { code: 'UNUSED', message: 'unused' } }); },
      create() { return Promise.resolve({ ok: false, error: { code: 'UNUSED', message: 'unused' } }); },
      update() { return Promise.resolve({ ok: false, error: { code: 'UNUSED', message: 'unused' } }); }
    }
  } as never);
  const sorted = await provider.issues!.describeRepository({} as never);
  assert.equal(sorted.ok, true);
  if (sorted.ok) assert.deepEqual(sorted.value.labels.map((entry) => entry.name), ['A', 'B']);

  metadata.labels.push({ identity: { kind: 'key', value: 'a' }, name: 'duplicate' });
  const duplicate = await provider.issues!.describeRepository({} as never);
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.equal(duplicate.error.code, 'PLATFORM_PROVIDER_RESULT_INVALID');
});

void test('provider groups require a primary identity declaration for their resources', () => {
  const noop = () => ({ ok: true, value: {} });
  const result = validatePlatformProvider({
    type: 'trae',
    contractVersion: 2,
    context: { resolve: noop },
    issues: { inspect: noop, create: noop, update: noop, describeRepository: noop }
  }, 'trae');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'PLATFORM_PROVIDER_CONTRACT_INVALID');
});

void test('provider identity serialization is canonical and declarations cover operation resource closure', () => {
  const left = { value: 'issue-42', kind: 'id' } as const;
  const right = { kind: 'id', value: 'issue-42' } as const;
  assert.equal(serializeResourceIdentity(left), '{"kind":"id","value":"issue-42"}');
  assert.equal(serializeResourceIdentity(left), serializeResourceIdentity(right));

  const noop = () => ({ ok: true, value: {} });
  const result = validatePlatformProvider({
    type: 'trae',
    contractVersion: 2,
    identity: { comment: 'id' },
    context: { resolve: noop },
    comments: { list: noop, write: noop, delete: noop }
  }, 'trae');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'PLATFORM_PROVIDER_CONTRACT_INVALID');
});

void test('verification providers only declare identities consumed by verification', () => {
  const noop = () => ({ ok: true, value: {} });
  const result = validatePlatformProvider({
    type: 'trae',
    contractVersion: 2,
    identity: { issue: 'id', 'pull-request': 'id' },
    context: { resolve: noop },
    verification: { fetchRemoteFacts: noop }
  }, 'trae');
  assert.equal(result.ok, true);
});

void test('provider result validation rejects duplicate nested options, mismatched identities, and missing release identities', async () => {
  const metadata = {
    repository: { identity: { kind: 'id', value: 'repo' }, name: 'project', url: null },
    labels: [], milestones: [], issueTypes: [],
    fields: [{
      identity: { kind: 'id', value: 'field' }, name: 'Status', kind: 'single-select',
      options: [
        { identity: { kind: 'id', value: 'open' }, name: 'Open' },
        { identity: { kind: 'id', value: 'open' }, name: 'Duplicate' }
      ]
    }]
  };
  const issue = {
    id: 'issue-1', identity: { kind: 'id', value: 'issue-1' }, number: 1, title: '', body: '', state: 'open',
    labels: [], assignees: [], milestone: null, fields: {}
  };
  const provider = wrapProviderOperations({
    type: 'trae', contractVersion: 2,
    identity: { issue: 'number', 'pull-request': 'id', release: 'key' },
    context: { resolve() { return Promise.resolve({ ok: true, value: {} }); } },
    issues: {
      describeRepository() { return Promise.resolve({ ok: true, value: metadata }); },
      inspect() { return Promise.resolve({ ok: true, value: issue }); },
      create() { return Promise.resolve({ ok: true, value: { remoteId: 'issue-1', changed: false } }); },
      update() { return Promise.resolve({ ok: true, value: { remoteId: 'issue-1', changed: false } }); }
    },
    releases: {
      inspect() { return Promise.resolve({ ok: false, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }); },
      create() { return Promise.resolve({ ok: true, value: { remoteId: 'release-1', changed: false } }); },
      update() { return Promise.resolve({ ok: true, value: { remoteId: 'release-1', changed: false } }); },
      reconcileMilestones() { return Promise.resolve({ ok: true, value: { changed: false, created: [], closed: [] } }); },
      publishNotes() { return Promise.resolve({ ok: true, value: { remoteId: 'notes-1', changed: false } }); },
      collectNotes() {
        return Promise.resolve({
          ok: true,
          value: {
            history: [],
            commits: [],
            mergedPullRequests: [{ id: 'pr-1', state: 'merged', title: '', body: '' }]
          }
        });
      }
    }
  } as never);

  const duplicateOptions = await provider.issues!.describeRepository({} as never);
  assert.equal(duplicateOptions.ok, false);
  if (!duplicateOptions.ok) assert.equal(duplicateOptions.error.code, 'PLATFORM_PROVIDER_RESULT_INVALID');

  const mismatchedIdentity = await provider.issues!.inspect({} as never);
  assert.equal(mismatchedIdentity.ok, false);
  if (!mismatchedIdentity.ok) assert.equal(mismatchedIdentity.error.code, 'PLATFORM_PROVIDER_RESULT_INVALID');

  const missingReleaseIdentity = await provider.releases!.collectNotes({} as never);
  assert.equal(missingReleaseIdentity.ok, false);
  if (!missingReleaseIdentity.ok) assert.equal(missingReleaseIdentity.error.code, 'PLATFORM_PROVIDER_RESULT_INVALID');
});

void test('release-note facts validate v2 authors and nested PR issue relations', async () => {
  let resolution = 'platform-user';
  const provider = wrapProviderOperations({
    type: 'trae', contractVersion: 2,
    identity: { release: 'key', 'pull-request': 'number', issue: 'number' },
    context: { resolve() { return Promise.resolve({ ok: true, value: {} }); } },
    releases: {
      collectNotes() {
        return Promise.resolve({ ok: true, value: {
          history: [
            { tag: 'v0.9.0', body: 'Recent body', url: null },
            { tag: 'v0.10.0', body: 'Older body', url: null }
          ],
          commits: [{ sha: 'abc', url: null, pullRequestNumbers: [], authors: [
            { name: 'Author', login: 'author', bot: false, resolution }
          ] }],
          mergedPullRequests: [{
            id: '7', identity: { kind: 'number', value: 7 }, number: 7,
            title: 'fix: facts', body: '', mergedAt: '2026-09-01T12:00:00Z',
            displayUrl: 'https://example/pull/7', labels: [],
            author: { name: 'PR author', login: 'pr-author', bot: false, resolution: 'platform-user' },
            closingIssues: [{
              id: '7', identity: { kind: 'number', value: 7 }, number: 7,
              title: 'Issue', displayUrl: 'https://example/issues/7',
              author: { name: 'Reporter', login: 'reporter', bot: false, resolution: 'platform-user' }
            }]
          }]
        } });
      }
    }
  } as never);
  const valid = await provider.releases!.collectNotes({} as never);
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.value.mergedPullRequests[0]?.closingIssues[0]?.author?.login, 'reporter');
    assert.deepEqual(valid.value.history.map((entry) => entry.tag), ['v0.9.0', 'v0.10.0']);
  }

  resolution = 'unknown';
  const invalid = await provider.releases!.collectNotes({} as never);
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.error.code, 'PLATFORM_PROVIDER_RESULT_INVALID');
});

void test('provider operation validation rejects coercion, context mismatch, and raw error details', async () => {
  const provider = wrapProviderOperations({
    type: 'trae',
    contractVersion: 2,
    context: {
      resolve() {
        return Promise.resolve({
          ok: true,
          value: {
            type: 'wrong-provider',
            scope: { id: 'scope' },
            currentUser: null,
            capabilities: { authenticated: true, comment: true, triage: true, push: true, admin: true },
            authenticated: true
          }
        });
      }
    },
    releases: {
      inspect() {
        return Promise.resolve({ ok: true, value: { id: 'r1', tag: 'v1', title: '', body: '', draft: 'false', prerelease: 0, publishedAt: null } });
      },
      create() { return Promise.resolve({ ok: true, value: { remoteId: 'r1', changed: false } }); },
      update() { return Promise.resolve({ ok: true, value: { remoteId: 'r1', changed: false } }); },
      reconcileMilestones() { return Promise.resolve({ ok: true, value: { changed: 'false', created: [], closed: [] } }); },
      publishNotes() { return Promise.resolve({ ok: true, value: { remoteId: 'r1', changed: false } }); },
      collectNotes() { return Promise.resolve({ ok: true, value: { history: [], commits: [], mergedPullRequests: [] } }); }
    }
  } as never);

  const context = await provider.context.resolve({} as never);
  assert.equal(context.ok, false);
  const release = await provider.releases!.inspect({} as never);
  assert.equal(release.ok, false);
  const milestones = await provider.releases!.reconcileMilestones({} as never);
  assert.equal(milestones.ok, false);

  const failureProvider = wrapProviderOperations({
    type: 'trae',
    contractVersion: 2,
    context: { resolve() { return Promise.resolve({ ok: true, value: {} }); } },
    releases: {
      inspect() {
        return Promise.resolve({ ok: false, error: { code: 'RAW_SECRET', message: 'token=fake-supersecret' } });
      },
      create() { return Promise.resolve({ ok: true, value: { remoteId: 'r1', changed: false } }); },
      update() { return Promise.resolve({ ok: true, value: { remoteId: 'r1', changed: false } }); },
      reconcileMilestones() { return Promise.resolve({ ok: true, value: { changed: false, created: [], closed: [] } }); },
      publishNotes() { return Promise.resolve({ ok: true, value: { remoteId: 'r1', changed: false } }); },
      collectNotes() { return Promise.resolve({ ok: true, value: { history: [], commits: [], mergedPullRequests: [] } }); }
    }
  } as never);
  const failure = await failureProvider.releases!.inspect({} as never);
  assert.equal(failure.ok, false);
  if (!failure.ok) {
    assert.equal(failure.error.code, 'PLATFORM_PROVIDER_OPERATION_FAILED');
    assert.equal(failure.error.retryable, false);
    assert.doesNotMatch(failure.error.message, /fake-supersecret/);
  }
});

void test('optional security and repository metadata groups are validated without becoming required', async () => {
  const provider = wrapProviderOperations({
    type: 'trae',
    contractVersion: 2,
    context: { resolve() { return Promise.resolve({ ok: true, value: { type: 'trae', scope: { id: 'scope' }, currentUser: null, capabilities: { authenticated: false, comment: false, triage: false, push: false, admin: false }, authenticated: false } }); } },
    securityAlerts: {
      inspect() { return Promise.resolve({ ok: true, value: { kind: 'dependabot', number: 7, state: 'open', data: { number: 7 } } }); },
      dismiss() { return Promise.resolve({ ok: true, value: { remoteId: '7', changed: true } }); }
    },
    repositoryMetadata: {
      reconcileLabels() { return Promise.resolve({ ok: true, value: { changed: false, created: [], updated: [], removed: [], skipped: ['type: task'] } }); },
      reconcileMilestones() { return Promise.resolve({ ok: true, value: { changed: false, created: [], skipped: ['General Backlog'] } }); }
    }
  } as never);
  const security = await provider.securityAlerts!.inspect({} as never);
  assert.equal(security.ok, true);
  const labels = await provider.repositoryMetadata!.reconcileLabels({} as never);
  assert.equal(labels.ok, true);
  const invalid = wrapProviderOperations({
    type: 'trae', contractVersion: 2,
    context: { resolve() { return Promise.resolve({ ok: true, value: { type: 'trae', scope: { id: 'scope' }, currentUser: null, capabilities: { authenticated: false, comment: false, triage: false, push: false, admin: false }, authenticated: false } }); } },
    securityAlerts: {
      inspect() { return Promise.resolve({ ok: true, value: { kind: 'dependabot', number: 0, state: 'open', data: null } }); },
      dismiss() { return Promise.resolve({ ok: true, value: { remoteId: '7', changed: true } }); }
    }
  } as never);
  const invalidAlert = await invalid.securityAlerts!.inspect({} as never);
  assert.equal(invalidAlert.ok, false);
  if (!invalidAlert.ok) assert.equal(invalidAlert.error.code, 'PLATFORM_PROVIDER_RESULT_INVALID');
});
