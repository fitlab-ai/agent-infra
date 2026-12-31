import { taskWorkspaceRoot } from '../../helpers.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

import { createTempDir, filePath, gitSafeEnv, INTERNAL_CLI_PATH, taskWorkspaceProject } from '../../helpers.ts';
import { buildBoundFact, buildUnboundFact, encodePrDeliveryFact } from '../../../lib/task/pr-delivery-fact.ts';
import { parseTypedTaskFrontmatter } from '../../../lib/task/frontmatter.ts';
import { readPrDeliveryFact } from '../../../lib/task/pr-delivery-fact.ts';
import { readPlatformOperationJournal, recordPlatformOperation } from '../../../lib/task/platform-operation-journal.ts';
import { inspectPlatformCommentOperation } from '../../../lib/platform/issue-comments.ts';
import { createPlatformPullRequest } from '../../../lib/platform/pull-requests.ts';
import { createGitHubClient } from '../../../lib/platform/providers/github-client.ts';
import type { GitHubClient } from '../../../lib/platform/providers/github-client.ts';
import { syncPlatformComment } from '../../../lib/platform/coordinated-writes.ts';
import { applyTaskFinalization, readTaskFinalizationReceipt, type TaskFinalizationOptions } from '../../../lib/task/finalization.ts';
import { platformResult } from '../../../lib/platform/types.ts';
import { backfillCompletionComments } from '../../../lib/platform/completion-backfill.ts';
import { createManualValidationReceipt, writeManualValidationReceiptAtomic } from '../../../lib/task/manual-validation-receipt.ts';
import { createManualValidationTransaction, transitionManualValidationTransaction, writeManualValidationTransactionAtomic, summaryPreimageDigest } from '../../../lib/task/manual-validation-transaction.ts';

function factLine(fact: ReturnType<typeof buildUnboundFact> | ReturnType<typeof buildBoundFact>): string {
  return `pr_delivery_fact: ${JSON.stringify(encodePrDeliveryFact(fact))}`;
}

function boundFixture(number: number, headSha = 'a'.repeat(40)) {
  return buildBoundFact({
    identity: {
      resource: { kind: 'number', value: number }, repository: 'fitlab-ai/agent-infra',
      url: `https://github.com/fitlab-ai/agent-infra/pull/${number}`,
      head: { repository: 'fitlab-ai/agent-infra', ref: 'feature', sha: headSha },
      base: { repository: 'fitlab-ai/agent-infra', ref: 'main', sha: 'b'.repeat(40) }
    },
    source: 'explicit-bind', verifiedAt: '2026-01-01T00:00:00.000Z', remoteState: 'open'
  });
}

function run(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  return spawnSync(process.execPath, [INTERNAL_CLI_PATH, 'platform-pr', ...args], {
    encoding: 'utf8', cwd: options.cwd, env: gitSafeEnv(options.env)
  });
}

function recover(f: { root: string; taskId: string; env: NodeJS.ProcessEnv }) {
  return spawnSync(process.execPath, [INTERNAL_CLI_PATH, 'task-platform-recovery', f.taskId, 'recover', '--agent', 'codex'], {
    cwd: f.root, env: gitSafeEnv(f.env), encoding: 'utf8'
  });
}

void test('platform-pr CLI advertises all PR and summary intents', () => {
  const output = run(['--help']);
  assert.equal(output.status, 0);
  for (const operation of ['inspect', 'resolve-external', 'create', 'bind', 'skip', 'sync', 'sync-in-labels', 'summary-context', 'change-report', 'summary-sync']) {
    assert.match(output.stdout, new RegExp(`platform-pr ${operation}`));
  }
});

void test('platform-pr sync-in-labels requires a PR token before platform access', () => {
  const output = run(['sync-in-labels']);
  assert.equal(output.status, 1);
  assert.equal(JSON.parse(output.stdout).error.code, 'PR_PAYLOAD_INVALID');
});

void test('platform-pr sync-in-labels routes all remote reads and writes through an external provider', () => {
  const root = createTempDir('platform-pr-provider-');
  const calls = path.join(root, 'provider-calls.txt');
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    fs.mkdirSync(path.join(root, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({
      platform: {
        type: 'trae',
        providers: { trae: { source: filePath('tests/fixtures/platform-providers/in-label-provider.mjs'), config: { callsPath: calls } } }
      },
      labels: { in: { core: ['lib/'] } }
    }));
    const output = run(['sync-in-labels', '--pr', '1'], {
      cwd: root,
      env: { AGENT_INFRA_GH_BIN: path.join(root, 'github-must-not-run') }
    });
    assert.equal(output.status, 0, output.stderr || output.stdout);
    const payload = JSON.parse(output.stdout);
    assert.equal(payload.status, 'applied');
    assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), [
      'context.resolve',
      'changeRequests.inspect',
      'changeRequests.listFiles',
      'issues.listLabels',
      'changeRequests.listClosingIssues',
      'issues.inspect',
      'changeRequests.update',
      'changeRequests.inspect'
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const identityKind of ['id', 'key']) {
  void test(`platform-pr sync-in-labels preserves external ${identityKind} closing Issue identity`, () => {
    const root = createTempDir(`platform-pr-${identityKind}-`);
    const calls = path.join(root, 'provider-calls.txt');
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      fs.mkdirSync(path.join(root, '.agents'), { recursive: true });
      fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({
        platform: {
          type: 'trae',
          providers: {
            trae: {
              source: filePath('tests/fixtures/platform-providers/in-label-provider.mjs'),
              config: { callsPath: calls, identityKind, changeRequestToken: 'mr:123' }
            }
          }
        },
        labels: { in: { core: ['lib/'] } }
      }));
      const output = run(['sync-in-labels', '--pr', 'mr:123'], {
        cwd: root,
        env: { AGENT_INFRA_GH_BIN: path.join(root, 'github-must-not-run') }
      });
      assert.equal(output.status, 0, output.stderr || output.stdout);
      const payload = JSON.parse(output.stdout);
      assert.equal(payload.status, 'applied');
      assert.equal(payload.task.issueNumber, null);
      assert.deepEqual(payload.evidence.closingIssues, [{ kind: identityKind, value: `issue-7` }]);
      assert.equal(payload.task.prNumber, 1);
      assert.deepEqual(payload.resources.map((resource: { identity: unknown; number: number | null }) => ({ identity: resource.identity, number: resource.number })), [
        { identity: { kind: identityKind, value: 'issue-7' }, number: null },
        { identity: { kind: identityKind, value: 'mr:123' }, number: 1 }
      ]);
      assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), [
        'context.resolve',
        'changeRequests.inspect',
        'changeRequests.listFiles',
        'issues.listLabels',
        'changeRequests.listClosingIssues',
        'issues.inspect',
        'changeRequests.update',
        'changeRequests.inspect'
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

void test('platform-pr sync-in-labels reports unsupported provider capabilities without GitHub fallback', () => {
  const root = createTempDir('platform-pr-unsupported-');
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    fs.mkdirSync(path.join(root, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({
      platform: {
        type: 'trae',
        providers: { trae: { source: filePath('tests/fixtures/platform-providers/external-capability-provider.mjs') } }
      }
    }));
    const output = run(['sync-in-labels', '--pr', '1'], {
      cwd: root,
      env: { AGENT_INFRA_GH_BIN: path.join(root, 'github-must-not-run') }
    });
    assert.equal(output.status, 0, output.stderr || output.stdout);
    const payload = JSON.parse(output.stdout);
    assert.equal(payload.status, 'degraded');
    assert.equal(payload.error.code, 'PLATFORM_CAPABILITY_UNSUPPORTED');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('platform-pr summary-sync validates required report input before invoking the operation', () => {
  const bodyRoot = createTempDir('platform-pr-summary-');
  const bodyFile = path.join(bodyRoot, 'body.md');
  fs.writeFileSync(bodyFile, '');
  try {
    const output = run([
      'summary-sync', 'TASK-1', '--agent', 'codex', '--body-file', bodyFile, '--result', 'no_op'
    ]);
    assert.equal(output.status, 1);
    assert.equal(JSON.parse(output.stdout).error.code, 'PR_PAYLOAD_INVALID');
  } finally {
    fs.rmSync(bodyRoot, { recursive: true, force: true });
  }
});

void test('platform-pr summary-sync strict mode keeps report failures non-zero without changing default warnings', () => {
  const fixture = createFixture(boundFixture(1));
  try {
    fs.writeFileSync(path.join(fixture.root, 'body.md'), JSON.stringify({
      overview: 'Fixture summary.', tests: { state: 'not-started', detail: 'CI has not started.' },
      review: { state: 'not-observed', detail: 'No remote review was observed.' },
      manualValidation: { state: 'pending', detail: 'Manual validation is pending.' },
      humanDecisions: { open: 0, resolved: 0, detail: 'No decisions are recorded.' }, risks: 'No additional risks are recorded.'
    }));
    const args = [
      'summary-sync', fixture.taskId, '--agent', 'codex', '--body-file', 'body.md',
      '--change-report-file', path.join(taskWorkspaceRoot(fixture.root), 'active', fixture.taskId, 'pr-change-report.json'), '--result', 'no_op'
    ];
    const relaxed = run(args, { cwd: fixture.root, env: fixture.env });
    assert.equal(relaxed.status, 0, relaxed.stderr || relaxed.stdout);
    const relaxedPayload = JSON.parse(relaxed.stdout);
    assert.equal(relaxedPayload.status, 'applied');
    assert.equal(relaxedPayload.warnings[0].code, 'PR_CHANGE_REPORT_MISSING');

    const strict = run([...args, '--strict'], { cwd: fixture.root, env: fixture.env });
    assert.equal(strict.status, 1, strict.stderr || strict.stdout);
    const strictPayload = JSON.parse(strict.stdout);
    assert.equal(strictPayload.status, 'failed');
    assert.equal(strictPayload.error.code, 'PR_CHANGE_REPORT_MISSING');
    assert.equal(strictPayload.warnings.length, 0);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

function externalFixture(taskContent: string) {
  const root = createTempDir('platform-pr-external-');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:fitlab-ai/agent-infra.git'], { cwd: root });
  const taskId = 'TASK-20260101-000001';
  const taskDir = path.join(taskWorkspaceRoot(root),  'active', taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({ project: taskWorkspaceProject(root), platform: { type: 'github' }, delivery: { remote: 'origin', baseRef: 'main' } }));
  const renderedTask = taskContent.replaceAll('{task-id}', taskId);
  const fact = `\n${factLine(buildUnboundFact())}`;
  const taskWithContract = renderedTask
    .replace('\n---\n', '\nagent_infra_version: v0.9.11-alpha.0\n---\n')
    .replace('\nagent_infra_version:', `${fact}\nagent_infra_version:`)
    .replace('## Activity Log', '## Review Disagreement Ledger\n\n| id | stage | round | severity | status | evidence |\n|----|-------|-------|----------|--------|----------|\n\n## Activity Log');
  fs.writeFileSync(path.join(taskDir, 'task.md'), taskWithContract);
  const closing = path.join(root, 'closing.json');
  const calls = path.join(root, 'calls.jsonl');
  const fake = path.join(root, 'fake-gh.cjs');
  fs.copyFileSync(filePath('tests/fixtures/validate-artifact/fake-gh.js'), fake);
  const candidate = {
    number: 771, id: 'PR_771', url: 'https://github.com/fitlab-ai/agent-infra/pull/771',
    state: 'MERGED', title: 'Community fix', body: '', isDraft: false,
    headRefName: 'community-fix', headRefOid: 'a'.repeat(40), headRepository: { nameWithOwner: 'contributor/agent-infra' },
    baseRefName: 'main', baseRefOid: 'b'.repeat(40), baseRepository: { nameWithOwner: 'fitlab-ai/agent-infra' },
    mergedAt: '2026-08-07T01:00:00Z', mergeCommit: { oid: 'c'.repeat(40) },
    labels: { nodes: [] }, assignees: { nodes: [] }, milestone: null
  };
  fs.writeFileSync(closing, JSON.stringify([
    { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'page-2' } },
    { previousCursor: 'page-2', nodes: [candidate], pageInfo: { hasNextPage: false, endCursor: null } }
  ]));
  const selectedPr = path.join(root, 'selected-pr.json');
  fs.writeFileSync(selectedPr, JSON.stringify({
    number: 771, node_id: 'PR_771', html_url: 'https://github.com/fitlab-ai/agent-infra/pull/771',
    state: 'closed', title: 'Community fix', body: '', draft: false,
    head: { ref: 'community-fix', sha: 'a'.repeat(40), repo: { full_name: 'contributor/agent-infra' } },
    base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'fitlab-ai/agent-infra' } },
    merged_at: '2026-08-07T01:00:00Z', merge_commit_sha: 'c'.repeat(40)
  }));
  const env = {
    AGENT_INFRA_GH_BIN: process.execPath,
    AGENT_INFRA_GH_ARGS_JSON: JSON.stringify([fake]),
    GH_FAKE_CLOSING_PRS_PATH: closing,
    GH_FAKE_PR_PATH: selectedPr,
    GH_FAKE_ARGS_PATH: calls
  };
  return { root, taskId, taskDir, calls, selectedPr, env };
}

function createFixture(fact: ReturnType<typeof buildUnboundFact> | ReturnType<typeof buildBoundFact> = buildUnboundFact()) {
  const root = createTempDir('platform-pr-create-');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  fs.writeFileSync(path.join(root, 'source.txt'), 'base\n');
  execFileSync('git', ['add', 'source.txt'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const remote = path.join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  execFileSync('git', ['remote', 'add', 'aaa', 'https://github.com/fitlab-ai/agent-infra.git'], { cwd: root });
  execFileSync('git', ['config', `url.${remote}.insteadOf`, 'https://github.com/fitlab-ai/agent-infra.git'], { cwd: root });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:fitlab-ai/agent-infra.git'], { cwd: root });
  execFileSync('git', ['push', '-q', 'aaa', `HEAD:refs/heads/feature`], { cwd: root });
  const taskId = 'TASK-20260101-000001';
  const taskDir = path.join(taskWorkspaceRoot(root),  'active', taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({ project: taskWorkspaceProject(root), platform: { type: 'github' }, delivery: { remote: 'origin', baseRef: 'main' } }));
  fs.writeFileSync(path.join(taskDir, 'task.md'), [
    '---', `id: ${taskId}`, 'status: active', 'branch: feature', 'platform_issue_identity: \'{"kind":"number","value":7}\'', 'agent_infra_version: v0.9.12-alpha.0',
    factLine(fact), '---', '', '# Task', '', '## Review Disagreement Ledger', '',
    '| id | stage | round | severity | status | evidence |',
    '|----|-------|-------|----------|--------|----------|', '', '## Activity Log', ''
  ].join('\n'));
  const title = path.join(root, 'title.txt');
  const body = path.join(root, 'body.md');
  const pulls = path.join(root, 'pulls.json');
  const pr = path.join(root, 'pr.json');
  const calls = path.join(root, 'calls.jsonl');
  const counter = path.join(root, 'counter.txt');
  const fake = path.join(root, 'fake-gh.cjs');
  fs.writeFileSync(title, 'feat: create fixture\n');
  fs.writeFileSync(body, 'Body\n');
  fs.writeFileSync(pulls, '[]');
  fs.writeFileSync(pr, JSON.stringify({
    number: 1, node_id: 'PR_1', html_url: 'https://github.com/fitlab-ai/agent-infra/pull/1',
    state: 'open', title: 'Fixture PR', body: 'Body', draft: false,
    head: { ref: 'feature', sha: headSha, repo: { full_name: 'fitlab-ai/agent-infra' } },
    base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'fitlab-ai/agent-infra' } },
    merged_at: null, merge_commit_sha: null
  }));
  fs.copyFileSync(filePath('tests/fixtures/validate-artifact/fake-gh.js'), fake);
  const env = {
    AGENT_INFRA_GH_BIN: process.execPath,
    AGENT_INFRA_GH_ARGS_JSON: JSON.stringify([fake]),
    GH_FAKE_PRS_PATH: pulls,
    GH_FAKE_PR_PATH: pr,
    GH_FAKE_ARGS_PATH: calls,
    AGENT_INFRA_PLATFORM_RETRY_DELAYS_MS: '0'
  };
  return { root, taskId, taskDir, headSha, pr, calls, counter, env };
}

void test('fresh handoff creates a PR and finalizes with idempotent replay', async () => {
  const f = createFixture();
  const commentsPath = path.join(f.root, 'comments.json');
  fs.writeFileSync(commentsPath, '[]');
  fs.writeFileSync(path.join(taskWorkspaceRoot(f.root), 'active', '.short-ids.json'), JSON.stringify({ version: 1, ids: { '01': f.taskId } }));
  const env = { ...f.env, GH_FAKE_COMMENTS_PATH: commentsPath, GH_FAKE_ISSUE_NUMBER: '7', GH_FAKE_CREATED_HEAD_SHA: f.headSha };
  const source = (args: string[], author: string) => spawnSync(process.execPath, ['--experimental-strip-types', filePath('bin/internal-cli.ts'), ...args], {
    cwd: f.root, env: gitSafeEnv({ ...env, GH_FAKE_USER: author, GH_FAKE_COMMENT_USER: author }), encoding: 'utf8'
  });
  try {
    for (const author of ['author-a', 'author-b']) {
      const result = source(['platform-comment', 'sync', f.taskId, '--kind', 'task', '--agent', 'codex'], author);
      assert.equal(result.status, 0, result.stderr || result.stdout);
    }
    const [original] = JSON.parse(fs.readFileSync(commentsPath, 'utf8'));
    const createArgs = ['platform-pr', 'create', f.taskId, '--agent', 'codex', '--base', 'main', '--head', 'feature', '--title-file', 'title.txt', '--body-file', 'body.md'];
    const created = source(createArgs, 'author-b');
    assert.equal(created.status, 0, created.stderr || created.stdout);
    assert.equal(JSON.parse(created.stdout).creation.kind, 'created');
    const content = { taskId: f.taskId, title: 'Task delivery', summary: 'Delivered summary.', artifacts: [], verification: { state: 'not-run', detail: 'Final verification has not run yet.' } };
    fs.writeFileSync(path.join(f.taskDir, '.delivery-summary.json'), JSON.stringify({ taskId: f.taskId, content, contentSha256: createHash('sha256').update(JSON.stringify(content)).digest('hex') }));
    const localTokens = ['LOCAL_MANUAL_BODY_211636', 'LOCAL_RUN_BODY_211636'];
    const localArtifacts = ['manual-validation.md', 'validation-run.md'];
    for (const [index, artifact] of localArtifacts.entries()) fs.writeFileSync(path.join(f.taskDir, artifact), `# Evidence\n${localTokens[index]}\n`);
    fs.writeFileSync(path.join(f.taskDir, 'analysis.md'), '# Allowed analysis\n');
    fs.appendFileSync(path.join(f.taskDir, 'task.md'), '\n## Local validation records\n\n- manual-validation.md\n- validation-run.md\n');
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const transaction = createManualValidationTransaction({ transactionId: 'fixture-validation', taskId: f.taskId, prNumber: 1,
      prHeadSha: f.headSha, evidenceDigest: hash('evidence'), summaryPreimage: { commentId: null, body: '', digest: summaryPreimageDigest('') },
      pendingSummaryDigest: hash('pending'), finalSummaryDigest: hash('final'), artifact: localArtifacts[0]!, attempt: 1,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
    const staged = transitionManualValidationTransaction(transaction, 'summary-staged');
    assert.ok(staged.ok);
    const validationReceipt = createManualValidationReceipt({ transactionId: transaction.transactionId, taskId: f.taskId, prNumber: 1,
      prHeadSha: f.headSha, evidenceDigest: transaction.evidenceDigest, artifact: localArtifacts[0]!,
      artifactSha256: hash(fs.readFileSync(path.join(f.taskDir, localArtifacts[0]!), 'utf8')), pendingSummaryDigest: transaction.pendingSummaryDigest,
      finalSummaryDigest: transaction.finalSummaryDigest, committedAt: '2026-01-01T00:00:01.000Z' });
    const receipted = transitionManualValidationTransaction(staged.value, 'receipt-committed', { committedReceipt: validationReceipt.receiptDigest });
    assert.ok(receipted.ok);
    const promoting = transitionManualValidationTransaction(receipted.value, 'final-promotion-in-progress', { eventAppended: true });
    assert.ok(promoting.ok);
    const committed = transitionManualValidationTransaction(promoting.value, 'committed', { postWriteVerified: true });
    assert.ok(committed.ok);
    writeManualValidationTransactionAtomic(f.taskDir, committed.value);
    writeManualValidationReceiptAtomic(f.taskDir, validationReceipt);
    const evidenceFiles = [...localArtifacts, '.manual-validation/receipt.json', '.manual-validation/transaction.json'];
    const evidenceBefore = evidenceFiles.map((name) => hash(fs.readFileSync(path.join(f.taskDir, name), 'utf8')));
    const issuePayloads: string[] = [];
    const client = createGitHubClient({ retryDelaysMs: [], runner(args, options) {
      if (args.some((arg) => /\/issues\/(?:7\/comments|comments\/\d+)$/.test(arg)) && args.some((arg) => ['POST', 'PATCH'].includes(arg))) issuePayloads.push(String(options.input ?? ''));
      const child = spawnSync(process.execPath, [JSON.parse(f.env.AGENT_INFRA_GH_ARGS_JSON)[0], ...args], {
        cwd: options.cwd, input: options.input, encoding: 'utf8', env: gitSafeEnv({ ...env, GH_FAKE_USER: 'author-b', GH_FAKE_COMMENT_USER: 'author-b' })
      });
      return { status: child.status, stdout: child.stdout || '', stderr: child.stderr || '', error: child.error };
    } });
    const opts: TaskFinalizationOptions = {
      repoRoot: f.root,
      backfill: (taskRef, options) => backfillCompletionComments(taskRef, { ...options, client }),
      verify: () => Promise.resolve({ status: 'pass' as const, changed: false, event: 'complete-task.completed' as const, requestRef: f.taskId, taskId: f.taskId, taskDir: f.taskDir, taskState: 'completed' as const, skill: 'complete-task', mode: 'gate', artifact: null, invocations: [], error: null }),
      commentSync: (taskRef: string, options: Parameters<typeof syncPlatformComment>[1]) => syncPlatformComment(taskRef, { ...options, client }),
      issueSync: () => Promise.resolve(platformResult('no-op', { capabilities: { authenticated: true, comment: true, triage: true, push: true, admin: false }, issue: { identity: { kind: 'number', value: 7 }, body: 'Issue requirements', issueType: 'Task', fields: {} }, operations: ['requirements', 'issue-type', 'fields'].map((name) => ({ name, status: 'no-op' as const, reasonCode: null })) } as any) as any),
      issueInspect: () => Promise.resolve(platformResult('no-op', { issue: { identity: { kind: 'number', value: 7 }, body: 'Issue requirements', issueType: 'Task', fields: {} } } as any) as any)
    };
    const result = await applyTaskFinalization({ taskRef: f.taskId, intent: 'complete', agent: 'codex' }, opts);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    const archivedDir = path.join(taskWorkspaceRoot(f.root), 'completed', f.taskId);
    assert.deepEqual(evidenceFiles.map((name) => hash(fs.readFileSync(path.join(archivedDir, name), 'utf8'))), evidenceBefore);
    const archivedTask = fs.readFileSync(path.join(archivedDir, 'task.md'), 'utf8');
    for (const artifact of localArtifacts) assert.ok(archivedTask.includes(artifact));
    assert.ok(issuePayloads.length > 0);
    for (const token of localTokens) assert.equal(issuePayloads.some((payload) => payload.includes(token)), false);
    const comments = JSON.parse(fs.readFileSync(commentsPath, 'utf8'));
    assert.deepEqual(comments[0], original);
    assert.ok(comments.some((comment: { body: string }) => comment.body.includes('Allowed analysis')));
    for (const token of localTokens) assert.equal(comments.some((comment: { body: string }) => comment.body.includes(token)), false);
    assert.equal(comments.at(-1).body.split('\n')[0], `<!-- sync-issue:${f.taskId}:summary -->`);
    assert.equal(readTaskFinalizationReceipt(f.root, f.taskId)?.summary, 'done');
    assert.equal(readTaskFinalizationReceipt(f.root, f.taskId)?.taskComment, 'done');
    const callsBeforeRecovery = fs.readFileSync(f.calls, 'utf8').length;
    const commentsBeforeRecovery = fs.readFileSync(commentsPath, 'utf8');
    const journalBeforeRecovery = readPlatformOperationJournal(f.taskId, f.root);
    const receiptBeforeRecovery = readTaskFinalizationReceipt(f.root, f.taskId);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const replay = source(['task-platform-recovery', f.taskId, 'recover', '--agent', 'codex'], 'author-b');
      assert.equal(replay.status, 0, replay.stderr || replay.stdout);
      assert.equal(JSON.parse(replay.stdout).status, 'no-op');
      assert.equal(fs.readFileSync(commentsPath, 'utf8'), commentsBeforeRecovery);
      assert.deepEqual(readPlatformOperationJournal(f.taskId, f.root), journalBeforeRecovery);
      assert.deepEqual(readTaskFinalizationReceipt(f.root, f.taskId), receiptBeforeRecovery);
    }
    const recoveryCalls = fs.readFileSync(f.calls, 'utf8').slice(callsBeforeRecovery).trim().split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
    assert.equal(recoveryCalls.some((args) => args.some((arg) => /\/comments(?:\/\d+)?$/.test(arg))
      && args.some((arg) => ['POST', 'PATCH', 'DELETE'].includes(arg))), false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('platform-pr create reports accepted, replay, and uncertain POST outcomes', () => {
  const createdFixture = createFixture();
  try {
    const env = { ...createdFixture.env, GH_FAKE_CREATED_HEAD_SHA: createdFixture.headSha };
    const created = run([
      'create', createdFixture.taskId, '--agent', 'codex', '--base', 'main', '--head', 'feature',
      '--title-file', 'title.txt', '--body-file', 'body.md'
    ], { cwd: createdFixture.root, env });
    assert.equal(created.status, 0, created.stderr || created.stdout);
    assert.deepEqual(JSON.parse(created.stdout).creation, { kind: 'created', createdByCurrentOperation: true });
    const bound = readPrDeliveryFact(parseTypedTaskFrontmatter(fs.readFileSync(path.join(createdFixture.taskDir, 'task.md'), 'utf8')));
    assert.equal(bound.status, 'valid');
    assert.equal(bound.fact.state, 'bound');
    if (bound.fact.state === 'bound') assert.equal(bound.fact.provenance.establishedBy, 'create-post');

    const replay = run([
      'create', createdFixture.taskId, '--agent', 'codex', '--base', 'main', '--head', 'feature',
      '--title-file', 'title.txt', '--body-file', 'body.md'
    ], { cwd: createdFixture.root, env });
    assert.equal(replay.status, 0, replay.stderr || replay.stdout);
    assert.deepEqual(JSON.parse(replay.stdout).creation, { kind: 'no-op', createdByCurrentOperation: false });
  } finally {
    fs.rmSync(createdFixture.root, { recursive: true, force: true });
  }

  const uncertainFixture = createFixture();
  try {
    fs.writeFileSync(uncertainFixture.counter, '1');
    const output = run([
      'create', uncertainFixture.taskId, '--agent', 'codex', '--base', 'main', '--head', 'feature',
      '--title-file', 'title.txt', '--body-file', 'body.md'
    ], {
      cwd: uncertainFixture.root,
      env: {
        ...uncertainFixture.env,
        GH_FAKE_TRANSIENT_FAIL_MATCHER: 'POST',
        GH_FAKE_TRANSIENT_FAIL_COUNTER_FILE: uncertainFixture.counter
      }
    });
    assert.equal(output.status, 2, output.stderr || output.stdout);
    const payload = JSON.parse(output.stdout);
    assert.equal(payload.creation.kind, 'unknown');
    assert.equal(payload.creation.errorCode, 'PR_CREATE_OUTCOME_UNKNOWN');
    const fact = readPrDeliveryFact(parseTypedTaskFrontmatter(fs.readFileSync(path.join(uncertainFixture.taskDir, 'task.md'), 'utf8')));
    assert.equal(fact.status, 'valid');
    assert.equal(fact.fact.state, 'unbound');
  } finally {
    fs.rmSync(uncertainFixture.root, { recursive: true, force: true });
  }
});

void test('post-create inspection preserves returned failure and thrown exception classifications', async () => {
  for (const mode of ['failure', 'throw'] as const) {
    const f = createFixture();
    try {
      const delegate = createGitHubClient({ retryDelaysMs: [], runner(args, options) {
        const child = spawnSync(process.execPath, [f.env.AGENT_INFRA_GH_ARGS_JSON ? JSON.parse(f.env.AGENT_INFRA_GH_ARGS_JSON)[0] : '', ...args], {
          cwd: options.cwd, input: options.input, encoding: 'utf8', env: gitSafeEnv({ ...f.env, GH_FAKE_CREATED_HEAD_SHA: f.headSha })
        });
        return { status: child.status, stdout: child.stdout || '', stderr: child.stderr || '', error: child.error };
      } });
      let posted = false;
      const client: GitHubClient = {
        ...delegate,
        json<T>(args: string[], options = {}) {
          if (posted && args.some((arg) => /pulls\/1$/.test(arg))) {
            if (mode === 'throw') throw new Error('inspection exception');
            return { ok: false, error: { code: 'PLATFORM_REQUEST_FAILED', message: 'inspection failure', retryable: false } } as ReturnType<GitHubClient['json']> as ReturnType<GitHubClient['json']> & { ok: false };
          }
          const response = delegate.json<T>(args, options);
          if (args.includes('POST') && args.some((arg) => /\/pulls$/.test(arg))) posted = true;
          return response;
        }
      };
      const output = await createPlatformPullRequest(f.taskId, {
        cwd: f.root, agent: 'codex', base: 'main', head: 'feature', title: 'title', body: 'body', client,
        coordinate: async (input) => input.execute()
      });
      assert.equal(posted, true);
      if (mode === 'failure') {
        assert.deepEqual(output.creation, { kind: 'created', createdByCurrentOperation: true });
        assert.equal(output.error?.code, 'PLATFORM_REQUEST_FAILED');
      } else {
        assert.deepEqual(output.creation, { kind: 'not-created', reason: 'precondition-failed', createdByCurrentOperation: false });
        assert.equal(output.error?.code, 'PR_CREATE_FAILED');
      }
    } finally {
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  }
});

void test('platform-pr preserves created outcome when post-accepted task binding fails', () => {
  const f = createFixture();
  try {
    const invalidTask = fs.readFileSync(path.join(f.taskDir, 'task.md'), 'utf8')
      .replace(/## Review Disagreement Ledger[\s\S]*$/, '## Notes\n');
    const output = run([
      'create', f.taskId, '--agent', 'codex', '--base', 'main', '--head', 'feature',
      '--title-file', 'title.txt', '--body-file', 'body.md'
    ], {
      cwd: f.root,
      env: {
        ...f.env,
        GH_FAKE_CREATED_HEAD_SHA: f.headSha,
        GH_FAKE_POST_TASK_PATH: path.join(f.taskDir, 'task.md'),
        GH_FAKE_POST_TASK_CONTENT: invalidTask
      }
    });
    assert.equal(output.status, 1, output.stderr || output.stdout);
    const payload = JSON.parse(output.stdout);
    assert.deepEqual(payload.creation, { kind: 'created', createdByCurrentOperation: true });
    assert.equal(payload.error.code, 'PR_CREATED_BIND_FAILED');
    const fact = readPrDeliveryFact(parseTypedTaskFrontmatter(fs.readFileSync(path.join(f.taskDir, 'task.md'), 'utf8')));
    assert.equal(fact.status, 'valid');
    assert.equal(fact.fact.state, 'unbound');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('platform-pr bind rejects mismatched task and delivery identities before writing', () => {
  const f = createFixture();
  try {
    fs.writeFileSync(f.pr, JSON.stringify({
      number: 1, node_id: 'PR_1', html_url: 'https://github.com/fitlab-ai/agent-infra/pull/1',
      state: 'open', title: 'Wrong PR', body: '', draft: false,
      head: { ref: 'unrelated-feature', sha: 'a'.repeat(40), repo: { full_name: 'fitlab-ai/agent-infra' } },
      base: { ref: 'release', sha: 'b'.repeat(40), repo: { full_name: 'fitlab-ai/agent-infra' } },
      merged_at: null, merge_commit_sha: null
    }));
    const before = fs.readFileSync(path.join(f.taskDir, 'task.md'), 'utf8');
    const output = run(['bind', f.taskId, '--agent', 'codex', '--pr', '1'], { cwd: f.root, env: f.env });
    assert.equal(output.status, 1, output.stderr || output.stdout);
    assert.equal(JSON.parse(output.stdout).error.code, 'PR_BIND_IDENTITY_MISMATCH');
    assert.equal(fs.readFileSync(path.join(f.taskDir, 'task.md'), 'utf8'), before);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('platform-pr bind accepts a rebased existing PR without rewriting its historical fact', () => {
  const f = createFixture(boundFixture(1));
  try {
    const taskPath = path.join(f.taskDir, 'task.md');
    const before = fs.readFileSync(taskPath, 'utf8');
    const output = run(['bind', f.taskId, '--agent', 'codex', '--pr', '1'], { cwd: f.root, env: f.env });
    assert.equal(output.status, 0, output.stderr || output.stdout);
    assert.equal(JSON.parse(output.stdout).status, 'no-op');
    assert.equal(fs.readFileSync(taskPath, 'utf8'), before);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('recovery replays a rebased PR bind before the queued comment without changing the historical fact', () => {
  const f = createFixture(boundFixture(1));
  try {
    const taskPath = path.join(f.taskDir, 'task.md');
    const before = fs.readFileSync(taskPath, 'utf8');
    const intent = { action: 'bind' as const, prToken: '1' };
    const expectedDigest = createHash('sha256').update(JSON.stringify({
      taskId: f.taskId, intent, identityInput: { pr: '1' }
    })).digest('hex');
    const operation = { taskRef: f.taskId, cwd: f.root, kind: 'pull-request' as const, target: 'pr:1',
      expectedDigest, dependency: 'required' as const, pullRequest: intent };
    recordPlatformOperation({ ...operation, state: 'pending' });
    const failed = recordPlatformOperation({ ...operation, state: 'failed', lastCode: 'PR_BIND_IDENTITY_MISMATCH' });
    assert.notEqual(f.headSha, 'a'.repeat(40));
    const later = inspectPlatformCommentOperation(f.taskId, { kind: 'task', agent: 'codex', cwd: f.root });
    assert.ok(later);
    recordPlatformOperation({ taskRef: f.taskId, cwd: f.root, ...later, dependency: 'deferred', state: 'queued' });
    const comments = path.join(f.root, 'comments.json');
    fs.writeFileSync(comments, '[]');
    const withComments = { ...f, env: { ...f.env, GH_FAKE_COMMENTS_PATH: comments, GH_FAKE_USER: 'test-user', GH_FAKE_COMMENT_USER: 'test-user' } };
    fs.writeFileSync(f.calls, '');
    const recovery = recover(withComments);
    assert.equal(recovery.status, 0, recovery.stdout || recovery.stderr);
    const recovered = readPlatformOperationJournal(f.taskId, f.root).operations[0]!;
    assert.equal(recovered.id, failed.id);
    assert.equal(recovered.state, 'succeeded');
    assert.equal(recovered.lastCode, null);
    assert.equal(fs.readFileSync(taskPath, 'utf8'), before);
    assert.equal(readPlatformOperationJournal(f.taskId, f.root).operations[1]?.state, 'succeeded');
    assert.equal(JSON.parse(fs.readFileSync(comments, 'utf8')).length, 1);
    const calls = fs.readFileSync(f.calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);
    const inspected = calls.findIndex((args) => args.some((arg) => /\/pulls\/1$/.test(arg)));
    const posted = calls.findIndex((args) => args.some((arg) => /\/issues\/7\/comments$/.test(arg)));
    assert.ok(inspected >= 0 && posted > inspected);
    assert.equal(recover(withComments).status, 0);
    assert.equal(JSON.parse(fs.readFileSync(comments, 'utf8')).length, 1);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('platform-pr bind normalizes a potential merge commit on an open PR', () => {
  const f = createFixture();
  try {
    const pr = JSON.parse(fs.readFileSync(f.pr, 'utf8')) as Record<string, unknown>;
    pr.merge_commit_sha = 'p'.repeat(40);
    fs.writeFileSync(f.pr, JSON.stringify(pr));
    const output = run(['bind', f.taskId, '--agent', 'codex', '--pr', '1'], { cwd: f.root, env: f.env });
    assert.equal(output.status, 0, output.stderr || output.stdout);
    assert.equal(JSON.parse(output.stdout).status, 'applied');
    const fact = readPrDeliveryFact(parseTypedTaskFrontmatter(fs.readFileSync(path.join(f.taskDir, 'task.md'), 'utf8')));
    assert.equal(fact.status, 'valid');
    assert.equal(fact.fact.state, 'bound');
    if (fact.fact.state === 'bound') {
      assert.equal(fact.fact.binding.remoteState, 'open');
      assert.equal(fact.fact.binding.mergedAt, null);
      assert.equal(fact.fact.binding.mergeCommitSha, null);
    }
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('platform-pr bind dry-run does not create a replayable journal operation', () => {
  const f = createFixture();
  try {
    const output = run(['bind', f.taskId, '--agent', 'codex', '--pr', '1', '--dry-run'], { cwd: f.root, env: f.env });
    assert.equal(output.status, 0, output.stderr || output.stdout);
    assert.equal(JSON.parse(output.stdout).status, 'planned');
    assert.equal(readPlatformOperationJournal(f.taskId, f.root).operations.some((operation) => operation.kind === 'pull-request'), false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('platform-pr external binding rechecks the selected identity before writing', () => {
  const f = externalFixture('---\nid: {task-id}\nstatus: active\nplatform_issue_identity: \'{"kind":"number","value":767}\'\n---\n\n# Task\n\n## Activity Log\n');
  try {
    const before = fs.readFileSync(path.join(f.taskDir, 'task.md'), 'utf8');
    const selected = JSON.parse(fs.readFileSync(f.selectedPr, 'utf8')) as Record<string, unknown>;
    selected.head = { ref: 'changed-after-selection', sha: 'a'.repeat(40), repo: { full_name: 'contributor/agent-infra' } };
    fs.writeFileSync(f.selectedPr, JSON.stringify(selected));
    const output = run(['resolve-external', f.taskId, '--agent', 'codex'], { cwd: f.root, env: f.env });
    assert.equal(output.status, 1, output.stderr || output.stdout);
    assert.equal(JSON.parse(output.stdout).error.code, 'PR_EXTERNAL_IDENTITY_MISMATCH');
    const fact = readPrDeliveryFact(parseTypedTaskFrontmatter(fs.readFileSync(path.join(f.taskDir, 'task.md'), 'utf8')));
    assert.equal(fact.status, 'valid');
    assert.equal(fact.fact.state, 'unbound');
    assert.equal(fs.readFileSync(path.join(f.taskDir, 'task.md'), 'utf8'), before);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('external recheck refuses missing current head instead of reusing the selected head', () => {
  const f = externalFixture('---\nid: {task-id}\nstatus: active\nplatform_issue_identity: \'{"kind":"number","value":7}\'\n---\n\n# Task\n\n## Activity Log\n');
  try {
    const taskPath = path.join(f.taskDir, 'task.md');
    const before = fs.readFileSync(taskPath, 'utf8');
    const configPath = path.join(f.root, '.agents', '.airc.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.platform = { type: 'trae', providers: { trae: {
      source: filePath('tests/fixtures/platform-providers/in-label-provider.mjs'),
      config: { callsPath: f.calls, closingMatch: true, closingMerged: true, omitInspectedHead: true }
    } } };
    fs.writeFileSync(configPath, JSON.stringify(config));
    const output = run(['resolve-external', f.taskId, '--agent', 'codex'], { cwd: f.root, env: f.env });
    assert.equal(output.status, 1, output.stdout || output.stderr);
    assert.equal(JSON.parse(output.stdout).error.code, 'PR_IDENTITY_MISSING');
    assert.match(fs.readFileSync(f.calls, 'utf8'), /changeRequests\.listClosing\nchangeRequests\.inspect\n/);
    assert.equal(fs.readFileSync(taskPath, 'utf8'), before);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

for (const [label, mutation] of [
  ['unmerged', { state: 'open', merged_at: null, merge_commit_sha: null }],
  ['changed merge commit', { merge_commit_sha: 'd'.repeat(40) }]
] as const) {
  void test(`platform-pr external binding rejects ${label} merged evidence before writing`, () => {
    const f = externalFixture('---\nid: {task-id}\nstatus: active\nplatform_issue_identity: \'{"kind":"number","value":767}\'\n---\n\n# Task\n\n## Activity Log\n');
    try {
      const taskPath = path.join(f.taskDir, 'task.md');
      const before = fs.readFileSync(taskPath, 'utf8');
      const selected = JSON.parse(fs.readFileSync(f.selectedPr, 'utf8')) as Record<string, unknown>;
      Object.assign(selected, mutation);
      fs.writeFileSync(f.selectedPr, JSON.stringify(selected));
      const output = run(['resolve-external', f.taskId, '--agent', 'codex'], { cwd: f.root, env: f.env });
      assert.equal(output.status, 1, output.stderr || output.stdout);
      assert.equal(JSON.parse(output.stdout).error.code, 'PR_EXTERNAL_IDENTITY_MISMATCH');
      assert.equal(fs.readFileSync(taskPath, 'utf8'), before);
    } finally {
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  });
}

void test('platform-pr skip refuses a bound fact without mutation', () => {
  const current = createFixture(buildBoundFact({
    identity: {
      resource: { kind: 'number', value: 1 }, repository: 'fitlab-ai/agent-infra',
      url: 'https://github.com/fitlab-ai/agent-infra/pull/1',
      head: { repository: 'fitlab-ai/agent-infra', ref: 'feature', sha: 'a'.repeat(40) },
      base: { repository: 'fitlab-ai/agent-infra', ref: 'main', sha: 'b'.repeat(40) }
    },
    source: 'created', verifiedAt: '2026-01-01T00:00:00.000Z', remoteState: 'open'
  }));
  try {
    const before = fs.readFileSync(path.join(current.taskDir, 'task.md'), 'utf8');
    const conflict = run(['skip', current.taskId, '--agent', 'codex'], { cwd: current.root, env: current.env });
    assert.equal(conflict.status, 1, conflict.stderr || conflict.stdout);
    assert.equal(JSON.parse(conflict.stdout).error.code, 'PR_DELIVERY_FACT_CONFLICT');
    assert.equal(fs.readFileSync(path.join(current.taskDir, 'task.md'), 'utf8'), before);
  } finally {
    fs.rmSync(current.root, { recursive: true, force: true });
  }
});

void test('platform-pr skip refuses completed tasks without mutation', () => {
  const f = externalFixture('---\nid: {task-id}\nstatus: active\n---\n\n# Task\n\n## Activity Log\n');
  try {
    const completedDir = path.join(taskWorkspaceRoot(f.root),  'completed', f.taskId);
    fs.mkdirSync(path.dirname(completedDir), { recursive: true });
    fs.renameSync(f.taskDir, completedDir);
    const taskPath = path.join(completedDir, 'task.md');
    const before = fs.readFileSync(taskPath, 'utf8');
    const output = run(['skip', f.taskId, '--agent', 'codex'], { cwd: f.root, env: f.env });
    assert.equal(output.status, 1, output.stderr || output.stdout);
    assert.equal(JSON.parse(output.stdout).error.code, 'TASK_STATE_INVALID');
    assert.equal(fs.readFileSync(taskPath, 'utf8'), before);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('platform-pr skip writes and replays the current skipped fact without platform calls', () => {
  const f = externalFixture('---\nid: {task-id}\nstatus: active\n---\n\n# Task\n\n## Activity Log\n');
  try {
    const output = run(['skip', f.taskId, '--agent', 'codex'], { cwd: f.root, env: f.env });
    assert.equal(output.status, 0, output.stderr || output.stdout);
    assert.equal(JSON.parse(output.stdout).status, 'applied');
    const taskPath = path.join(f.taskDir, 'task.md');
    const fact = readPrDeliveryFact(parseTypedTaskFrontmatter(fs.readFileSync(taskPath, 'utf8')));
    assert.equal(fact.status, 'valid');
    if (fact.status === 'valid') {
      assert.equal(fact.fact.state, 'skipped');
      assert.equal(fact.fact.reason, 'explicit');
    }
    const replay = run(['skip', f.taskId, '--agent', 'codex'], { cwd: f.root, env: f.env });
    assert.equal(replay.status, 0, replay.stderr || replay.stdout);
    assert.equal(JSON.parse(replay.stdout).status, 'no-op');
    assert.equal(fs.existsSync(f.calls) ? fs.readFileSync(f.calls, 'utf8').trim() : '', '');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('platform-pr skip dry-run does not mutate the current fact', () => {
  const f = externalFixture('---\nid: {task-id}\nstatus: active\n---\n\n# Task\n\n## Activity Log\n');
  try {
    const taskPath = path.join(f.taskDir, 'task.md');
    const before = fs.readFileSync(taskPath, 'utf8');
    const output = run(['skip', f.taskId, '--agent', 'codex', '--dry-run'], { cwd: f.root, env: f.env });
    assert.equal(output.status, 0, output.stderr || output.stdout);
    assert.equal(JSON.parse(output.stdout).status, 'planned');
    assert.equal(fs.readFileSync(taskPath, 'utf8'), before);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('platform-pr skip refuses required PR policy and missing facts without mutation', () => {
  const required = externalFixture('---\nid: {task-id}\nstatus: active\n---\n\n# Task\n\n## Activity Log\n');
  try {
    fs.writeFileSync(path.join(required.root, '.agents', '.airc.json'), JSON.stringify({ project: taskWorkspaceProject(required.root), prFlow: 'required' }));
    const taskPath = path.join(required.taskDir, 'task.md');
    const before = fs.readFileSync(taskPath, 'utf8');
    const output = run(['skip', required.taskId, '--agent', 'codex'], { cwd: required.root, env: required.env });
    assert.equal(output.status, 1, output.stderr || output.stdout);
    assert.equal(JSON.parse(output.stdout).error.code, 'PR_SKIP_FORBIDDEN');
    assert.equal(fs.readFileSync(taskPath, 'utf8'), before);
  } finally {
    fs.rmSync(required.root, { recursive: true, force: true });
  }

  const missing = externalFixture('---\nid: {task-id}\nstatus: active\n---\n\n# Task\n\n## Activity Log\n');
  try {
    const taskPath = path.join(missing.taskDir, 'task.md');
    const before = fs.readFileSync(taskPath, 'utf8').replace(/^pr_delivery_fact:.*\n/m, '');
    fs.writeFileSync(taskPath, before);
    const output = run(['skip', missing.taskId, '--agent', 'codex'], { cwd: missing.root, env: missing.env });
    assert.equal(output.status, 1, output.stderr || output.stdout);
    assert.equal(JSON.parse(output.stdout).error.code, 'PR_DELIVERY_FACT_MISSING');
    assert.equal(fs.readFileSync(taskPath, 'utf8'), before);
  } finally {
    fs.rmSync(missing.root, { recursive: true, force: true });
  }
});

void test('platform-pr resolve-external preserves normal tasks and fails explicitly when an empty inventory lacks an Issue', () => {
  const withArtifact = externalFixture('---\nid: {task-id}\nstatus: active\n---\n\n# Task\n\n## Activity Log\n');
  try {
    fs.writeFileSync(path.join(withArtifact.taskDir, 'analysis.md'), '# analysis\n');
    const normal = run(['resolve-external', withArtifact.taskId, '--agent', 'codex'], { cwd: withArtifact.root, env: withArtifact.env });
    assert.equal(normal.status, 0, normal.stderr || normal.stdout);
    assert.equal(JSON.parse(normal.stdout).mode, 'normal');
    const calls = fs.readFileSync(withArtifact.calls, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as string[]);
    assert.equal(calls.some((call) => call.some((arg) => arg.includes('closedByPullRequestsReferences'))), false);
  } finally {
    fs.rmSync(withArtifact.root, { recursive: true, force: true });
  }

  const withoutIssue = externalFixture('---\nid: {task-id}\nstatus: active\n---\n\n# Task\n\n## Activity Log\n');
  try {
    const failed = run(['resolve-external', withoutIssue.taskId, '--agent', 'codex'], { cwd: withoutIssue.root, env: withoutIssue.env });
    assert.equal(failed.status, 1);
    assert.equal(JSON.parse(failed.stdout).error.code, 'EXTERNAL_DELIVERY_ISSUE_REQUIRED');
  } finally {
    fs.rmSync(withoutIssue.root, { recursive: true, force: true });
  }
});

void test('platform-pr resolve-external paginates, binds one merged fork PR, audits evidence, and replays idempotently', () => {
  const f = externalFixture('---\nid: {task-id}\nstatus: active\nplatform_issue_identity: \'{"kind":"number","value":767}\'\n---\n\n# Task\n\n## Activity Log\n');
  try {
    const args = ['resolve-external', f.taskId, '--agent', 'codex'];
    const first = run(args, { cwd: f.root, env: f.env });
    assert.equal(first.status, 0, first.stderr || first.stdout);
    const firstResult = JSON.parse(first.stdout);
    assert.equal(firstResult.mode, 'external');
    assert.equal(firstResult.authorization, 'unique');
    assert.equal(firstResult.selected.number, 771);
    const content = fs.readFileSync(path.join(f.taskDir, 'task.md'), 'utf8');
    const fact = readPrDeliveryFact(parseTypedTaskFrontmatter(content));
    assert.equal(fact.status, 'valid');
    assert.equal(fact.fact.state, 'bound');
    assert.deepEqual(fact.fact.identity.resource, { kind: 'number', value: 771 });
    assert.equal((content.match(/\*\*Bind External PR\*\*/g) || []).length, 1);

    const replay = run(['resolve-external', f.taskId, '--agent', 'claude'], { cwd: f.root, env: f.env });
    assert.equal(replay.status, 0, replay.stderr || replay.stdout);
    assert.equal(JSON.parse(replay.stdout).status, 'no-op');
    const replayContent = fs.readFileSync(path.join(f.taskDir, 'task.md'), 'utf8');
    assert.equal((replayContent.match(/\*\*Bind External PR\*\*/g) || []).length, 1);

    const explicitReplay = run(['resolve-external', f.taskId, '--agent', 'codex', '--pr', '771'], { cwd: f.root, env: f.env });
    assert.equal(explicitReplay.status, 0, explicitReplay.stderr || explicitReplay.stdout);
    assert.equal(JSON.parse(explicitReplay.stdout).status, 'no-op');
    const explicitReplayContent = fs.readFileSync(path.join(f.taskDir, 'task.md'), 'utf8');
    assert.equal((explicitReplayContent.match(/\*\*Bind External PR\*\*/g) || []).length, 1);

    const calls = fs.readFileSync(f.calls, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line) as string[]);
    assert.equal(calls.filter((call) => call.some((arg) => arg.includes('closedByPullRequestsReferences'))).length, 6);
    assert.equal(calls.some((call) => call.includes('POST') && call.some((arg) => /\/pulls$/.test(arg))), false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('platform-pr create refuses to locate or create a PR before remote branch delivery', () => {
  const root = createTempDir('platform-pr-cli-');
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    fs.writeFileSync(path.join(root, 'source.txt'), 'base\n');
    execFileSync('git', ['add', 'source.txt'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    const remote = path.join(root, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:fitlab-ai/agent-infra.git'], { cwd: root });
    execFileSync('git', ['remote', 'add', 'aaa', 'https://github.com/fitlab-ai/agent-infra.git'], { cwd: root });
    execFileSync('git', ['config', `url.${remote}.insteadOf`, 'https://github.com/fitlab-ai/agent-infra.git'], { cwd: root });
    const taskId = 'TASK-20260101-000001';
    const taskDir = path.join(taskWorkspaceRoot(root),  'active', taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({ project: taskWorkspaceProject(root), platform: { type: 'github' }, delivery: { remote: 'origin', baseRef: 'main' } }));
    fs.writeFileSync(path.join(taskDir, 'task.md'), [
      '---', `id: ${taskId}`, 'type: feature', 'status: active', 'platform_issue_identity: \'{"kind":"number","value":7}\'', factLine(buildUnboundFact()), '---', '',
      '# Task', '', '## Activity Log', ''
    ].join('\n'));
    const title = path.join(root, 'title.txt');
    const body = path.join(root, 'body.md');
    const pulls = path.join(root, 'pulls.json');
    const calls = path.join(root, 'calls.jsonl');
    const fake = path.join(root, 'fake-gh.cjs');
    fs.writeFileSync(title, 'feat: create adapter\n');
    fs.writeFileSync(body, 'Body\n\nCloses #7\n');
    fs.writeFileSync(pulls, '[]');
    fs.copyFileSync(filePath('tests/fixtures/validate-artifact/fake-gh.js'), fake);
    const env = {
      AGENT_INFRA_GH_BIN: process.execPath,
      AGENT_INFRA_GH_ARGS_JSON: JSON.stringify([fake]),
      GH_FAKE_PRS_PATH: pulls,
      GH_FAKE_ARGS_PATH: calls
    };
    const args = ['create', taskId, '--agent', 'codex', '--base', 'main', '--head', 'feature', '--title-file', title, '--body-file', body];
    const created = run(args, { cwd: root, env });
    assert.equal(created.status, 1, `${created.stderr}\n${created.stdout}`);
    assert.equal(JSON.parse(created.stdout).error.code, 'PR_REMOTE_BRANCH_MISSING');
    const records = fs.readFileSync(calls, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line) as string[]);
    assert.equal(records.filter((call) => call.includes('POST') && call.some((item) => /\/pulls$/.test(item))).length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('platform-pr create rechecks a bound PR before replaying it', () => {
  const root = createTempDir('platform-pr-bound-replay-');
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    fs.writeFileSync(path.join(root, 'source.txt'), 'base\n');
    execFileSync('git', ['add', 'source.txt'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    const remote = path.join(root, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:fitlab-ai/agent-infra.git'], { cwd: root });
    execFileSync('git', ['remote', 'add', 'aaa', 'https://github.com/fitlab-ai/agent-infra.git'], { cwd: root });
    execFileSync('git', ['config', `url.${remote}.insteadOf`, 'https://github.com/fitlab-ai/agent-infra.git'], { cwd: root });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const taskId = 'TASK-20260101-000001';
    const taskDir = path.join(taskWorkspaceRoot(root),  'active', taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({ project: taskWorkspaceProject(root), platform: { type: 'github' }, delivery: { remote: 'origin', baseRef: 'main' } }));
    fs.writeFileSync(path.join(taskDir, 'task.md'), [
      '---', `id: ${taskId}`, 'type: feature', 'status: active', 'platform_issue_identity: \'{"kind":"number","value":7}\'',
      factLine(boundFixture(771, headSha)), '---', '', '# Task', '', '## Activity Log', ''
    ].join('\n'));
    const title = path.join(root, 'title.txt');
    const body = path.join(root, 'body.md');
    const pr = path.join(root, 'pr.json');
    const calls = path.join(root, 'calls.jsonl');
    const fake = path.join(root, 'fake-gh.cjs');
    fs.writeFileSync(title, 'feat: replay bound PR\n');
    fs.writeFileSync(body, 'Body\n');
    fs.writeFileSync(pr, JSON.stringify({
      number: 771, node_id: 'PR_771', html_url: 'https://github.com/fitlab-ai/agent-infra/pull/771',
      state: 'open', head: { ref: 'feature', sha: headSha, repo: { full_name: 'fitlab-ai/agent-infra' } },
      base: { ref: 'main', sha: 'base-sha', repo: { full_name: 'fitlab-ai/agent-infra' } }
    }));
    fs.copyFileSync(filePath('tests/fixtures/validate-artifact/fake-gh.js'), fake);
    const env = {
      AGENT_INFRA_GH_BIN: process.execPath,
      AGENT_INFRA_GH_ARGS_JSON: JSON.stringify([fake]),
      GH_FAKE_PR_PATH: pr,
      GH_FAKE_ARGS_PATH: calls
    };
    const replay = run([
      'create', taskId, '--agent', 'codex', '--base', 'main', '--head', 'feature',
      '--title-file', title, '--body-file', body
    ], { cwd: root, env });
    assert.equal(replay.status, 1, `${replay.stderr}\n${replay.stdout}`);
    assert.equal(JSON.parse(replay.stdout).error.code, 'PR_REMOTE_BRANCH_MISSING');
    assert.equal((fs.readFileSync(calls, 'utf8').match(/pulls\/771/g) || []).length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('platform-pr create rejects a bound PR whose head differs from the verified branch', () => {
  const fixture = createFixture();
  try {
    const taskPath = path.join(fixture.taskDir, 'task.md');
    const task = fs.readFileSync(taskPath, 'utf8').replace(
      /^pr_delivery_fact:.*$/m,
      factLine(boundFixture(1, fixture.headSha))
    );
    fs.writeFileSync(taskPath, task);
    const pullRequest = JSON.parse(fs.readFileSync(fixture.pr, 'utf8')) as Record<string, any>;
    pullRequest.head.sha = 'f'.repeat(40);
    fs.writeFileSync(fixture.pr, JSON.stringify(pullRequest));

    const output = run([
      'create', fixture.taskId, '--agent', 'codex', '--base', 'main', '--head', 'feature',
      '--title-file', 'title.txt', '--body-file', 'body.md'
    ], { cwd: fixture.root, env: fixture.env });

    assert.equal(output.status, 1, output.stderr || output.stdout);
    assert.equal(JSON.parse(output.stdout).error.code, 'PR_BIND_IDENTITY_MISMATCH');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('platform-pr create does not require commit finalization evidence before remote validation', () => {
  const root = createTempDir('platform-pr-gate-');
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    fs.writeFileSync(path.join(root, 'source.txt'), 'base\n');
    execFileSync('git', ['add', 'source.txt'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    const remote = path.join(root, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:fitlab-ai/agent-infra.git'], { cwd: root });
    execFileSync('git', ['remote', 'add', 'aaa', 'https://github.com/fitlab-ai/agent-infra.git'], { cwd: root });
    execFileSync('git', ['config', `url.${remote}.insteadOf`, 'https://github.com/fitlab-ai/agent-infra.git'], { cwd: root });
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const taskId = 'TASK-20260101-000001';
    const taskDir = path.join(taskWorkspaceRoot(root),  'active', taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({ project: taskWorkspaceProject(root), platform: { type: 'github' }, delivery: { remote: 'origin', baseRef: 'main' } }));
    fs.writeFileSync(path.join(taskDir, 'task.md'), [
      '---', `id: ${taskId}`, 'type: feature', 'status: active', 'platform_issue_identity: \'{"kind":"number","value":7}\'', factLine(buildUnboundFact()), '---', '',
      '# Task', '', '## Activity Log', '',
      '- 2026-01-01 00:00:00+00:00 — **Commit [started]** by codex — started', ''
    ].join('\n'));
    fs.writeFileSync(path.join(taskDir, 'review-code.md'), [
      '# Review', '', '## Review Summary', '',
      '- **Overall Verdict**: Approved',
      '- **Findings (AI-actionable)**: 0 blockers, 0 major, 0 minor / **Manual-validation**: 0', ''
    ].join('\n'));
    const title = path.join(root, 'title.txt');
    const body = path.join(root, 'body.md');
    const pulls = path.join(root, 'pulls.json');
    const calls = path.join(root, 'calls.jsonl');
    const fake = path.join(root, 'fake-gh.cjs');
    fs.writeFileSync(title, 'feat: blocked\n');
    fs.writeFileSync(body, 'Body\n');
    fs.writeFileSync(pulls, '[]');
    fs.copyFileSync(filePath('tests/fixtures/validate-artifact/fake-gh.js'), fake);
    const env = {
      AGENT_INFRA_GH_BIN: process.execPath,
      AGENT_INFRA_GH_ARGS_JSON: JSON.stringify([fake]),
      GH_FAKE_PRS_PATH: pulls,
      GH_FAKE_ARGS_PATH: calls
    };

    const created = run([
      'create', taskId, '--agent', 'codex', '--base', 'main', '--head', 'feature',
      '--title-file', title, '--body-file', body
    ], { cwd: root, env });
    assert.equal(created.status, 1, created.stderr || created.stdout);
    const payload = JSON.parse(created.stdout);
    assert.equal(payload.status, 'failed');
    assert.equal(payload.error.code, 'PR_REMOTE_BRANCH_MISSING');
    const records = fs.readFileSync(calls, 'utf8').trim().split(/\r?\n/).filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
    assert.equal(records.filter((call) => call.includes('POST') && call.some((item) => /\/pulls$/.test(item))).length, 0);
    const task = fs.readFileSync(path.join(taskDir, 'task.md'), 'utf8');
    assert.equal(task.includes('Create PR [started]'), false);
    assert.equal(JSON.parse(JSON.parse((task.match(/^pr_delivery_fact: (.+)$/m) || [])[1] || '"{}"')).state, 'unbound');

  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('platform-pr CLI rejects incomplete and conflicting payloads before I/O', () => {
  for (const args of [
    ['create', 'TASK-1', '--agent', 'codex'],
    ['bind', 'TASK-1', '--agent', 'codex'],
    ['resolve-external', 'TASK-1'],
    ['sync', 'TASK-1', '--agent', 'codex'],
    ['change-report', 'TASK-1', '--agent', 'codex'],
    ['summary-sync', 'TASK-1', '--agent', 'codex']
  ]) {
    const output = run(args);
    assert.equal(output.status, 1, `${args.join(' ')}\n${output.stdout}\n${output.stderr}`);
    assert.equal(JSON.parse(output.stdout).error.code, 'PR_PAYLOAD_INVALID');
  }
});
