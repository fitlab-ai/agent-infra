import { taskWorkspaceRoot } from '../../helpers.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

import { createTempDir, INTERNAL_CLI_PATH, filePath, taskWorkspaceProject } from '../../helpers.ts';
import { sha256File, receiptForOutput, upsertArtifactReceipt } from '../../../lib/task/artifact-receipts.ts';
import { upsertSection } from '../../../lib/task/sections.ts';
import { recordPlatformOperation } from '../../../lib/task/platform-operation-journal.ts';
import type { PlatformOperationJournal } from '../../../lib/task/platform-operation-journal.ts';
import type { RecoveryResult } from '../../../lib/task/platform-operation-recovery.ts';
import type { RemoteComment } from '../../../lib/platform/issue-comments.ts';
import type { PlatformResult } from '../../../lib/platform/types.ts';
import type { CompletionBackfillResult } from '../../../lib/platform/completion-backfill.ts';
import type { DeliverySummaryContent } from '../../../lib/platform/issue-summary-content.ts';

function fixture() {
  const root = createTempDir('platform-comment-cli-');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:fitlab-ai/agent-infra.git'], { cwd: root });
  const taskId = 'TASK-20260101-000001';
  const taskDir = path.join(taskWorkspaceRoot(root),  'active', taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({ project: taskWorkspaceProject(root), platform: { type: 'github' } }));
  fs.writeFileSync(path.join(taskDir, 'task.md'), `---\nid: ${taskId}\ntype: feature\nstatus: active\nagent_infra_version: v0.9.11-alpha.0\nplatform_issue_identity: '{"kind":"number","value":7}'\n---\n\n# Task\n\n## Review Disagreement Ledger\n\n| id | stage | round | severity | status | evidence |\n|----|-------|-------|----------|--------|----------|\n`);
  const commentsPath = path.join(root, 'comments.json');
  fs.writeFileSync(commentsPath, '[]');
  const fakeGhPath = path.join(root, 'fake-gh.cjs');
  fs.copyFileSync(filePath('tests/fixtures/validate-artifact/fake-gh.js'), fakeGhPath);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENT_INFRA_GH_BIN: process.execPath,
    AGENT_INFRA_GH_ARGS_JSON: JSON.stringify([fakeGhPath]),
    GH_FAKE_COMMENTS_PATH: commentsPath,
    GH_FAKE_ISSUE_NUMBER: '7',
    GH_FAKE_USER: 'codex',
    GH_FAKE_COMMENT_USER: 'codex',
    GH_FAKE_PERMISSIONS: JSON.stringify({ triage: true, push: true, admin: false })
  };
  for (const key of [
    'AGENT_INFRA_TASK_ID', 'AGENT_INFRA_CONTROL_TOKEN', 'AGENT_INFRA_CONTROL_GENERATION',
    'AGENT_INFRA_CONTROL_DIR', 'AGENT_INFRA_CONTROL_STATUS_DIR', 'AGENT_INFRA_RUNTIME_DIR',
  ]) delete env[key];
  return { root, taskId, commentsPath, env };
}

function runComment(args: string[], f: ReturnType<typeof fixture>) {
  return spawnSync(process.execPath, [INTERNAL_CLI_PATH, 'platform-comment', ...args], {
    cwd: f.root, env: f.env, encoding: 'utf8'
  });
}

function deliveryPayload(taskId: string, summary: string) {
  return JSON.stringify({ taskId, title: 'Fixture task', summary, artifacts: [], verification: { state: 'not-run', detail: 'Final verification has not run.' } });
}

void test('platform internal commands expose stable JSON and idempotent task comment sync', () => {
  const f = fixture();
  const context = spawnSync(process.execPath, [INTERNAL_CLI_PATH, 'platform-context', 'resolve'], {
    cwd: f.root, env: f.env, encoding: 'utf8'
  });
  assert.equal(context.status, 0, context.stderr || context.stdout);
  assert.equal((JSON.parse(context.stdout) as PlatformResult).platform.repository, 'fitlab-ai/agent-infra');

  const command = [INTERNAL_CLI_PATH, 'platform-comment', 'sync', f.taskId, '--kind', 'task', '--agent', 'codex'];
  const first = spawnSync(process.execPath, command, { cwd: f.root, env: f.env, encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  assert.equal((JSON.parse(first.stdout) as Pick<PlatformResult, 'status'>).status, 'applied');
  assert.equal((JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as RemoteComment[]).length, 1);

  const second = spawnSync(process.execPath, command, { cwd: f.root, env: f.env, encoding: 'utf8' });
  assert.equal(second.status, 0, second.stderr);
  assert.equal((JSON.parse(second.stdout) as Pick<PlatformResult, 'status'>).status, 'no-op');
  assert.equal((JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as RemoteComment[]).length, 1);
  const operationJournalPath = path.join(path.dirname(path.join(taskWorkspaceRoot(f.root),  'active', f.taskId, 'task.md')), '.platform-operations.json');
  const operationJournal = JSON.parse(fs.readFileSync(operationJournalPath, 'utf8')) as PlatformOperationJournal;
  assert.equal(operationJournal.operations.length, 1);
  const operation = operationJournal.operations[0];
  assert.ok(operation);
  assert.equal(operation.kind, 'task-comment');
  assert.equal(operation.target, 'task');
  assert.equal(operation.state, 'succeeded');
  assert.equal(operation.dependency, 'deferred');
  assert.equal(JSON.stringify(operationJournal).includes('## Task'), false);

  const journalInspection = spawnSync(process.execPath, [INTERNAL_CLI_PATH, 'task-platform-recovery', f.taskId, 'inspect'], {
    cwd: f.root, env: f.env, encoding: 'utf8'
  });
  assert.equal(journalInspection.status, 0, journalInspection.stderr || journalInspection.stdout);
  assert.equal((JSON.parse(journalInspection.stdout) as { journal: PlatformOperationJournal }).journal.operations.length, 1);
  const recovery = spawnSync(process.execPath, [INTERNAL_CLI_PATH, 'task-platform-recovery', f.taskId, 'recover', '--agent', 'codex'], {
    cwd: f.root, env: f.env, encoding: 'utf8'
  });
  assert.equal(recovery.status, 0, recovery.stderr || recovery.stdout);
  assert.equal((JSON.parse(recovery.stdout) as Pick<RecoveryResult, 'status'>).status, 'no-op');

  const stagingDir = path.join(taskWorkspaceRoot(f.root),  '.restore-staging-cli-test');
  const outputPath = path.join(stagingDir, 'task.md');
  fs.mkdirSync(stagingDir, { recursive: true });
  const recovered = runComment([
    'recover', '--issue', '7', '--task-id', f.taskId, '--output', outputPath
  ], f);
  assert.equal(recovered.status, 0, `${recovered.stderr}\n${recovered.stdout}`);
  assert.equal((JSON.parse(recovered.stdout) as Pick<PlatformResult, 'status'>).status, 'applied');
  const restored = fs.readFileSync(outputPath, 'utf8');
  assert.match(restored, new RegExp(`^id: ${f.taskId}$`, 'm'));
  assert.match(restored, /# Task/);
});

void test('platform-comment owner permits authorized handoff and rejects duplicate task markers', () => {
  const f = fixture();
  try {
    const synced = runComment(['sync', f.taskId, '--kind', 'task', '--agent', 'codex'], f);
    assert.equal(synced.status, 0, synced.stderr || synced.stdout);
    const comments = JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as Array<{ id: number; body: string; user: { login: string } }>;
    assert.equal(comments.length, 1);

    const noOp = runComment(['owner', f.taskId], f);
    assert.equal(noOp.status, 0, noOp.stderr || noOp.stdout);
    assert.equal((JSON.parse(noOp.stdout) as Pick<PlatformResult, 'status'>).status, 'no-op');

    f.env.GH_FAKE_USER = 'antigravity';
    f.env.GH_FAKE_PERMISSIONS = JSON.stringify({ triage: false, push: false, admin: false });
    const conflict = runComment(['owner', f.taskId], f);
    assert.equal(conflict.status, 0, conflict.stderr || conflict.stdout);
    assert.equal((JSON.parse(conflict.stdout) as Pick<PlatformResult, 'status'>).status, 'no-op');
    assert.equal((JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as RemoteComment[]).length, 1);

    fs.writeFileSync(f.commentsPath, JSON.stringify([...comments, { ...comments[0]!, id: 2 }]));
    const duplicate = runComment(['owner', f.taskId], f);
    assert.equal(duplicate.status, 1, duplicate.stderr || duplicate.stdout);
    assert.equal((JSON.parse(duplicate.stdout) as { error: Pick<NonNullable<PlatformResult['error']>, 'code'> }).error.code, 'COMMENT_MARKER_CONFLICT');
    assert.equal((JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as RemoteComment[]).length, 2);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('platform-comment preserves source content including local-looking artifact links', () => {
  const taskFixture = fixture();
  try {
    const taskPath = path.join(taskWorkspaceRoot(taskFixture.root),  'active', taskFixture.taskId, 'task.md');
    fs.appendFileSync(taskPath, '\n@2x\n');
    const taskResult = runComment(['sync', taskFixture.taskId, '--kind', 'task', '--agent', 'codex'], taskFixture);
    assert.equal(taskResult.status, 0, taskResult.stderr || taskResult.stdout);
    assert.equal((JSON.parse(taskResult.stdout) as Pick<PlatformResult, 'status'>).status, 'applied');
    assert.equal((JSON.parse(fs.readFileSync(taskFixture.commentsPath, 'utf8')) as RemoteComment[]).length, 1);
  } finally {
    fs.rmSync(taskFixture.root, { recursive: true, force: true });
  }

  const artifactFixture = fixture();
  try {
    const artifactPath = path.join(taskWorkspaceRoot(artifactFixture.root),  'active', artifactFixture.taskId, 'analysis.md');
    fs.writeFileSync(artifactPath, '# Analysis\n\n[local](/workspace/file.md)\n');
    const artifactResult = runComment([
      'sync', artifactFixture.taskId, '--kind', 'artifact', '--artifact', 'analysis.md', '--agent', 'codex'
    ], artifactFixture);
    assert.equal(artifactResult.status, 0, artifactResult.stderr || artifactResult.stdout);
    assert.equal((JSON.parse(artifactResult.stdout) as Pick<PlatformResult, 'status'>).status, 'applied');
    const comments = JSON.parse(fs.readFileSync(artifactFixture.commentsPath, 'utf8')) as Array<{ body: string }>;
    assert.equal(comments.length, 1);
    assert.match(comments[0]!.body, /\[local\]\(\/workspace\/file\.md\)/);
  } finally {
    fs.rmSync(artifactFixture.root, { recursive: true, force: true });
  }
});

void test('platform-comment CLI encodes mixed-case HTML and rejects malformed content before remote writes', () => {
  const f = fixture();
  try {
    const taskPath = path.join(taskWorkspaceRoot(f.root),  'active', f.taskId, 'task.md');
    const initialContent = fs.readFileSync(taskPath, 'utf8');
    fs.writeFileSync(taskPath, initialContent.replace('## Review Disagreement Ledger', [
      '## Requirements',
      '',
      '<TaBlE>unsafe</TaBlE>',
      '',
      '```html',
      '<TaBlE>example</TaBlE>',
      '<!-- sync-issue:TASK-1:task -->',
      '```',
      '',
      '## Review Disagreement Ledger'
    ].join('\n')));
    const rendered = runComment(['sync', f.taskId, '--kind', 'task', '--agent', 'codex'], f);
    assert.equal(rendered.status, 0, rendered.stderr || rendered.stdout);
    const comments = JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as Array<{ body: string }>;
    const taskComment = comments.find(({ body }) => body.startsWith(`<!-- sync-issue:${f.taskId}:task -->`));
    assert.ok(taskComment);
    assert.match(taskComment.body, /&lt;TaBlE&gt;unsafe&lt;\/TaBlE&gt;/);
    assert.match(taskComment.body, /<TaBlE>example<\/TaBlE>/);
    assert.match(taskComment.body, /&lt;!-- sync-issue:TASK-1:task --&gt;/);

    fs.writeFileSync(taskPath, fs.readFileSync(taskPath, 'utf8').replace(
      '## Review Disagreement Ledger', '<BadTag\n\n## Review Disagreement Ledger'
    ));
    const rejected = runComment(['sync', f.taskId, '--kind', 'task', '--agent', 'codex'], f);
    assert.equal(rejected.status, 1);
    assert.equal((JSON.parse(rejected.stdout) as { error: Pick<NonNullable<PlatformResult['error']>, 'code'> }).error.code, 'COMMENT_PAYLOAD_INVALID');
    assert.equal((JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as RemoteComment[]).length, 1);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('platform task comment sync excludes receipt evidence from the projection', () => {
  const f = fixture();
  try {
    const taskDir = path.join(taskWorkspaceRoot(f.root),  'active', f.taskId);
    fs.writeFileSync(path.join(taskDir, 'plan.md'), '# Plan\n');
    fs.writeFileSync(path.join(taskDir, 'review-plan.md'), '# Review\n\n- **审查输入**：`plan.md`\n');
    const taskPath = path.join(taskDir, 'task.md');
    const content = fs.readFileSync(taskPath, 'utf8');
    const mutation = upsertArtifactReceipt(content, {
      event: 'review-plan.completed', output: 'review-plan.md', input: 'plan.md',
      inputSha256: sha256File(path.join(taskDir, 'plan.md')),
      completedAt: '2026-08-19 20:00:00+00:00'
    });
    fs.writeFileSync(taskPath, upsertSection(content, mutation).content);

    const synced = runComment(['sync', f.taskId, '--kind', 'task', '--agent', 'codex'], f);
    assert.equal(synced.status, 0, synced.stderr || synced.stdout);
    const comments = JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as Array<{ body: string }>;
    assert.equal(comments.length, 1);
    const taskComment = comments.find(({ body }) => body.startsWith(`<!-- sync-issue:${f.taskId}:task -->`));
    assert.ok(taskComment);
    assert.equal(receiptForOutput(taskComment.body, 'review-plan.md'), null);

  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('platform internal commands reject invalid payloads with exit code 1', () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    'AGENT_INFRA_TASK_ID', 'AGENT_INFRA_CONTROL_TOKEN', 'AGENT_INFRA_CONTROL_GENERATION',
    'AGENT_INFRA_CONTROL_DIR', 'AGENT_INFRA_CONTROL_STATUS_DIR', 'AGENT_INFRA_RUNTIME_DIR',
  ]) delete env[key];
  const result = spawnSync(process.execPath, [INTERNAL_CLI_PATH, 'platform-comment', 'sync', 'TASK-20260101-000001'], {
    encoding: 'utf8', env
  });
  assert.equal(result.status, 1);
  assert.equal((JSON.parse(result.stdout) as { error: Pick<NonNullable<PlatformResult['error']>, 'code'> }).error.code, 'COMMENT_PAYLOAD_INVALID');
});

void test('summary sync creates, updates and converges on one marker while preserving supplied audit content', () => {
  const f = fixture();
  try {
    const bodyPath = path.join(f.root, 'summary.md');
    fs.writeFileSync(bodyPath, deliveryPayload(f.taskId, 'Decision recorded; verification pending.'));
    const args = ['sync', f.taskId, '--kind', 'summary', '--body-file', bodyPath, '--agent', 'codex'];

    const created = runComment(args, f);
    assert.equal(created.status, 0, created.stderr || created.stdout);
    assert.equal((JSON.parse(created.stdout) as Pick<PlatformResult, 'status'>).status, 'applied');
    let comments = JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as Array<{ body: string }>;
    assert.equal(comments.length, 1);
    assert.match(comments[0]!.body, /Decision recorded; verification pending\./);

    fs.writeFileSync(bodyPath, deliveryPayload(f.taskId, 'Original failure: FAILURE_CODE. Decision: PRC-1. Result: human override.'));
    const updated = runComment(args, f);
    assert.equal(updated.status, 0, updated.stderr || updated.stdout);
    assert.equal((JSON.parse(updated.stdout) as Pick<PlatformResult, 'status'>).status, 'applied');
    comments = JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as Array<{ body: string }>;
    assert.equal(comments.length, 1);
    assert.match(comments[0]!.body, /Original failure: FAILURE_CODE\. Decision: PRC-1\. Result: human override\./);

    const replayed = runComment(args, f);
    assert.equal(replayed.status, 0, replayed.stderr || replayed.stdout);
    assert.equal((JSON.parse(replayed.stdout) as Pick<PlatformResult, 'status'>).status, 'no-op');
    assert.equal((JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as RemoteComment[]).length, 1);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('stage-summary stores the canonical body and digest used for delivery comments', () => {
  const f = fixture();
  try {
    const bodyPath = path.join(f.root, 'summary.md');
    fs.writeFileSync(bodyPath, JSON.stringify({ summary: 'Durable <delivery> summary.' }));
    const args = ['stage-summary', f.taskId, '--body-file', bodyPath];
    assert.equal(runComment(args, f).status, 0);
    assert.equal(runComment(args, f).status, 0);
    const staged = JSON.parse(fs.readFileSync(path.join(taskWorkspaceRoot(f.root),  'active', f.taskId, '.delivery-summary.json'), 'utf8')) as { taskId: string; content: DeliverySummaryContent; contentSha256: string };
    assert.equal(staged.taskId, f.taskId);
    assert.equal(staged.content.summary, 'Durable <delivery> summary.');
    assert.equal(staged.content.taskId, f.taskId);
    assert.equal(staged.content.title, 'Task');
    assert.deepEqual(staged.content.artifacts, []);
    assert.equal(staged.content.verification.state, 'not-run');
    assert.equal(staged.contentSha256, createHash('sha256').update(JSON.stringify(staged.content)).digest('hex'));
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('stage-summary reports inactive tasks before parsing the supplied JSON body', () => {
  const f = fixture();
  try {
    const bodyPath = path.join(f.root, 'invalid-summary.json');
    fs.writeFileSync(bodyPath, '{');

    const result = runComment(['stage-summary', 'TASK-20260101-000002', '--body-file', bodyPath], f);

    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.equal((JSON.parse(result.stdout) as { error: Pick<NonNullable<PlatformResult['error']>, 'message'> }).error.message, 'stage-summary requires an active task');
    assert.deepEqual(JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')), []);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('summary and cancellation journal entries replay from durable typed task facts', () => {
  const f = fixture();
  const taskDir = path.join(taskWorkspaceRoot(f.root), 'active', f.taskId);
  const journalPath = path.join(taskDir, '.platform-operations.json');
  const markUnknown = () => {
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as { operations: Array<Record<string, unknown>> };
    const last = journal.operations.at(-1)!;
    last.state = 'unknown';
    fs.writeFileSync(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  };
  try {
    const stagedBody = path.join(f.root, 'staged-summary.json');
    fs.writeFileSync(stagedBody, JSON.stringify({ summary: 'Durable completion.', artifacts: [], verification: { state: 'not-run', detail: 'Final checks have not run.' } }));
    assert.equal(runComment(['stage-summary', f.taskId, '--body-file', stagedBody], f).status, 0);
    const summaryBody = path.join(f.root, 'summary-sync.json');
    fs.writeFileSync(summaryBody, deliveryPayload(f.taskId, 'Durable completion.'));
    assert.equal(runComment(['sync', f.taskId, '--kind', 'summary', '--body-file', summaryBody, '--agent', 'codex'], f).status, 0);
    markUnknown();
    fs.rmSync(stagedBody);
    fs.rmSync(summaryBody);
    const summaryRecovery = spawnSync(process.execPath, [INTERNAL_CLI_PATH, 'task-platform-recovery', f.taskId, 'recover', '--agent', 'codex'], {
      cwd: f.root, env: f.env, encoding: 'utf8'
    });
    assert.equal(summaryRecovery.status, 0, summaryRecovery.stderr || summaryRecovery.stdout);
    assert.equal((JSON.parse(summaryRecovery.stdout) as Pick<RecoveryResult, 'status'>).status, 'applied');

    const taskPath = path.join(taskDir, 'task.md');
    fs.writeFileSync(taskPath, fs.readFileSync(taskPath, 'utf8').replace('status: active', [
      'status: cancelled', 'cancel_reason: no longer needed', 'cancelled_at: 2026-10-22T00:00:00.000Z'
    ].join('\n')));
    const cancelBody = path.join(f.root, 'cancel.json');
    fs.writeFileSync(cancelBody, JSON.stringify({
      taskId: f.taskId, title: 'Task', outcome: 'cancelled', reason: 'no longer needed',
      cancelledAt: '2026-10-22T00:00:00.000Z', lastCompletedArtifact: null
    }));
    assert.equal(runComment(['sync', f.taskId, '--kind', 'cancel', '--body-file', cancelBody, '--agent', 'codex'], f).status, 0);
    markUnknown();
    fs.rmSync(cancelBody);
    const cancelRecovery = spawnSync(process.execPath, [INTERNAL_CLI_PATH, 'task-platform-recovery', f.taskId, 'recover', '--agent', 'codex'], {
      cwd: f.root, env: f.env, encoding: 'utf8'
    });
    assert.equal(cancelRecovery.status, 0, cancelRecovery.stderr || cancelRecovery.stdout);
    assert.equal((JSON.parse(cancelRecovery.stdout) as Pick<RecoveryResult, 'status'>).status, 'applied');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('ordinary summary sync refuses to re-post an out-of-order summary without finalization authorization', () => {
  const f = fixture();
  try {
    const bodyPath = path.join(f.root, 'summary.md');
    fs.writeFileSync(bodyPath, deliveryPayload(f.taskId, 'Delivery summary.'));
    const summaryArgs = ['sync', f.taskId, '--kind', 'summary', '--body-file', bodyPath, '--agent', 'codex'];
    assert.equal(runComment(summaryArgs, f).status, 0);
    assert.equal(runComment(['sync', f.taskId, '--kind', 'task', '--agent', 'codex'], f).status, 0);

    const repaired = runComment(summaryArgs, f);
    assert.equal(repaired.status, 1, repaired.stderr || repaired.stdout);
    const output = JSON.parse(repaired.stdout) as { error: Pick<NonNullable<PlatformResult['error']>, 'code'> };
    assert.equal(output.error.code, 'SUMMARY_REPOSITION_UNAUTHORIZED');
    const comments = JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as Array<{ body: string }>;
    assert.equal(comments.length, 2);
    assert.equal(comments[0]?.body.startsWith(`<!-- sync-issue:${f.taskId}:summary -->`), true);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('platform-comment backfill syncs all completion artifacts and resolves matching artifact warnings', () => {
  const f = fixture();
  try {
    const taskMd = path.join(taskWorkspaceRoot(f.root),  'active', f.taskId, 'task.md');
    fs.writeFileSync(taskMd, [
      '---', `id: ${f.taskId}`, 'type: feature', 'status: active', 'agent_infra_version: v0.9.11-alpha.0', 'platform_issue_identity: \'{"kind":"number","value":7}\'', '---', '',
      '# Task', '', '## Review Disagreement Ledger', '',
      '| id | stage | round | severity | status | evidence |',
      '|----|-------|-------|----------|--------|----------|', '', '## Workflow Warnings', '',
      '| id | time | step | severity | code | status | target | message | action | resolved_at | resolution |',
      '|----|------|------|----------|------|--------|--------|---------|--------|-------------|------------|',
      "| WW-1 | 2026-08-07 09:00:00+08:00 | complete-task | ACTION_REQUIRED | COMMENT_SYNC_FAILED | open | artifact | COMMENT_PAYLOAD_INVALID: unsupported artifact 'pr-review.md' | retry |  |  |",
      "| WW-2 | 2026-08-07 09:01:00+08:00 | issue-sync | ACTION_REQUIRED | COMMENT_SYNC_FAILED | open | artifact | unsupported artifact 'pr-review.md' | retry |  |  |",
      '', '## Activity Log', ''
    ].join('\n'));
    const taskDir = path.dirname(taskMd);
    for (const name of [
      'analysis.md', 'plan.md', 'code.md', 'manual-validation.md', 'validation-run.md', 'pr-review.md', 'pr-review-r2.md'
    ]) {
      fs.writeFileSync(path.join(taskDir, name), `# ${name}\n`);
    }

    const result = runComment(['backfill', f.taskId, '--agent', 'codex'], f);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const output = JSON.parse(result.stdout) as CompletionBackfillResult;
    assert.deepEqual(output.artifacts.map((item: { artifact: string }) => item.artifact), [
      'analysis.md', 'plan.md', 'code.md', 'pr-review.md', 'pr-review-r2.md'
    ]);
    const comments = JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as Array<{ body: string }>;
    assert.equal(comments.length, 5);
    const updated = fs.readFileSync(taskMd, 'utf8');
    assert.match(updated, /\| WW-1 \|[^\n]+\| resolved \|/);
    assert.match(updated, /\| WW-2 \|[^\n]+\| open \|/);

    const replay = runComment(['backfill', f.taskId, '--agent', 'codex'], f);
    assert.equal(replay.status, 0, replay.stderr || replay.stdout);
    assert.equal((JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as RemoteComment[]).length, 5);

    const direct = runComment(['sync', f.taskId, '--kind', 'artifact', '--artifact', 'pr-review.md', '--agent', 'codex'], f);
    assert.equal(direct.status, 0, direct.stderr || direct.stdout);
    assert.equal((JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as RemoteComment[]).length, 5);

    for (const artifact of ['manual-validation.md', 'validation-run.md', 'manual-validation-r1.md']) {
      fs.writeFileSync(path.join(taskDir, artifact), '# local-only\n');
      const synced = runComment(['sync', f.taskId, '--kind', 'artifact', '--artifact', artifact, '--agent', 'codex'], f);
      assert.equal(synced.status, 1, synced.stderr || synced.stdout);
      assert.equal((JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as RemoteComment[]).length, 5);
    }
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('recovery retires local-only artifact operations and continues with eligible comments', () => {
  const f = fixture();
  const taskDir = path.join(taskWorkspaceRoot(f.root), 'active', f.taskId);
  try {
    for (const name of ['manual-validation-r1.md', 'validation-run-r01.md', 'analysis.md']) {
      fs.writeFileSync(path.join(taskDir, name), `# ${name}\n`);
      recordPlatformOperation({ taskRef: f.taskId, cwd: f.root, kind: 'artifact-comment', target: name,
        expectedDigest: createHash('sha256').update(name).digest('hex'), dependency: 'required', state: 'queued' });
    }
    const recovered = spawnSync(process.execPath, [INTERNAL_CLI_PATH, 'task-platform-recovery', f.taskId, 'recover', '--agent', 'codex'], {
      cwd: f.root, env: f.env, encoding: 'utf8'
    });
    assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout);
    const comments = JSON.parse(fs.readFileSync(f.commentsPath, 'utf8')) as RemoteComment[];
    assert.equal(comments.length, 1);
    assert.match(comments[0]!.body, /analysis/);
    const journal = JSON.parse(fs.readFileSync(path.join(taskDir, '.platform-operations.json'), 'utf8')) as PlatformOperationJournal;
    assert.deepEqual(journal.operations.map((item) => [item.target, item.state, item.lastCode]), [
      ['manual-validation-r1.md', 'failed', 'PLATFORM_OPERATION_SUPERSEDED'],
      ['validation-run-r01.md', 'failed', 'PLATFORM_OPERATION_SUPERSEDED'],
      ['analysis.md', 'succeeded', null]
    ]);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test('platform-comment backfill leaves warnings open when an artifact comment fails', () => {
  const f = fixture();
  try {
    const taskMd = path.join(taskWorkspaceRoot(f.root),  'active', f.taskId, 'task.md');
    fs.writeFileSync(taskMd, [
      '---', `id: ${f.taskId}`, 'type: feature', 'status: active', 'agent_infra_version: v0.9.11-alpha.0', 'platform_issue_identity: \'{"kind":"number","value":7}\'', '---', '',
      '# Task', '', '## Review Disagreement Ledger', '',
      '| id | stage | round | severity | status | evidence |',
      '|----|-------|-------|----------|--------|----------|', '', '## Workflow Warnings', '',
      '| id | time | step | severity | code | status | target | message | action | resolved_at | resolution |',
      '|----|------|------|----------|------|--------|--------|---------|--------|-------------|------------|',
      "| WW-1 | 2026-08-07 09:00:00+08:00 | complete-task | ACTION_REQUIRED | COMMENT_SYNC_FAILED | open | artifact | unsupported artifact 'pr-review.md' | retry |  |  |",
      '', '## Activity Log', ''
    ].join('\n'));
    const taskDir = path.dirname(taskMd);
    fs.writeFileSync(path.join(taskDir, 'analysis.md'), '# analysis\n');
    fs.writeFileSync(path.join(taskDir, 'pr-review.md'), '# review\n');
    const counter = path.join(f.root, 'failure-count.txt');
    fs.writeFileSync(counter, '3');
    const env = {
      ...f.env,
      GH_FAKE_TRANSIENT_FAIL_MATCHER: '/issues/7/comments',
      GH_FAKE_TRANSIENT_FAIL_COUNTER_FILE: counter,
      AGENT_INFRA_PLATFORM_RETRY_DELAYS_MS: '0'
    };
    const failed = spawnSync(process.execPath, [INTERNAL_CLI_PATH, 'platform-comment', 'backfill', f.taskId, '--agent', 'codex'], {
      cwd: f.root, env, encoding: 'utf8'
    });
    assert.equal(failed.status, 2, failed.stderr || failed.stdout);
    assert.match(fs.readFileSync(taskMd, 'utf8'), /\| WW-1 \|[^\n]+\| open \|/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
