import { taskWorkspaceRoot } from '../../helpers.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { createTaskWorkspaceFixture, onPlatforms } from '../../helpers.ts';
import { platformResult } from '../../../lib/platform/types.ts';
import { inspectCompletionBackfillEligibility } from '../../../lib/platform/completion-backfill.ts';
import {
  applyFinalizationReceiptMutation,
  applyTaskFinalization,
  bindTaskFinalizationReceipt,
  commitPreparedTaskFinalization,
  createFinalizationCapability,
  prepareTaskFinalization,
  readTaskFinalizationReceipt,
  terminalResult,
  type TaskFinalizationOptions,
  type TaskFinalizationRequest,
  type TaskFinalizationReceipt
} from '../../../lib/task/finalization.ts';
import { applyTaskLifecycle } from '../../../lib/task/lifecycle.ts';
import { recordPlatformOperation } from '../../../lib/task/platform-operation-journal.ts';
import { verifyTaskEvent, type TaskVerificationResult } from '../../../lib/task/verification.ts';

const TASK_ID = 'TASK-20260101-000001';
const METADATA = { timestamp: '2026-08-24 12:00:00+00:00', agentInfraVersion: 'v0.9.9' };
const deliveryContent = { taskId: TASK_ID, title: 'Task delivery', summary: 'Delivered summary.', artifacts: [], verification: { state: 'not-run', detail: 'Final verification has not run yet.' } };
const deliveryStage = { taskId: TASK_ID, content: deliveryContent, contentSha256: createHash('sha256').update(JSON.stringify(deliveryContent)).digest('hex') };

function fixture(): { repoRoot: string; taskDir: string } {
  const { repoRoot, project } = createTaskWorkspaceFixture('task-finalization-');
  const taskDir = path.join(taskWorkspaceRoot(repoRoot),  'active', TASK_ID);
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(repoRoot, '.agents', '.airc.json'), JSON.stringify({ project, task: { shortIdLength: 2 } }));
  fs.writeFileSync(path.join(taskWorkspaceRoot(repoRoot),  'active', '.short-ids.json'), `${JSON.stringify({ version: 1, ids: { '01': TASK_ID } })}\n`);
  fs.writeFileSync(path.join(taskDir, 'task.md'), [
    '---', `id: ${TASK_ID}`, 'platform_issue_identity: \'{"kind":"number","value":42}\'', 'status: active', 'current_step: code-review',
    'assigned_to: codex', 'updated_at: old', 'agent_infra_version: v0.9.9', 'target_date:', '---',
    '', '# Task', '', '## Review Disagreement Ledger', '',
    '| id | stage | round | severity | status | evidence |',
    '|----|-------|-------|----------|--------|----------|', '', '## Activity Log', ''
  ].join('\n'));
  return { repoRoot, taskDir };
}

function verification(status: 'pass' | 'fail' | 'blocked'): TaskVerificationResult {
  const payload = status === 'pass'
    ? { gate: 'pass', summary: '1 passed, 0 failed', action: 'All declared checks passed' }
    : { gate: status, summary: status === 'blocked' ? '0 passed, 0 failed, 1 blocked' : '0 passed, 1 failed', action: status === 'blocked' ? 'Resolve blocked complete-task check and re-run gate' : 'Fix complete-task issues and re-run gate' };
  return {
    status,
    changed: false,
    event: 'complete-task.completed',
    requestRef: TASK_ID,
    taskId: TASK_ID,
    taskDir: `/completed/${TASK_ID}`,
    taskState: 'completed',
    skill: 'complete-task',
    mode: 'gate',
    artifact: null,
    invocations: status === 'pass' ? [] : [{ status, exitCode: status === 'blocked' ? 2 : 1, payload }],
    error: null
  };
}

function verificationChecks(status: 'pass' | 'fail' | 'blocked', target = 'artifact'): TaskVerificationResult {
  const payload = {
    gate: status,
    checks: [{ checkId: target, status, effectiveStatus: status, reason: `CHECK_${status.toUpperCase()}`, message: `${target} ${status}`, action: 're-run verification' }]
  };
  return {
    status, changed: false, event: 'complete-task.completed', requestRef: TASK_ID, taskId: TASK_ID,
    taskDir: `/completed/${TASK_ID}`, taskState: 'completed', skill: 'complete-task', mode: 'gate', artifact: null,
    invocations: [{ status, exitCode: ({ pass: 0, fail: 1, blocked: 2 } as const)[status], payload }], error: null
  };
}

function options(
  repoRoot: string,
  commentSync: NonNullable<TaskFinalizationOptions['commentSync']>,
  verify: NonNullable<TaskFinalizationOptions['verify']>
): TaskFinalizationOptions {
  return {
    repoRoot,
    metadataProvider: () => METADATA,
    backfill: () => Promise.resolve(platformResult('no-op') as any),
    commentSync,
    verify,
    issueSync: () => Promise.resolve(platformResult('no-op', ({
      capabilities: { authenticated: true, comment: true, triage: true, push: true, admin: false },
      issue: { identity: { kind: 'number', value: 42 }, body: 'Issue requirements', issueType: 'Task', fields: {} },
      operations: ['requirements', 'issue-type', 'fields'].map((name) => ({ name, status: 'no-op', reasonCode: null }))
    }) as any) as any),
    issueInspect: () => Promise.resolve(platformResult('no-op', ({
      issue: { identity: { kind: 'number', value: 42 }, body: 'Issue requirements', issueType: 'Task', fields: {} }
    }) as any) as any)
  };
}

const request: TaskFinalizationRequest = { taskRef: TASK_ID, intent: 'complete', agent: 'codex' };

void test('finalization receipt is stored in the unique owning task directory', async () => {
  const f = fixture();
  try {
    const prepared = await prepareTaskFinalization(request, options(
      f.repoRoot,
      () => Promise.resolve(platformResult('no-op')),
      () => Promise.resolve(verification('pass'))
    ));
    const localPath = path.join(f.taskDir, '.task-finalization.json');
    assert.equal(prepared.status, 'prepared');
    assert.equal(fs.existsSync(localPath), true);
    assert.equal(readTaskFinalizationReceipt(f.repoRoot, TASK_ID)?.taskId, TASK_ID);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('finalization receipt lookup rejects duplicate task ids and task document id mismatches', () => {
  const duplicate = fixture();
  try {
    const otherTaskDir = path.join(taskWorkspaceRoot(duplicate.repoRoot),  'completed', TASK_ID);
    fs.mkdirSync(otherTaskDir, { recursive: true });
    fs.writeFileSync(path.join(otherTaskDir, 'task.md'), `---\nid: ${TASK_ID}\n---\n`);
    assert.throws(() => readTaskFinalizationReceipt(duplicate.repoRoot, TASK_ID), /duplicate task identity/u);
  } finally {
    fs.rmSync(duplicate.repoRoot, { recursive: true, force: true });
  }

  const mismatched = fixture();
  try {
    fs.writeFileSync(path.join(mismatched.taskDir, 'task.md'), '---\nid: TASK-20260101-000002\n---\n');
    assert.throws(() => readTaskFinalizationReceipt(mismatched.repoRoot, TASK_ID), /FINALIZATION_TASK_IDENTITY_INVALID/u);
  } finally {
    fs.rmSync(mismatched.repoRoot, { recursive: true, force: true });
  }
});

void test('finalization keeps the task active while a deferred platform operation remains unresolved', async () => {
  const f = fixture();
  try {
    recordPlatformOperation({
      taskRef: TASK_ID, cwd: f.repoRoot, kind: 'artifact-comment', target: 'analysis.md',
      expectedDigest: createHash('sha256').update('analysis').digest('hex'),
      dependency: 'deferred', state: 'failed', lastCode: 'NETWORK_TIMEOUT'
    });
    let backfillCalled = false;
    const prepared = await prepareTaskFinalization(request, {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => Promise.resolve(verification('pass'))),
      backfill: () => { backfillCalled = true; return Promise.resolve(platformResult('no-op') as any); }
    });
    assert.equal(prepared.status, 'failed');
    assert.equal(backfillCalled, false);
    assert.equal(fs.existsSync(path.join(f.taskDir, 'task.md')), true);
    assert.match(fs.readFileSync(path.join(f.taskDir, 'task.md'), 'utf8'), /^status: active$/m);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('completion backfill eligibility accepts only structured artifact warnings with controlled identities', () => {
  const f = fixture();
  const taskMd = path.join(f.taskDir, 'task.md');
  const warningTable = (message: string, step = 'complete-task') => [
    '## Workflow Warnings', '',
    '| id | time | step | severity | code | status | target | message | action | resolved_at | resolution |',
    '|----|------|------|----------|------|--------|--------|---------|--------|-------------|------------|',
    `| WW-1 | 2026-08-07 09:00:00+08:00 | ${step} | ACTION_REQUIRED | COMMENT_SYNC_FAILED | open | artifact | ${message} | retry |  |  |`,
    ''
  ].join('\n');
  try {
    assert.deepEqual(inspectCompletionBackfillEligibility(TASK_ID, { cwd: f.repoRoot }), {
      status: 'ready', eligible: false, error: null
    });
    fs.writeFileSync(path.join(f.taskDir, 'analysis.md'), '# analysis\n');
    fs.appendFileSync(taskMd, warningTable('analysis.md sync failed'));
    assert.equal(inspectCompletionBackfillEligibility(TASK_ID, { cwd: f.repoRoot }).eligible, true);

    fs.rmSync(path.join(f.taskDir, 'analysis.md'));
    fs.mkdirSync(path.join(f.taskDir, 'analysis.md'));
    assert.equal(inspectCompletionBackfillEligibility(TASK_ID, { cwd: f.repoRoot }).status, 'failed');

    fs.rmSync(path.join(f.taskDir, 'analysis.md'), { recursive: true });
    assert.equal(inspectCompletionBackfillEligibility(TASK_ID, { cwd: f.repoRoot }).status, 'failed');

    fs.writeFileSync(path.join(f.taskDir, 'analysis.md'), '# analysis\n');

    fs.writeFileSync(path.join(f.taskDir, 'pr-review.md'), '# review\n');
    fs.writeFileSync(taskMd, fs.readFileSync(taskMd, 'utf8').replace('analysis.md sync failed', 'unsupported pr-review.md'));
    assert.equal(inspectCompletionBackfillEligibility(TASK_ID, { cwd: f.repoRoot }).eligible, true);

    fs.writeFileSync(taskMd, fs.readFileSync(taskMd, 'utf8').replace('unsupported pr-review.md', 'analysis.md sync failed').replace('| complete-task |', '| issue-sync |'));
    assert.equal(inspectCompletionBackfillEligibility(TASK_ID, { cwd: f.repoRoot }).eligible, false);
    assert.equal(inspectCompletionBackfillEligibility('TASK-20990101-000000', { cwd: f.repoRoot }).status, 'failed');
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('completion backfill eligibility rejects a referenced artifact symlink', onPlatforms('linux', 'darwin'), () => {
  const f = fixture();
  const taskMd = path.join(f.taskDir, 'task.md');
  try {
    fs.symlinkSync('task.md', path.join(f.taskDir, 'analysis.md'));
    fs.appendFileSync(taskMd, [
      '## Workflow Warnings', '',
      '| id | time | step | severity | code | status | target | message | action | resolved_at | resolution |',
      '|----|------|------|----------|------|--------|--------|---------|--------|-------------|------------|',
      '| WW-1 | 2026-08-07 09:00:00+08:00 | complete-task | ACTION_REQUIRED | COMMENT_SYNC_FAILED | open | artifact | analysis.md sync failed | retry |  |  |',
      ''
    ].join('\n'));

    const eligibility = inspectCompletionBackfillEligibility(TASK_ID, { cwd: f.repoRoot });
    assert.equal(eligibility.status, 'failed');
    assert.equal(eligibility.error?.code, 'ARTIFACT_TOPOLOGY_CONFLICT');
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization waits for completion backfill before lifecycle and repeats the idempotent check on replay', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.taskDir, '.delivery-summary.json'), `${JSON.stringify({
    ...deliveryStage
  })}\n`);
  const calls: string[] = [];
  const backfill: NonNullable<TaskFinalizationOptions['backfill']> = () => {
    calls.push('backfill');
    return Promise.resolve(platformResult('no-op') as any);
  };
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = (_taskRef, received) => {
    calls.push(received.kind);
    return Promise.resolve(platformResult('no-op'));
  };
  try {
    const first = await applyTaskFinalization(request, { ...options(f.repoRoot, commentSync, () => Promise.resolve(verification('pass'))), backfill });
    const replay = await applyTaskFinalization(request, { ...options(f.repoRoot, commentSync, () => Promise.resolve(verification('pass'))), backfill });
    assert.equal(first.result, 'completed');
    assert.equal(replay.result, 'completed');
    assert.deepEqual(calls, ['backfill', 'task', 'summary']);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization stops before lifecycle when completion backfill has no successful terminal result', async () => {
  const f = fixture();
  let commentCalls = 0;
  let verifyCalls = 0;
  const backfill: NonNullable<TaskFinalizationOptions['backfill']> = () => Promise.resolve(platformResult('blocked', {
    error: { code: 'BACKFILL_PENDING', message: 'accepted operation has no terminal result', retryable: true }
  }) as any);
  try {
    const result = await applyTaskFinalization(request, {
      ...options(
        f.repoRoot,
        () => { commentCalls += 1; return Promise.resolve(platformResult('no-op')); },
        () => { verifyCalls += 1; return Promise.resolve(verification('pass')); }
      ),
      backfill
    });
    assert.equal(result.status, 'blocked');
    assert.equal(result.lifecycle, null);
    assert.equal(result.error?.code, 'BACKFILL_PENDING');
    assert.equal(commentCalls, 0);
    assert.equal(verifyCalls, 0);
    assert.equal(fs.existsSync(path.join(taskWorkspaceRoot(f.repoRoot),  'active', TASK_ID, 'task.md')), true);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('finalization keeps the active task document unchanged when terminal comment sync fails', async () => {
  const f = fixture();
  let commentCalls = 0;
  const diskStates: string[] = [];
  const projectionStates: string[] = [];
  const taskProjections: string[] = [];
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = (_taskRef, received) => {
    commentCalls += 1;
    diskStates.push(fs.readFileSync(path.join(f.taskDir, 'task.md'), 'utf8').match(/^status: (.+)$/m)?.[1] ?? 'missing');
    if (received.kind === 'task' && received.taskProjection) {
      projectionStates.push(received.taskProjection.content.match(/^status: (.+)$/m)?.[1] ?? 'missing');
      taskProjections.push(received.taskProjection.content);
    }
    return Promise.resolve(commentCalls === 1
      ? platformResult('blocked', { error: { code: 'NETWORK_ERROR', message: 'temporary', retryable: true } })
      : platformResult('applied'));
  };
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => Promise.resolve(verification('pass'));
  try {
    const failed = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    assert.equal(failed.status, 'blocked');
    assert.equal(fs.readFileSync(path.join(f.taskDir, 'task.md'), 'utf8').match(/^status: (.+)$/m)?.[1], 'active');
    const completed = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    assert.equal(completed.status, 'completed');
    assert.deepEqual(diskStates, ['active', 'active', 'active']);
    assert.deepEqual(projectionStates, ['completed', 'completed', 'completed']);
    assert.match(taskProjections[1]!, /NETWORK_ERROR \| open/u);
    assert.match(taskProjections[2]!, /NETWORK_ERROR \| resolved/u);
    const completedTask = path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID, 'task.md');
    assert.equal(taskProjections[2], fs.readFileSync(completedTask, 'utf8'));
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('finalization stops with the canonical task active when required Issue metadata cannot be confirmed', async () => {
  const f = fixture();
  let lifecycleCalls = 0;
  try {
    const result = await prepareTaskFinalization(request, {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => Promise.resolve(verification('pass'))),
      issueSync: () => Promise.resolve(platformResult('blocked', { error: { code: 'NETWORK_TIMEOUT', message: 'Issue update timed out', retryable: true } }) as any),
      lifecycle: ((...args: Parameters<typeof applyTaskLifecycle>) => { lifecycleCalls += 1; return applyTaskLifecycle(...args); })
    });
    assert.equal(result.status, 'blocked');
    assert.equal(result.error?.code, 'NETWORK_TIMEOUT');
    assert.equal(lifecycleCalls, 0);
    assert.equal(fs.readFileSync(path.join(f.taskDir, 'task.md'), 'utf8').match(/^status: (.+)$/m)?.[1], 'active');
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('finalization verifies required Issue metadata independently of in-label state', async () => {
  const f = fixture();
  const taskFile = path.join(f.taskDir, 'task.md');
  try {
    const prepared = await prepareTaskFinalization(request, {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => Promise.resolve(verification('pass'))),
      issueSync: (_task, syncOptions) => {
        assert.deepEqual(syncOptions, {
          agent: 'codex', cwd: f.repoRoot, requirements: true, issueType: true, fields: true, dependency: 'required'
        });
        return Promise.resolve(platformResult('no-op', {
          capabilities: { authenticated: true, comment: true, triage: true, push: true, admin: false },
          issue: { identity: { kind: 'number', value: 42 }, body: 'Issue requirements', issueType: 'Task', fields: {}, labels: ['in: core'] },
          operations: [
            ...['requirements', 'issue-type', 'fields'].map((name) => ({ name, status: 'no-op', reasonCode: null })),
            { name: 'labels:in', status: 'applied', reasonCode: null, value: ['in: core'] }
          ]
        } as any) as any);
      },
      issueInspect: () => Promise.resolve(platformResult('no-op', {
        issue: { identity: { kind: 'number', value: 42 }, body: 'Issue requirements', issueType: 'Task', fields: {}, labels: [] }
      } as any) as any)
    });
    assert.equal(prepared.status, 'prepared');
    assert.equal(prepared.error, null);
    assert.match(fs.readFileSync(taskFile, 'utf8'), /^status: active$/m);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('final task comment uses the warning projection after summary recovery', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.taskDir, '.delivery-summary.json'), `${JSON.stringify({
    ...deliveryStage
  })}\n`);
  let summaryCalls = 0;
  const taskProjections: string[] = [];
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = (_taskRef, received) => {
    if (received.kind === 'task' && received.taskProjection) taskProjections.push(received.taskProjection.content);
    if (received.kind === 'summary') {
      summaryCalls += 1;
      return Promise.resolve(summaryCalls === 1
        ? platformResult('blocked', { error: { code: 'NETWORK_TIMEOUT', message: 'retry summary', retryable: true } })
        : platformResult('applied'));
    }
    return Promise.resolve(platformResult('applied'));
  };
  try {
    const first = await prepareTaskFinalization(request, options(f.repoRoot, commentSync, () => Promise.resolve(verification('pass'))));
    assert.equal(first.status, 'blocked');
    const second = await prepareTaskFinalization(request, options(f.repoRoot, commentSync, () => Promise.resolve(verification('pass'))));
    assert.equal(second.status, 'prepared');
    assert.ok(taskProjections.length > 0);
    assert.match(taskProjections.at(-1)!, /NETWORK_TIMEOUT \| resolved/u);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization skips the task comment when the Issue is not linked', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.taskDir, '.delivery-summary.json'), `${JSON.stringify({ ...deliveryStage })}\n`);
  const calls: string[] = [];
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = (_taskRef, received) => {
    calls.push(received.kind);
    return Promise.resolve(received.kind === 'task'
      ? platformResult('no-op', { error: { code: 'ISSUE_NOT_LINKED', message: 'task has no linked Issue', retryable: false } })
      : platformResult('applied'));
  };
  try {
    const result = await prepareTaskFinalization(request, options(f.repoRoot, commentSync, () => Promise.resolve(verification('pass'))));

    assert.equal(result.status, 'prepared');
    assert.equal(result.taskComment?.status, 'skipped');
    assert.equal(readTaskFinalizationReceipt(f.repoRoot, TASK_ID)?.taskComment, 'skipped');
    assert.deepEqual(calls, ['task', 'summary']);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization records and returns an exception from task comment sync', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.taskDir, '.delivery-summary.json'), `${JSON.stringify({ ...deliveryStage })}\n`);
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = (_taskRef, received) => {
    if (received.kind === 'task') {
      return Promise.reject(Object.assign(new Error('task comment transport failed'), { code: 'COMMENT_TRANSPORT', retryable: true }));
    }
    return Promise.resolve(platformResult('applied'));
  };
  try {
    const result = await prepareTaskFinalization(request, options(f.repoRoot, commentSync, () => Promise.resolve(verification('pass'))));
    const receipt = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);

    assert.equal(result.status, 'blocked');
    assert.equal(result.taskComment?.error?.code, 'COMMENT_TRANSPORT');
    assert.equal(result.taskComment?.status, 'blocked');
    assert.equal(receipt?.taskComment, 'pending');
    assert.equal(receipt?.warnings.some((warning) => warning.code === 'COMMENT_TRANSPORT' && warning.status === 'open'), true);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization does not mutate a receipt rebound during task comment sync', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.taskDir, '.delivery-summary.json'), `${JSON.stringify({ ...deliveryStage })}\n`);
  let rebound: TaskFinalizationReceipt | undefined;
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = (_taskRef, received) => {
    if (received.kind === 'task') {
      rebound = bindTaskFinalizationReceipt(f.repoRoot, TASK_ID, {
        generation: 'new-owner', requestId: 'aaaaaaaaaaaaaaaa'
      });
    }
    return Promise.resolve(platformResult('no-op'));
  };
  try {
    const result = await prepareTaskFinalization(request, options(f.repoRoot, commentSync, () => Promise.resolve(verification('pass'))));
    const stored = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);

    assert.equal(result.status, 'blocked');
    assert.equal(result.taskComment?.error?.code, 'FINALIZATION_CAPABILITY_STALE');
    assert.ok(rebound);
    assert.equal(stored?.revision, rebound.revision);
    assert.deepEqual(stored?.warnings, rebound.warnings);
    assert.equal(stored?.controlBinding?.generation, 'new-owner');
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('completed finalization does not replay lifecycle for a backfill warning', async () => {
  const f = fixture();
  let calls = 0;
  const backfill: NonNullable<TaskFinalizationOptions['backfill']> = () => {
    calls += 1;
    return Promise.resolve(calls === 1 ? platformResult('no-op') as any : platformResult('blocked', {
      error: { code: 'BACKFILL_PENDING', message: 'retry later', retryable: true }
    }) as any);
  };
  try {
    await applyTaskFinalization(request, {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => Promise.resolve(verification('pass'))), backfill
    });
    const receiptPath = path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID, '.task-finalization.json');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as TaskFinalizationReceipt;
    fs.writeFileSync(receiptPath, `${JSON.stringify({
      ...receipt,
      warnings: [{ code: 'BACKFILL_PENDING', message: 'retry later', retryable: true, step: 'backfill', target: 'artifact', severity: 'ACTION_REQUIRED', status: 'open', resolvedAt: null }]
    })}\n`);

    const retry = await applyTaskFinalization(request, {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => Promise.resolve(verification('pass'))), backfill
    });
    assert.equal(retry.result, 'completed');
    assert.equal(retry.lifecycle, null);
    assert.equal(retry.warnings.some((warning) => warning.step === 'backfill'), true);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('backfill retry preserves a resolved warning when the next receipt write fails', async (t) => {
  const f = fixture();
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = () => Promise.resolve(platformResult('no-op'));
  try {
    await applyTaskFinalization(request, options(f.repoRoot, commentSync, () => Promise.resolve(verification('pass'))));
    const receiptPath = path.join(taskWorkspaceRoot(f.repoRoot), 'completed', TASK_ID, '.task-finalization.json');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as TaskFinalizationReceipt;
    fs.writeFileSync(receiptPath, `${JSON.stringify({
      ...receipt, summary: 'skipped', taskComment: 'done',
      warnings: [{ code: 'OLD_BACKFILL', message: 'old warning', retryable: true, step: 'backfill', target: 'artifact', severity: 'ACTION_REQUIRED', status: 'open', resolvedAt: null }]
    })}\n`);
    let writes = 0;
    const rename = fs.renameSync;
    const backfill: NonNullable<TaskFinalizationOptions['backfill']> = () => {
      t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
        if (String(to) === receiptPath && ++writes === 2) throw Object.assign(new Error('receipt write failed'), { code: 'EIO' });
        return rename(from, to);
      });
      return Promise.resolve(platformResult('applied', { changed: true }) as any);
    };
    const retry = await prepareTaskFinalization(request, {
      ...options(f.repoRoot, commentSync, () => Promise.resolve(verification('pass'))), backfill
    });
    const stored = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);
    assert.ok(writes >= 3);
    assert.equal(retry.backfill?.status, 'blocked');
    assert.equal(stored?.warnings.find((warning) => warning.code === 'OLD_BACKFILL')?.status, 'resolved');
    assert.equal(stored?.warnings.find((warning) => warning.code === 'EIO')?.status, 'open');
  } finally {
    t.mock.restoreAll();
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('completed finalization schedules backfill from an eligible task artifact warning', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.taskDir, 'analysis.md'), '# analysis\n');
  fs.writeFileSync(path.join(f.taskDir, '.delivery-summary.json'), `${JSON.stringify({
    ...deliveryStage
  })}\n`);
  let backfillCalls = 0;
  const backfill: NonNullable<TaskFinalizationOptions['backfill']> = () => {
    backfillCalls += 1;
    return Promise.resolve(platformResult('no-op') as any);
  };
  try {
    await applyTaskFinalization(request, {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => Promise.resolve(verification('pass'))), backfill
    });
    const taskMd = path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID, 'task.md');
    const content = fs.readFileSync(taskMd, 'utf8');
    fs.writeFileSync(taskMd, content.replace('## Activity Log', [
      '## Workflow Warnings', '',
      '| id | time | step | severity | code | status | target | message | action | resolved_at | resolution |',
      '|----|------|------|----------|------|--------|--------|---------|--------|-------------|------------|',
      '| WW-1 | 2026-08-07 09:00:00+08:00 | complete-task | ACTION_REQUIRED | COMMENT_SYNC_FAILED | open | artifact | analysis.md sync failed | retry |  |  |',
      '', '## Activity Log'
    ].join('\n')));

    const replay = await applyTaskFinalization(request, {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => Promise.resolve(verification('pass'))), backfill
    });
    assert.equal(replay.status, 'completed');
    assert.equal(backfillCalls, 2);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('completed finalization fails closed when an artifact warning references a symlink', onPlatforms('linux', 'darwin'), async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.taskDir, '.delivery-summary.json'), `${JSON.stringify({
    ...deliveryStage
  })}\n`);
  let backfillCalls = 0;
  let verifyCalls = 0;
  const backfill: NonNullable<TaskFinalizationOptions['backfill']> = () => {
    backfillCalls += 1;
    return Promise.resolve(platformResult('no-op') as any);
  };
  try {
    await applyTaskFinalization(request, {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => { verifyCalls += 1; return Promise.resolve(verification('pass')); }), backfill
    });
    const taskDir = path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID);
    const taskMd = path.join(taskDir, 'task.md');
    fs.symlinkSync('task.md', path.join(taskDir, 'analysis.md'));
    fs.writeFileSync(taskMd, fs.readFileSync(taskMd, 'utf8').replace('## Activity Log', [
      '## Workflow Warnings', '',
      '| id | time | step | severity | code | status | target | message | action | resolved_at | resolution |',
      '|----|------|------|----------|------|--------|--------|---------|--------|-------------|------------|',
      '| WW-1 | 2026-08-07 09:00:00+08:00 | complete-task | ACTION_REQUIRED | COMMENT_SYNC_FAILED | open | artifact | analysis.md sync failed | retry |  |  |',
      '', '## Activity Log'
    ].join('\n')));

    const replay = await applyTaskFinalization(request, {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => { verifyCalls += 1; return Promise.resolve(verification('pass')); }), backfill
    });
    assert.equal(replay.status, 'failed');
    assert.equal(replay.error?.code, 'ARTIFACT_TOPOLOGY_CONFLICT');
    assert.equal(replay.lifecycle, null);
    assert.equal(backfillCalls, 1);
    assert.equal(verifyCalls, 1);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('completed finalization keeps deterministic backfill errors fail-closed', async () => {
  const f = fixture();
  let backfillCalls = 0;
  const backfill: NonNullable<TaskFinalizationOptions['backfill']> = () => {
    backfillCalls += 1;
    return Promise.resolve(backfillCalls === 1 ? platformResult('no-op') as any : platformResult('failed', {
      error: { code: 'ARTIFACT_TOPOLOGY_CONFLICT', message: 'invalid topology', retryable: false }
    }) as any);
  };
  try {
    await applyTaskFinalization(request, {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => Promise.resolve(verification('pass'))), backfill
    });
    const receiptPath = path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID, '.task-finalization.json');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as TaskFinalizationReceipt;
    fs.writeFileSync(receiptPath, `${JSON.stringify({
      ...receipt,
      warnings: [{ code: 'BACKFILL_PENDING', message: 'retry', retryable: true, step: 'backfill', target: 'artifact', severity: 'ACTION_REQUIRED', status: 'open', resolvedAt: null }]
    })}\n`);

    const replay = await applyTaskFinalization(request, {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => Promise.resolve(verification('pass'))), backfill
    });
    assert.equal(replay.status, 'failed');
    assert.equal(replay.result, 'failed');
    assert.equal(replay.error?.code, 'ARTIFACT_TOPOLOGY_CONFLICT');
    assert.equal(replay.completedSteps.includes('lifecycle'), true);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization receipt records the sandbox generation and request binding', async () => {
  const f = fixture();
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = () => Promise.resolve(platformResult('no-op'));
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => Promise.resolve(verification('pass'));
  const requestId = '0123456789abcdef0123456789abcdef';
  try {
    await applyTaskFinalization(request, {
      ...options(f.repoRoot, commentSync, verify),
      controlBinding: { generation: 'sandbox-generation', requestId }
    });
    assert.deepEqual(readTaskFinalizationReceipt(f.repoRoot, TASK_ID)?.controlBinding, {
      generation: 'sandbox-generation', requestId
    });
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization rejects an inconsistent copied-back lifecycle journal without side effects', async () => {
  const f = fixture();
  const binding = { generation: 'sandbox-generation', requestId: '0123456789abcdef0123456789abcdef' };
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = () => Promise.resolve(platformResult('no-op'));
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => Promise.resolve(verification('pass'));
  try {
    assert.equal((await prepareTaskFinalization(request, options(f.repoRoot, commentSync, verify))).status, 'prepared');
    bindTaskFinalizationReceipt(f.repoRoot, TASK_ID, binding);
    const journalPath = path.join(f.taskDir, '.task-lifecycle.json');
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as { completedSteps: string[] };
    journal.completedSteps.push('directory-moved');
    fs.writeFileSync(journalPath, `${JSON.stringify(journal)}\n`);

    const result = await commitPreparedTaskFinalization(
      request,
      { ...options(f.repoRoot, commentSync, verify), controlBinding: binding }
    );
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'TASK_FINALIZATION_RECOVERY_PROOF_UNAVAILABLE');
    assert.equal(fs.existsSync(f.taskDir), true);
    assert.equal(fs.existsSync(path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID)), false);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(taskWorkspaceRoot(f.repoRoot),  'active', '.short-ids.json'), 'utf8')).ids,
      { '01': TASK_ID }
    );
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('finalization commit applies a prepared receipt', async () => {
  const f = fixture();
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = () => Promise.resolve(platformResult('no-op'));
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => Promise.resolve(verification('pass'));
  try {
    assert.equal((await prepareTaskFinalization(request, options(f.repoRoot, commentSync, verify))).status, 'prepared');
    assert.equal((await commitPreparedTaskFinalization(request, options(f.repoRoot, commentSync, verify))).status, 'completed');
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('finalization resumes after asynchronous verification completes', async () => {
  const f = fixture();
  let releaseVerification!: (result: TaskVerificationResult) => void;
  let markVerificationStarted!: () => void;
  const verificationStarted = new Promise<void>((resolve) => { markVerificationStarted = resolve; });
  const verificationGate = new Promise<TaskVerificationResult>((resolve) => { releaseVerification = resolve; });
  const verify: NonNullable<TaskFinalizationOptions['verify']> = async () => {
    markVerificationStarted();
    return verificationGate;
  };
  let finalization: Promise<Awaited<ReturnType<typeof commitPreparedTaskFinalization>>> | undefined;
  try {
    const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = () => Promise.resolve(platformResult('no-op'));
    assert.equal((await prepareTaskFinalization(request, options(f.repoRoot, commentSync, verify))).status, 'prepared');
    finalization = commitPreparedTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    await verificationStarted;

    releaseVerification(verification('pass'));
    assert.equal((await finalization).status, 'completed');
  } finally {
    if (finalization) {
      releaseVerification(verification('pass'));
      await finalization.catch(() => undefined);
    }
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization rejects a journal that claims a retained short id was released', async () => {
  const f = fixture();
  const binding = { generation: 'sandbox-generation', requestId: '0123456789abcdef0123456789abcdef' };
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = () => Promise.resolve(platformResult('no-op'));
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => Promise.resolve(verification('pass'));
  try {
    assert.equal((await prepareTaskFinalization(request, options(f.repoRoot, commentSync, verify))).status, 'prepared');
    bindTaskFinalizationReceipt(f.repoRoot, TASK_ID, binding);
    const targetDir = path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID);
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    fs.renameSync(f.taskDir, targetDir);
    const journalPath = path.join(targetDir, '.task-lifecycle.json');
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as { completedSteps: string[] };
    journal.completedSteps.push('directory-moved', 'registry-committed');
    fs.writeFileSync(journalPath, `${JSON.stringify(journal)}\n`);

    const result = await commitPreparedTaskFinalization(
      request,
      { ...options(f.repoRoot, commentSync, verify), controlBinding: binding }
    );
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'TASK_FINALIZATION_RECOVERY_PROOF_UNAVAILABLE');
    assert.deepEqual(readTaskFinalizationReceipt(f.repoRoot, TASK_ID)?.lastError, null);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(taskWorkspaceRoot(f.repoRoot),  'active', '.short-ids.json'), 'utf8')).ids,
      { '01': TASK_ID }
    );
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host resumes a pending canonical receipt with a new sandbox generation after a failed commit', async () => {
  const host = fixture();
  const oldBinding = { generation: 'old-generation', requestId: '0123456789abcdef0123456789abcdef' };
  const newBinding = { generation: 'new-generation', requestId: 'fedcba9876543210fedcba9876543210' };
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = () => Promise.resolve(platformResult('no-op'));
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => Promise.resolve(verification('pass'));
  try {
    const prepared = await prepareTaskFinalization(request, {
      ...options(host.repoRoot, commentSync, verify), controlBinding: oldBinding
    });
    assert.equal(prepared.status, 'prepared');
    bindTaskFinalizationReceipt(host.repoRoot, TASK_ID, oldBinding);
    const registryPath = path.join(taskWorkspaceRoot(host.repoRoot),  'active', '.short-ids.json');
    fs.writeFileSync(registryPath, 'invalid json');
    const interrupted = await commitPreparedTaskFinalization(request, {
      ...options(host.repoRoot, commentSync, verify), controlBinding: oldBinding
    });
    assert.equal(interrupted.status, 'failed');
    fs.writeFileSync(registryPath, `${JSON.stringify({ version: 1, ids: { '01': TASK_ID } })}\n`);
    const retry = await applyTaskFinalization(request, {
      ...options(host.repoRoot, commentSync, verify), controlBinding: newBinding
    });
    assert.equal(retry.status, 'completed', JSON.stringify(retry));
    assert.deepEqual(readTaskFinalizationReceipt(host.repoRoot, TASK_ID)?.controlBinding, oldBinding);
    assert.equal(fs.existsSync(path.join(taskWorkspaceRoot(host.repoRoot),  'completed', TASK_ID)), true);
  } finally {
    fs.rmSync(host.repoRoot, { recursive: true, force: true });
  }
});

void test('terminal host finalization ignores a conflicting sandbox binding', async () => {
  const f = fixture();
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = () => Promise.resolve(platformResult('no-op'));
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => Promise.resolve(verification('pass'));
  const firstBinding = { generation: 'sandbox-generation', requestId: '0123456789abcdef0123456789abcdef' };
  const conflictingBinding = { generation: 'other-generation', requestId: 'fedcba9876543210fedcba9876543210' };
  try {
    assert.equal((await applyTaskFinalization(request, { ...options(f.repoRoot, commentSync, verify), controlBinding: firstBinding })).status, 'completed');
    const replay = await applyTaskFinalization(request, { ...options(f.repoRoot, commentSync, verify), controlBinding: conflictingBinding });
    assert.equal(replay.status, 'completed');
    assert.deepEqual(readTaskFinalizationReceipt(f.repoRoot, TASK_ID)?.controlBinding, firstBinding);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization uses the canonical root and makes a successful replay a no-op', async () => {
  const f = fixture();
  let commentCalls = 0;
  let verifyCalls = 0;
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = (_taskRef, received) => {
    commentCalls += 1;
    assert.equal(received.cwd, f.repoRoot);
    return Promise.resolve(platformResult(commentCalls === 1 ? 'applied' : 'no-op'));
  };
  const verificationEvents: string[] = [];
  const verify: NonNullable<TaskFinalizationOptions['verify']> = (received, receivedOptions) => {
    verifyCalls += 1;
    verificationEvents.push(received.event);
    assert.equal(receivedOptions?.repoRoot, f.repoRoot);
    assert.equal(received.event, 'complete-task.completed');
    assert.deepEqual(receivedOptions, { repoRoot: f.repoRoot });
    return Promise.resolve(verification('pass'));
  };
  try {
    const first = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const second = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    assert.equal(first.status, 'completed');
    assert.equal(second.status, 'completed');
    assert.equal(commentCalls, 1);
    assert.equal(verifyCalls, 1);
    assert.deepEqual(verificationEvents, ['complete-task.completed']);
    assert.equal(second.verification, null);
    assert.equal(second.taskComment, null);
    assert.equal(fs.existsSync(path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID, 'task.md')), true);
    assert.equal((fs.readFileSync(path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID, 'task.md'), 'utf8').match(/\*\*Complete Task(?: \[started\])?\*\*/g) ?? []).length, 2);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('completion finalization tolerates a missing Issue requirements anchor', async () => {
  const f = fixture();
  try {
    const configured: TaskFinalizationOptions = {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => Promise.resolve(verification('pass'))),
      issueSync: () => Promise.resolve(platformResult('no-op', ({
        capabilities: { authenticated: true, comment: true, triage: true, push: true, admin: false },
        issue: { identity: { kind: 'number', value: 42 }, body: 'Issue requirements', issueType: 'Task', fields: {} },
        operations: [
          { name: 'requirements', status: 'skipped', reasonCode: 'NO_REQUIREMENTS_ANCHOR' },
          { name: 'issue-type', status: 'no-op', reasonCode: null },
          { name: 'fields', status: 'no-op', reasonCode: null }
        ]
      }) as any) as any)
    };
    const result = await applyTaskFinalization(request, configured);
    assert.equal(result.status, 'completed');

  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('completion finalization accepts push-required Issue metadata skips and still confirms identity', async () => {
  const f = fixture();
  try {
    const configured: TaskFinalizationOptions = {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => Promise.resolve(verification('pass'))),
      issueSync: () => Promise.resolve(platformResult('no-op', ({
        capabilities: { authenticated: true, comment: true, triage: true, push: false, admin: false },
        issue: { identity: { kind: 'number', value: 42 }, body: 'Issue requirements' },
        operations: [
          { name: 'requirements', status: 'no-op', reasonCode: null },
          { name: 'issue-type', status: 'skipped', reasonCode: 'PUSH_REQUIRED' },
          { name: 'fields', status: 'skipped', reasonCode: 'PUSH_REQUIRED' }
        ]
      }) as any) as any),
      issueInspect: () => Promise.resolve(platformResult('no-op', ({
        issue: { identity: { kind: 'number', value: 42 }, body: 'Issue requirements' }
      }) as any) as any)
    };
    const result = await prepareTaskFinalization(request, configured);
    assert.equal(result.status, 'prepared');
    assert.equal(result.error, null);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('completion finalization does not accept unsupported metadata skips without push', async () => {
  const f = fixture();
  try {
    const result = await prepareTaskFinalization(request, {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => Promise.resolve(verification('pass'))),
      issueSync: () => Promise.resolve(platformResult('no-op', ({
        capabilities: { authenticated: true, comment: true, triage: false, push: false, admin: false },
        issue: { identity: { kind: 'number', value: 42 }, body: 'Issue requirements' },
        operations: [
          { name: 'requirements', status: 'no-op', reasonCode: null },
          { name: 'issue-type', status: 'skipped', reasonCode: 'ISSUE_TYPES_UNSUPPORTED' },
          { name: 'fields', status: 'skipped', reasonCode: 'ISSUE_TYPES_UNSUPPORTED' }
        ]
      }) as any) as any)
    });
    assert.equal(result.status, 'blocked');
    assert.equal(result.error?.code, 'ISSUE_TYPES_UNSUPPORTED');
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization does not report completion when the committed task fails terminal verification and retries it', async () => {
  const f = fixture();
  let verifyCalls = 0;
  const verificationEvents: string[] = [];
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = () => Promise.resolve(platformResult('no-op'));
  const verify: NonNullable<TaskFinalizationOptions['verify']> = (received, receivedOptions) => {
    verifyCalls += 1;
    verificationEvents.push(received.event);
    assert.equal(received.event, 'complete-task.completed');
    assert.deepEqual(receivedOptions, { repoRoot: f.repoRoot });
    return Promise.resolve(verifyCalls === 1 ? verification('fail') : verification('pass'));
  };
  try {
    const failed = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const failedReceipt = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);
    const completedTaskDir = path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.result, 'failed');
    assert.equal(failed.error?.code, 'CHECK_FAILED');
    assert.deepEqual(failed.pendingSteps, ['task-comment', 'verification']);
    assert.equal(failedReceipt?.lifecycle, 'done');
    assert.equal(failedReceipt?.verification, 'pending');
    assert.equal(fs.existsSync(completedTaskDir), true);

    const warningSynced = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const recovered = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const recoveredReceipt = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);
    assert.equal(warningSynced.result, 'completed_with_warnings');
    assert.equal(recovered.result, 'completed');
    assert.equal(recoveredReceipt?.lifecycle, 'done');
    assert.equal(recoveredReceipt?.verification, 'done');
    assert.equal(recoveredReceipt?.warnings.some((warning) => warning.step === 'verification' && warning.status === 'open'), false);
    assert.deepEqual(verificationEvents, [
      'complete-task.completed', 'complete-task.completed'
    ]);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization runs the terminal gate against the completed task document', async () => {
  const f = fixture();
  const taskPath = path.join(f.taskDir, 'task.md');
  fs.appendFileSync(taskPath, '\n## Completion Checklist\n\n- [x] Complete task\n');
  const verifyPath = path.join(f.repoRoot, '.agents', 'skills', 'complete-task', 'config', 'verify.json');
  fs.mkdirSync(path.dirname(verifyPath), { recursive: true });
  fs.writeFileSync(verifyPath, JSON.stringify({ checks: {
    'task-meta': { required_fields: ['id', 'status', 'completed_at'], expected_status: 'completed', require_completed_at: true },
    'activity-log': {},
    'completion-checklist': { require_all_checked: true }
  } }));
  const verificationEvents: string[] = [];
  const verify: NonNullable<TaskFinalizationOptions['verify']> = async (received, receivedOptions) => {
    verificationEvents.push(received.event);
    return verifyTaskEvent(received, receivedOptions);
  };
  try {
    const result = await applyTaskFinalization(request, options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), verify));
    const completedTask = fs.readFileSync(path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID, 'task.md'), 'utf8');
    assert.equal(result.status, 'completed');
    assert.deepEqual(verificationEvents, ['complete-task.completed']);
    assert.match(completedTask, /^status: completed$/m);
    assert.match(completedTask, /^completed_at:/m);
    assert.match(completedTask, /\*\*Complete Task\*\*/);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('completion finalization keeps Issue identity confirmation fail-closed after a missing anchor skip', async () => {
  const f = fixture();
  let lifecycleCalls = 0;
  try {
    const result = await prepareTaskFinalization(request, {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => Promise.resolve(verification('pass'))),
      issueSync: () => Promise.resolve(platformResult('no-op', ({
        capabilities: { authenticated: true, comment: true, triage: true, push: true, admin: false },
        issue: { identity: { kind: 'number', value: 42 }, body: 'Issue requirements', issueType: 'Task', fields: {} },
        operations: [
          { name: 'requirements', status: 'skipped', reasonCode: 'NO_REQUIREMENTS_ANCHOR' },
          { name: 'issue-type', status: 'no-op', reasonCode: null },
          { name: 'fields', status: 'no-op', reasonCode: null }
        ]
      }) as any) as any),
      issueInspect: () => Promise.resolve(platformResult('no-op', ({
        issue: { identity: { kind: 'number', value: 43 }, body: 'Issue requirements', issueType: 'Task', fields: {} }
      }) as any) as any),
      lifecycle: ((...args: Parameters<typeof applyTaskLifecycle>) => {
        lifecycleCalls += 1;
        return applyTaskLifecycle(...args);
      })
    });
    assert.equal(result.status, 'blocked');
    assert.equal(result.error?.code, 'FINALIZATION_ISSUE_IDENTITY_UNCONFIRMED');
    assert.equal(lifecycleCalls, 0);
    assert.match(fs.readFileSync(path.join(f.taskDir, 'task.md'), 'utf8'), /^status: active$/m);

  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization keeps a blocked terminal gate pending for a completed task', async () => {
  const f = fixture();
  let verifyCalls = 0;
  const verify: NonNullable<TaskFinalizationOptions['verify']> = (received) => {
    verifyCalls += 1;
    assert.equal(received.event, 'complete-task.completed');
    return Promise.resolve(verification(verifyCalls === 1 ? 'blocked' : 'pass'));
  };
  try {
    const result = await applyTaskFinalization(request, options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), verify));
    const receipt = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);
    assert.equal(result.status, 'blocked');
    assert.equal(result.result, 'blocked');
    assert.equal(result.error?.code, 'CHECK_BLOCKED');
    assert.deepEqual(result.pendingSteps, ['task-comment', 'verification']);
    assert.equal(receipt?.lifecycle, 'done');
    assert.equal(receipt?.verification, 'pending');
    assert.equal(fs.existsSync(path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID)), true);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('finalization places the summary after a newly created cross-author task comment', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.taskDir, '.delivery-summary.json'), `${JSON.stringify(deliveryStage)}\n`);
  const kinds: string[] = [];
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = (_taskRef, received) => {
    kinds.push(received.kind);
    if (received.kind === 'summary') {
      const receipt = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);
      assert.equal(receipt?.taskComment, 'done');
      assert.equal(receipt?.summary, 'pending');
    }
    return Promise.resolve(received.kind === 'task'
      ? platformResult('applied', { operations: [{ name: 'task', status: 'applied', reasonCode: 'TASK_COMMENT_HANDOFF' }] })
      : platformResult('applied'));
  };
  try {
    const result = await prepareTaskFinalization(request, options(f.repoRoot, commentSync, () => Promise.resolve(verification('pass'))));
    assert.equal(result.status, 'prepared');
    assert.deepEqual(kinds, ['task', 'summary']);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('finalization resumes a pending summary after a handoff', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.taskDir, '.delivery-summary.json'), `${JSON.stringify(deliveryStage)}\n`);
  const kinds: string[] = [];
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = (_taskRef, received) => {
    kinds.push(received.kind);
    if (received.kind === 'summary' && !kinds.slice(0, -1).includes('summary')) {
      const receipt = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);
      assert.equal(receipt?.taskComment, 'done');
      assert.equal(receipt?.summary, 'pending');
      return Promise.resolve(platformResult('blocked', { error: { code: 'NETWORK_TIMEOUT', message: 'retry', retryable: true } }));
    }
    return Promise.resolve(received.kind === 'task'
      ? (kinds.filter((kind) => kind === 'task').length === 1
        ? platformResult('applied', { operations: [{ name: 'task', status: 'applied', reasonCode: 'TASK_COMMENT_HANDOFF' }] })
        : platformResult('no-op'))
      : platformResult('applied'));
  };
  try {
    const result = await prepareTaskFinalization(request, options(f.repoRoot, commentSync, () => Promise.resolve(verification('pass'))));
    assert.equal(result.status, 'blocked');
    const resumed = await prepareTaskFinalization(request, options(f.repoRoot, commentSync, () => Promise.resolve(verification('pass'))));
    assert.equal(resumed.status, 'prepared');
    assert.deepEqual(kinds, ['task', 'summary', 'task', 'summary', 'task', 'summary']);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('finalization resumes after an already persisted task handoff before its receipt update', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.taskDir, '.delivery-summary.json'), `${JSON.stringify(deliveryStage)}\n`);
  const calls: string[] = [];
  const comments = [
    { id: 1, kind: 'summary', author: 'author-a', body: 'Original summary' },
    { id: 2, kind: 'task', author: 'author-b', body: 'Current task' }
  ];
  const original = structuredClone(comments[0]);
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = (_taskRef, received) => {
    calls.push(received.kind);
    if (received.kind === 'task') return Promise.resolve(platformResult('no-op', {
      operations: [{ name: 'task', status: 'no-op', reasonCode: null }]
    }));
    comments.push({ id: 3, kind: 'summary', author: 'author-b', body: 'Current summary' });
    return Promise.resolve(platformResult('applied', { changed: true }));
  };
  try {
    const initial = await prepareTaskFinalization(request, options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => Promise.resolve(verification('pass'))));
    assert.equal(initial.status, 'prepared');
    const receiptPath = path.join(f.taskDir, '.task-finalization.json');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as TaskFinalizationReceipt;
    fs.writeFileSync(receiptPath, `${JSON.stringify({ ...receipt, summary: 'done', taskComment: 'pending' })}\n`);
    recordPlatformOperation({ taskRef: TASK_ID, cwd: f.repoRoot, kind: 'task-comment', target: 'task',
      expectedDigest: 'a'.repeat(64), dependency: 'required', state: 'succeeded' });

    const resumed = await prepareTaskFinalization(request, options(f.repoRoot, commentSync, () => Promise.resolve(verification('pass'))));
    assert.equal(resumed.status, 'prepared');
    assert.deepEqual(calls, ['task', 'summary']);
    assert.deepEqual(comments[0], original);
    assert.equal(comments.filter((comment) => comment.kind === 'task').length, 1);
    assert.equal(comments.at(-1)?.kind, 'summary');
    assert.equal(comments.at(-1)?.author, 'author-b');
    const recovered = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);
    assert.equal(recovered?.taskComment, 'done');
    assert.equal(recovered?.summary, 'done');
    const repeated = await prepareTaskFinalization(request, options(f.repoRoot, commentSync, () => Promise.resolve(verification('pass'))));
    assert.equal(repeated.status, 'prepared');
    assert.deepEqual(calls, ['task', 'summary']);
    assert.equal(comments.length, 3);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization seals a staged summary after core verification and retains its retry input', async () => {
  const f = fixture();
  const stagingPath = path.join(f.taskDir, '.delivery-summary.json');
  fs.writeFileSync(stagingPath, `${JSON.stringify({
    ...deliveryStage
  })}\n`);
  const kinds: string[] = [];
  const timeline: string[] = [];
  let verifyCalls = 0;
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = (_taskRef, received) => {
    kinds.push(received.kind);
    timeline.push(received.kind);
    return Promise.resolve(platformResult('applied'));
  };
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => {
    verifyCalls += 1;
    timeline.push('verify');
    return Promise.resolve(verification('pass'));
  };
  try {
    const result = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const receipt = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);
    assert.equal(result.result, 'completed');
    assert.deepEqual(kinds, ['task', 'summary']);
    assert.deepEqual(timeline, ['task', 'summary', 'verify']);
    assert.equal(verifyCalls, 1);
    assert.equal(receipt?.summary, 'done');
    assert.equal(fs.existsSync(path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID, '.delivery-summary.json')), true);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization skips terminal verification and summary when no recovery fact is pending', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.taskDir, '.delivery-summary.json'), `${JSON.stringify({
    ...deliveryStage
  })}\n`);
  const kinds: string[] = [];
  let verifyCalls = 0;
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = (_taskRef, received) => {
    kinds.push(received.kind);
    return Promise.resolve(platformResult('no-op'));
  };
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => {
    verifyCalls += 1;
    return Promise.resolve(verification('pass'));
  };
  try {
    assert.equal((await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify))).status, 'completed');
    assert.equal((await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify))).status, 'completed');
    assert.equal(verifyCalls, 1);
    assert.deepEqual(kinds, ['task', 'summary']);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization records a terminal verification exception and recovers on replay', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.taskDir, '.delivery-summary.json'), `${JSON.stringify({
    ...deliveryStage
  })}\n`);
  let verifyCalls = 0;
  const verificationEvents: string[] = [];
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = () => Promise.resolve(platformResult('no-op'));
  const verify: NonNullable<TaskFinalizationOptions['verify']> = (received) => {
    verifyCalls += 1;
    verificationEvents.push(received.event);
    if (verifyCalls === 1) return Promise.reject(new Error('verification input unavailable'));
    return Promise.resolve(verification('pass'));
  };
  try {
    const first = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const failedReceipt = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);
    const warningSynced = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const recovered = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const recoveredReceipt = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);
    assert.equal(first.result, 'blocked');
    assert.equal(first.error?.code, 'VERIFY_FAILED');
    assert.equal(failedReceipt?.verification, 'pending');
    assert.equal(failedReceipt?.warnings.some((warning) => warning.step === 'verification' && warning.code === 'VERIFY_FAILED' && warning.status === 'open'), true);
    assert.equal(warningSynced.result, 'completed_with_warnings');
    assert.equal(recovered.result, 'completed');
    assert.equal(recoveredReceipt?.verification, 'done');
    assert.equal(recoveredReceipt?.warnings.some((warning) => warning.step === 'verification' && warning.status === 'open'), false);
    assert.equal(verifyCalls, 2);
    assert.deepEqual(verificationEvents, ['complete-task.completed', 'complete-task.completed']);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization re-runs the terminal gate after interruption at the lifecycle boundary', async () => {
  const f = fixture();
  const verificationEvents: string[] = [];
  const verify: NonNullable<TaskFinalizationOptions['verify']> = (received) => {
    verificationEvents.push(received.event);
    return Promise.resolve(verification('pass'));
  };
  const receiptAtLifecycle: { value: TaskFinalizationReceipt | null } = { value: null };
  const lifecycle: NonNullable<TaskFinalizationOptions['lifecycle']> = (received, lifecycleOptions) => {
    const lifecycleInput = { ...lifecycleOptions, repoRoot: f.repoRoot };
    if (lifecycleInput.prepareOnly) return applyTaskLifecycle(received, lifecycleInput);
    receiptAtLifecycle.value = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);
    const applied = applyTaskLifecycle(received, lifecycleInput);
    throw new Error(`simulated interruption after lifecycle ${applied.status}`);
  };
  try {
    const interrupted = await applyTaskFinalization(request, {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), verify),
      lifecycle
    });
    assert.equal(interrupted.status, 'failed');
    assert.equal(receiptAtLifecycle.value?.verification, 'pending');
    assert.equal(fs.existsSync(path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID)), true);

    const recovered = await applyTaskFinalization(request, options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), verify));
    const receipt = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);
    assert.equal(recovered.result, 'completed');
    assert.equal(receipt?.lifecycle, 'done');
    assert.equal(receipt?.verification, 'done');
    assert.deepEqual(verificationEvents, ['complete-task.completed']);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization keeps pending terminal verification failed when retry backfill throws', async () => {
  const f = fixture();
  let verifyCalls = 0;
  const verify: NonNullable<TaskFinalizationOptions['verify']> = (received) => {
    verifyCalls += 1;
    assert.equal(received.event, 'complete-task.completed');
    return Promise.resolve(verifyCalls === 1 ? verification('fail') : verification('pass'));
  };
  try {
    const first = await applyTaskFinalization(request, options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), verify));
    const blocked = await applyTaskFinalization(request, {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), verify),
      backfill: () => { return Promise.reject(new Error('backfill network unavailable')); }
    });
    const receipt = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);
    assert.equal(first.result, 'failed');
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.result, 'blocked');
    assert.equal(blocked.error?.code, 'COMPLETION_BACKFILL_FAILED');
    assert.deepEqual(blocked.pendingSteps, ['task-comment', 'verification']);
    assert.equal(receipt?.lifecycle, 'done');
    assert.equal(receipt?.verification, 'pending');
    assert.equal(verifyCalls, 1);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization keeps a receipt persistence error blocked when warnings are pending', () => {
  const receipt: TaskFinalizationReceipt = {
    version: 4,
    taskId: TASK_ID,
    intent: 'complete',
    receiptId: 'receipt-1',
    revision: 3,
    lifecycle: 'done',
    taskComment: 'pending',
    verification: 'pending',
    summary: 'pending',
    warningProjection: 'pending',
    warnings: [{
      code: 'VERIFY_FAILED', message: 'verification failed', retryable: true,
      step: 'verification', target: 'complete-task', severity: 'ACTION_REQUIRED', status: 'open', resolvedAt: null
    }],
    updatedAt: '2026-09-18T00:00:00.000Z',
    lastError: null
  };
  const result = terminalResult(TASK_ID, receipt, {}, false, {
    code: 'FINALIZATION_RECEIPT_WRITE_FAILED', message: 'receipt write failed', retryable: true
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.result, 'blocked');
  assert.equal(result.error?.code, 'FINALIZATION_RECEIPT_WRITE_FAILED');
});

void test('host finalization reports lifecycle changes when verification and receipt persistence fail', onPlatforms('linux', 'darwin'), async () => {
  const f = fixture();
  const receiptDirectory = path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID);
  fs.writeFileSync(path.join(f.taskDir, '.delivery-summary.json'), `${JSON.stringify({
    ...deliveryStage
  })}\n`);
  const comments: string[] = [];
  let verifyCalls = 0;
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = (_taskRef, received) => {
    comments.push(received.kind);
    return Promise.resolve(platformResult('no-op'));
  };
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => {
    verifyCalls += 1;
    if (verifyCalls === 1) {
      fs.chmodSync(receiptDirectory, 0o500);
      const error = new Error('terminal verification unavailable');
      Object.assign(error, { code: 'VERIFY_UNAVAILABLE', retryable: true });
      return Promise.reject(error);
    }
    return Promise.resolve(verification('pass'));
  };
  try {
    const first = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    fs.chmodSync(receiptDirectory, 0o700);
    const recovered = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const recoveredReceipt = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);
    assert.equal(first.status, 'blocked');
    assert.equal(first.result, 'blocked');
    assert.equal(first.error?.code, 'FINALIZATION_RECEIPT_WRITE_FAILED');
    assert.match(first.error?.message ?? '', /VERIFY_UNAVAILABLE/);
    assert.match(first.error?.message ?? '', /EACCES|permission denied/i);
    assert.equal(first.changed, true);
    assert.equal(first.lifecycle?.changed, true);
    assert.equal(recovered.result, 'completed');
    assert.equal(recoveredReceipt?.verification, 'done');
    assert.equal(verifyCalls, 2);
    assert.ok(comments.includes('summary'));
  } finally {
    if (fs.existsSync(receiptDirectory)) fs.chmodSync(receiptDirectory, 0o700);
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization resolves a summary warning after a successful retry', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.taskDir, '.delivery-summary.json'), `${JSON.stringify({
    ...deliveryStage
  })}\n`);
  let summaryCalls = 0;
  const calls: string[] = [];
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = (_taskRef, received) => {
    calls.push(received.kind);
    if (received.kind === 'summary') {
      summaryCalls += 1;
      return Promise.resolve(summaryCalls === 1
        ? platformResult('blocked', { error: { code: 'NETWORK_ERROR', message: 'temporary', retryable: true } })
        : platformResult('applied'));
    }
    return Promise.resolve(platformResult(received.kind === 'task' ? 'applied' : 'no-op'));
  };
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => Promise.resolve(verification('pass'));
  try {
    const first = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const second = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const third = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const receipt = readTaskFinalizationReceipt(f.repoRoot, TASK_ID);
    assert.equal(first.result, 'blocked');
    assert.equal(second.result, 'completed');
    assert.equal(third.result, 'completed');
    assert.deepEqual(calls.slice(-2), ['task', 'summary']);
    assert.equal(receipt?.warnings.some((warning) => warning.step === 'summary' && warning.status === 'open'), false);
    assert.equal(fs.existsSync(path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID, '.delivery-summary.json')), true);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization revalidates canonical steps when the receipt is absent', async () => {
  const f = fixture();
  let commentCalls = 0;
  let verifyCalls = 0;
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = () => {
    commentCalls += 1;
    return Promise.resolve(platformResult(commentCalls === 1 ? 'applied' : 'no-op'));
  };
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => {
    verifyCalls += 1;
    return Promise.resolve(verification('pass'));
  };
  try {
    const first = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    fs.rmSync(path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID, '.task-finalization.json'));
    const second = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    assert.equal(first.status, 'completed');
    assert.equal(second.status, 'completed');
    assert.equal(second.lifecycle?.status, 'no-op');
    assert.equal(commentCalls, 2);
    assert.equal(verifyCalls, 2);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization rejects a current receipt that omits warningProjection', async () => {
  const f = fixture();
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = () => Promise.resolve(platformResult('no-op'));
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => Promise.resolve(verification('pass'));
  const receiptPath = path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID, '.task-finalization.json');
  try {
    const first = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    assert.equal(first.status, 'completed');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
    delete receipt.warningProjection;
    fs.writeFileSync(receiptPath, `${JSON.stringify(receipt)}\n`);
    const replay = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    assert.equal(replay.status, 'failed');
    assert.equal(replay.error?.code, 'TASK_FINALIZATION_RECEIPT_INVALID');
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization returns actionable verification gate failures and retries them', async () => {
  const f = fixture();
  let commentCalls = 0;
  const timeline: string[] = [];
  let verifyCalls = 0;
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = (_taskRef, received) => {
    commentCalls += 1;
    timeline.push(received.kind);
    return Promise.resolve(platformResult(commentCalls === 1 ? 'applied' : 'no-op'));
  };
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => {
    verifyCalls += 1;
    timeline.push('verify');
    return Promise.resolve(verification(verifyCalls === 1 ? 'fail' : 'pass'));
  };
  try {
    const failed = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const warningSynced = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const recovered = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const replay = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    assert.equal(failed.status, 'failed');
    assert.equal(failed.result, 'failed');
    assert.equal(failed.warnings[0]?.code, 'CHECK_FAILED');
    assert.match(failed.warnings[0]?.message ?? '', /Fix complete-task issues/);
    assert.deepEqual(failed.pendingSteps, ['task-comment', 'verification']);
    assert.equal(warningSynced.status, 'completed');
    assert.equal(recovered.status, 'completed');
    assert.equal(replay.status, 'completed');
    assert.equal(verifyCalls, 2);
    assert.equal(commentCalls, 3);
    assert.deepEqual(timeline, ['task', 'verify', 'task', 'verify', 'task']);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization supersedes an observed verification target without resolving unobserved targets', async () => {
  const f = fixture();
  let calls = 0;
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => {
    calls += 1;
    return Promise.resolve(verificationChecks(calls === 1 ? 'blocked' : calls === 2 ? 'fail' : 'pass'));
  };
  try {
    await applyTaskFinalization(request, options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), verify));
    const blocked = readTaskFinalizationReceipt(f.repoRoot, TASK_ID)!;
    assert.equal(blocked.warnings.some((warning) => warning.target === 'artifact' && warning.code === 'CHECK_BLOCKED' && warning.status === 'open'), true);

    await applyTaskFinalization(request, options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), verify));
    const failed = readTaskFinalizationReceipt(f.repoRoot, TASK_ID)!;
    assert.equal(failed.warnings.some((warning) => warning.target === 'artifact' && warning.code === 'CHECK_BLOCKED' && warning.status === 'resolved'), true);
    assert.equal(failed.warnings.some((warning) => warning.target === 'artifact' && warning.code === 'CHECK_FAILED' && warning.status === 'open'), true);

    await applyTaskFinalization(request, options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), verify));
    const passed = readTaskFinalizationReceipt(f.repoRoot, TASK_ID)!;
    assert.equal(passed.warnings.some((warning) => warning.target === 'artifact' && warning.status === 'open'), false);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization retries only the pending terminal steps after a comment failure', async () => {
  const f = fixture();
  let commentCalls = 0;
  let verifyCalls = 0;
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = () => {
    commentCalls += 1;
    return Promise.resolve(commentCalls === 1
      ? platformResult('blocked', { error: { code: 'NETWORK_RETRY', message: 'temporary', retryable: true } })
      : platformResult('no-op'));
  };
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => {
    verifyCalls += 1;
    return Promise.resolve(verification('pass'));
  };
  try {
    const first = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const second = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    assert.equal(first.status, 'blocked');
    assert.equal(first.result, 'blocked');
    assert.equal(first.warnings[0]?.code, 'NETWORK_RETRY');
    assert.equal(first.lifecycle?.status, 'applied');
    assert.equal(first.pendingSteps.includes('task-comment'), true);
    assert.equal(second.status, 'completed');
    assert.equal(commentCalls, 3);
    assert.equal(verifyCalls, 1);
    assert.equal(fs.existsSync(path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID)), true);
    const completed = fs.readFileSync(path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID, 'task.md'), 'utf8');
    assert.match(completed, /\| NETWORK_RETRY \| resolved \|/);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization projects every stable warning key for a step before resolving projection', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.taskDir, '.delivery-summary.json'), `${JSON.stringify({
    ...deliveryStage
  })}\n`);
  let commentCalls = 0;
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = () => {
    commentCalls += 1;
    if (commentCalls === 1) return Promise.resolve(platformResult('blocked', { error: { code: 'ERROR_A', message: 'first', retryable: true } }));
    if (commentCalls === 2) return Promise.resolve(platformResult('blocked', { error: { code: 'ERROR_B', message: 'second', retryable: true } }));
    return Promise.resolve(platformResult('no-op'));
  };
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => Promise.resolve(verification('pass'));
  try {
    await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const recovered = await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const completed = fs.readFileSync(path.join(taskWorkspaceRoot(f.repoRoot),  'completed', TASK_ID, 'task.md'), 'utf8');
    assert.equal(recovered.result, 'completed');
    assert.match(completed, /\| ERROR_A \| resolved \|/);
    assert.match(completed, /\| ERROR_B \| resolved \|/);
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization receipt mutations are lock-bound and scope-safe', async () => {
  const f = fixture();
  const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = () => Promise.resolve(platformResult('blocked', {
    error: { code: 'NETWORK_RETRY', message: 'temporary', retryable: true }
  }));
  const verify: NonNullable<TaskFinalizationOptions['verify']> = () => Promise.resolve(verification('pass'));
  const receiptPath = path.join(f.taskDir, '.task-finalization.json');
  try {
    await applyTaskFinalization(request, options(f.repoRoot, commentSync, verify));
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as TaskFinalizationReceipt;
    const wrongScope = createFinalizationCapability(receipt, 'task-comment');
    assert.throws(
      () => applyFinalizationReceiptMutation(f.repoRoot, receipt, wrongScope, { scope: 'verification', operation: 'succeeded' }),
      (error: any) => error?.code === 'FINALIZATION_SCOPE_INVALID'
    );

    const capability = createFinalizationCapability(receipt, 'task-comment');
    assert.throws(
      () => applyFinalizationReceiptMutation(f.repoRoot, receipt, capability, { scope: 'task-comment', operation: 'succeeded', state: 'pending' } as never),
      (error: any) => error?.code === 'FINALIZATION_SCOPE_INVALID'
    );
    assert.throws(
      () => applyFinalizationReceiptMutation(f.repoRoot, receipt, capability, { scope: 'task-comment', operation: 'succeeded', state: 'done', warnings: [] } as never),
      (error: any) => error?.code === 'FINALIZATION_SCOPE_INVALID'
    );
    const updated = applyFinalizationReceiptMutation(f.repoRoot, receipt, capability, { scope: 'task-comment', operation: 'succeeded', state: 'done' });
    assert.equal(updated.taskComment, 'pending');
    const pendingProjection = { ...updated, warningProjection: 'pending' as const };
    fs.writeFileSync(receiptPath, `${JSON.stringify(pendingProjection)}\n`);
    const projectionCapability = createFinalizationCapability(pendingProjection, 'warning-projection');
    const projected = applyFinalizationReceiptMutation(f.repoRoot, pendingProjection, projectionCapability, { scope: 'warning-projection', operation: 'succeeded' });
    assert.equal(projected.warningProjection, 'done');
    assert.throws(
      () => applyFinalizationReceiptMutation(f.repoRoot, receipt, capability, { scope: 'task-comment', operation: 'succeeded', state: 'done' }),
      (error: any) => error?.code === 'FINALIZATION_CAPABILITY_STALE'
    );
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('host finalization rejects capability mutations for active tasks', async () => {
  const f = fixture();
  const preflight: NonNullable<TaskFinalizationOptions['preflight']> = () => Promise.resolve(verification('fail'));
  const receiptPath = path.join(f.taskDir, '.task-finalization.json');
  try {
    await applyTaskFinalization(request, {
      ...options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => Promise.resolve(verification('pass'))),
      preflight
    });
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as TaskFinalizationReceipt;
    const capability = createFinalizationCapability(receipt, 'task-comment');
    assert.throws(
      () => applyFinalizationReceiptMutation(f.repoRoot, receipt, capability, { scope: 'task-comment', operation: 'succeeded', state: 'done' }),
      (error: any) => error?.code === 'FINALIZATION_SCOPE_INVALID'
    );
  } finally {
    fs.rmSync(f.repoRoot, { recursive: true, force: true });
  }
});

void test('broker commit fails closed on the short-id registry after sandbox preparation', async () => {
  const mutations: Array<[string, (registryPath: string) => void]> = [
    ['missing', (registryPath) => fs.unlinkSync(registryPath)],
    ['malformed JSON', (registryPath) => fs.writeFileSync(registryPath, '{not-json\n')],
    ['invalid schema', (registryPath) => fs.writeFileSync(registryPath, JSON.stringify({ version: 1, ids: [] }))]
  ];

  for (const [label, mutate] of mutations) {
    const f = fixture();
    const commentSync: NonNullable<TaskFinalizationOptions['commentSync']> = () => Promise.resolve(platformResult('no-op'));
    const verify: NonNullable<TaskFinalizationOptions['verify']> = () => Promise.resolve(verification('pass'));
    const registryPath = path.join(taskWorkspaceRoot(f.repoRoot),  'active', '.short-ids.json');
    try {
      const first = await prepareTaskFinalization(request, options(f.repoRoot, commentSync, verify));
      mutate(registryPath);
      const commit = await commitPreparedTaskFinalization(request, options(f.repoRoot, commentSync, verify));
      assert.equal(first.status, 'prepared', label);
      assert.equal(commit.status, 'failed', label);
      assert.equal(commit.error?.code, 'TASK_FINALIZATION_SHORT_ID_REGISTRY_UNAVAILABLE', label);
      assert.equal(commit.lifecycle, null, label);
      assert.equal(fs.existsSync(path.join(taskWorkspaceRoot(f.repoRoot),  'active', TASK_ID)), true, label);
      const receipt = fs.readFileSync(path.join(f.taskDir, '.task-finalization.json'), 'utf8');
      assert.equal(JSON.stringify(commit).includes(f.repoRoot), false, label);
      assert.equal(receipt.includes(f.repoRoot), false, label);
    } finally {
      fs.rmSync(f.repoRoot, { recursive: true, force: true });
    }
  }
});


void test('finalization exposes missing activity log warnings on completion and replay', async () => {
  const f = fixture();
  try {
    const file = path.join(f.taskDir, 'task.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/## Activity Log\n[\s\S]*?(?=\n## |$)/u, ''));
    const o = options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), () => Promise.resolve(verification('pass')));
    const done = await applyTaskFinalization(request, o);
    assert.equal(done.status, 'completed');
    assert.ok(done.warnings.some((warning) => warning.code === 'ACTIVITY_LOG_UNAVAILABLE'));
    const replay = await applyTaskFinalization(request, o);
    assert.equal(replay.status, 'completed');
    assert.ok(replay.warnings.some((warning) => warning.code === 'ACTIVITY_LOG_UNAVAILABLE'));
  } finally { fs.rmSync(f.repoRoot, { recursive: true, force: true }); }
});


void test('finalization forwards diagnostics from successful verification', async () => {
  const f = fixture();
  try {
    const verify: NonNullable<TaskFinalizationOptions['verify']> = () => {
      const result = verification('pass');
      return Promise.resolve({ ...result, invocations: [{ ...result.invocations[0]!, payload: { checks: [{ checkId: 'activity-log', status: 'pass', warnings: ['Activity Log contains malformed entries'] }] } }] });
    };
    const result = await applyTaskFinalization(request, options(f.repoRoot, () => Promise.resolve(platformResult('no-op')), verify));
    assert.equal(result.status, 'completed');
    assert.ok(result.warnings.some((warning) => warning.step === 'verification' && warning.target === 'activity-log' && warning.message === 'Activity Log contains malformed entries'));
  } finally { fs.rmSync(f.repoRoot, { recursive: true, force: true }); }
});
