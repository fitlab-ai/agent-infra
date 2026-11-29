import { taskWorkspaceRoot } from '../../../helpers.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

import { inspectPlatformPullRequestByNumber, selectExternalPullRequest, syncPlatformPullRequestInLabels, warningResultForPrimary } from '../../../../lib/platform/pull-requests.ts';
import { syncPlatformPullRequest } from '../../../../lib/platform/coordinated-writes.ts';
import { inspectGitHubIssueClosingChangeRequests, normalizePullRequest } from '../../../../lib/platform/github-data.ts';
import type { GitHubClient, RequestOptions } from '../../../../lib/platform/github-client.ts';
import { buildBoundFact, encodePrDeliveryFact } from '../../../../lib/task/pr-delivery-fact.ts';
import { listGitHubCommitPullRequestAssociations, resolveGitHubChangeRequestGitEvidence } from '../../../../lib/platform/github-provider.ts';
import { createTempDir } from '../../../helpers.ts';

const remote = (number: number, head = 'feature', base = 'main') => ({
  number,
  node_id: `PR_${number}`,
  html_url: `https://github.com/o/r/pull/${number}`,
  state: 'open',
  title: 'Title',
  body: 'Body',
  draft: false,
  head: { ref: head, sha: `sha-${number}`, repo: { full_name: 'o/r' } },
  base: { ref: base, sha: `base-${number}`, repo: { full_name: 'o/r' } },
  labels: [{ name: 'type: feature' }],
  assignees: [{ login: 'codex' }],
  milestone: { title: '1.0.0' }
});

test('PR identity normalization retains canonical remote facts', () => {
  assert.deepEqual(normalizePullRequest(remote(7), 'o/r'), {
    repository: 'o/r', number: 7, nodeId: 'PR_7', url: 'https://github.com/o/r/pull/7',
    state: 'open', title: 'Title', body: 'Body', draft: false,
    head: { repository: 'o/r', ref: 'feature', sha: 'sha-7' },
    base: { repository: 'o/r', ref: 'main', sha: 'base-7' },
    mergedAt: null, mergeCommitSha: null,
    labels: ['type: feature'], assignees: ['codex'], milestone: '1.0.0',
    mergeability: { state: 'unknown', detail: null }
  });
});

test('PR warning result preserves the primary lifecycle outcome', () => {
  assert.equal(warningResultForPrimary('pr_created'), 'pr_created_with_warnings');
  assert.equal(warningResultForPrimary('pr_reused'), 'pr_reused_with_warnings');
  assert.equal(warningResultForPrimary('no_op'), 'no_op_with_warnings');
});

test('PR identity normalization retains authoritative merge facts', () => {
  const merged = { ...remote(8), state: 'closed', merged_at: '2026-07-25T00:00:00Z', merge_commit_sha: 'merge-8' };
  const normalized = normalizePullRequest(merged, 'o/r');
  assert.equal(normalized?.state, 'closed');
  assert.equal(normalized?.base.sha, 'base-8');
  assert.equal(normalized?.mergedAt, '2026-07-25T00:00:00Z');
  assert.equal(normalized?.mergeCommitSha, 'merge-8');
});

test('PR mergeability normalization fails closed on missing and contradictory facts', () => {
  assert.deepEqual(normalizePullRequest({ ...remote(9), mergeable: false, mergeable_state: ' DIRTY ' }, 'o/r')?.mergeability, {
    state: 'conflicting', detail: 'dirty'
  });
  assert.deepEqual(normalizePullRequest({ ...remote(9), mergeable: true, mergeable_state: 'dirty' }, 'o/r')?.mergeability, {
    state: 'unknown', detail: 'dirty'
  });
  assert.deepEqual(normalizePullRequest({ ...remote(9), mergeable: true, mergeable_state: 'BLOCKED' }, 'o/r')?.mergeability, {
    state: 'mergeable', detail: 'blocked'
  });
  assert.deepEqual(normalizePullRequest({ ...remote(9), mergeable: null }, 'o/r')?.mergeability, {
    state: 'unknown', detail: null
  });
  assert.deepEqual(normalizePullRequest(remote(9), 'o/r')?.mergeability, {
    state: 'unknown', detail: null
  });
});

function prByNumberFixture() {
  const root = createTempDir('pr-by-number-');
  spawnSync('git', ['init', '-q'], { cwd: root });
  spawnSync('git', ['remote', 'add', 'origin', 'git@github.com:o/r.git'], { cwd: root });
  fs.mkdirSync(path.join(root, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(root, '.agents', '.airc.json'), '{"platform":{"type":"github"}}');
  return root;
}

function mockPrByNumberClient(pullRequest: unknown): GitHubClient {
  return {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[]) {
      const joined = args.join(' ');
      if (/api repos\/o\/r\/pulls\/42/.test(joined)) return { ok: true, value: pullRequest };
      if (args[1] === 'graphql' && args.some((arg) => arg.includes('viewer { login }'))) {
        return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
      }
      if (args[0] === 'api' && /^repos\/[^/]+\/[^/]+$/.test(args[1] || '')) {
        return { ok: true, value: { full_name: 'o/r', fork: false, permissions: { triage: true, push: true, admin: false } } };
      }
      return { ok: false, error: { code: 'PLATFORM_REQUEST_FAILED', message: joined, retryable: false } };
    },
    text() { return { ok: true, value: '' }; }
  } as unknown as GitHubClient;
}

test('inspectPlatformPullRequestByNumber reads a bare PR number without a task binding', async () => {
  const root = prByNumberFixture();
  try {
    const result = await inspectPlatformPullRequestByNumber(42, { cwd: root, client: mockPrByNumberClient(remote(42)) });
    assert.equal(result.status, 'no-op');
    assert.equal(result.pullRequest?.number, 42);
    assert.equal(result.pullRequest?.head.sha, 'sha-42');
    assert.equal(result.pullRequest?.base.sha, 'base-42');
    assert.equal(result.task.id, null, 'bare-PR inspection must not require a task binding');
    assert.equal(result.task.prNumber, 42);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('in-label PR sync derives one target from PR files, updates Issue before PR, and re-reads both', async () => {
  const root = prByNumberFixture();
  fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({
    platform: { type: 'github' }, labels: { in: { core: ['lib/'] } }
  }));
  let issueLabels = ['in: stale', 'keep'];
  let prLabels = ['in: stale', 'type: feature'];
  const calls: string[] = [];
  const deleteLabels = (endpoint: string) => {
    const name = decodeURIComponent(endpoint.split('/labels/')[1]!);
    if (endpoint.includes('/issues/7/')) issueLabels = issueLabels.filter((label) => label !== name);
    else prLabels = prLabels.filter((label) => label !== name);
    return { ok: true, value: {} };
  };

  const postLabels = (endpoint: string, options: RequestOptions) => {
    const labels = JSON.parse(options.input || '{}').labels as string[];
    if (endpoint.includes('/issues/7/')) issueLabels.push(...labels);
    else prLabels.push(...labels);
    return { ok: true, value: {} };
  };

  const readIdentity = (args: string[]) => {
    if (args[1] === 'graphql' && args.some((arg) => arg.includes('viewer { login }'))) {
      return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
    }
    if (args[0] === 'api' && args[1] === 'repos/o/r') {
      return { ok: true, value: { full_name: 'o/r', fork: false, permissions: { triage: true, push: true, admin: false } } };
    }
    if (/pulls\/42$/.test(args[1] || '')) return { ok: true, value: { ...remote(42), labels: prLabels.map((name) => ({ name })) } };
  };

  const client: GitHubClient = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[], options: RequestOptions = {}) {
      const joined = args.join(' ');
      calls.push(joined);
      const identity = readIdentity(args);
      if (identity !== undefined) return identity;
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (/pulls\/42\/files\?/.test(endpoint)) return { ok: true, value: [[{ filename: 'lib/core.ts' }]] };
      if (/labels\?per_page=100$/.test(endpoint)) return { ok: true, value: [[{ name: 'in: core' }, { name: 'in: stale' }]] };
      if (args[1] === 'graphql' && args.some((arg) => arg.includes('closingIssuesReferences'))) {
        return { ok: true, value: { data: { repository: { pullRequest: {
          closingIssuesReferences: { nodes: [{ id: 'I_7', number: 7, repository: { nameWithOwner: 'o/r' } }], pageInfo: { hasNextPage: false, endCursor: null } }
        } } } } };
      }
      if (/issues\/7$/.test(args[1] || '')) return { ok: true, value: {
        number: 7, id: 70, node_id: 'I_7', html_url: 'https://github.com/o/r/issues/7', state: 'open', title: 'Issue', body: '',
        labels: issueLabels.map((name) => ({ name })), assignees: [], milestone: null
      } };
      if (args.includes('DELETE') && /issues\/(7|42)\/labels\//.test(endpoint)) {
        return deleteLabels(endpoint);
      }
      if (args.includes('POST') && /issues\/(7|42)\/labels$/.test(endpoint)) {
        return postLabels(endpoint, options);
      }
      return { ok: false, error: { code: 'PLATFORM_REQUEST_FAILED', message: joined, retryable: false } };
    },
    text() { return { ok: true, value: '' }; }
  } as unknown as GitHubClient;
  try {
    const result = await syncPlatformPullRequestInLabels(42, { cwd: root, client });
    assert.equal(result.status, 'applied', JSON.stringify({ error: result.error, operations: result.operations, resources: result.resources, calls }));
    assert.deepEqual([...issueLabels].sort(), ['in: core', 'keep']);
    assert.deepEqual([...prLabels].sort(), ['in: core', 'type: feature']);
    assert.ok(calls.findIndex((call) => /issues\/7\/labels/.test(call)) < calls.findIndex((call) => /issues\/42\/labels/.test(call)));
    assert.deepEqual(result.evidence?.pullRequestFiles, ['lib/core.ts']);
    assert.deepEqual(result.resources?.map((resource) => resource.effect), ['applied', 'applied']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function prOnlyInLabelFixture(closingIssues: number[], fixtureOptions: { failPullRequestWrite?: boolean; failPullRequestDeterministic?: boolean; injectConcurrentUnrelatedLabel?: boolean; identityMismatch?: boolean; prLabels?: string[] } = {}) {
  const root = prByNumberFixture();
  fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({
    platform: { type: 'github' }, labels: { in: { core: ['lib/'] } }
  }));
  let issueLabels = ['in: stale', 'keep'];
  let prLabels = fixtureOptions.prLabels || ['in: stale', 'type: feature'];
  const calls: string[] = [];
  const deleteLabels = (endpoint: string) => {
    if (fixtureOptions.injectConcurrentUnrelatedLabel && endpoint.includes('/issues/42/') && !prLabels.includes('unrelated: concurrent')) {
      prLabels.push('unrelated: concurrent');
    }
    const name = decodeURIComponent(endpoint.split('/labels/')[1]!);
    if (endpoint.includes('/issues/7/')) issueLabels = issueLabels.filter((label) => label !== name);
    else prLabels = prLabels.filter((label) => label !== name);
    return { ok: true, value: {} };
  };

  const postLabels = (endpoint: string, request: RequestOptions) => {
    if (fixtureOptions.failPullRequestWrite && endpoint.includes('/issues/42/')) {
      return fixtureOptions.failPullRequestDeterministic
        ? { ok: false, error: { code: 'PLATFORM_REQUEST_INVALID', message: 'label rejected', retryable: false } }
        : { ok: false, error: { code: 'NETWORK_TRANSIENT', message: 'network timeout', retryable: true } };
    }
    const labels = JSON.parse(request.input || '{}').labels as string[];
    if (endpoint.includes('/issues/7/')) issueLabels.push(...labels);
    else prLabels.push(...labels);
    return { ok: true, value: {} };
  };

  const readIdentity = (args: string[]) => {
    if (args[1] === 'graphql' && args.some((arg) => arg.includes('viewer { login }'))) {
      return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
    }
    if (args[0] === 'api' && args[1] === 'repos/o/r') {
      return { ok: true, value: { full_name: 'o/r', fork: false, permissions: { triage: true, push: true, admin: false } } };
    }
    if (/pulls\/42$/.test(args[1] || '')) return { ok: true, value: { ...remote(fixtureOptions.identityMismatch ? 43 : 42), labels: prLabels.map((name) => ({ name })) } };
  };

  const client: GitHubClient = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[], request: RequestOptions = {}) {
      const joined = args.join(' ');
      calls.push(joined);
      const identity = readIdentity(args);
      if (identity !== undefined) return identity;
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (/pulls\/42\/files\?/.test(endpoint)) return { ok: true, value: [[{ filename: 'lib/core.ts' }]] };
      if (/labels\?per_page=100$/.test(endpoint)) return { ok: true, value: [[{ name: 'in: core' }, { name: 'in: stale' }]] };
      if (args[1] === 'graphql' && args.some((arg) => arg.includes('closingIssuesReferences'))) {
        return { ok: true, value: { data: { repository: { pullRequest: {
          closingIssuesReferences: { nodes: closingIssues.map((number) => ({ id: `I_${number}`, number, repository: { nameWithOwner: 'o/r' } })), pageInfo: { hasNextPage: false, endCursor: null } }
        } } } } };
      }
      if (/issues\/7$/.test(args[1] || '')) return { ok: true, value: {
        number: 7, id: 70, node_id: 'I_7', html_url: 'https://github.com/o/r/issues/7', state: 'open', title: 'Issue', body: '',
        labels: issueLabels.map((name) => ({ name })), assignees: [], milestone: null
      } };
      if (args.includes('DELETE') && /issues\/(7|42)\/labels\//.test(endpoint)) {
        return deleteLabels(endpoint);
      }
      if (args.includes('POST') && /issues\/(7|42)\/labels$/.test(endpoint)) {
        return postLabels(endpoint, request);
      }
      return { ok: false, error: { code: 'PLATFORM_REQUEST_FAILED', message: joined, retryable: false } };
    },
    text() { return { ok: true, value: '' }; }
  } as unknown as GitHubClient;
  return { root, client, calls, getPrLabels: () => prLabels, getIssueLabels: () => issueLabels };
}

function boundPullRequestFixture(options: {
  milestoneFailure?: boolean;
  failPullRequestLabel?: boolean;
  injectConcurrentUnrelatedLabel?: boolean;
  identityMismatch?: boolean;
  identityMismatchOnReread?: boolean;
  prLabels?: string[];
  watch?: boolean;
  associatedRepository?: string;
  associatedNodes?: unknown[];
  scopeChange?: 'closed' | 'base-ref' | 'head-ref' | 'base-repo' | 'head-repo';
  noTriage?: boolean;
} = {}) {
  const root = prByNumberFixture();
  const repository = options.watch ? 'fitlab-ai/agent-infra' : 'o/r';
  if (options.watch) execFileSync('git', ['remote', 'set-url', 'origin', `git@github.com:${repository}.git`], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  fs.writeFileSync(path.join(root, 'base.txt'), 'base\n');
  execFileSync('git', ['add', 'base.txt'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lib', 'core.ts'), 'change\n');
  execFileSync('git', ['add', 'lib/core.ts'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'change'], { cwd: root });
  fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({
    platform: { type: 'github' }, labels: { in: { core: ['lib/'] } }
  }));
  if (options.watch) {
    execFileSync('git', ['add', '-f', '.agents/.airc.json'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'trusted config'], { cwd: root });
  }
  const baseSha = options.watch ? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim() : 'base-42';
  const headSha = options.watch ? 'a'.repeat(40) : 'sha-42';
  const taskId = 'TASK-20260101-000001';
  const taskDir = path.join(taskWorkspaceRoot(root),  'active', taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  const fact = buildBoundFact({
    identity: {
      repository, resource: { kind: 'number', value: 42 }, url: `https://github.com/${repository}/pull/42`,
      head: { repository, ref: 'feature', sha: headSha },
      base: { repository, ref: 'main', sha: baseSha }
    }, source: 'created', verifiedAt: '2026-01-01T00:00:00.000Z', remoteState: 'open', issueIdentity: { kind: 'number', value: 7 }
  });
  fs.writeFileSync(path.join(taskDir, 'task.md'), [
    '---', `id: ${taskId}`, 'type: feature', 'status: active', 'platform_issue_identity: \'{"kind":"number","value":7}\'',
    'delivery_base_ref: HEAD~1', `pr_delivery_fact: ${JSON.stringify(encodePrDeliveryFact(fact))}`, '---', ''
  ].join('\n'));
  let issueLabels = ['in: stale', 'keep'];
  let prLabels = options.prLabels || ['in: stale', 'type: feature'];
  let prBody = 'Body';
  const issueMilestone = options.milestoneFailure ? '1.0.1' : '1.0.0';
  const writes: string[] = [];
  const issuePatchPayloads: Array<Record<string, unknown>> = [];
  let pullRequestReads = 0;
  const deleteLabels = (endpoint: string) => {
    const name = decodeURIComponent(endpoint.split('/labels/')[1]!);
    if (endpoint.includes('/issues/7/')) issueLabels = issueLabels.filter((label) => label !== name);
    else prLabels = prLabels.filter((label) => label !== name);
    writes.push(`DELETE ${endpoint}`);
    return { ok: true, value: {} };
  };

  const postLabels = (endpoint: string, request: RequestOptions) => {
    if (options.failPullRequestLabel && endpoint.includes('/issues/42/')) {
      writes.push(`POST ${endpoint}`);
      return { ok: false, error: { code: 'PLATFORM_REQUEST_INVALID', message: 'label rejected', retryable: false } };
    }
    const labels = JSON.parse(request.input || '{}').labels as string[];
    if (endpoint.includes('/issues/7/')) issueLabels.push(...labels);
    else {
      prLabels.push(...labels);
      if (options.injectConcurrentUnrelatedLabel && !prLabels.includes('unrelated: concurrent')) {
        prLabels.push('unrelated: concurrent');
      }
    }
    writes.push(`POST ${endpoint}`);
    return { ok: true, value: {} };
  };

  const readPullRequest = () => {
    pullRequestReads += 1;
    const identityMismatch = options.identityMismatch || (options.identityMismatchOnReread && pullRequestReads > 1);
    const pr = remote(identityMismatch ? 43 : 42);
    const change = options.scopeChange;
    return { ok: true, value: { ...pr, state: change === 'closed' ? 'closed' : pr.state, html_url: `https://github.com/${repository}/pull/${pr.number}`, head: { ...pr.head, ref: change === 'head-ref' ? 'other' : pr.head.ref, sha: headSha, repo: { full_name: change === 'head-repo' ? 'other/repo' : repository } }, base: { ...pr.base, ref: change === 'base-ref' ? 'other' : pr.base.ref, sha: baseSha, repo: { full_name: change === 'base-repo' ? 'other/repo' : repository } }, body: prBody, labels: prLabels.map((name) => ({ name })) } };
  };

  const readIdentity = (args: string[]) => {
    if (args[1] === 'graphql' && args.some((arg) => arg.includes('viewer { login }'))) {
      return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
    }
    if (args[0] === 'api' && args[1] === `repos/${repository}`) {
      return { ok: true, value: { full_name: repository, fork: false, permissions: { triage: !options.noTriage, push: false, admin: false } } };
    }
    if (/pulls\/42$/.test(args[1] || '')) return readPullRequest();
  };

  const patchPullRequest = (endpoint: string, request: RequestOptions) => {
    writes.push(`PATCH ${endpoint}`);
    const payload = JSON.parse(request.input || '{}') as Record<string, unknown>;
    issuePatchPayloads.push(payload);
    if (typeof payload.body === 'string') prBody = payload.body;
    if (Array.isArray(payload.labels)) prLabels = [...payload.labels.filter((label): label is string => typeof label === 'string')];
    return { ok: true, value: {} };
  };

  const watchEvidence = (args: string[], endpoint: string) => {
    if (!options.watch) return undefined;
    if (/pulls\/42\/files\?/.test(endpoint)) return { ok: true, value: [[{ filename: 'lib/core.ts' }]] };
    if (args[1] === 'graphql' && args.some((arg) => arg.includes('closingIssuesReferences'))) return { ok: true, value: { data: { repository: { pullRequest: { closingIssuesReferences: { nodes: options.associatedNodes || [{ id: 'I_7', number: 7, repository: { nameWithOwner: options.associatedRepository || repository } }], pageInfo: { hasNextPage: false, endCursor: null } } } } } } };
  };

  const labelWrite = (args: string[], endpoint: string, request: RequestOptions) => {
    if (args.includes('DELETE') && /issues\/(7|42)\/labels\//.test(endpoint)) return deleteLabels(endpoint);
    if (args.includes('POST') && /issues\/(7|42)\/labels$/.test(endpoint)) return postLabels(endpoint, request);
  };

  const client: GitHubClient = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[], request: RequestOptions = {}) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      const identity = readIdentity(args);
      if (identity !== undefined) return identity;
      const evidence = watchEvidence(args, endpoint);
      if (evidence !== undefined) return evidence;
      if (/labels\?per_page=100$/.test(endpoint)) return { ok: true, value: [[{ name: 'in: core' }, { name: 'in: stale' }]] };
      if (/issues\/7$/.test(args[1] || '')) return { ok: true, value: {
        number: 7, id: 70, node_id: 'I_7', html_url: `https://github.com/${repository}/issues/7`, state: 'open', title: 'Issue', body: '',
        labels: issueLabels.map((name) => ({ name })), assignees: [{ login: 'codex' }], milestone: { title: issueMilestone }
      } };
      if (/milestones\?state=open/.test(endpoint)) {
        if (options.milestoneFailure) return { ok: false, error: { code: 'NETWORK_TRANSIENT', message: 'milestone lookup failed', retryable: true } };
        return { ok: true, value: [[{ title: '1.0.0', number: 100 }, { title: '1.0.1', number: 101 }]] };
      }
      const labelResult = labelWrite(args, endpoint, request);
      if (labelResult !== undefined) return labelResult;
      if (args.includes('PATCH') && /issues\/42$/.test(endpoint)) {
        return patchPullRequest(endpoint, request);
      }
      return { ok: false, error: { code: 'PLATFORM_REQUEST_FAILED', message: args.join(' '), retryable: false } };
    },
    text() { return { ok: true, value: '' }; }
  } as unknown as GitHubClient;
  return {
    root, taskId, client, writes, issuePatchPayloads, headSha, baseSha, snapshot: { number: 42, state: 'open', repository, head: { repository, ref: 'feature', sha: headSha }, base: { repository, ref: 'main', sha: baseSha } },
    getIssueLabels: () => issueLabels, getPrLabels: () => prLabels
  };
}

test('watch in-label sync binds the head and trusted mapping and distinguishes changes from no-op', async () => {
  const fixture = boundPullRequestFixture({ watch: true });
  try {
    const stale = await syncPlatformPullRequestInLabels(42, { cwd: fixture.root, client: fixture.client, expectedSnapshot: { ...fixture.snapshot, head: { ...fixture.snapshot.head, sha: 'b'.repeat(40) } } as never });
    assert.equal(stale.error?.code, 'IN_LABEL_SYNC_HEAD_CHANGED');
    assert.deepEqual(fixture.writes, []);
    const applied = await syncPlatformPullRequestInLabels(42, { cwd: fixture.root, client: fixture.client, expectedSnapshot: fixture.snapshot as never });
    assert.equal(applied.status, 'applied', JSON.stringify(applied));
    assert.deepEqual(fixture.getIssueLabels().sort(), ['in: core', 'keep']);
    assert.deepEqual(fixture.getPrLabels().sort(), ['in: core', 'type: feature']);
    const replay = await syncPlatformPullRequestInLabels(42, { cwd: fixture.root, client: fixture.client, expectedSnapshot: fixture.snapshot as never });
    assert.equal(replay.status, 'no-op', JSON.stringify(replay));
    const configPath = path.join(fixture.root, '.agents', '.airc.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.labels.in = { other: ['lib/'] };
    fs.writeFileSync(configPath, JSON.stringify(config));
    const count = fixture.writes.length;
    const mismatch = await syncPlatformPullRequestInLabels(42, { cwd: fixture.root, client: fixture.client, expectedSnapshot: fixture.snapshot as never });
    assert.equal(mismatch.error?.code, 'IN_LABEL_SYNC_CONFIG_MISMATCH');
    assert.equal(fixture.writes.length, count);
    delete config.labels.in;
    fs.writeFileSync(configPath, JSON.stringify(config));
    const missing = await syncPlatformPullRequestInLabels(42, { cwd: fixture.root, client: fixture.client, expectedSnapshot: fixture.snapshot as never });
    assert.equal(missing.error?.code, 'IN_LABEL_SYNC_CONFIG_INVALID');
    assert.equal(fixture.writes.length, count);
  } finally { fs.rmSync(fixture.root, { recursive: true, force: true }); }
});

test('task-bound watch label CLI uses the verified head and reports applied then no-op', () => {
  const fixture = boundPullRequestFixture({ watch: true });
  try {
    const statePath = path.join(fixture.root, 'mock-gh-state.json');
    const mockPath = path.join(fixture.root, 'mock-gh.cjs');
    fs.writeFileSync(statePath, JSON.stringify({ pr: ['in: stale', 'type: feature'], issue: ['in: stale', 'keep'], writes: [] }));
    fs.writeFileSync(mockPath, `
const fs = require('node:fs');
const args = process.argv.slice(2), statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const endpoint = args.find(x => x.startsWith('repos/')) || args[1] || '', repo = 'fitlab-ai/agent-infra';
let value;
if (args[0] === '--version') { console.log('gh version 2.72.0'); process.exit(0); }
if (endpoint === 'graphql' && args.some(x => x.includes('viewer { login }'))) value = {data:{viewer:{login:'codex'}}};
else if (endpoint === 'graphql' && args.some(x => x.includes('closingIssuesReferences'))) value = {data:{repository:{pullRequest:{closingIssuesReferences:{nodes:[{id:'I_7',number:7,repository:{nameWithOwner:repo}}],pageInfo:{hasNextPage:false,endCursor:null}}}}}};
else if (endpoint === 'repos/' + repo) value = {full_name:repo,fork:false,permissions:{triage:true,push:false,admin:false}};
else if (/pulls\\/42$/.test(endpoint)) value = {number:42,node_id:'PR_42',html_url:'https://github.com/'+repo+'/pull/42',state:'open',title:'Title',body:'Body',draft:false,head:{ref:'feature',sha:${JSON.stringify(fixture.headSha)},repo:{full_name:repo}},base:{ref:'main',sha:${JSON.stringify(fixture.baseSha)},repo:{full_name:repo}},labels:state.pr.map(name=>({name})),assignees:[],milestone:null};
else if (/pulls\\/42\\/files\\?/.test(endpoint)) value = [[{filename:'lib/core.ts'}]];
else if (/labels\\?per_page=100$/.test(endpoint)) value = [[{name:'in: core'},{name:'in: stale'}]];
else if (/issues\\/7$/.test(endpoint)) value = {number:7,id:70,node_id:'I_7',html_url:'https://github.com/'+repo+'/issues/7',state:'open',title:'Issue',body:'',labels:state.issue.map(name=>({name})),assignees:[],milestone:null};
else if (args.includes('DELETE') && /issues\\/(7|42)\\/labels\\//.test(endpoint)) { const key=endpoint.includes('/issues/7/')?'issue':'pr'; state[key]=state[key].filter(x=>x!==decodeURIComponent(endpoint.split('/labels/')[1])); state.writes.push(endpoint); value={}; }
else if (args.includes('POST') && /issues\\/(7|42)\\/labels$/.test(endpoint)) { const key=endpoint.includes('/issues/7/')?'issue':'pr'; state[key].push(...JSON.parse(fs.readFileSync(0,'utf8')).labels); state.writes.push(endpoint); value={}; }
else { console.error('unexpected mock gh request', args.join(' ')); process.exit(1); }
fs.writeFileSync(statePath, JSON.stringify(state)); console.log(JSON.stringify(value));
`);
    const snapshotPath = path.join(fixture.root, 'snapshot.json');
    fs.writeFileSync(snapshotPath, JSON.stringify(fixture.snapshot));
    const run = () => spawnSync(process.execPath, ['--experimental-strip-types', path.resolve('bin/internal-cli.ts'), 'platform-pr', 'sync-in-labels', '--pr', '42', '--expected-snapshot-file', snapshotPath, '--cwd', fixture.root], {
      encoding: 'utf8', env: { ...process.env, AGENT_INFRA_GH_BIN: process.execPath, AGENT_INFRA_GH_ARGS_JSON: JSON.stringify([mockPath]) }
    });
    const first = run();
    assert.equal(first.status, 0, first.stderr || first.stdout);
    assert.equal(JSON.parse(first.stdout).status, 'applied');
    const second = run();
    assert.equal(second.status, 0, second.stderr || second.stdout);
    assert.equal(JSON.parse(second.stdout).status, 'no-op');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.deepEqual(state.pr.sort(), ['in: core', 'type: feature']);
    assert.deepEqual(state.issue.sort(), ['in: core', 'keep']);
    assert.equal(state.writes.length, 4);
  } finally { fs.rmSync(fixture.root, { recursive: true, force: true }); }
});

test('watch in-label sync keeps an unrelated association PR-only and reports failures and drift', async () => {
  for (const options of [{ associatedRepository: 'other/repo' }, { failPullRequestLabel: true }]) {
    const fixture = boundPullRequestFixture({ watch: true, ...options });
    try {
      const result = await syncPlatformPullRequestInLabels(42, { cwd: fixture.root, client: fixture.client, expectedSnapshot: fixture.snapshot as never });
      if (options.associatedRepository) {
        assert.equal(result.status, 'degraded', JSON.stringify(result));
        assert.equal(result.error, null);
        assert.equal(result.operations.find((item) => item.name === 'closing-issues')?.reasonCode, 'ISSUE_ASSOCIATION_NONE');
        const operation = result.operations.find((item) => item.name === 'labels:in:pull-request');
        const resource = result.resources?.find((item) => item.kind === 'pull-request');
        assert.equal(operation?.status, 'applied');
        assert.equal(operation?.reasonCode, null);
        assert.equal(resource?.effect, 'applied');
        assert.deepEqual(resource.after?.sort(), ['in: core', 'type: feature']);
        const replay = await syncPlatformPullRequestInLabels(42, { cwd: fixture.root, client: fixture.client, expectedSnapshot: fixture.snapshot as never });
        assert.equal(replay.status, 'degraded');
        assert.equal(replay.operations.find((item) => item.name === 'labels:in:pull-request')?.status, 'no-op');
        assert.equal(replay.resources?.find((item) => item.kind === 'pull-request')?.effect, 'no-op');
        assert.ok(fixture.writes.every((write) => !write.includes('/issues/7/')));
      } else if (options.failPullRequestLabel) {
        assert.notEqual(result.status, 'no-op');
        assert.ok(result.error, JSON.stringify(result));
      }
    } finally { fs.rmSync(fixture.root, { recursive: true, force: true }); }
  }
});

test('watch PR-only result preserves triage rejection and performs no writes', async () => {
  const fixture = boundPullRequestFixture({ watch: true, associatedRepository: 'other/repo', noTriage: true });
  try {
    const result = await syncPlatformPullRequestInLabels(42, { cwd: fixture.root, client: fixture.client, expectedSnapshot: fixture.snapshot as never });
    assert.equal(result.status, 'degraded');
    assert.equal(result.operations.find((item) => item.name === 'labels:in:pull-request')?.status, 'skipped');
    assert.equal(result.operations.find((item) => item.name === 'labels:in:pull-request')?.reasonCode, 'TRIAGE_REQUIRED');
    assert.deepEqual(fixture.writes, []);
  } finally { fs.rmSync(fixture.root, { recursive: true, force: true }); }
});

test('in-label sync rejects same-SHA scope changes before writes', async () => {
  for (const scopeChange of ['closed', 'base-ref', 'head-ref', 'base-repo', 'head-repo'] as const) {
    const fixture = boundPullRequestFixture({ watch: true, scopeChange });
    try {
      const result = await syncPlatformPullRequestInLabels(42, { cwd: fixture.root, client: fixture.client, expectedSnapshot: fixture.snapshot as never });
      assert.equal(result.error?.code, 'IN_LABEL_SYNC_HEAD_CHANGED', scopeChange);
      assert.deepEqual(fixture.writes, [], scopeChange);
    } finally { fs.rmSync(fixture.root, { recursive: true, force: true }); }
  }

});

test('in-label sync keeps mixed same-number associations PR-only and rejects incomplete or mismatched identities', async () => {
  const local = { id: 'I_7', number: 7, repository: { nameWithOwner: 'fitlab-ai/agent-infra' } };
  const cases = [
    { nodes: [local, { id: 'external', number: 7, repository: { nameWithOwner: 'other/repo' } }], expected: 'degraded' },
    { nodes: [{ number: 7 }], expected: 'failed' },
    { nodes: [{ ...local, id: 'wrong' }], expected: 'failed' }
  ];
  for (const item of cases) {
    const fixture = boundPullRequestFixture({ watch: true, associatedNodes: item.nodes });
    try {
      const result = await syncPlatformPullRequestInLabels(42, { cwd: fixture.root, client: fixture.client, expectedSnapshot: fixture.snapshot as never });
      assert.equal(result.status, item.expected, JSON.stringify(result));
      assert.ok(fixture.writes.every((write) => !write.includes('/issues/7/')));
      if (item.expected === 'failed') assert.deepEqual(fixture.writes, []);
    } finally { fs.rmSync(fixture.root, { recursive: true, force: true }); }
  }
});

test('task-bound PR sync reads milestone prerequisites before writing Issue labels', async () => {
  const fixture = boundPullRequestFixture({ milestoneFailure: true });
  try {
    const result = await syncPlatformPullRequest(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', metadata: true, primaryResult: 'no_op', client: fixture.client
    });
    assert.equal(result.status, 'blocked');
    assert.equal(result.error?.code, 'NETWORK_TRANSIENT');
    assert.deepEqual(fixture.writes, []);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('task-bound PR metadata sync rejects a snapshot identity mismatch before writes', async () => {
  const fixture = boundPullRequestFixture({ identityMismatch: true });
  try {
    const result = await syncPlatformPullRequest(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', metadata: true, primaryResult: 'no_op', client: fixture.client
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'PR_IDENTITY_MISMATCH');
    assert.deepEqual(fixture.writes, []);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('task-bound PR metadata sync reports a post-write identity mismatch as partial', async () => {
  const fixture = boundPullRequestFixture({ identityMismatchOnReread: true, prLabels: ['in: core', 'type: bug'] });
  try {
    const result = await syncPlatformPullRequest(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', metadata: true, primaryResult: 'no_op', client: fixture.client
    });
    assert.equal(result.status, 'blocked');
    assert.equal(result.error?.code, 'IN_LABEL_SYNC_PARTIAL');
    assert.equal(result.changed, true);
    assert.ok(fixture.writes.some((write) => write.includes('/issues/42/labels')));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('task-bound PR sync blocks with partial evidence on a nonretryable PR label failure', async () => {
  const fixture = boundPullRequestFixture({ failPullRequestLabel: true, prLabels: ['type: feature'] });
  try {
    const result = await syncPlatformPullRequest(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', metadata: true, primaryResult: 'no_op', client: fixture.client
    });
    assert.equal(result.status, 'blocked');
    assert.equal(result.error?.code, 'IN_LABEL_SYNC_PARTIAL');
    assert.equal(result.changed, true);
    assert.deepEqual(fixture.getIssueLabels().sort(), ['in: core', 'keep']);
    assert.deepEqual(fixture.getPrLabels(), ['type: feature']);
    assert.equal(result.warnings?.length, 0);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('task-bound PR metadata and in-label sync replay as no-op after convergence', async () => {
  const fixture = boundPullRequestFixture();
  try {
    const first = await syncPlatformPullRequest(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', metadata: true, primaryResult: 'no_op', client: fixture.client
    });
    assert.equal(first.status, 'applied', JSON.stringify({ error: first.error, writes: fixture.writes }));
    const writes = fixture.writes.length;
    const second = await syncPlatformPullRequest(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', metadata: true, primaryResult: 'no_op', client: fixture.client
    });
    assert.equal(second.status, 'no-op');
    assert.equal(fixture.writes.length, writes);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('task-bound PR sync preserves an unrelated label added between incremental and metadata writes', async () => {
  const fixture = boundPullRequestFixture({ injectConcurrentUnrelatedLabel: true });
  try {
    const result = await syncPlatformPullRequest(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', metadata: true, primaryResult: 'no_op', client: fixture.client
    });
    assert.equal(result.status, 'applied');
    assert.equal(result.error, null);
    assert.deepEqual([...fixture.getPrLabels()].sort(), ['in: core', 'type: feature', 'unrelated: concurrent']);
    assert.equal(fixture.issuePatchPayloads.some((payload) => Object.hasOwn(payload, 'labels')), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('in-label PR sync updates only the PR when no unique closing Issue exists', async () => {
  for (const closingIssues of [[], [7, 8]]) {
    const fixture = prOnlyInLabelFixture(closingIssues);
    try {
      const result = await syncPlatformPullRequestInLabels(42, { cwd: fixture.root, client: fixture.client });
      assert.equal(result.status, 'degraded');
      assert.deepEqual([...fixture.getPrLabels()].sort(), ['in: core', 'type: feature']);
      assert.equal(fixture.calls.some((call) => /issues\/7|issues\/8/.test(call)), false);
      assert.equal(result.resources?.length, 1);
      assert.equal(result.resources?.[0]?.kind, 'pull-request');
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test('in-label PR sync rejects a snapshot identity mismatch before writes', async () => {
  const fixture = prOnlyInLabelFixture([], { identityMismatch: true });
  try {
    const result = await syncPlatformPullRequestInLabels(42, { cwd: fixture.root, client: fixture.client });
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'PR_IDENTITY_MISMATCH');
    assert.deepEqual(fixture.calls.filter((call) => /POST|PATCH|DELETE/.test(call)), []);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('in-label PR sync blocks with partial evidence when the PR write is uncertain after Issue convergence', async () => {
  const fixture = prOnlyInLabelFixture([7], { failPullRequestWrite: true });
  try {
    const result = await syncPlatformPullRequestInLabels(42, { cwd: fixture.root, client: fixture.client });
    assert.equal(result.status, 'blocked');
    assert.equal(result.error?.code, 'IN_LABEL_SYNC_PARTIAL');
    assert.deepEqual([...fixture.getIssueLabels()].sort(), ['in: core', 'keep']);
    assert.deepEqual(result.resources?.map((resource) => resource.effect), ['applied', 'unknown']);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('in-label PR sync upgrades a deterministic PR failure after Issue convergence to partial', async () => {
  const fixture = prOnlyInLabelFixture([7], {
    failPullRequestWrite: true, failPullRequestDeterministic: true, prLabels: ['type: feature']
  });
  try {
    const result = await syncPlatformPullRequestInLabels(42, { cwd: fixture.root, client: fixture.client });
    assert.equal(result.status, 'blocked');
    assert.equal(result.error?.code, 'IN_LABEL_SYNC_PARTIAL');
    assert.equal(result.changed, true);
    assert.deepEqual([...fixture.getIssueLabels()].sort(), ['in: core', 'keep']);
    assert.deepEqual(fixture.getPrLabels(), ['type: feature']);
    assert.deepEqual(result.resources?.map((resource) => resource.effect), ['applied', 'no-op']);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('in-label PR sync preserves an unrelated label added after the initial read', async () => {
  const fixture = prOnlyInLabelFixture([], { injectConcurrentUnrelatedLabel: true });
  try {
    const result = await syncPlatformPullRequestInLabels(42, { cwd: fixture.root, client: fixture.client });
    assert.equal(result.status, 'degraded');
    assert.deepEqual([...fixture.getPrLabels()].sort(), ['in: core', 'type: feature', 'unrelated: concurrent']);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('external PR selection filters before uniqueness and accepts a merged fork PR', () => {
  const merged = normalizePullRequest({
    ...remote(7), state: 'closed', merged_at: '2026-07-25T00:00:00Z', merge_commit_sha: 'merge-7',
    head: { ...remote(7).head, repo: { full_name: 'contributor/r' } }
  }, 'o/r')!;
  const unmerged = normalizePullRequest(remote(8), 'o/r')!;
  const otherRepository = { ...merged, number: 9, nodeId: 'PR_9', base: { ...merged.base, repository: 'other/r' } };
  const result = selectExternalPullRequest([unmerged, otherRepository, merged], 'O/R', null, null);
  assert.equal(result.status, 'selected');
  if (result.status !== 'selected') throw new Error('expected selected result');
  assert.equal(result.source, 'unique');
  assert.equal(result.selected?.number, 7);
  assert.deepEqual(result.eligible.map((item) => item.number), [7]);
});

test('external PR identity accepts a potential merge commit on an open PR', () => {
  const open = normalizePullRequest({ ...remote(10), merge_commit_sha: 'potential-10' }, 'o/r')!;
  const result = selectExternalPullRequest([open], 'o/r', null, null);
  assert.equal(result.status, 'normal');
  assert.deepEqual(result.candidates.map((item) => item.number), [10]);
});

test('external PR selection accepts an explicit identity and deduplicates identical candidates', () => {
  const merged = normalizePullRequest({
    ...remote(11), state: 'closed', merged_at: '2026-07-25T00:00:00Z', merge_commit_sha: 'merge-11'
  }, 'o/r')!;
  const result = selectExternalPullRequest([merged, { ...merged }], 'o/r', null, 11);
  assert.equal(result.status, 'selected');
  if (result.status !== 'selected') throw new Error('expected selected result');
  assert.equal(result.source, 'explicit');
  assert.equal(result.selected.number, 11);
  assert.deepEqual(result.candidates.map((item) => item.number), [11, 11]);
  assert.deepEqual(result.eligible.map((item) => item.number), [11]);
});

test('external PR selection fails closed for ambiguity, explicit mismatch, binding conflict, and identity conflict', () => {
  const first = normalizePullRequest({
    ...remote(7), state: 'closed', merged_at: '2026-07-25T00:00:00Z', merge_commit_sha: 'merge-7'
  }, 'o/r')!;
  const second = { ...first, number: 8, nodeId: 'PR_8', url: 'https://github.com/o/r/pull/8' };
  const codes = [
    selectExternalPullRequest([first, second], 'o/r', null, null),
    selectExternalPullRequest([first], 'o/r', null, 8),
    selectExternalPullRequest([first], 'o/r', 8, 7),
    selectExternalPullRequest([first, { ...first, head: { ...first.head, sha: 'different' } }], 'o/r', null, null)
  ].map((result) => result.status === 'failed' ? result.code : null);
  assert.deepEqual(codes, ['PR_IDENTITY_AMBIGUOUS', 'PR_NOT_FOUND', 'PR_BIND_CONFLICT', 'PR_IDENTITY_INVALID']);
});

test('GitHub closing PR inspection exhausts cursor pagination and fails closed on incomplete identities', () => {
  const nodes = [7, 8].map((number) => ({
    number, id: `PR_${number}`, url: `https://github.com/o/r/pull/${number}`, state: 'MERGED',
    title: 'Merged', body: '', isDraft: false,
    headRefName: `feature-${number}`, headRefOid: `head-${number}`, headRepository: { nameWithOwner: 'fork/r' },
    baseRefName: 'main', baseRefOid: `base-${number}`, baseRepository: { nameWithOwner: 'o/r' },
    mergedAt: '2026-07-25T00:00:00Z', mergeCommit: { oid: `merge-${number}` },
    labels: { nodes: [] }, assignees: { nodes: [] }, milestone: null
  }));
  let calls = 0;
  const client = {
    json(args: string[]) {
      calls += 1;
      const second = args.includes('cursor=next');
      return { ok: true, value: { data: { repository: { issue: { closedByPullRequestsReferences: {
        nodes: [second ? nodes[1] : nodes[0]],
        pageInfo: second ? { hasNextPage: false, endCursor: null } : { hasNextPage: true, endCursor: 'next' }
      } } } } } };
    }
  } as unknown as GitHubClient;
  const inspected = inspectGitHubIssueClosingChangeRequests(client, 'o/r', 7, process.cwd());
  assert.equal(inspected.ok, true);
  assert.equal(calls, 2);
  assert.deepEqual(inspected.ok ? inspected.value.map((item: { number: number }) => item.number) : [], [7, 8]);

  const invalidClient = {
    json() {
      return { ok: true, value: { data: { repository: { issue: { closedByPullRequestsReferences: {
        nodes: [{ ...nodes[0], headRefOid: undefined }], pageInfo: { hasNextPage: false, endCursor: null }
      } } } } } };
    }
  } as unknown as GitHubClient;
  const invalid = inspectGitHubIssueClosingChangeRequests(invalidClient, 'o/r', 7, process.cwd());
  assert.equal(invalid.ok, false);
  if (invalid.ok) throw new Error('expected invalid identity');
  assert.equal(invalid.error.code, 'PR_IDENTITY_INVALID');
});

test('GitHub evidence prefers an exact upstream remote', () => {
  const root = createTempDir('github-evidence-');
  try {
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    assert.equal(spawnSync('git', ['remote', 'add', 'origin', 'git@github.com:fork/r.git'], { cwd: root }).status, 0);
    assert.equal(spawnSync('git', ['remote', 'add', 'upstream', 'https://github.com/o/r.git'], { cwd: root }).status, 0);
    const pullRequest = normalizePullRequest(remote(7), 'o/r')!;
    assert.deepEqual(resolveGitHubChangeRequestGitEvidence({
      client: { json: () => ({ ok: true, value: { full_name: 'o/r', default_branch: 'main' } }) } as any,
      cwd: root, repository: 'o/r', number: pullRequest.number,
      baseRepository: pullRequest.base.repository, baseRef: pullRequest.base.ref
    }), {
      ok: true,
      value: {
        remoteUrl: 'https://github.com/o/r.git',
        reviewedHeadRef: 'refs/pull/7/head',
        targetHeadRef: 'refs/heads/main',
        defaultBranch: 'main'
      }
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('GitHub evidence preserves origin transport when rewriting a fork remote', () => {
  const root = createTempDir('github-evidence-');
  try {
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    assert.equal(spawnSync('git', ['remote', 'add', 'origin', 'git@github.com:fork/r.git'], { cwd: root }).status, 0);
    const pullRequest = normalizePullRequest(remote(7), 'o/r')!;
    assert.equal(resolveGitHubChangeRequestGitEvidence({
      client: { json: () => ({ ok: true, value: { full_name: 'o/r', default_branch: 'main' } }) } as any,
      cwd: root, repository: 'o/r', number: pullRequest.number,
      baseRepository: pullRequest.base.repository, baseRef: pullRequest.base.ref
    }).value?.remoteUrl, 'git@github.com:o/r.git');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('GitHub commit association lookup collects every paginated page and keeps repository identity', () => {
  let argsSeen: string[] = [];
  const client = {
    json(args: string[]) {
      argsSeen = args;
      return { ok: true, value: [[{ number: 7, base: { repo: { full_name: 'o/r' } } }], [{ number: 8, base: { repo: { full_name: 'o/r' } } }]] };
    }
  } as unknown as GitHubClient;
  assert.deepEqual(listGitHubCommitPullRequestAssociations(client, 'o/r', 'a'.repeat(40), process.cwd()), {
    ok: true,
    value: { repository: 'o/r', pullRequestNumbers: [7, 8] }
  });
  assert.deepEqual(argsSeen.slice(0, 3), ['api', '--paginate', '--slurp']);
});
