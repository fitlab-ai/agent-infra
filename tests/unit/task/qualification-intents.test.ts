import { taskWorkspaceRoot } from '../../helpers.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { applyQualificationProposal } from '../../../lib/task/qualification-intents.ts';
import { applyQualificationConfirmation } from '../../../lib/task/qualification-confirmation.ts';
import {
  buildQualificationAudit,
  parseQualificationConfirmations,
  parseTaskQualification,
  renderQualificationAudit,
  validateQualificationAudit
} from '../../../lib/task/qualification-audit.ts';
import { createTaskWorkspaceFixture } from '../../helpers.ts';

const TASK_ID = 'TASK-20260101-000001';
const VERSION = 'v0.9.13-alpha.0';

function taskContent(): string {
  return `---
id: ${TASK_ID}
branch: agent-infra-feature-qualification
status: active
updated_at: 2026-01-01 00:00:00+00:00
agent_infra_version: ${VERSION}
---

# 任务：资格审计

## 任务输入

### 约束

| constraint_id | statement | status | authority | source | evidence | derived_from | approval_evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| C-1 | Keep the public writer | derived | plan | plan.md | plan.md#scope |  |  |

### 候选与否决方案

| candidate_id | statement | status | constraint_ids | impact | evidence |
| --- | --- | --- | --- | --- | --- |
| A | Use the existing writer | pending | C-1 | Small | task.md#input |

## 审查分歧账本

| id | stage | round | severity | status | evidence |
|----|-------|-------|----------|--------|----------|

## 人工裁决

## 实现输入

| id | ledger_id | decision_evidence | stage | needs_implementation | decided_at | status | consumed_by |
|----|-----------|-------------------|-------|----------------------|------------|--------|-------------|

## 活动日志

- 2026-01-01 00:00:00+00:00 — **Create Task** by codex — created
`;
}

function fixture(): { repoRoot: string; taskMd: string } {
  const { repoRoot } = createTaskWorkspaceFixture('qualification-intents-');
  const taskDir = path.join(taskWorkspaceRoot(repoRoot),  'active', TASK_ID);
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'task.md'), taskContent());
  return { repoRoot, taskMd: path.join(taskDir, 'task.md') };
}

function metadata() {
  return { timestamp: '2026-01-01 01:00:00+00:00', agentInfraVersion: VERSION };
}

void test('proposal writes only pending qualification data and is idempotent', () => {
  const { repoRoot, taskMd } = fixture();
  try {
    const before = fs.readFileSync(taskMd, 'utf8');
    const parsed = parseTaskQualification(before);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    const request = {
      taskRef: TASK_ID,
      expectedTaskInputDigest: parsed.qualification.taskInputDigest,
      constraints: [{
        constraintId: 'C-2', statement: 'Use atomic writes', status: 'assumption' as const,
        authority: 'model', source: 'analysis.md', evidence: 'analysis.md#risk', derivedFrom: [], approvalEvidence: ''
      }],
      candidates: [{
        candidateId: 'B', statement: 'Add a second writer', status: 'pending' as const,
        constraintIds: ['C-1'], impact: 'Larger change', evidence: 'analysis.md#options'
      }]
    };
    const applied = applyQualificationProposal(request, { repoRoot, metadataProvider: metadata });
    assert.equal(applied.status, 'applied');
    const after = fs.readFileSync(taskMd, 'utf8');
    const updated = parseTaskQualification(after);
    assert.equal(updated.ok, true);
    if (!updated.ok) return;
    assert.equal(updated.qualification.constraints.some((row) => row.constraintId === 'C-2'), true);
    assert.equal(updated.qualification.candidates.some((row) => row.candidateId === 'B'), true);

    const repeated = applyQualificationProposal(request, { repoRoot, metadataProvider: metadata });
    assert.equal(repeated.status, 'no-op');
    assert.equal(repeated.changed, false);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

void test('proposal rejects confirmation authority and stale digest without changing task.md', () => {
  const { repoRoot, taskMd } = fixture();
  try {
    const before = fs.readFileSync(taskMd, 'utf8');
    const rejected = applyQualificationProposal({
      taskRef: TASK_ID,
      expectedTaskInputDigest: 'a'.repeat(64),
      constraints: [{
        constraintId: 'C-2', statement: 'No', status: 'confirmed' as never,
        authority: 'human-declared', source: 'user', evidence: 'user', derivedFrom: [], approvalEvidence: 'QCR-1'
      }]
    }, { repoRoot, metadataProvider: metadata });
    assert.equal(rejected.status, 'failed');
    assert.equal(rejected.error?.code, 'QUALIFICATION_PROPOSAL_INVALID');

    const stale = applyQualificationProposal({
      taskRef: TASK_ID,
      expectedTaskInputDigest: 'b'.repeat(64),
      constraints: [{
        constraintId: 'C-2', statement: 'No', status: 'assumption' as const,
        authority: 'model', source: 'user', evidence: 'user', derivedFrom: [], approvalEvidence: ''
      }]
    }, { repoRoot, metadataProvider: metadata });
    assert.equal(stale.status, 'failed');
    assert.equal(stale.error?.code, 'QUALIFICATION_DIGEST_CONFLICT');
    assert.equal(fs.readFileSync(taskMd, 'utf8'), before);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

void test('proposal cannot overwrite a confirmed constraint', () => {
  const { repoRoot, taskMd } = fixture();
  try {
    const initial = parseTaskQualification(fs.readFileSync(taskMd, 'utf8'));
    assert.equal(initial.ok, true);
    if (!initial.ok) return;
    assert.equal(applyQualificationConfirmation({
      taskRef: TASK_ID, constraintId: 'C-1', expectedDigest: initial.qualification.constraintDigest,
      rationale: 'Confirm before proposing an update.'
    }, { repoRoot, metadataProvider: metadata }).status, 'applied');

    const beforeProposal = fs.readFileSync(taskMd, 'utf8');
    const current = parseTaskQualification(beforeProposal);
    assert.equal(current.ok, true);
    if (!current.ok) return;
    const result = applyQualificationProposal({
      taskRef: TASK_ID,
      expectedTaskInputDigest: current.qualification.taskInputDigest,
      constraints: [{
        constraintId: 'C-1', statement: 'Change the confirmed constraint', status: 'assumption',
        authority: 'model', source: 'plan.md', evidence: 'plan.md#constraints', derivedFrom: [], approvalEvidence: ''
      }]
    }, { repoRoot, metadataProvider: metadata });

    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'QUALIFICATION_CONFIRMATION_REQUIRED');
    assert.equal(fs.readFileSync(taskMd, 'utf8'), beforeProposal);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

void test('internal qualification confirms the current digest and creates a core-owned QCR', () => {
  const { repoRoot, taskMd } = fixture();
  try {
    const initial = parseTaskQualification(fs.readFileSync(taskMd, 'utf8'));
    assert.equal(initial.ok, true);
    if (!initial.ok) return;
    const result = applyQualificationConfirmation({
      taskRef: TASK_ID, constraintId: 'C-1', expectedDigest: initial.qualification.constraintDigest,
      rationale: '人工确认该约束来源和语义。'
    }, { repoRoot, metadataProvider: metadata });
    assert.equal(result.status, 'applied');
    assert.equal(result.qcrId, 'QCR-1');
    const content = fs.readFileSync(taskMd, 'utf8');
    assert.match(content, /\| C-1 \| Keep the public writer \| confirmed \| human-declared \| plan\.md \| plan\.md#scope \|  \| QCR-1 \|/);
    const confirmations = parseQualificationConfirmations(content);
    assert.equal(confirmations.ok, true);
    if (confirmations.ok) {
      assert.equal(confirmations.confirmations[0]?.actor, 'human-declared');
      assert.equal(confirmations.confirmations[0]?.entrypoint, 'task-qualification');
      const current = parseTaskQualification(content);
      assert.equal(current.ok, true);
      if (!current.ok) return;
      assert.equal(confirmations.confirmations[0]?.approvedDigest, current.qualification.constraints[0]?.digest);
      const audit = buildQualificationAudit(content);
      assert.equal(audit.ok, true);
      if (!audit.ok) return;
      assert.equal(validateQualificationAudit(content, `## Qualification Audit\n\n${renderQualificationAudit(audit.audit)}`, { require: true }).ok, true);

      const changed = content.replace('Keep the public writer', 'Keep the public writer exactly');
      const changedAudit = buildQualificationAudit(changed);
      assert.equal(changedAudit.ok, true);
      if (!changedAudit.ok) return;
      const stale = validateQualificationAudit(changed, `## Qualification Audit\n\n${renderQualificationAudit(changedAudit.audit)}`, { require: true });
      assert.equal(stale.ok, false);
      if (!stale.ok) assert.equal(stale.code, 'QUALIFICATION_CONFIRMATION_DIGEST_MISMATCH');
    }
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

void test('confirmation rejects stale digests and conflicting repeat evidence without writing', () => {
  const { repoRoot, taskMd } = fixture();
  try {
    const initial = parseTaskQualification(fs.readFileSync(taskMd, 'utf8'));
    assert.equal(initial.ok, true);
    if (!initial.ok) return;
    const staleDigest = `${initial.qualification.constraintDigest[0] === '0' ? '1' : '0'}${initial.qualification.constraintDigest.slice(1)}`;
    const beforeStaleRequest = fs.readFileSync(taskMd, 'utf8');
    const stale = applyQualificationConfirmation({
      taskRef: TASK_ID, constraintId: 'C-1', expectedDigest: staleDigest, rationale: 'Confirm with a stale digest.'
    }, { repoRoot, metadataProvider: metadata });
    assert.equal(stale.status, 'failed');
    assert.equal(stale.error?.code, 'QUALIFICATION_DIGEST_CONFLICT');
    assert.equal(fs.readFileSync(taskMd, 'utf8'), beforeStaleRequest);

    assert.equal(applyQualificationConfirmation({
      taskRef: TASK_ID, constraintId: 'C-1', expectedDigest: initial.qualification.constraintDigest,
      rationale: 'Confirm once.'
    }, { repoRoot, metadataProvider: metadata }).status, 'applied');
    const confirmedContent = fs.readFileSync(taskMd, 'utf8');
    const confirmed = parseTaskQualification(confirmedContent);
    assert.equal(confirmed.ok, true);
    if (!confirmed.ok) return;
    const conflict = applyQualificationConfirmation({
      taskRef: TASK_ID, constraintId: 'C-1', expectedDigest: confirmed.qualification.constraintDigest,
      rationale: 'Confirm with different evidence.'
    }, { repoRoot, metadataProvider: metadata });
    assert.equal(conflict.status, 'failed');
    assert.equal(conflict.error?.code, 'QUALIFICATION_CONFIRMATION_CONFLICT');
    assert.equal(fs.readFileSync(taskMd, 'utf8'), confirmedContent);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

void test('qualification confirmation parser preserves row validation and duplicate QCR rejection', () => {
  const columns = '| qcr_id | constraint_id | actor | entrypoint | request_id | approved_digest | confirmed_at | rationale |';
  const separator = '| --- | --- | --- | --- | --- | --- | --- | --- |';
  const row = (overrides: Partial<Record<string, string>> = {}) => {
    const values = {
      qcr_id: 'QCR-1', constraint_id: 'C-1', actor: 'human-declared', entrypoint: 'task-qualification',
      request_id: 'request-1', approved_digest: 'a'.repeat(64), confirmed_at: '2026-01-01T00:00:00Z', rationale: 'Confirmed by user',
      ...overrides
    };
    return `| ${Object.values(values).join(' | ')} |`;
  };
  const parse = (...rows: string[]) => parseQualificationConfirmations(`## Qualification Confirmations\n\n${columns}\n${separator}\n${rows.join('\n')}\n`);

  const valid = parse(row());
  assert.equal(valid.ok, true);
  if (valid.ok) assert.equal(valid.confirmations[0]?.qcrId, 'QCR-1');

  for (const invalidRow of [row({ actor: 'agent' }), row({ approved_digest: 'A'.repeat(64) }), row({ confirmed_at: 'not-a-date' })]) {
    const invalid = parse(invalidRow);
    assert.equal(invalid.ok, false);
    if (!invalid.ok) assert.equal(invalid.code, 'QUALIFICATION_CONFIRMATION_INVALID');
  }

  const duplicate = parse(row(), row({ request_id: 'request-2' }));
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.equal(duplicate.code, 'QUALIFICATION_CONFIRMATION_INVALID');
});

void test('internal qualification supersedes and revokes confirmed constraints', () => {
  for (const operation of ['supersede', 'revoke'] as const) {
    const { repoRoot, taskMd } = fixture();
    try {
      const initial = parseTaskQualification(fs.readFileSync(taskMd, 'utf8'));
      assert.equal(initial.ok, true);
      if (!initial.ok) continue;
      assert.equal(applyQualificationConfirmation({
        taskRef: TASK_ID, constraintId: 'C-1', expectedDigest: initial.qualification.constraintDigest,
        rationale: 'Confirm before transition.'
      }, { repoRoot, metadataProvider: metadata }).status, 'applied');
      const confirmed = parseTaskQualification(fs.readFileSync(taskMd, 'utf8'));
      assert.equal(confirmed.ok, true);
      if (!confirmed.ok) continue;
      const request = {
        taskRef: TASK_ID, constraintId: 'C-1', expectedDigest: confirmed.qualification.constraintDigest,
        rationale: `${operation} obsolete confirmation.`, operation
      };
      assert.equal(applyQualificationConfirmation(request, { repoRoot, metadataProvider: metadata }).status, 'applied');
      const changed = parseTaskQualification(fs.readFileSync(taskMd, 'utf8'));
      assert.equal(changed.ok, true);
      if (!changed.ok) continue;
      assert.equal(changed.qualification.constraints[0]?.status, operation === 'supersede' ? 'superseded' : 'open');
      assert.equal(changed.qualification.constraints[0]?.approvalEvidence, '');
      assert.equal(applyQualificationConfirmation(request, { repoRoot, metadataProvider: metadata }).status, 'no-op');
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  }
});

void test('qualification confirmation persists with ambiguous activity log and returns a warning', () => {
  const { repoRoot, taskMd } = fixture();
  try {
    fs.appendFileSync(taskMd, '\n## Activity Log\n');
    const parsed = parseTaskQualification(fs.readFileSync(taskMd, 'utf8'));
    assert.ok(parsed.ok);
    const result = applyQualificationConfirmation({ taskRef: TASK_ID, constraintId: 'C-1', expectedDigest: parsed.qualification.constraintDigest, rationale: 'Confirmed' }, { repoRoot, metadataProvider: metadata });
    assert.equal(result.status, 'applied');
    assert.equal(result.warnings?.[0]?.code, 'ACTIVITY_LOG_UNAVAILABLE');
    assert.match(fs.readFileSync(taskMd, 'utf8'), /\| C-1 \| Keep the public writer \| confirmed \|/);
  } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
});
