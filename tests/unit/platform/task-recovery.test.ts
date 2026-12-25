import test from 'node:test';
import assert from 'node:assert/strict';

import { recordForArtifact, recordForSummary, renderActivityRecoveryMetadata } from '../../../lib/platform/activity-recovery.ts';
import { renderTaskComment } from '../../../lib/platform/issue-comments.ts';
import { recoverTaskFromComments } from '../../../lib/platform/task-recovery.ts';
import { buildBoundFact, buildUnboundFact } from '../../../lib/task/pr-delivery-fact.ts';

void test('restore rebuilds an activity log from metadata distributed to task, code report, and summary comments', () => {
  const taskId = 'TASK-20260101-000001';
  const task = [
    '---', `id: ${taskId}`, 'type: feature', `platform_issue_identity: '{"kind":"number","value":7}'`, '---', '', '# Task', '',
    '## Description', '', '<!-- preserved local comment -->', '',
    '## 活动日志', '',
    '- 2026-01-01 09:00:00+08:00 — **Create Task [started]** by codex — started',
    '- 2026-01-01 09:00:01+08:00 — **Create Task** by codex — Task created from structured candidate',
    '- 2026-01-01 10:00:00+08:00 — **Code Task (Round 1) [started]** by codex — started',
    '- 2026-01-01 10:00:30+08:00 — **Commit** by codex — abc1234 feat: add code',
    '- 2026-01-01 10:01:00+08:00 — **Code Task (Round 1)** by codex — Implementation completed → code.md',
    '- 2026-01-01 11:00:00+08:00 — **Create PR [started]** by codex — started',
    '- 2026-01-01 11:00:01+08:00 — **Create PR** by codex — PR #1 created',
    '- 2026-01-01 12:00:00+08:00 — **Complete Task [started]** by codex — started',
    '- 2026-01-01 12:00:01+08:00 — **Complete Task** by codex — Task moved to completed/'
  ].join('\n');
  const taskComment = renderTaskComment(task, taskId, 'codex');
  const metadata = renderActivityRecoveryMetadata(recordForArtifact(taskId, task, 'code.md'));
  const summaryMetadata = renderActivityRecoveryMetadata(recordForSummary(taskId, task));
  const artifactComment = `<!-- sync-issue:${taskId}:code -->\n## Code\n\n> **codex** · ${taskId}\n\n${metadata}# Code\n`;
  const summaryComment = `<!-- sync-issue:${taskId}:summary -->\n## Summary\n\n> **codex** · ${taskId}\n\n${summaryMetadata}# Summary\n`;

  const restored = recoverTaskFromComments({
    taskId, issue: { kind: 'number', value: 7 },
    comments: [
      { id: 1, body: taskComment, user: { login: 'codex' } },
      { id: 2, body: artifactComment, user: { login: 'antigravity' }, authorAssociation: 'MEMBER' },
      { id: 3, body: summaryComment, user: { login: 'codex' } }
    ]
  });

  assert.match(restored, /<!-- preserved local comment -->/);
  assert.match(restored, /## 活动日志/);
  assert.match(restored, /Task created from structured candidate/);
  assert.match(restored, /Code Task \(Round 1\) \[started\]/);
  assert.match(restored, /abc1234 feat: add code/);
  assert.match(restored, /Implementation completed → code\.md/);
  assert.match(restored, /PR #1 created/);
  assert.match(restored, /Task moved to completed/);
});

void test('restore rejects activity metadata attached to a different artifact marker', () => {
  const taskId = 'TASK-20260101-000001';
  const task = [
    '---', `id: ${taskId}`, `platform_issue_identity: '{"kind":"number","value":7}'`, '---', '', '# Task', '', '## 活动日志', '',
    '- 2026-01-01 10:01:00+08:00 — **Code Task (Round 1)** by codex — Implementation completed → code.md'
  ].join('\n');
  const metadata = renderActivityRecoveryMetadata(recordForArtifact(taskId, task, 'code.md'));
  assert.throws(() => recoverTaskFromComments({ taskId, issue: { kind: 'number', value: 7 }, comments: [
    { id: 1, body: renderTaskComment(task, taskId, 'codex'), user: { login: 'author-a' } },
    { id: 2, body: `<!-- sync-issue:${taskId}:plan -->\n${metadata}`, user: { login: 'author-b' } }
  ] }), /RECOVERY_EVIDENCE_MISSING/);
});

void test('restore binds a historical task snapshot to its verified parent Issue', () => {
  const taskId = 'TASK-20260101-000001';
  const current = [
    '---', `id: ${taskId}`, `platform_issue_identity: '{"kind":"number","value":7}'`, '---', '', '# Task'
  ].join('\n');
  const old = renderTaskComment(current, taskId, 'codex').replace(
    `platform_issue_identity: '{"kind":"number","value":7}'`, 'issue_number: 7'
  );
  const restored = recoverTaskFromComments({ taskId, issue: { kind: 'number', value: 7 }, comments: [
    { id: 1, body: old, user: { login: 'author-a' } }
  ] });
  assert.match(restored, /# Task/);
  assert.throws(() => recoverTaskFromComments({ taskId, issue: { kind: 'number', value: 8 }, comments: [
    { id: 1, body: renderTaskComment(current, taskId, 'codex'), user: { login: 'author-a' } }
  ] }), /RECOVERY_EVIDENCE_MISSING/);
});

void test('restore rejects a later snapshot that contradicts an established PR binding', () => {
  const taskId = 'TASK-20260101-000001';
  const identity = { resource: { kind: 'number' as const, value: 5 }, repository: 'acme/widgets',
    url: 'https://github.com/acme/widgets/pull/5',
    head: { repository: 'acme/widgets', ref: 'feature', sha: 'a'.repeat(40) },
    base: { repository: 'acme/widgets', ref: 'main', sha: 'b'.repeat(40) } };
  const bound = buildBoundFact({ identity, source: 'created', remoteState: 'open', verifiedAt: '2026-01-01T00:00:00Z' });
  const snapshot = (fact: unknown) => renderTaskComment([
    '---', `id: ${taskId}`, `platform_issue_identity: '{"kind":"number","value":7}'`,
    `pr_delivery_fact: ${JSON.stringify(JSON.stringify(fact))}`, '---', '', '# Task'
  ].join('\n'), taskId, 'codex');
  assert.throws(() => recoverTaskFromComments({ taskId, issue: { kind: 'number', value: 7 }, comments: [
    { id: 1, body: snapshot(bound), user: { login: 'author-a' } },
    { id: 2, body: snapshot(buildUnboundFact()), user: { login: 'author-b' } }
  ] }), /RECOVERY_EVIDENCE_MISSING/);
});

void test('restore rejects incomplete artifact chunks that carry activity metadata', () => {
  const taskId = 'TASK-20260101-000001';
  const task = [
    '---', `id: ${taskId}`, `platform_issue_identity: '{"kind":"number","value":7}'`, '---', '', '# Task', '',
    '## 活动日志', '', '- 2026-01-01 10:01:00+08:00 — **Code Task (Round 1)** by codex — Implementation completed → code.md'
  ].join('\n');
  const metadata = renderActivityRecoveryMetadata(recordForArtifact(taskId, task, 'code.md'));
  assert.throws(() => recoverTaskFromComments({ taskId, issue: { kind: 'number', value: 7 }, comments: [
    { id: 1, body: renderTaskComment(task, taskId, 'codex'), user: { login: 'author-a' } },
    { id: 2, body: `<!-- sync-issue:${taskId}:code:1/2 -->\n${metadata}`, user: { login: 'author-b' } }
  ] }), /RECOVERY_EVIDENCE_MISSING/);
});

void test('restore requires repository association for another author activity', () => {
  const taskId = 'TASK-20260101-000001';
  const task = ['---', `id: ${taskId}`, `platform_issue_identity: '{"kind":"number","value":7}'`, '---', '', '# Task', '', '## 活动日志', '', '- 2026-01-01 10:01:00+08:00 — **Code Task (Round 1)** by codex — Implementation completed → code.md'].join('\n');
  const metadata = renderActivityRecoveryMetadata(recordForArtifact(taskId, task, 'code.md'));
  const snapshot = { id: 1, body: renderTaskComment(task, taskId, 'codex'), user: { login: 'author-a' } };
  const activity = { id: 2, body: `<!-- sync-issue:${taskId}:code -->\n${metadata}`, user: { login: 'author-b' } };
  assert.throws(() => recoverTaskFromComments({ taskId, issue: { kind: 'number', value: 7 }, comments: [snapshot, activity] }), /RECOVERY_EVIDENCE_MISSING/);
  const restored = recoverTaskFromComments({ taskId, issue: { kind: 'number', value: 7 }, comments: [snapshot, { ...activity, authorAssociation: 'MEMBER' }] });
  assert.match(restored, /Implementation completed → code\.md/);
});
