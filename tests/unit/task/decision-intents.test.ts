import { taskWorkspaceRoot } from '../../helpers.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { applyHumanDecision } from '../../../lib/task/decision-intents.ts';
import { createTempDir } from '../../helpers.ts';

function fixture(declaration = '') {
  const repoRoot = createTempDir('decision-intents-');
  const taskId = 'TASK-20260101-000001';
  const taskDir = path.join(taskWorkspaceRoot(repoRoot),  'active', taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'task.md'), `---\nid: ${taskId}\nupdated_at: old\nstatus: active\nagent_infra_version: v0.8.6-alpha.0\n---\n# Task\n\n## Review Disagreement Ledger\n\n| id | stage | round | severity | status | evidence |\n|----|-------|-------|----------|--------|----------|\n| CD-1 | code | 1 | major | needs-human-decision | review-code.md#CD-1 |\n\n## Human Decisions\n\n## Implementation Inputs\n\n| id | ledger_id | decision_evidence | stage | needs_implementation | decided_at | status | consumed_by |\n|----|-----------|-------------------|-------|----------------------|------------|--------|-------------|\n${declaration}\n\n## Activity Log\n\n- 2026-01-01 00:00:00+00:00 — **Create Task** by codex — created\n`);
  return { repoRoot, taskId, taskMd: path.join(taskDir, 'task.md') };
}

void test('code decision falls back to declared intent and finalizes the same input', () => {
  for (const [needs, status] of [['true', 'pending'], ['false', 'not-required']] as const) {
    const f = fixture(`| II-1 | CD-1 | review-code.md#CD-1 | code | ${needs} | | declared | |`);
    try {
      const options = {
        repoRoot: f.repoRoot,
        metadataProvider: () => ({ timestamp: '2026-07-19 12:00:00+00:00', agentInfraVersion: 'v0.8.6-alpha.0' })
      };
      const result = applyHumanDecision({ taskRef: f.taskId, selector: 'CD-1', decision: 'Use A' }, options);
      assert.equal(result.status, 'applied');
      assert.equal(result.implementationInputId, 'II-1');
      assert.equal(applyHumanDecision({ taskRef: f.taskId, selector: 'CD-1', decision: 'Use A' }, options).status, 'no-op');
      const content = fs.readFileSync(f.taskMd, 'utf8');
      assert.match(content, new RegExp(`\\| II-1 \\| CD-1 \\| task\\.md#HDR-1 \\| code \\| ${needs} \\| 2026-07-19 12:00:00\\+00:00 \\| ${status} \\|`));
    } finally { fs.rmSync(f.repoRoot, { recursive: true, force: true }); }
  }
});

void test('code decision rejects an explicit intent that conflicts with its declaration', () => {
  const f = fixture('| II-1 | CD-1 | review-code.md#CD-1 | code | true | | declared | |');
  try {
    const before = fs.readFileSync(f.taskMd);
    const result = applyHumanDecision({
      taskRef: f.taskId, selector: 'CD-1', decision: 'Use A', needsImplementation: false
    }, { repoRoot: f.repoRoot });
    assert.equal(result.error?.code, 'DECISION_CONFLICT');
    assert.deepEqual(fs.readFileSync(f.taskMd), before);
  } finally { fs.rmSync(f.repoRoot, { recursive: true, force: true }); }
});

void test('code decision accepts an explicit intent that matches its declaration', () => {
  const f = fixture('| II-1 | CD-1 | review-code.md#CD-1 | code | true | | declared | |');
  try {
    const result = applyHumanDecision({
      taskRef: f.taskId, selector: 'CD-1', decision: 'Use A', needsImplementation: true
    }, {
      repoRoot: f.repoRoot,
      metadataProvider: () => ({ timestamp: '2026-07-19 12:00:00+00:00', agentInfraVersion: 'v0.8.6-alpha.0' })
    });
    assert.equal(result.status, 'applied');
    assert.equal(result.implementationInputId, 'II-1');
    assert.match(fs.readFileSync(f.taskMd, 'utf8'), /\| II-1 \| CD-1 \| task\.md#HDR-1 \| code \| true \| .+ \| pending \|/);
  } finally { fs.rmSync(f.repoRoot, { recursive: true, force: true }); }
});

void test('human decision atomically updates ledger, HDR, activity and implementation input', () => {
  const f = fixture();
  try {
    const options = {
      repoRoot: f.repoRoot,
      metadataProvider: () => ({ timestamp: '2026-07-19 12:00:00+00:00', agentInfraVersion: 'v0.8.6-alpha.0' })
    };
    const request = {
      taskRef: f.taskId, selector: 'CD-1', decision: 'Use A | keep \\ path.', needsImplementation: true
    };
    const applied = applyHumanDecision(request, options);
    assert.equal(applied.status, 'applied');
    assert.equal(applied.recordId, 'HDR-1');
    assert.equal(applied.implementationInputId, 'II-1');
    const repeated = applyHumanDecision(request, options);
    assert.equal(repeated.status, 'no-op');
    const content = fs.readFileSync(f.taskMd, 'utf8');
    assert.match(content, /\| CD-1 \| code \| 1 \| major \| human-decided \| task\.md#HDR-1 \|/);
    assert.equal((content.match(/^### HDR-1$/gm) ?? []).length, 1);
    assert.equal((content.match(/\| II-1 \|/g) ?? []).length, 1);
  } finally { fs.rmSync(f.repoRoot, { recursive: true, force: true }); }
});

void test('human decision consumes only the matching human-decision pause', () => {
  const f = fixture();
  try {
    fs.appendFileSync(f.taskMd, `\n## Rework Intent\n\n| intent_id | finding_id | source_artifact | source_sha256 | target | classification | evidence_digest | task_fact_digest | status | declared_at | consumed_at |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n| RI-1 | CD-1 | review-code.md | ${'a'.repeat(64)} | pause | human-decision | ${'b'.repeat(64)} | ${'c'.repeat(64)} | pending | 2026-01-01T00:00:00.000Z | |\n| RI-2 | CD-2 | review-code.md | ${'d'.repeat(64)} | pause | insufficient-evidence | ${'e'.repeat(64)} | ${'f'.repeat(64)} | pending | 2026-01-01T00:00:00.000Z | |\n`);
    const result = applyHumanDecision({ taskRef: f.taskId, selector: 'CD-1', decision: 'Use A', needsImplementation: false }, {
      repoRoot: f.repoRoot,
      metadataProvider: () => ({ timestamp: '2026-07-19 12:00:00+00:00', agentInfraVersion: 'v0.8.6-alpha.0' })
    });
    assert.equal(result.status, 'applied');
    const content = fs.readFileSync(f.taskMd, 'utf8');
    assert.match(content, /\| RI-1 \| CD-1 \|[^\n]+\| consumed \|/);
    assert.match(content, /\| RI-2 \| CD-2 \|[^\n]+\| pending \|/);
  } finally { fs.rmSync(f.repoRoot, { recursive: true, force: true }); }
});

void test('a different ruling for an already decided row fails without writes', () => {
  const f = fixture();
  try {
    const options = {
      repoRoot: f.repoRoot,
      metadataProvider: () => ({ timestamp: '2026-07-19 12:00:00+00:00', agentInfraVersion: 'v0.8.6-alpha.0' })
    };
    assert.equal(applyHumanDecision({ taskRef: f.taskId, selector: 'CD-1', decision: 'A', needsImplementation: false }, options).status, 'applied');
    const before = fs.readFileSync(f.taskMd);
    const conflict = applyHumanDecision({ taskRef: f.taskId, selector: 'CD-1', decision: 'B', needsImplementation: false }, options);
    assert.equal(conflict.status, 'failed');
    assert.equal(conflict.error?.code, 'DECISION_CONFLICT');
    assert.deepEqual(fs.readFileSync(f.taskMd), before);
  } finally { fs.rmSync(f.repoRoot, { recursive: true, force: true }); }
});

void test('human decision leaves task bytes unchanged when the atomic rename fails', () => {
  const declaration = '| II-1 | CD-1 | review-code.md#CD-1 | code | true | | declared | |';
  const f = fixture(declaration);
  try {
    const before = fs.readFileSync(f.taskMd);
    const result = applyHumanDecision({ taskRef: f.taskId, selector: 'CD-1', decision: 'A' }, {
      repoRoot: f.repoRoot,
      metadataProvider: () => ({ timestamp: '2026-07-19 12:00:00+00:00', agentInfraVersion: 'v0.8.6-alpha.0' }),
      fileSystem: { renameSync: () => { throw new Error('rename denied'); } },
      randomSuffix: () => 'decision-failure'
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'RENAME_FAILED');
    assert.deepEqual(fs.readFileSync(f.taskMd), before);
    assert.equal(fs.existsSync(path.join(path.dirname(f.taskMd), `.task.md.${process.pid}.decision-failure.tmp`)), false);
  } finally { fs.rmSync(f.repoRoot, { recursive: true, force: true }); }
});

void test('human decision persists and reports a missing activity log', () => {
  const f = fixture();
  try {
    fs.writeFileSync(f.taskMd, fs.readFileSync(f.taskMd, 'utf8').replace(/## Activity Log[\s\S]*$/, ''));
    const result = applyHumanDecision({ taskRef: f.taskId, selector: 'CD-1', decision: 'Use A', needsImplementation: true }, { repoRoot: f.repoRoot });
    assert.equal(result.status, 'applied');
    assert.equal(result.warnings?.[0]?.code, 'ACTIVITY_LOG_UNAVAILABLE');
    assert.match(fs.readFileSync(f.taskMd, 'utf8'), /\| CD-1 \| code \| 1 \| major \| human-decided \|/);
  } finally { fs.rmSync(f.repoRoot, { recursive: true, force: true }); }
});
