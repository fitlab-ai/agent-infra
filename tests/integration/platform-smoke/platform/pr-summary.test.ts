import { taskWorkspaceProject, taskWorkspaceRoot } from '../../../helpers.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  buildPullRequestSummary,
  reportWrite,
  summaryCommentState,
  summaryContext,
  warningResultForPrimary,
  prepareAndRenderPrSummaryContent
} from '../../../../lib/platform/pr-summary.ts';
import { syncPullRequestSummary as syncTypedPullRequestSummary } from '../../../../lib/platform/coordinated-writes.ts';
import type { GitHubClient } from '../../../../lib/platform/providers/github-client.ts';
import type { MechanicalChangeReport, PrecheckCandidate } from '../../../../lib/platform/pr-change-report.ts';
import { parsePrSummaryContent, renderPrSummaryContent } from '../../../../lib/platform/pr-summary-content.ts';

function summaryPayload(body: string): string {
  let manualState = 'not-required';
  if (/Manual Validation Pending|人工验证待收尾/u.test(body)) manualState = 'pending';
  if (/Manual Validation Passed|人工验证已通过/u.test(body)) manualState = 'passed';
  return JSON.stringify({
    overview: body.replace(/<!--\s*canonical-pr-change-report\s*-->/gu, '').replace(/###\s+(?:⏳\s+人工验证待收尾|✅\s+人工验证已通过).*$/su, '').trim() || 'Summary fixture.',
    tests: { state: 'not-started', detail: 'CI has not started in this fixture.' },
    review: { state: 'not-observed', detail: 'Remote reviews were not observed in this fixture.' },
    manualValidation: { state: manualState, detail: 'Manual validation fixture state.' },
    humanDecisions: { open: 0, resolved: 0, detail: 'No task decisions in this fixture.' },
    risks: 'No additional risks in this fixture.'
  });
}

async function syncPullRequestSummary(taskRef: string, options: Parameters<typeof syncTypedPullRequestSummary>[1]) {
  const body = options.body.startsWith('{') ? options.body : summaryPayload(options.body);
  return syncTypedPullRequestSummary(taskRef, { ...options, body });
}
import { buildBoundFact, encodePrDeliveryFact } from '../../../../lib/task/pr-delivery-fact.ts';
import { createManualValidationReceipt, manualValidationFinalSummaryDigest, writeManualValidationReceiptAtomic } from '../../../../lib/task/manual-validation-receipt.ts';
import { createManualValidationTransaction, summaryPreimageDigest, transitionManualValidationTransaction, writeManualValidationTransactionAtomic } from '../../../../lib/task/manual-validation-transaction.ts';
import {
  buildPrChangeReport,
  readPrChangeReport,
  replaceCanonicalReportPlaceholder,
  runMechanicalChangeReport,
  taskIntentDigest,
  writePrChangeReportAtomic
} from '../../../../lib/platform/pr-change-report.ts';
import { createTempDir, filePath } from '../../../helpers.ts';
import { recoverPlatformOperations } from '../../../../lib/task/platform-operation-recovery.ts';
import { readPlatformOperationJournal, recordPlatformOperation } from '../../../../lib/task/platform-operation-journal.ts';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function candidate(taskIntentSha256: string, diff: MechanicalChangeReport): PrecheckCandidate {
  const fullFiles = diff.full.files;
  const allocations = (files: typeof fullFiles) => files.flatMap((file) => file.locations.map((location) => ({ path: file.oldPath ?? file.newPath!, ...location })));
  return {
    taskIntentSha256,
    checks: ['target-alignment', 'change-composition', 'compatibility-policy', 'legacy-path-cleanup', 'redundancy', 'scope-discipline'].map((id) => ({
      id: id as PrecheckCandidate['checks'][number]['id'],
      verdict: 'pass' as const,
      evidence: [{ path: 'README.md', startLine: 1, endLine: 1, detail: 'Matches the approved task scope.' }],
      rationale: 'The complete diff is within the approved scope.',
      ...(id === 'change-composition' ? { groups: [{
        id: 'canonical-summary', target: 'Preserve the full summary contract', behaviorChange: 'Render typed summary content with the canonical report.',
        necessity: 'Ensure refreshed summaries retain required sections.', files: [...new Set(fullFiles.map((file) => file.oldPath ?? file.newPath!))],
        locations: { full: allocations(fullFiles) },
        tests: { coverage: 'PR summary unit and integration fixtures.', cost: 'One fixture reused across report generation.' }
      }], unassigned: { full: [] } } : {})
    }))
  };
}

function summaryFixture(): { root: string; taskId: string; reportPath: string; baseSha: string; headSha: string } {
  const root = createTempDir('pr-summary-');
  const taskId = 'TASK-20260101-000042';
  git(root, ['init', '-q', '-b', 'feature']);
  git(root, ['config', 'user.name', 'Codex']);
  git(root, ['config', 'user.email', 'codex@example.com']);
  fs.writeFileSync(path.join(root, 'README.md'), 'fixture\n');
  git(root, ['add', 'README.md']);
  git(root, ['commit', '-qm', 'initial']);
  const baseSha = git(root, ['rev-parse', 'HEAD']);
  fs.appendFileSync(path.join(root, 'README.md'), 'change\n');
  git(root, ['add', 'README.md']);
  git(root, ['commit', '-qm', 'change']);
  const headSha = git(root, ['rev-parse', 'HEAD']);
  git(root, ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git']);
  fs.mkdirSync(path.join(root, '.agents', 'skills', 'create-pr', 'scripts'), { recursive: true });
  fs.copyFileSync(filePath('.agents/skills/create-pr/scripts/change-report.mjs'), path.join(root, '.agents', 'skills', 'create-pr', 'scripts', 'change-report.mjs'));
  fs.mkdirSync(path.join(taskWorkspaceRoot(root),  'active', taskId), { recursive: true });
  fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({ project: taskWorkspaceProject(root), platform: { type: 'github' } }) + '\n');
  fs.writeFileSync(path.join(taskWorkspaceRoot(root),  'active', taskId, 'task.md'), [
    '---',
    `id: ${taskId}`,
    'status: active',
    `pr_delivery_fact: ${JSON.stringify(encodePrDeliveryFact(buildBoundFact({
      identity: {
        resource: { kind: 'number', value: 42 }, repository: 'acme/widgets', url: 'https://github.com/acme/widgets/pull/42',
        head: { repository: 'acme/widgets', ref: 'feature', sha: headSha },
        base: { repository: 'acme/widgets', ref: 'main', sha: baseSha }
      }, source: 'created', verifiedAt: '2026-01-01T00:00:00.000Z', remoteState: 'open'
    })))}`,
    'branch: feature',
    '---', '', '# Task: Canonical report', '', '## Description', '', 'Implement the canonical report.', '', '## Context', '', '- branch: feature'
  ].join('\n'));
  const taskPath = path.join(taskWorkspaceRoot(root),  'active', taskId, 'task.md');
  const taskContent = fs.readFileSync(taskPath, 'utf8');
  const digest = taskIntentDigest(taskContent);
  if (!digest.ok) throw new Error(digest.error.message);
  assert.equal(digest.ok, true);
  const mechanical = runMechanicalChangeReport(root, baseSha, headSha);
  const candidateValue = candidate(digest.value.sha256, mechanical);
  const report = buildPrChangeReport({
    repository: 'acme/widgets', resource: { kind: 'number', value: 42 },
    base: { repository: 'acme/widgets', ref: 'main', sha: baseSha },
    head: { repository: 'acme/widgets', ref: 'feature', sha: headSha }
  }, digest.value.sha256, mechanical, candidateValue);
  if (!report.ok) throw new Error(report.error.message);
  assert.equal(report.ok, true);
  const reportPath = path.join(taskWorkspaceRoot(root),  'active', taskId, 'pr-change-report.json');
  writePrChangeReportAtomic(reportPath, report.value);
  return { root, taskId, reportPath, baseSha, headSha };
}

function configureOpaquePullRequest(fixture: ReturnType<typeof summaryFixture>, number?: number, extraConfig: Record<string, unknown> = {}): string {
  const taskDir = path.join(taskWorkspaceRoot(fixture.root),  'active', fixture.taskId);
  const taskPath = path.join(taskDir, 'task.md');
  const taskContent = fs.readFileSync(taskPath, 'utf8');
  const fact = encodePrDeliveryFact(buildBoundFact({
    identity: {
      resource: { kind: 'id', value: 'pr-42' }, repository: 'opaque/project', url: 'https://opaque.example/changes/pr-42',
      head: { repository: 'opaque/project', ref: 'feature', sha: fixture.headSha },
      base: { repository: 'opaque/project', ref: 'main', sha: fixture.baseSha }
    }, source: 'created', verifiedAt: '2026-01-01T00:00:00.000Z', remoteState: 'open'
  }));
  fs.writeFileSync(taskPath, taskContent.replace(/^pr_delivery_fact: .*$/m, `pr_delivery_fact: ${JSON.stringify(fact)}`));
  const providerSource = path.resolve('tests/fixtures/platform-providers/opaque-identity-provider.mjs');
  fs.writeFileSync(path.join(fixture.root, '.agents', '.airc.json'), JSON.stringify({
    project: taskWorkspaceProject(fixture.root),
    platform: { type: 'trae', providers: { trae: { source: providerSource, config: {
      repository: 'opaque/project', headSha: fixture.headSha, baseSha: fixture.baseSha,
      ...(number === undefined ? {} : { number }),
      ...extraConfig
    } } } }
  }));
  const updatedTask = fs.readFileSync(taskPath, 'utf8');
  const digest = taskIntentDigest(updatedTask);
  if (!digest.ok) throw new Error(digest.error.message);
  const mechanical = runMechanicalChangeReport(fixture.root, fixture.baseSha, fixture.headSha);
  const report = buildPrChangeReport({
    repository: 'opaque/project', resource: { kind: 'id', value: 'pr-42' },
    base: { repository: 'opaque/project', ref: 'main', sha: fixture.baseSha },
    head: { repository: 'opaque/project', ref: 'feature', sha: fixture.headSha }
  }, digest.value.sha256, mechanical, candidate(digest.value.sha256, mechanical));
  if (!report.ok) throw new Error(report.error.message);
  writePrChangeReportAtomic(fixture.reportPath, report.value);
  return taskDir;
}

function queueOpaqueSummary(
  fixture: ReturnType<typeof summaryFixture>,
  body: string,
  manualValidation?: { phase: 'pending' | 'final'; transactionId: string }
) {
  const report = readPrChangeReport(fixture.reportPath);
  if (!report.ok) throw new Error(report.error.message);
  const rendered = replaceCanonicalReportPlaceholder(renderPrSummaryContent(parsePrSummaryContent(JSON.parse(summaryPayload(body)))), report.value);
  if (!rendered.ok) throw new Error(rendered.error.message);
  const desired = buildPullRequestSummary(fixture.taskId, rendered.value, fixture.headSha);
  const persistedBody = summaryPayload(body);
  return recordPlatformOperation({
    taskRef: fixture.taskId, cwd: fixture.root, kind: 'pull-request-summary',
    target: JSON.stringify({ kind: 'id', value: 'pr-42' }),
    expectedDigest: createHash('sha256').update(desired).digest('hex'), dependency: 'deferred', state: 'queued',
    pullRequestSummary: {
      body: persistedBody, changeReportFile: fixture.reportPath,
      ...(manualValidation ? { manualValidation } : {})
    }
  });
}

type ResolvedContextClientOptions = {
  onContextResolved?: () => void;
  headSequence?: string[];
  deleteCalls?: { value: number };
  commentWrites?: { value: number };
  onCommentWrite?: () => void;
  comments?: Array<{ id: number; body: string }>;
  writtenBodies?: string[];
  pullRequestFailureAt?: number;
  deleteFailure?: boolean;
  emptyCommentTarget?: number;
};

function resolvedContextClient(
  root: string,
  failure: 'success' | 'head' | 'comments' | 'duplicate',
  baseSha: string,
  headSha: string,
  options: ResolvedContextClientOptions = {}
): GitHubClient {
  let repositoryCalls = 0;
  let pullRequestCalls = 0;
  const remoteComments = [...(options.comments || [])];
  const pullRequestResponse = () => {
    const pullRequestCall = pullRequestCalls++;
    if (options.pullRequestFailureAt === pullRequestCall + 1) {
      return { ok: false, error: { code: 'PR_INSPECTION_FAILED', message: 'pull-request inspect failed', retryable: true } };
    }
    const currentHead = options.headSequence?.[Math.min(pullRequestCall, (options.headSequence?.length || 1) - 1)] || headSha;
    return { ok: true, value: {
      number: 42, node_id: 'PR_42', html_url: 'https://github.com/acme/widgets/pull/42',
      state: 'open', title: 'Canonical report', body: '', draft: false,
      head: { ref: 'feature', sha: currentHead, repo: { full_name: 'acme/widgets' } },
      base: { ref: 'main', sha: baseSha, repo: { full_name: 'acme/widgets' } },
      merged_at: null, merge_commit_sha: null
    } };
  };

  const writeComment = (args: string[], request?: { input?: string }) => {
    if (options.commentWrites) options.commentWrites.value += 1;
    options.onCommentWrite?.();
    let body = '';
    if (request?.input) {
      const parsed: unknown = JSON.parse(request.input);
      assert.ok(typeof parsed === 'object');
      assert.ok(parsed !== null);
      assert.ok('body' in parsed);
      assert.ok(typeof parsed.body === 'string');
      body = parsed.body;
    }
    if (options.writtenBodies && request?.input) options.writtenBodies.push(body);
    const id = /\/comments\/(\d+)$/u.exec(args[1] ?? '')?.[1];
    const current = id
      ? remoteComments.find((comment) => String(comment.id) === id)
      : remoteComments.find((comment) => comment.body.includes(`<!-- sync-pr:TASK-20260101-000042:summary -->`));
    if (current) current.body = body;
    else remoteComments.push({ id: 9, body });
    return { ok: true, value: { id: 9 } };
  };

  const commentResponse = (args: string[], request?: { input?: string }) => {
    if (args.includes('POST') || args.includes('PATCH')) {
      return writeComment(args, request);
    }
    if (failure === 'duplicate') {
      const marker = '<!-- sync-pr:TASK-20260101-000042:summary -->';
      return { ok: true, value: [[{ id: 1, body: `${marker}\nfirst` }, { id: 2, body: `${marker}\nsecond` }]] };
    }
    return failure === 'comments'
      ? { ok: false, error: { code: 'COMMENT_LIST_FAILED', message: 'comment API failed', retryable: true } }
      : { ok: true, value: [remoteComments] };
  };

  return {
    version: () => ({ ok: true, value: '2.72.0' }),
    json: (args: string[], request?: { input?: string }) => {
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
      if (args[0] === 'api' && args[1] === 'repos/acme/widgets') {
        repositoryCalls += 1;
        if (failure === 'head' && repositoryCalls === 2) fs.rmSync(path.join(root, '.git', 'HEAD'));
        if (repositoryCalls === 2) options.onContextResolved?.();
        return { ok: true, value: { full_name: 'acme/widgets', fork: false, permissions: { triage: true, push: true, admin: true } } };
      }
      if (args.some((value: string) => value.includes('/pulls/42'))) {
        return pullRequestResponse();
      }
      if (options.emptyCommentTarget !== undefined && args.some((value: string) => value.includes(`/issues/${options.emptyCommentTarget}/comments`))) {
        return { ok: true, value: [[]] };
      }
      if (args.some((value: string) => value.includes('/issues/42/comments') || value.includes('/issues/comments/'))) {
        return commentResponse(args, request);
      }
      throw new Error(`unexpected GitHub call: ${args.join(' ')}`);
    },
    text: (args: string[]) => {
      if (args.includes('-X') && args.includes('DELETE')) {
        if (options.deleteCalls) options.deleteCalls.value += 1;
        if (options.deleteFailure) return { ok: false, error: { code: 'COMMENT_DELETE_FAILED', message: 'comment delete failed' } };
        const commentId = /\/comments\/(\d+)$/u.exec(args[1] ?? '')?.[1];
        const index = remoteComments.findIndex((comment) => String(comment.id) === commentId);
        if (index >= 0) remoteComments.splice(index, 1);
      }
      return { ok: true, value: '' };
    }
  } as unknown as GitHubClient;
}

void test('PR summary envelope owns marker and current HEAD', () => {
  assert.equal(buildPullRequestSummary('TASK-1', 'Summary\n', 'abc123'), [
    '<!-- sync-pr:TASK-1:summary -->',
    '<!-- last-commit: abc123 -->',
    '',
    'Summary',
    ''
  ].join('\n'));
});

void test('queued PR summary recovery replays the desired summary through the configured client', async () => {
  const fixture = summaryFixture();
  const commentWrites = { value: 0 };
  let operationId: string | null = null;
  try {
    const body = summaryPayload('## Summary');
    const report = readPrChangeReport(fixture.reportPath);
    assert.equal(report.ok, true);
    if (!report.ok) return;
    const rendered = replaceCanonicalReportPlaceholder(renderPrSummaryContent(parsePrSummaryContent(JSON.parse(body))), report.value);
    assert.equal(rendered.ok, true);
    if (!rendered.ok) return;
    const desired = buildPullRequestSummary(fixture.taskId, rendered.value, fixture.headSha);
    const operation = recordPlatformOperation({
      taskRef: fixture.taskId,
      cwd: fixture.root,
      kind: 'pull-request-summary',
      target: JSON.stringify({ kind: 'number', value: 42 }),
      expectedDigest: createHash('sha256').update(desired).digest('hex'),
      dependency: 'deferred',
      state: 'queued',
      pullRequestSummary: { body, changeReportFile: fixture.reportPath }
    });
    operationId = operation.id;
    const recovered = await recoverPlatformOperations(fixture.taskId, 'all', {
      agent: 'codex', cwd: fixture.root,
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, { commentWrites, onCommentWrite: () => {
        const current = readPlatformOperationJournal(fixture.taskId, fixture.root).operations.find((item) => item.id === operationId);
        assert.equal(current?.state, 'pending');
      } })
    });
    const persisted = readPlatformOperationJournal(fixture.taskId, fixture.root).operations.find((item) => item.id === operation.id);

    assert.equal(recovered.status, 'applied');
    assert.equal(commentWrites.value, 1);
    assert.equal(persisted?.state, 'succeeded');
    assert.equal(persisted?.id, operation.id);
    assert.equal(readPlatformOperationJournal(fixture.taskId, fixture.root).operations.length, 1);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('queued PR summary recovery rejects a target that differs from the current bound pull request', async () => {
  const fixture = summaryFixture();
  const commentWrites = { value: 0 };
  const baseClient = resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, { commentWrites, emptyCommentTarget: 43 });
  try {
    const operation = recordPlatformOperation({
      taskRef: fixture.taskId, cwd: fixture.root, kind: 'pull-request-summary',
      target: JSON.stringify({ kind: 'number', value: 43 }), expectedDigest: 'a'.repeat(64),
      dependency: 'deferred', state: 'queued',
      pullRequestSummary: { body: summaryPayload('Queued for PR 43'), changeReportFile: fixture.reportPath }
    });
    const recovered = await recoverPlatformOperations(fixture.taskId, 'all', {
      agent: 'codex', cwd: fixture.root,
      client: baseClient
    });
    const persisted = readPlatformOperationJournal(fixture.taskId, fixture.root).operations.find((item) => item.id === operation.id);

    assert.notEqual(recovered.status, 'applied');
    assert.equal(commentWrites.value, 0);
    assert.notEqual(persisted?.state, 'succeeded');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('PR summary dry-run does not enqueue an operation that recovery can publish', async () => {
  const fixture = summaryFixture();
  const commentWrites = { value: 0 };
  const client = resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, { commentWrites });
  try {
    const preview = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', body: 'Preview only', changeReportFile: fixture.reportPath,
      primaryResult: 'no_op', strict: true, dryRun: true, client
    });
    const afterPreview = readPlatformOperationJournal(fixture.taskId, fixture.root).operations;
    const recovered = await recoverPlatformOperations(fixture.taskId, 'all', { cwd: fixture.root, agent: 'codex', client });

    assert.equal(preview.status, 'planned');
    assert.equal(afterPreview.length, 0);
    assert.equal(recovered.status, 'no-op');
    assert.equal(commentWrites.value, 0);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('queued ordinary manual-validation pending summary replays without a coordinator transaction', async () => {
  const fixture = summaryFixture();
  const commentWrites = { value: 0 };
  try {
    const content = {
      ...parsePrSummaryContent(JSON.parse(summaryPayload('Summary'))),
      manualValidation: { state: 'pending', detail: 'Manual validation has not run yet.' }
    };
    const body = JSON.stringify(content);
    const report = readPrChangeReport(fixture.reportPath);
    assert.equal(report.ok, true);
    if (!report.ok) return;
    const rendered = replaceCanonicalReportPlaceholder(renderPrSummaryContent(parsePrSummaryContent(JSON.parse(body))), report.value);
    assert.equal(rendered.ok, true);
    if (!rendered.ok) return;
    const desired = buildPullRequestSummary(fixture.taskId, rendered.value, fixture.headSha);
    const operation = recordPlatformOperation({
      taskRef: fixture.taskId, cwd: fixture.root, kind: 'pull-request-summary',
      target: JSON.stringify({ kind: 'number', value: 42 }),
      expectedDigest: createHash('sha256').update(desired).digest('hex'), dependency: 'deferred', state: 'queued',
      pullRequestSummary: { body, changeReportFile: fixture.reportPath }
    });

    const recovered = await recoverPlatformOperations(fixture.taskId, 'all', {
      agent: 'codex', cwd: fixture.root,
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, { commentWrites })
    });
    const persisted = readPlatformOperationJournal(fixture.taskId, fixture.root).operations.find((item) => item.id === operation.id);
    assert.equal(recovered.status, 'applied');
    assert.equal(commentWrites.value, 1);
    assert.equal(persisted?.state, 'succeeded');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('PR summary warning result preserves the primary lifecycle outcome', () => {
  assert.equal(warningResultForPrimary('pr_created'), 'pr_created_with_warnings');
  assert.equal(warningResultForPrimary('pr_reused'), 'pr_reused_with_warnings');
  assert.equal(warningResultForPrimary('no_op'), 'no_op_with_warnings');
});

void test('PR summary fills missing decision counts from the current task ledger', () => {
  const { humanDecisions: _omitted, ...withoutDecisions } = parsePrSummaryContent(JSON.parse(summaryPayload('Summary.')));
  const taskContent = [
    '## 审查分歧账本', '',
    '| id | stage | round | severity | status | evidence |',
    '|----|-------|-------|----------|--------|----------|',
    '| HD-1 | code | - | decision | needs-human-decision | code-r2.md#HD-1 |',
    '| HD-2 | code | - | decision | human-decided | task.md#HD-2 |'
  ].join('\n');
  const prepared = prepareAndRenderPrSummaryContent(withoutDecisions, taskContent);
  assert.deepEqual(prepared.content.humanDecisions, { open: 1, resolved: 1, detail: 'Task decision ledger: 1 open, 1 resolved.' });
});

void test('invalid typed summary preserves primary-result warning routing unless strict', async () => {
  const fixture = summaryFixture();
  try {
    const body = JSON.stringify({ overview: 'Missing required summary fields.' });
    const normal = await syncTypedPullRequestSummary(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', body, primaryResult: 'pr_created',
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha)
    });
    assert.equal(normal.status, 'applied', JSON.stringify(normal));
    assert.equal(normal.result, 'pr_created_with_warnings');
    assert.equal(normal.warnings[0]?.code, 'PR_SUMMARY_CONTENT_INVALID');
    assert.equal(normal.warnings[0]?.target, 'pull-request:42');

    const strict = await syncTypedPullRequestSummary(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', body, primaryResult: 'pr_created', strict: true,
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha)
    });
    assert.equal(strict.status, 'failed');
    assert.equal(strict.result, null);
    assert.equal(strict.warnings.length, 0);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('PR summary preserves the structured v1 unsupported error from a persisted fact', async () => {
  const fixture = summaryFixture();
  try {
    const legacy = JSON.stringify({ version: 1, state: 'unbound', reason: 'initial' });
    const taskPath = path.join(taskWorkspaceRoot(fixture.root),  'active', fixture.taskId, 'task.md');
    fs.writeFileSync(taskPath, fs.readFileSync(taskPath, 'utf8').replace(/^pr_delivery_fact: .*$/m, `pr_delivery_fact: ${JSON.stringify(legacy)}`));
    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root,
      agent: 'codex',
      body: 'Summary',
      primaryResult: 'pr_created',
      runtimeVersion: 'v1.0.0'
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'PLATFORM_IDENTITY_LEGACY_UNSUPPORTED');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('PR summary passes an opaque bound identity through context and summary validation', async () => {
  const fixture = summaryFixture();
  try {
    const taskPath = path.join(taskWorkspaceRoot(fixture.root),  'active', fixture.taskId, 'task.md');
    const opaqueFact = encodePrDeliveryFact(buildBoundFact({
      identity: {
        resource: { kind: 'id', value: 'pr-42' }, repository: 'opaque/project', url: 'https://opaque.example/changes/pr-42',
        head: { repository: 'opaque/project', ref: 'feature', sha: fixture.headSha },
        base: { repository: 'opaque/project', ref: 'main', sha: fixture.baseSha }
      }, source: 'created', verifiedAt: '2026-01-01T00:00:00.000Z', remoteState: 'open'
    }));
    fs.writeFileSync(taskPath, fs.readFileSync(taskPath, 'utf8').replace(/^pr_delivery_fact: .*$/m, `pr_delivery_fact: ${JSON.stringify(opaqueFact)}`));
    const providerSource = path.resolve('tests/fixtures/platform-providers/opaque-identity-provider.mjs');
    fs.writeFileSync(path.join(fixture.root, '.agents', '.airc.json'), JSON.stringify({
      project: taskWorkspaceProject(fixture.root),
      platform: { type: 'trae', providers: { trae: { source: providerSource, config: { number: 42 } } } }
    }));

    const context = await summaryContext(fixture.taskId, { cwd: fixture.root });
    assert.deepEqual(context.pullRequest?.identity, { kind: 'id', value: 'pr-42' });
    assert.equal(context.task.prNumber, 42);

    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root,
      agent: 'codex',
      body: `Summary\n<!-- canonical-pr-change-report -->`,
      changeReportFile: fixture.reportPath,
      primaryResult: 'no_op',
      strict: true
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'PR_CHANGE_REPORT_STALE');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('summary context does not adopt a display number from a mismatched provider identity', async () => {
  const fixture = summaryFixture();
  try {
    configureOpaquePullRequest(fixture, 99, { identityValue: 'pr-other' });

    const context = await summaryContext(fixture.taskId, { cwd: fixture.root });

    assert.equal(context.task.prNumber, null);
    assert.equal(context.pullRequest, null);
    assert.equal(context.changeReport.status, 'stale');
    assert.match(context.changeReport.reason ?? '', /No bound pull request snapshot/u);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('summary context marks tampered changed-line inventory stale after mechanical recomputation', async () => {
  const fixture = summaryFixture();
  try {
    const readResult = readPrChangeReport(fixture.reportPath);
    assert.equal(readResult.ok, true);
    const report = readResult.value;
    const file = report.diff.full.files[0];
    assert.ok(file);
    const location = file.locations[0];
    assert.ok(location);
    const group = report.precheck.checks.find((check) => check.id === 'change-composition')?.groups?.[0];
    assert.ok(group);
    const allocation = group.locations.full.find((range) =>
      range.path === (file.oldPath ?? file.newPath) && range.side === location.side && range.startLine === location.startLine);
    assert.ok(allocation);
    location.startLine += 10;
    location.endLine += 10;
    allocation.startLine += 10;
    allocation.endLine += 10;
    fs.writeFileSync(fixture.reportPath, `${JSON.stringify(report)}\n`);

    const context = await summaryContext(fixture.taskId, {
      cwd: fixture.root,
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha)
    });

    assert.equal(context.changeReport.status, 'stale');
    assert.match(context.changeReport.reason ?? '', /patch or mechanical statistics are stale/u);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('manual-validation pending summary uses the opaque PR snapshot number and checks its transaction', async () => {
  const fixture = summaryFixture();
  try {
    const taskDir = configureOpaquePullRequest(fixture, 42);
    fs.writeFileSync(path.join(taskDir, 'manual-validation.md'), '# Manual Validation\n');
    const transactionId = 'mv-opaque-number';
    const transaction = createManualValidationTransaction({
      transactionId, taskId: fixture.taskId, prNumber: 42, prHeadSha: fixture.headSha, evidenceDigest: 'a'.repeat(64),
      summaryPreimage: { commentId: null, body: '', digest: summaryPreimageDigest('') },
      pendingSummaryDigest: 'b'.repeat(64), finalSummaryDigest: 'c'.repeat(64), artifact: 'manual-validation.md', attempt: 1,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    });
    writeManualValidationTransactionAtomic(taskDir, transaction);

    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root,
      agent: 'codex',
      body: '### ⏳ Manual Validation Pending\n\n<!-- canonical-pr-change-report -->',
      changeReportFile: fixture.reportPath,
      primaryResult: 'no_op',
      strict: true,
      manualValidation: { phase: 'pending', transactionId }
    });

    assert.equal(result.status, 'applied');
    assert.equal(result.resource.number, 42);
    assert.equal(result.error, null);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('manual-validation pending summary fails closed when the provider omits PR identity', async () => {
  const fixture = summaryFixture();
  const callsPath = path.join(fixture.root, 'provider-calls.log');
  try {
    const taskDir = configureOpaquePullRequest(fixture, 42, { callsPath, omitIdentity: true });
    fs.writeFileSync(path.join(taskDir, 'manual-validation.md'), '# Manual Validation\n');
    const transactionId = 'mv-opaque-missing-identity';
    writeManualValidationTransactionAtomic(taskDir, createManualValidationTransaction({
      transactionId, taskId: fixture.taskId, prNumber: 42, prHeadSha: fixture.headSha, evidenceDigest: 'a'.repeat(64),
      summaryPreimage: { commentId: null, body: '', digest: summaryPreimageDigest('') },
      pendingSummaryDigest: 'b'.repeat(64), finalSummaryDigest: 'c'.repeat(64), artifact: 'manual-validation.md', attempt: 1,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    }));

    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', body: '### ⏳ Manual Validation Pending\n\n<!-- canonical-pr-change-report -->',
      changeReportFile: fixture.reportPath, primaryResult: 'no_op', strict: true,
      manualValidation: { phase: 'pending', transactionId }
    });

    assert.equal(result.status, 'failed');
    assert.equal(fs.existsSync(callsPath) && fs.readFileSync(callsPath, 'utf8').includes('write'), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('manual-validation pending summary fails closed when its transaction number differs from the PR snapshot', async () => {
  const fixture = summaryFixture();
  const callsPath = path.join(fixture.root, 'provider-calls.log');
  try {
    const taskDir = configureOpaquePullRequest(fixture, 42, { callsPath });
    fs.writeFileSync(path.join(taskDir, 'manual-validation.md'), '# Manual Validation\n');
    const transactionId = 'mv-opaque-mismatch';
    const transaction = createManualValidationTransaction({
      transactionId, taskId: fixture.taskId, prNumber: 43, prHeadSha: fixture.headSha, evidenceDigest: 'a'.repeat(64),
      summaryPreimage: { commentId: null, body: '', digest: summaryPreimageDigest('') },
      pendingSummaryDigest: 'b'.repeat(64), finalSummaryDigest: 'c'.repeat(64), artifact: 'manual-validation.md', attempt: 1,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    });
    writeManualValidationTransactionAtomic(taskDir, transaction);

    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root,
      agent: 'codex',
      body: '### ⏳ Manual Validation Pending\n\n<!-- canonical-pr-change-report -->',
      changeReportFile: fixture.reportPath,
      primaryResult: 'no_op',
      strict: true,
      manualValidation: { phase: 'pending', transactionId }
    });

    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'MANUAL_VALIDATION_TRANSACTION_IDENTITY_MISMATCH');
    assert.equal(fs.existsSync(callsPath) && fs.readFileSync(callsPath, 'utf8').includes('write'), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('manual-validation pending summary rejects a transaction bound to a different PR head', async () => {
  const fixture = summaryFixture();
  const callsPath = path.join(fixture.root, 'provider-calls.log');
  try {
    const taskDir = configureOpaquePullRequest(fixture, 42, { callsPath });
    fs.writeFileSync(path.join(taskDir, 'manual-validation.md'), '# Manual Validation\n');
    const transactionId = 'mv-opaque-head-mismatch';
    writeManualValidationTransactionAtomic(taskDir, createManualValidationTransaction({
      transactionId, taskId: fixture.taskId, prNumber: 42, prHeadSha: 'f'.repeat(40), evidenceDigest: 'a'.repeat(64),
      summaryPreimage: { commentId: null, body: '', digest: summaryPreimageDigest('') },
      pendingSummaryDigest: 'b'.repeat(64), finalSummaryDigest: 'c'.repeat(64), artifact: 'manual-validation.md', attempt: 1,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    }));

    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', body: '### ⏳ Manual Validation Pending\n\n<!-- canonical-pr-change-report -->',
      changeReportFile: fixture.reportPath, primaryResult: 'no_op', strict: true,
      manualValidation: { phase: 'pending', transactionId }
    });

    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'MANUAL_VALIDATION_TRANSACTION_IDENTITY_MISMATCH');
    assert.equal(fs.existsSync(callsPath) && fs.readFileSync(callsPath, 'utf8').includes('write'), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('manual-validation pending summary requires a positive number from an opaque PR snapshot', async () => {
  const fixture = summaryFixture();
  try {
    const taskDir = configureOpaquePullRequest(fixture);
    fs.writeFileSync(path.join(taskDir, 'manual-validation.md'), '# Manual Validation\n');
    const transactionId = 'mv-opaque-missing-number';
    writeManualValidationTransactionAtomic(taskDir, createManualValidationTransaction({
      transactionId, taskId: fixture.taskId, prNumber: 42, prHeadSha: fixture.headSha, evidenceDigest: 'a'.repeat(64),
      summaryPreimage: { commentId: null, body: '', digest: summaryPreimageDigest('') },
      pendingSummaryDigest: 'b'.repeat(64), finalSummaryDigest: 'c'.repeat(64), artifact: 'manual-validation.md', attempt: 1,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    }));

    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root,
      agent: 'codex',
      body: '### ⏳ Manual Validation Pending\n\n<!-- canonical-pr-change-report -->',
      changeReportFile: fixture.reportPath,
      primaryResult: 'no_op',
      strict: true,
      manualValidation: { phase: 'pending', transactionId }
    });

    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'MANUAL_VALIDATION_PR_NUMBER_REQUIRED');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('manual-validation pending summary rejects an invalid opaque PR snapshot number', async () => {
  const fixture = summaryFixture();
  const callsPath = path.join(fixture.root, 'provider-calls.log');
  try {
    const taskDir = configureOpaquePullRequest(fixture, 0, { callsPath });
    fs.writeFileSync(path.join(taskDir, 'manual-validation.md'), '# Manual Validation\n');
    const transactionId = 'mv-opaque-invalid-number';
    writeManualValidationTransactionAtomic(taskDir, createManualValidationTransaction({
      transactionId, taskId: fixture.taskId, prNumber: 42, prHeadSha: fixture.headSha, evidenceDigest: 'a'.repeat(64),
      summaryPreimage: { commentId: null, body: '', digest: summaryPreimageDigest('') },
      pendingSummaryDigest: 'b'.repeat(64), finalSummaryDigest: 'c'.repeat(64), artifact: 'manual-validation.md', attempt: 1,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    }));

    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', body: '### ⏳ Manual Validation Pending\n\n<!-- canonical-pr-change-report -->',
      changeReportFile: fixture.reportPath, primaryResult: 'no_op', strict: true,
      manualValidation: { phase: 'pending', transactionId }
    });

    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'PLATFORM_PROVIDER_RESULT_INVALID');
    assert.equal(fs.existsSync(callsPath) && fs.readFileSync(callsPath, 'utf8').includes('write'), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('manual-validation pending summary requires its transaction ID before any comment write', async () => {
  const fixture = summaryFixture();
  const callsPath = path.join(fixture.root, 'provider-calls.log');
  try {
    configureOpaquePullRequest(fixture, 42, { callsPath });
    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', body: '### ⏳ Manual Validation Pending\n\n<!-- canonical-pr-change-report -->',
      changeReportFile: fixture.reportPath, primaryResult: 'no_op', strict: true,
      manualValidation: { phase: 'pending' }
    });

    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'MANUAL_VALIDATION_TRANSACTION_REQUIRED');
    assert.equal(fs.existsSync(callsPath) && fs.readFileSync(callsPath, 'utf8').includes('write'), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('queued manual-validation summary recovery rechecks the persisted transaction identity', async () => {
  const fixture = summaryFixture();
  const callsPath = path.join(fixture.root, 'provider-calls.log');
  try {
    const taskDir = configureOpaquePullRequest(fixture, 42, { callsPath });
    fs.writeFileSync(path.join(taskDir, 'manual-validation.md'), '# Manual Validation\n');
    const transactionId = 'mv-opaque-queued-mismatch';
    writeManualValidationTransactionAtomic(taskDir, createManualValidationTransaction({
      transactionId, taskId: fixture.taskId, prNumber: 43, prHeadSha: fixture.headSha, evidenceDigest: 'a'.repeat(64),
      summaryPreimage: { commentId: null, body: '', digest: summaryPreimageDigest('') },
      pendingSummaryDigest: 'b'.repeat(64), finalSummaryDigest: 'c'.repeat(64), artifact: 'manual-validation.md', attempt: 1,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    }));
    const body = '### ⏳ Manual Validation Pending\n\n<!-- canonical-pr-change-report -->';
    const report = readPrChangeReport(fixture.reportPath);
    assert.equal(report.ok, true);
    if (!report.ok) return;
    const rendered = replaceCanonicalReportPlaceholder(body, report.value);
    assert.equal(rendered.ok, true);
    if (!rendered.ok) return;
    const configPath = path.join(fixture.root, '.agents', '.airc.json');
    const platformConfig = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { platform: { providers: { trae: { config: Record<string, unknown> } } } };
    platformConfig.platform.providers.trae.config.initialSummaryBody = buildPullRequestSummary(fixture.taskId, rendered.value, fixture.headSha);
    fs.writeFileSync(configPath, JSON.stringify(platformConfig));
    const operation = queueOpaqueSummary(fixture, body, { phase: 'pending', transactionId });
    assert.equal(readPlatformOperationJournal(fixture.taskId, fixture.root).operations.find((item) => item.id === operation.id)?.state, 'queued');
    assert.equal(readPlatformOperationJournal(fixture.taskId, fixture.root).operations.filter((item) => ['queued', 'pending', 'unknown'].includes(item.state))[0]?.id, operation.id);

    const recovered = await recoverPlatformOperations(fixture.taskId, 'all', { agent: 'codex', cwd: fixture.root });

    assert.equal(recovered.status, 'blocked', `${JSON.stringify(recovered)} calls=${fs.existsSync(callsPath) ? fs.readFileSync(callsPath, 'utf8') : ''}`);
    assert.equal(recovered.error?.code, 'MANUAL_VALIDATION_TRANSACTION_IDENTITY_MISMATCH', `${JSON.stringify(recovered)} calls=${fs.existsSync(callsPath) ? fs.readFileSync(callsPath, 'utf8') : ''}`);
    assert.equal(fs.existsSync(callsPath) && fs.readFileSync(callsPath, 'utf8').includes('write'), false);
    assert.notEqual(readPlatformOperationJournal(fixture.taskId, fixture.root).operations.find((item) => item.id === operation.id)?.state, 'succeeded');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('queued ordinary manual-validation pending summary without transaction context replays', async () => {
  const fixture = summaryFixture();
  const callsPath = path.join(fixture.root, 'provider-calls.log');
  try {
    configureOpaquePullRequest(fixture, 42, { callsPath });
    const body = '### ⏳ Manual Validation Pending\n\n<!-- canonical-pr-change-report -->';
    const operation = queueOpaqueSummary(fixture, body);

    const recovered = await recoverPlatformOperations(fixture.taskId, 'all', { agent: 'codex', cwd: fixture.root });

    assert.equal(recovered.status, 'applied');
    assert.equal(fs.existsSync(callsPath), true);
    assert.equal(readPlatformOperationJournal(fixture.taskId, fixture.root).operations.find((item) => item.id === operation.id)?.state, 'succeeded');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('change-report writes a task-bound sidecar and converges on replay', async () => {
  const fixture = summaryFixture();
  try {
    fs.rmSync(fixture.reportPath);
    const taskPath = path.join(taskWorkspaceRoot(fixture.root),  'active', fixture.taskId, 'task.md');
    const taskContent = fs.readFileSync(taskPath, 'utf8');
    const digest = taskIntentDigest(taskContent);
    if (!digest.ok) throw new Error(digest.error.message);
    assert.equal(digest.ok, true);
    const mechanical = runMechanicalChangeReport(fixture.root, fixture.baseSha, fixture.headSha);
    const mechanicalFile = path.join(fixture.root, 'mechanical.json');
    const precheckFile = path.join(fixture.root, 'precheck.json');
    fs.writeFileSync(mechanicalFile, JSON.stringify(mechanical));
    fs.writeFileSync(precheckFile, JSON.stringify(candidate(digest.value.sha256, mechanical)));

    const first = await reportWrite(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', mechanicalFile, precheckFile,
      client: resolvedContextClient(fixture.root, 'comments', fixture.baseSha, fixture.headSha)
    });
    assert.equal(first.status, 'applied', JSON.stringify(first.error));
    assert.equal(first.report?.status, 'written');
    const replay = await reportWrite(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', mechanicalFile, precheckFile,
      client: resolvedContextClient(fixture.root, 'comments', fixture.baseSha, fixture.headSha)
    });
    assert.equal(replay.status, 'no-op');
    assert.equal(replay.report?.status, 'no-op');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('change-report recomputes the complete PR after the base advances and rejects tampering', async () => {
  const fixture = summaryFixture();
  try {
    const taskPath = path.join(taskWorkspaceRoot(fixture.root), 'active', fixture.taskId, 'task.md');
    const taskContent = fs.readFileSync(taskPath, 'utf8');
    const digest = taskIntentDigest(taskContent);
    if (!digest.ok) throw new Error(digest.error.message);

    git(fixture.root, ['switch', '-q', '-c', 'advanced-base', fixture.baseSha]);
    fs.writeFileSync(path.join(fixture.root, 'main-only.txt'), 'main advance\n');
    git(fixture.root, ['add', 'main-only.txt']);
    git(fixture.root, ['commit', '-qm', 'main advance']);
    const advancedBase = git(fixture.root, ['rev-parse', 'HEAD']);
    git(fixture.root, ['switch', '-q', 'feature']);
    const mechanical = runMechanicalChangeReport(fixture.root, advancedBase, fixture.headSha);
    assert.equal(mechanical.full.mergeBase, fixture.baseSha);
    const mechanicalFile = path.join(fixture.root, 'mechanical.json');
    const precheckFile = path.join(fixture.root, 'precheck.json');
    const writeInputs = (value: MechanicalChangeReport) => {
      fs.writeFileSync(mechanicalFile, JSON.stringify(value));
      fs.writeFileSync(precheckFile, JSON.stringify(candidate(digest.value.sha256, value)));
    };
    const client = resolvedContextClient(fixture.root, 'comments', advancedBase, fixture.headSha);
    writeInputs(mechanical);
    const options = { cwd: fixture.root, agent: 'codex', mechanicalFile, precheckFile, client };
    const first = await reportWrite(fixture.taskId, options);
    assert.equal(first.status, 'applied');
    assert.equal(first.report?.status, 'written');
    const replay = await reportWrite(fixture.taskId, options);
    assert.equal(replay.status, 'no-op');
    assert.equal(replay.report?.status, 'no-op');

    const tampered = structuredClone(mechanical);
    tampered.full.patchSha256 = '0'.repeat(64);
    const tamperedCandidate = candidate(digest.value.sha256, tampered);
    const tamperedReport = buildPrChangeReport({
      repository: 'acme/widgets', resource: { kind: 'number', value: 42 },
      base: { repository: 'acme/widgets', ref: 'main', sha: advancedBase },
      head: { repository: 'acme/widgets', ref: 'feature', sha: fixture.headSha }
    }, digest.value.sha256, tampered, tamperedCandidate);
    assert.equal(tamperedReport.ok, true, tamperedReport.ok ? undefined : JSON.stringify(tamperedReport.error));
    if (!tamperedReport.ok) return;
    writePrChangeReportAtomic(fixture.reportPath, tamperedReport.value);
    writeInputs(tampered);
    const rejected = await reportWrite(fixture.taskId, options);
    assert.equal(rejected.status, 'failed');
    assert.equal(rejected.error?.code, 'PR_CHANGE_REPORT_MECHANICAL_MISMATCH');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('change-report reads task semantics after provider context resolution', async () => {
  const fixture = summaryFixture();
  try {
    const taskPath = path.join(taskWorkspaceRoot(fixture.root),  'active', fixture.taskId, 'task.md');
    const mechanicalFile = path.join(fixture.root, 'mechanical.json');
    const precheckFile = path.join(fixture.root, 'precheck.json');
    const mechanical = runMechanicalChangeReport(fixture.root, fixture.baseSha, fixture.headSha);
    fs.writeFileSync(mechanicalFile, JSON.stringify(mechanical));
    const updatedTask = fs.readFileSync(taskPath, 'utf8').replace('Implement the canonical report.', 'Implement the updated canonical report.');
    const updatedDigest = taskIntentDigest(updatedTask);
    if (!updatedDigest.ok) throw new Error(updatedDigest.error.message);
    fs.writeFileSync(precheckFile, JSON.stringify(candidate(updatedDigest.value.sha256, mechanical)));
    const result = await reportWrite(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', mechanicalFile, precheckFile,
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, {
        onContextResolved: () => fs.writeFileSync(taskPath, updatedTask)
      })
    });
    assert.equal(result.status, 'applied', JSON.stringify(result.error));
    assert.equal(result.error, null);
    const report = JSON.parse(fs.readFileSync(fixture.reportPath, 'utf8')) as { inputs: { taskIntentSha256: string } };
    assert.equal(report.inputs.taskIntentSha256, updatedDigest.value.sha256);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('summary-sync renders the task-bound report and publishes one canonical comment', async () => {
  const fixture = summaryFixture();
  try {
    const body = JSON.parse(summaryPayload('Summary fixture.'));
    body.overview = '### ✅ 人工验证已通过\n\nThis is quoted context, not the validation state.';
    const writtenBodies: string[] = [];
    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root,
      agent: 'codex',
      body: JSON.stringify(body),
      changeReportFile: fixture.reportPath,
      primaryResult: 'no_op',
      strict: true,
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, { writtenBodies })
    });
    assert.equal(result.status, 'applied');
    assert.equal(result.error, null);
    assert.deepEqual(result.comment?.ids, [9]);
    assert.equal(result.precheckVerdict, 'clear');
    assert.equal(result.nextAction, 'watch-pr');
    assert.equal(writtenBodies.length, 1);
    assert.ok(writtenBodies[0]!.includes('### ✅ 无需人工校验'));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('ordinary summary refresh preserves a committed manual validation receipt', async () => {
  const fixture = summaryFixture();
  try {
    const taskDir = path.join(taskWorkspaceRoot(fixture.root), 'active', fixture.taskId);
    const artifact = path.join(taskDir, 'manual-validation.md');
    fs.writeFileSync(artifact, '# Manual Validation\n');
    const body = summaryPayload('### ✅ 人工验证已通过');
    const rendered = renderPrSummaryContent(parsePrSummaryContent(JSON.parse(body)));
    const transactionId = 'mv-refresh';
    const evidenceDigest = 'a'.repeat(64);
    const transaction = createManualValidationTransaction({
      transactionId, taskId: fixture.taskId, prNumber: 42, prHeadSha: fixture.headSha, evidenceDigest,
      summaryPreimage: { commentId: null, body: '', digest: summaryPreimageDigest('') },
      pendingSummaryDigest: 'b'.repeat(64), finalSummaryDigest: manualValidationFinalSummaryDigest(rendered),
      artifact: 'manual-validation.md', attempt: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    });
    const receipt = createManualValidationReceipt({
      transactionId, taskId: fixture.taskId, prNumber: 42, prHeadSha: fixture.headSha, evidenceDigest,
      artifact: 'manual-validation.md', artifactSha256: createHash('sha256').update(fs.readFileSync(artifact)).digest('hex'),
      pendingSummaryDigest: transaction.pendingSummaryDigest, finalSummaryDigest: transaction.finalSummaryDigest,
      committedAt: '2026-01-01T00:00:00.000Z'
    });
    const staged = transitionManualValidationTransaction(transaction, 'summary-staged');
    assert.ok(staged.ok);
    const receiptCommitted = transitionManualValidationTransaction(staged.value, 'receipt-committed', { committedReceipt: receipt.receiptDigest });
    assert.ok(receiptCommitted.ok);
    const promoting = transitionManualValidationTransaction(receiptCommitted.value, 'final-promotion-in-progress', { eventAppended: true });
    assert.ok(promoting.ok);
    const committed = transitionManualValidationTransaction(promoting.value, 'committed', { postWriteVerified: true });
    assert.ok(committed.ok);
    writeManualValidationReceiptAtomic(taskDir, receipt);
    writeManualValidationTransactionAtomic(taskDir, committed.value);
    const writtenBodies: string[] = [];
    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', body, changeReportFile: fixture.reportPath, primaryResult: 'no_op', strict: true,
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, { writtenBodies })
    });
    assert.equal(result.status, 'applied');
    assert.equal(writtenBodies.length, 1);
    assert.ok(writtenBodies[0]!.includes(`<!-- manual-validation-receipt: transaction=${transactionId}; receipt=${receipt.receiptDigest}; evidence=${evidenceDigest}; head=${fixture.headSha} -->`));
    assert.equal(manualValidationFinalSummaryDigest(writtenBodies[0]!), receipt.finalSummaryDigest);
    const nonPassed = JSON.parse(body);
    nonPassed.manualValidation.state = 'pending';
    const writes = { value: 0 };
    const downgrade = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', body: JSON.stringify(nonPassed), changeReportFile: fixture.reportPath,
      primaryResult: 'no_op', strict: true,
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, {
        comments: [{ id: 9, body: writtenBodies[0]! }], commentWrites: writes
      })
    });
    assert.equal(downgrade.status, 'failed');
    assert.equal(downgrade.error?.code, 'MANUAL_VALIDATION_SUMMARY_PROJECTION_INVALID');
    assert.equal(writes.value, 0);
    const altered = JSON.parse(body);
    altered.manualValidation.detail = 'Changed manual validation.';
    const options = {
      cwd: fixture.root, agent: 'codex', changeReportFile: fixture.reportPath, primaryResult: 'no_op' as const, strict: true, dryRun: true,
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, { writtenBodies })
    };
    const changedSection = await syncPullRequestSummary(fixture.taskId, { ...options, body: JSON.stringify(altered) });
    assert.equal(changedSection.status, 'failed');
    assert.equal(changedSection.error?.code, 'MANUAL_VALIDATION_SUMMARY_PROJECTION_INVALID');
    const changedHead = await syncPullRequestSummary(fixture.taskId, {
      ...options, body, client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, 'f'.repeat(40), { writtenBodies })
    });
    assert.equal(changedHead.status, 'failed');
    assert.equal(changedHead.error?.code, 'MANUAL_VALIDATION_RECEIPT_IDENTITY_MISMATCH');
    const receiptPath = path.join(taskDir, '.manual-validation', 'receipt.json');
    fs.rmSync(receiptPath);
    const missing = await syncPullRequestSummary(fixture.taskId, { ...options, body });
    assert.equal(missing.status, 'failed');
    assert.equal(missing.error?.code, 'MANUAL_VALIDATION_RECEIPT_MISSING');
    fs.writeFileSync(receiptPath, '{}');
    const invalid = await syncPullRequestSummary(fixture.taskId, { ...options, body });
    assert.equal(invalid.status, 'failed');
    assert.equal(invalid.error?.code, 'MANUAL_VALIDATION_RECEIPT_INVALID');
    assert.equal(writtenBodies.length, 1);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('summary-sync rejects a direct final manual-validation writer without coordinator authority', async () => {
  const fixture = summaryFixture();
  try {
    const artifact = path.join(taskWorkspaceRoot(fixture.root),  'active', fixture.taskId, 'manual-validation.md');
    fs.writeFileSync(artifact, '# Manual Validation\n');
    const evidenceDigest = 'a'.repeat(64);
    const transactionId = 'mv-direct-final';
    const placeholderBody = `### ✅ Manual Validation Passed\n\n<!-- manual-validation-receipt: transaction=${transactionId}; receipt=<receipt>; evidence=${evidenceDigest}; head=${fixture.headSha} -->\n\nManual validation passed.\n`;
    const transaction = createManualValidationTransaction({
      transactionId, taskId: fixture.taskId, prNumber: 42, prHeadSha: fixture.headSha, evidenceDigest,
      summaryPreimage: { commentId: null, body: '', digest: summaryPreimageDigest('') }, pendingSummaryDigest: 'a'.repeat(64),
      finalSummaryDigest: manualValidationFinalSummaryDigest(placeholderBody), artifact: 'manual-validation.md', attempt: 1,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    });
    const staged = transitionManualValidationTransaction(transaction, 'summary-staged');
    assert.equal(staged.ok, true);
    if (!staged.ok) return;
    const receipt = createManualValidationReceipt({
      transactionId, taskId: fixture.taskId, prNumber: 42, prHeadSha: fixture.headSha, evidenceDigest,
      artifact: 'manual-validation.md', artifactSha256: 'b'.repeat(64), pendingSummaryDigest: transaction.pendingSummaryDigest,
      finalSummaryDigest: transaction.finalSummaryDigest, committedAt: '2026-01-01T00:00:00.000Z'
    });
    const receiptCommitted = transitionManualValidationTransaction(staged.value, 'receipt-committed', { committedReceipt: receipt.receiptDigest });
    assert.equal(receiptCommitted.ok, true);
    if (!receiptCommitted.ok) return;
    const finalReady = transitionManualValidationTransaction(receiptCommitted.value, 'final-promotion-in-progress', { eventAppended: true });
    assert.equal(finalReady.ok, true);
    if (!finalReady.ok) return;
    writeManualValidationReceiptAtomic(path.dirname(artifact), receipt);
    writeManualValidationTransactionAtomic(path.dirname(artifact), finalReady.value);
    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', body: placeholderBody.replace('<receipt>', receipt.receiptDigest),
      changeReportFile: fixture.reportPath, primaryResult: 'no_op', strict: true,
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha),
      manualValidation: { phase: 'final', transactionId, receiptDigest: receipt.receiptDigest, prHeadSha: fixture.headSha }
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'MANUAL_VALIDATION_TRANSACTION_REQUIRED');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('summary-sync sanitizes the template around the canonical placeholder and protects fenced markers', async () => {
  const fixture = summaryFixture();
  const writtenBodies: string[] = [];
  try {
    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root,
      agent: 'codex',
      body: [
        'Intro <ScRiPt>alert(1)</ScRiPt>',
        '',
        '```html',
        '<div>example</div>',
        '<!-- sync-pr:TASK-1:summary -->',
        '```',
        '',
        '<!-- canonical-pr-change-report -->'
      ].join('\n'),
      changeReportFile: fixture.reportPath,
      primaryResult: 'no_op',
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, { writtenBodies })
    });
    assert.equal(result.status, 'applied');
    assert.equal(writtenBodies.length, 1);
    assert.match(writtenBodies[0]!, /Intro &lt;ScRiPt&gt;alert\(1\)&lt;\/ScRiPt&gt;/);
    assert.match(writtenBodies[0]!, /&lt;!-- sync-pr:TASK-1:summary --&gt;/);
    assert.match(writtenBodies[0]!, /<code>README\.md<\/code>/);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('summary-sync compensates a published comment when the PR head races', async () => {
  const fixture = summaryFixture();
  const deleteCalls = { value: 0 };
  try {
    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root,
      agent: 'codex',
      body: `## Summary\n\n${'<!-- canonical-pr-change-report -->'}`,
      changeReportFile: fixture.reportPath,
      primaryResult: 'no_op',
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, {
        headSequence: [fixture.headSha, fixture.headSha, 'd'.repeat(40)],
        deleteCalls
      })
    });
    assert.equal(result.status, 'blocked');
    assert.equal(result.error?.code, 'PR_SUMMARY_HEAD_RACE');
    assert.equal(result.result, null);
    assert.equal(result.warnings.length, 0);
    assert.equal(deleteCalls.value, 1);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('summary-sync compensates a published comment when post-write inspection fails', async () => {
  const fixture = summaryFixture();
  const deleteCalls = { value: 0 };
  const commentWrites = { value: 0 };
  try {
    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root,
      agent: 'codex',
      body: `## Summary\n\n${'<!-- canonical-pr-change-report -->'}`,
      changeReportFile: fixture.reportPath,
      primaryResult: 'no_op',
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, {
        pullRequestFailureAt: 3,
        deleteCalls,
        commentWrites
      })
    });
    assert.equal(result.status, 'blocked');
    assert.equal(result.error?.code, 'PR_SUMMARY_POSTWRITE_VERIFY_FAILED');
    assert.equal(result.result, null);
    assert.equal(result.warnings.length, 0);
    assert.equal(commentWrites.value, 1);
    assert.equal(deleteCalls.value, 1);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('PR comment core restores an updated summary when the post-write snapshot check fails', async () => {
  const fixture = summaryFixture();
  const commentWrites = { value: 0 };
  const client = resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, {
    pullRequestFailureAt: 7, commentWrites
  });
  try {
    const first = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', body: 'old summary', changeReportFile: fixture.reportPath,
      primaryResult: 'no_op', client
    });
    assert.equal(first.status, 'applied', JSON.stringify(first));
    const original = await summaryCommentState(fixture.taskId, { cwd: fixture.root, client });
    const attempted = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root, agent: 'codex', body: 'updated summary', changeReportFile: fixture.reportPath,
      primaryResult: 'no_op', client
    });
    assert.equal(attempted.status, 'blocked');
    assert.equal(attempted.error?.code, 'PR_SUMMARY_POSTWRITE_VERIFY_FAILED');
    assert.equal(commentWrites.value, 3);
    const remote = await summaryCommentState(fixture.taskId, { cwd: fixture.root, client });
    assert.equal(remote.comment?.body, original.comment?.body);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('summary-sync does not soften an unverifiable compensation into primary-result success', async () => {
  const fixture = summaryFixture();
  const deleteCalls = { value: 0 };
  try {
    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root,
      agent: 'codex',
      body: `## Summary\n\n${'<!-- canonical-pr-change-report -->'}`,
      changeReportFile: fixture.reportPath,
      primaryResult: 'pr_created',
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, {
        pullRequestFailureAt: 3,
        deleteCalls,
        deleteFailure: true
      })
    });
    assert.equal(result.status, 'blocked');
    assert.equal(result.error?.code, 'PR_SUMMARY_RACE_COMPENSATION_FAILED');
    assert.equal(result.result, null);
    assert.equal(result.warnings.length, 0);
    assert.equal(deleteCalls.value, 1);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('summary-sync rechecks the PR head before returning no-op', async () => {
  const fixture = summaryFixture();
  const commentWrites = { value: 0 };
  try {
    const report = readPrChangeReport(fixture.reportPath);
    assert.equal(report.ok, true);
    if (!report.ok) return;
    const replaced = replaceCanonicalReportPlaceholder('Summary\n<!-- canonical-pr-change-report -->', report.value);
    assert.equal(replaced.ok, true);
    if (!replaced.ok) return;
    const desired = buildPullRequestSummary(fixture.taskId, replaced.value, fixture.headSha);
    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root,
      agent: 'codex',
      body: 'Summary\n<!-- canonical-pr-change-report -->',
      changeReportFile: fixture.reportPath,
      primaryResult: 'no_op',
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, {
        headSequence: [fixture.headSha, 'd'.repeat(40)],
        comments: [{ id: 7, body: desired }],
        commentWrites
      })
    });
    assert.equal(result.status, 'blocked');
    assert.equal(result.error?.code, 'PR_SUMMARY_HEAD_RACE');
    assert.equal(result.result, null);
    assert.equal(result.warnings.length, 0);
    assert.equal(commentWrites.value, 0);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('summary-sync re-reads task semantics after provider context resolution', async () => {
  const fixture = summaryFixture();
  try {
    const taskPath = path.join(taskWorkspaceRoot(fixture.root),  'active', fixture.taskId, 'task.md');
    const updatedTask = fs.readFileSync(taskPath, 'utf8').replace('Implement the canonical report.', 'Implement the updated canonical report.');
    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root,
      agent: 'codex',
      body: `Summary\n${'<!-- canonical-pr-change-report -->'}`,
      changeReportFile: fixture.reportPath,
      primaryResult: 'pr_created',
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, {
        onContextResolved: () => fs.writeFileSync(taskPath, updatedTask)
      })
    });
    assert.equal(result.status, 'applied');
    assert.equal(result.result, 'pr_created_with_warnings');
    assert.equal(result.error, null);
    assert.equal(result.warnings[0]?.code, 'PR_CHANGE_REPORT_STALE');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('summary-sync strict mode preserves report failures for watch-pr callers', async () => {
  const fixture = summaryFixture();
  try {
    fs.writeFileSync(fixture.reportPath, '{}');
    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root,
      agent: 'codex',
      body: 'Summary\n<!-- canonical-pr-change-report -->',
      changeReportFile: fixture.reportPath,
      primaryResult: 'no_op',
      strict: true,
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha)
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'PR_CHANGE_REPORT_INVALID');
    assert.equal(result.result, null);
    assert.equal(result.warnings.length, 0);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

void test('summary-sync strict mode preserves a stale report failure for watch-pr callers', async () => {
  const fixture = summaryFixture();
  try {
    const taskPath = path.join(taskWorkspaceRoot(fixture.root),  'active', fixture.taskId, 'task.md');
    const updatedTask = fs.readFileSync(taskPath, 'utf8').replace('Implement the canonical report.', 'Implement the updated canonical report.');
    const result = await syncPullRequestSummary(fixture.taskId, {
      cwd: fixture.root,
      agent: 'codex',
      body: 'Summary\n<!-- canonical-pr-change-report -->',
      changeReportFile: fixture.reportPath,
      primaryResult: 'no_op',
      strict: true,
      client: resolvedContextClient(fixture.root, 'success', fixture.baseSha, fixture.headSha, {
        onContextResolved: () => fs.writeFileSync(taskPath, updatedTask)
      })
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'PR_CHANGE_REPORT_STALE');
    assert.equal(result.result, null);
    assert.equal(result.warnings.length, 0);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

for (const scenario of [
  {
    name: 'comment API failure',
    code: 'COMMENT_LIST_FAILED',
    status: 'blocked' as const,
    client: (root: string, baseSha: string, headSha: string): GitHubClient => resolvedContextClient(root, 'comments', baseSha, headSha)
  },
  {
    name: 'HEAD resolution failure',
    code: 'PR_CHANGE_REPORT_GIT_FAILED',
    status: 'failed' as const,
    client: (root: string, baseSha: string, headSha: string): GitHubClient => resolvedContextClient(root, 'head', baseSha, headSha)
  },
  {
    name: 'duplicate summary marker',
    code: 'PR_SUMMARY_MARKER_AMBIGUOUS',
    status: 'failed' as const,
    client: (root: string, baseSha: string, headSha: string): GitHubClient => resolvedContextClient(root, 'duplicate', baseSha, headSha)
  }
] as const) {
  void test(`summary-sync strict mode preserves ${scenario.name}`, async () => {
    const fixture = summaryFixture();
    try {
      const result = await syncPullRequestSummary(fixture.taskId, {
        cwd: fixture.root,
        agent: 'codex',
        body: 'Summary\n<!-- canonical-pr-change-report -->',
        changeReportFile: fixture.reportPath,
        primaryResult: 'no_op',
        strict: true,
        client: scenario.client(fixture.root, fixture.baseSha, fixture.headSha)
      });
      assert.equal(result.status, scenario.status);
      assert.equal(result.error?.code, scenario.code);
      assert.equal(result.result, null);
      assert.equal(result.warnings.length, 0);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

for (const scenario of [
  {
    name: 'context authentication failure',
    code: 'AUTH_REQUIRED',
    messagePattern: /authentication required/,
    client: (): GitHubClient => ({
      version: () => ({ ok: false, error: { code: 'AUTH_REQUIRED', message: 'authentication required', retryable: false } }),
      json: () => { throw new Error('GitHub API must not be called after authentication failure'); },
      text: () => { throw new Error('GitHub API must not be called after authentication failure'); }
    } as unknown as GitHubClient)
  },
  {
    name: 'HEAD resolution failure',
    code: 'PR_CHANGE_REPORT_GIT_FAILED',
    messagePattern: /not a git repository/,
    client: (root: string, baseSha: string, headSha: string): GitHubClient => resolvedContextClient(root, 'head', baseSha, headSha)
  },
  {
    name: 'comment API failure',
    code: 'COMMENT_LIST_FAILED',
    messagePattern: /comment API failed/,
    client: (root: string, baseSha: string, headSha: string): GitHubClient => resolvedContextClient(root, 'comments', baseSha, headSha)
  },
  {
    name: 'duplicate summary marker',
    code: 'PR_SUMMARY_MARKER_AMBIGUOUS',
    messagePattern: /Multiple PR comments contain the summary marker/,
    client: (root: string, baseSha: string, headSha: string): GitHubClient => resolvedContextClient(root, 'duplicate', baseSha, headSha)
  }
] as const) {
  void test(`PR summary ${scenario.name} preserves a known primary PR result as a warning`, async () => {
    const fixture = summaryFixture();
    try {
      const result = await syncPullRequestSummary(fixture.taskId, {
        cwd: fixture.root,
        agent: 'codex',
        body: `Summary\n${'<!-- canonical-pr-change-report -->'}`,
        changeReportFile: fixture.reportPath,
        primaryResult: 'pr_created',
      client: scenario.client(fixture.root, fixture.baseSha, fixture.headSha)
      });

      assert.equal(result.status, 'applied');
      assert.equal(result.result, 'pr_created_with_warnings');
      assert.equal(result.error, null);
      assert.equal(result.warnings.length, 1);
      assert.equal(result.warnings[0]?.code, scenario.code);
      assert.match(result.warnings[0]?.message || '', scenario.messagePattern);
      assert.equal(result.warnings[0]?.retryable, scenario.code === 'COMMENT_LIST_FAILED');
      assert.equal(result.warnings[0]?.step, 'pr-summary');
      assert.equal(result.warnings[0]?.target, 'pull-request:42');
      assert.equal(result.warnings[0]?.severity, 'ACTION_REQUIRED');
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}
