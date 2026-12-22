import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { buildLifecycleFacts, canStart, recommendNext, type ExplicitTrigger, type LifecycleAction, type LifecycleFacts } from '../../../lib/task/capabilities.ts';
import { parseArtifactReceipts, sha256File, upsertArtifactReceipt, type ArtifactReceiptEvent } from '../../../lib/task/artifact-receipts.ts';
import { buildQualificationAudit, renderQualificationAudit } from '../../../lib/task/qualification-audit.ts';
import { upsertSection } from '../../../lib/task/sections.ts';
import { parseLifecyclePathDecision } from '../../../lib/task/lifecycle-path.ts';
import { canonicalSemanticDigest } from '../../../lib/task/artifact-operations.ts';
import { updateTaskFrontmatter } from '../../../lib/task/frontmatter.ts';
import { parseArtifactName } from '../../../lib/task/artifact-name.ts';
import { buildStatusModel } from '../../../lib/task/commands/status.ts';
import { createTaskWorkspaceFixture } from '../../helpers.ts';

function recordCompletedReports(taskDir: string, content: string): string {
  const receipts = parseArtifactReceipts(content).rows;
  const names = fs.readdirSync(taskDir).filter((name) => parseArtifactName(name)).sort((left, right) => {
    const a = parseArtifactName(left)!; const b = parseArtifactName(right)!;
    return a.family.localeCompare(b.family) || a.round - b.round;
  });
  const action: Record<string, string> = {
    analysis: 'Analyze Task', 'review-analysis': 'Review Analysis', plan: 'Plan Task',
    'review-plan': 'Review Plan', code: 'Code Task', 'review-code': 'Review Code'
  };
  const facts: unknown[] = [];
  const entries: string[] = [];
  let second = 0;
  for (const name of names) {
    const identity = parseArtifactName(name)!;
    const event = identity.family === 'analysis' ? 'analyze.completed' : `${identity.family}.completed`;
    const file = path.join(taskDir, name);
    const bytes = fs.readFileSync(file);
    const receiptEvent = identity.family === 'analysis' ? 'analysis.completed' : `${identity.family}.completed`;
    const lifecycleInputs = receipts.filter((receipt) => receipt.output === name && receipt.event === receiptEvent)
      .map((receipt) => ({ name: receipt.input, sha256: receipt.inputSha256 }));
    facts.push({ event, output: name, outputSha256: createHash('sha256').update(bytes).digest('hex'), semanticDigest: canonicalSemanticDigest(bytes.toString('utf8')), requestId: `request-${name}`, result: 'completed', lifecycleInputs });
    const step = `${action[identity.family]} (Round ${identity.round})`;
    const timestamp = (offset: number) => `2026-01-01 00:00:${String(offset).padStart(2, '0')}+00:00`;
    entries.push(`- ${timestamp(second++)} — **${step} [started]** by codex — started`);
    entries.push(`- ${timestamp(second++)} — **${step}** by codex — completed → ${name}`);
  }
  const end = content.indexOf('\n---', 4);
  const factLine = `completion_facts: '${JSON.stringify(facts)}'`;
  const withFacts = /^completion_facts:.*$/mu.test(content)
    ? content.replace(/^completion_facts:.*$/mu, factLine)
    : end < 0 ? content : `${content.slice(0, end)}\n${factLine}${content.slice(end)}`;
  const logHeading = /## (?:活动日志|Activity Log)\n/u;
  return logHeading.test(withFacts)
    ? withFacts.replace(/## (?:活动日志|Activity Log)\n[\s\S]*$/u, `## Activity Log\n\n${entries.join('\n')}\n`)
    : `${withFacts}\n## Activity Log\n\n${entries.join('\n')}\n`;
}

function addReceipt(taskDir: string, event: ArtifactReceiptEvent, output: string, input: string): void {
  const taskPath = path.join(taskDir, 'task.md');
  const content = fs.readFileSync(taskPath, 'utf8');
  const mutation = upsertArtifactReceipt(content, {
    event, output, input, inputSha256: sha256File(path.join(taskDir, input)), completedAt: '2026-01-01 00:00:00+00:00'
  });
  fs.writeFileSync(taskPath, upsertSection(content, mutation).content);
}

function completeReports(taskDir: string): string {
  const taskPath = path.join(taskDir, 'task.md');
  const content = recordCompletedReports(taskDir, fs.readFileSync(taskPath, 'utf8'));
  fs.writeFileSync(taskPath, content);
  return content;
}

const trigger: ExplicitTrigger = {
  initiator: 'model', requestId: 'request-1', requestedAction: 'analysis',
  reasonCode: 'upstream-fact-doubt'
};

function facts(currentStep: string): LifecycleFacts {
  return {
    taskState: 'active', currentStep, artifacts: {
      analysis: [], 'review-analysis': [], plan: [], 'review-plan': [], code: [], 'review-code': []
    }, artifactHashes: {}, reviews: {},
    reworkIntents: [],
    unresolvedLedger: { analysis: 0, plan: 0, code: 0 }, executionBusy: false
  };
}

function pathState(path: '精简路径' | '标准路径' | '完整路径') {
  return parseLifecyclePathDecision(`# Analysis\n\n## 流程裁定\n\n- **本任务路径**：${path}。\n- **判定依据**：事实充分。\n- **未满足的更高路径条件**：没有更高路径事实。\n- **升级触发条件**：出现真实外部边界。\n`);
}

void test('selected lifecycle path controls authorization without removing code review', () => {
  const streamlined = { ...facts('code'), pathState: pathState('精简路径'), artifacts: { ...facts('code').artifacts, analysis: ['analysis.md'] } };
  assert.equal(canStart('code', streamlined, { ...trigger, requestedAction: 'code' }).allowed, true);
  assert.equal(canStart('plan', streamlined, { ...trigger, requestedAction: 'plan' }).reasonCode, 'ARTIFACT_STAGE_NOT_SELECTED');
  assert.equal(recommendNext(streamlined).action, 'code');

  const standard = { ...facts('code'), pathState: pathState('标准路径'), artifacts: { ...facts('code').artifacts, analysis: ['analysis.md'], plan: ['plan.md'] } };
  assert.equal(canStart('code', standard, { ...trigger, requestedAction: 'code' }).allowed, true);
  assert.equal(canStart('review-plan', standard, { ...trigger, requestedAction: 'review-plan' }).reasonCode, 'ARTIFACT_STAGE_NOT_SELECTED');

  const invalid = { ...facts('plan'), pathState: { status: 'invalid' as const, decision: null, message: 'bad flow decision' } };
  assert.equal(canStart('analysis', invalid, trigger).allowed, true);
  assert.equal(canStart('code', invalid, { ...trigger, requestedAction: 'code' }).reasonCode, 'LIFECYCLE_PATH_INVALID');
});

void test('review-code authorization does not require a code lifecycle artifact', () => {
  const state = {
    ...facts('code-review'), pathState: pathState('标准路径'),
    artifacts: { ...facts('code-review').artifacts, analysis: ['analysis.md'], plan: ['plan.md'] }
  } satisfies LifecycleFacts;
  const result = canStart('review-code', state, { ...trigger, requestedAction: 'review-code' });
  assert.equal(result.allowed, true);
});

void test('manual review supplement requires a human-initiated review-code event', () => {
  const state = {
    ...facts('code-review'), pathState: pathState('标准路径'),
    artifacts: { ...facts('code-review').artifacts, analysis: ['analysis.md'], plan: ['plan.md'] }
  } satisfies LifecycleFacts;
  const triggerForSupplement = {
    ...trigger, requestedAction: 'review-code' as const, reasonCode: 'manual-review-supplement' as const
  };
  assert.equal(canStart('review-code', state, { ...triggerForSupplement, initiator: 'human' }).allowed, true);
  assert.equal(canStart('review-code', state, { ...triggerForSupplement, initiator: 'model' }).reasonCode,
    'MANUAL_REVIEW_SUPPLEMENT_REQUIRES_HUMAN_REVIEW_CODE');
  assert.equal(canStart('code', state, { ...triggerForSupplement, requestedAction: 'code', initiator: 'human' }).reasonCode,
    'MANUAL_REVIEW_SUPPLEMENT_REQUIRES_HUMAN_REVIEW_CODE');
});

void test('pending rework pauses authorization except for an explicit new requirement', () => {
  const paused = {
    ...facts('code'),
    reworkIntents: [{
      intentId: 'RI-1', findingId: 'CD-1', sourceArtifact: 'review-code.md', sourceSha256: 'a'.repeat(64),
      target: 'pause' as const, classification: 'insufficient-evidence' as const,
      evidenceDigest: 'b'.repeat(64), taskFactDigest: 'c'.repeat(64), status: 'pending' as const,
      declaredAt: '2026-01-01T00:00:00.000Z', consumedAt: ''
    }]
  };
  assert.equal(canStart('code', paused, { ...trigger, requestedAction: 'code' }).reasonCode, 'REWORK_PAUSED');
  assert.equal(canStart('analysis', paused, trigger).reasonCode, 'REWORK_PAUSED');
  assert.equal(canStart('analysis', paused, { ...trigger, reasonCode: 'new-requirement' }).allowed, true);
});

void test('streamlined design rework routes through analysis before plan', () => {
  const routed = {
    ...facts('code'),
    pathState: pathState('精简路径'),
    artifacts: { ...facts('code').artifacts, analysis: ['analysis.md'], code: ['code.md'], 'review-code': ['review-code.md'] },
    reworkIntents: [{
      intentId: 'RI-1', findingId: 'CD-1', sourceArtifact: 'review-code.md', sourceSha256: 'a'.repeat(64),
      target: 'plan' as const, classification: 'design' as const,
      evidenceDigest: 'b'.repeat(64), taskFactDigest: 'c'.repeat(64), status: 'pending' as const,
      declaredAt: '2026-01-01T00:00:00.000Z', consumedAt: ''
    }]
  } satisfies LifecycleFacts;

  assert.deepEqual(recommendNext(routed), {
    action: 'analysis', reasonCode: 'REWORK_INTENT_PENDING', evidence: ['RI-1', 'CD-1']
  });
  assert.equal(canStart('analysis', routed, { ...trigger, requestedAction: 'analysis', reasonCode: 'review-finding' }).allowed, true);
  assert.equal(canStart('plan', routed, { ...trigger, requestedAction: 'plan', reasonCode: 'review-finding' }).reasonCode, 'REWORK_INTENT_TARGET_MISMATCH');

  const standard = { ...routed, pathState: pathState('标准路径') } satisfies LifecycleFacts;
  assert.equal(recommendNext(standard).action, 'plan');
  assert.equal(canStart('plan', standard, { ...trigger, requestedAction: 'plan', reasonCode: 'review-finding' }).allowed, true);
});

void test('resolved human decisions route every stage back to review and code decisions honor implementation intent', () => {
  for (const stage of ['analysis', 'plan', 'code'] as const) {
    const review = `review-${stage}` as 'review-analysis' | 'review-plan' | 'review-code';
    const state = {
      ...facts(stage), pathState: pathState('完整路径'),
      artifacts: {
        analysis: ['analysis.md'], 'review-analysis': ['review-analysis.md'],
        plan: ['plan.md'], 'review-plan': ['review-plan.md'], code: ['code.md'], 'review-code': ['review-code.md']
      },
      reviewedInputs: { 'review-analysis': 'analysis.md', 'review-plan': 'plan.md', 'review-code': 'code.md' },
      reviews: {
        'review-analysis': stage === 'analysis' ? 'changes-requested' : 'approved',
        'review-plan': stage === 'plan' ? 'changes-requested' : 'approved',
        'review-code': stage === 'code' ? 'changes-requested' : 'approved'
      },
      resolvedHumanDecisions: { [stage]: 'review' as const }
    } satisfies LifecycleFacts;
    assert.equal(recommendNext(state).action, review, stage);
  }
  const implementation = {
    ...facts('code'), pathState: pathState('完整路径'),
    artifacts: {
      analysis: ['analysis.md'], 'review-analysis': ['review-analysis.md'],
      plan: ['plan.md'], 'review-plan': ['review-plan.md'], code: ['code.md'], 'review-code': ['review-code.md']
    },
    reviewedInputs: { 'review-analysis': 'analysis.md', 'review-plan': 'plan.md', 'review-code': 'code.md' },
    reviews: { 'review-analysis': 'approved', 'review-plan': 'approved', 'review-code': 'changes-requested' },
    resolvedHumanDecisions: { code: 'implementation' as const }
  } satisfies LifecycleFacts;
  assert.equal(recommendNext(implementation).action, 'code');
  assert.equal(canStart('code', implementation, {
    ...trigger, requestedAction: 'code', implementationInput: 'II-1'
  }).allowed, true);
});

void test('rework classification uses ordered completed review cycles and ignores an approved boundary', () => {
  const { repoRoot: root } = createTaskWorkspaceFixture('capability-rework-cycles-');
  try {
    const taskDir = path.join(root, 'task');
    fs.mkdirSync(taskDir, { recursive: true });
    const analysis = '# Analysis\n\n## 流程裁定\n\n- **本任务路径**：完整路径。\n- **判定依据**：需审查。\n- **未满足的更高路径条件**：无。\n- **升级触发条件**：无。\n';
    fs.writeFileSync(path.join(taskDir, 'analysis.md'), analysis);
    const rows: string[] = [];
    for (const round of [1, 2, 3]) {
      const input = round === 1 ? 'code.md' : `code-r${round}.md`;
      const output = round === 1 ? 'review-code.md' : `review-code-r${round}.md`;
      fs.writeFileSync(path.join(taskDir, input), `# Code ${round}\n`);
      fs.writeFileSync(path.join(taskDir, output), `# Review\n\n- **审查输入**：\`${input}\`\n\n## 审查摘要\n\n- **总体结论**：${round === 2 ? '通过' : '需要修改'}\n- **发现（AI 可处理）**：1 阻塞项，0 主要，0 次要 / **人工校验**：0\n`);
      const hash = createHash('sha256').update(fs.readFileSync(path.join(taskDir, input))).digest('hex');
      rows.unshift(`| review-code.completed | ${output} | ${input} | ${hash} | 2026-01-0${round} 00:00:00+00:00 |`);
    }
    let content = `---\nid: TASK-20260101-000001\nstatus: active\n---\n# Task\n\n## 产物生命周期收据\n\n| event | output | input | input_sha256 | completed_at |\n| --- | --- | --- | --- | --- |\n${rows.join('\n')}\n`;
    content = recordCompletedReports(taskDir, content);
    fs.writeFileSync(path.join(taskDir, 'task.md'), content);
    let result = buildLifecycleFacts(taskDir, content);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.facts.reworkClassificationRequired, []);

    const approved = fs.readFileSync(path.join(taskDir, 'review-code-r2.md'), 'utf8').replace('通过', '需要修改');
    fs.writeFileSync(path.join(taskDir, 'review-code-r2.md'), approved);
    content = recordCompletedReports(taskDir, content);
    fs.writeFileSync(path.join(taskDir, 'task.md'), content);
    result = buildLifecycleFacts(taskDir, content);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.facts.reworkClassificationRequired, ['code']);

    const latestHash = createHash('sha256').update(fs.readFileSync(path.join(taskDir, 'review-code-r3.md'))).digest('hex');
    content += `\n## 返工意图\n\n| intent_id | finding_id | source_artifact | source_sha256 | target | classification | evidence_digest | task_fact_digest | status | declared_at | consumed_at |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n| RI-1 | CD-1 | review-code-r3.md | ${latestHash} | code | implementation | ${'a'.repeat(64)} | ${'b'.repeat(64)} | consumed | 2026-01-03T00:00:00.000Z | 2026-01-03T01:00:00.000Z |\n`;
    fs.writeFileSync(path.join(taskDir, 'task.md'), content);
    result = buildLifecycleFacts(taskDir, content);
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.facts.reworkClassificationRequired, []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function qualificationTask() {
  return `---\nid: TASK-20260101-000001\nstatus: active\ncurrent_step: requirement-analysis\n---\n\n# Task\n\n## \u7ea6\u675f\n\n| constraint_id | statement | status | authority | source | evidence | derived_from | approval_evidence |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| C-1 | Keep recovery bounded | derived | task-input | task.md | task.md#\u7ea6\u675f |  |  |\n\n## \u5019\u9009\u4e0e\u5426\u51b3\u65b9\u6848\n\n| candidate_id | statement | status | constraint_ids | impact | evidence |\n| --- | --- | --- | --- | --- | --- |\n| A | Rebuild the earliest stale stage | qualified | C-1 | bounded recovery | task.md#\u5019\u9009\u4e0e\u5426\u51b3\u65b9\u6848 |\n`;
}

void test('explicit trigger authorization does not depend on current_step', () => {
  const first = canStart('analysis', facts('requirement-analysis'), trigger);
  const second = canStart('analysis', facts('completed'), trigger);
  assert.equal(first.allowed, true);
  assert.equal(second.allowed, true);
});

void test('recommendation facts cannot bypass a missing prerequisite', () => {
  const result = canStart('review-analysis', facts('requirement-analysis'), {
    ...trigger, requestedAction: 'review-analysis', reasonCode: 'user-request'
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reasonCode, 'ANALYSIS_ARTIFACT_REQUIRED');
});

void test('lifecycle facts derive execution busy from an open lifecycle activity', () => {
  const { repoRoot: root } = createTaskWorkspaceFixture('capability-execution-');
  try {
    const taskDir = path.join(root, 'task');
    fs.mkdirSync(taskDir, { recursive: true });
    const open = [
      '---',
      'id: TASK-20260101-000001',
      'status: active',
      'current_step: requirement-analysis-review',
      '---',
      '',
      '# Task',
      '',
      '## Activity Log',
      '',
      '- 2026-01-01 00:00:00+00:00 — **Plan Task (Round 1) [started]** by codex — started',
      ''
    ].join('\n');
    const openState = updateTaskFrontmatter(open, { lifecycle_execution: JSON.stringify({ version: 1, open: [{ family: 'plan', agent: 'codex', startedAt: '2026-01-01 00:00:00+00:00', round: 1 }] }) });
    fs.writeFileSync(path.join(taskDir, 'task.md'), openState);

    const busy = buildLifecycleFacts(taskDir, openState, 'active');
    assert.equal(busy.ok, true);
    if (!busy.ok) return;
    assert.equal(busy.facts.executionBusy, true);

    const manualOpen = updateTaskFrontmatter(openState, { lifecycle_execution: JSON.stringify({ version: 1, open: [{ family: 'manual-validation', agent: 'codex', startedAt: '2026-01-01 00:00:00+00:00', round: 1 }] }) });
    fs.writeFileSync(path.join(taskDir, 'task.md'), manualOpen);
    const manualBusy = buildLifecycleFacts(taskDir, manualOpen, 'active');
    assert.equal(manualBusy.ok, true);
    if (!manualBusy.ok) return;
    assert.equal(manualBusy.facts.executionBusy, true);

    const completed = updateTaskFrontmatter(openState, { lifecycle_execution: JSON.stringify({ version: 1, open: [] }) });
    fs.writeFileSync(path.join(taskDir, 'task.md'), completed);
    const idle = buildLifecycleFacts(taskDir, completed, 'active');
    assert.equal(idle.ok, true);
    if (!idle.ok) return;
    assert.equal(idle.facts.executionBusy, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('execution busy fact blocks capability authorization', () => {
  const result = canStart('analysis', { ...facts('code'), executionBusy: true }, trigger);
  assert.equal(result.allowed, false);
  assert.equal(result.reasonCode, 'EXECUTION_BUSY');
});

void test('recommendation is derived from lifecycle facts rather than current_step', () => {
  const first = recommendNext(facts('completed'));
  assert.equal(first.action, 'analysis');
  const withAnalysis = {
    ...facts('code-review'),
    artifacts: { ...facts('code-review').artifacts, analysis: ['analysis.md'] }
  };
  assert.equal(recommendNext(withAnalysis).action, 'review-analysis');
});

void test('upstream completion requires new direct execution and review receipts before lifecycle completion', () => {
  const state = {
    ...facts('review-code'), pathState: pathState('完整路径'),
    artifacts: {
      analysis: ['analysis.md', 'analysis-r2.md'],
      'review-analysis': ['review-analysis.md', 'review-analysis-r2.md'],
      plan: ['plan.md', 'plan-r2.md'],
      'review-plan': ['review-plan.md', 'review-plan-r2.md'],
      code: ['code.md'], 'review-code': ['review-code.md']
    },
    reviewedInputs: {
      'review-analysis': 'analysis-r2.md', 'review-plan': 'plan-r2.md', 'review-code': 'code.md'
    },
    executionInputs: {
      plan: ['analysis.md', 'review-analysis.md'],
      code: ['plan.md', 'review-plan.md']
    },
    reviews: { 'review-analysis': 'approved', 'review-plan': 'approved', 'review-code': 'approved' }
  } satisfies LifecycleFacts;

  assert.equal(recommendNext(state).action, 'plan');
  assert.equal(canStart('review-plan', state, { ...trigger, requestedAction: 'review-plan' }).reasonCode, 'PLAN_INPUT_STALE');
  const currentPlan = {
    ...state,
    executionInputs: { plan: ['analysis-r2.md', 'review-analysis-r2.md'], code: ['plan.md', 'review-plan.md'] },
    reviewedInputs: { ...state.reviewedInputs, 'review-plan': 'plan-r2.md' }
  } satisfies LifecycleFacts;
  assert.equal(recommendNext(currentPlan).action, 'code');
  assert.equal(canStart('review-code', currentPlan, { ...trigger, requestedAction: 'review-code' }).reasonCode, 'CODE_INPUT_STALE');

  const currentCode = {
    ...currentPlan,
    artifacts: { ...currentPlan.artifacts, code: ['code.md', 'code-r2.md'] },
    executionInputs: { ...currentPlan.executionInputs, code: ['plan-r2.md', 'review-plan-r2.md'] }
  } satisfies LifecycleFacts;
  assert.equal(recommendNext(currentCode).action, 'review-code');
  assert.equal(recommendNext({
    ...currentCode, reviewedInputs: { ...currentCode.reviewedInputs, 'review-code': 'code-r2.md' }
  }).reasonCode, 'LIFECYCLE_REVIEWED');
});

void test('streamlined routing compares code against analysis when plan is not selected', () => {
  const state = {
    ...facts('review-code'), pathState: pathState('精简路径'),
    artifacts: {
      analysis: ['analysis.md', 'analysis-r2.md'], 'review-analysis': ['review-analysis.md'],
      code: ['code.md'], 'review-code': ['review-code.md']
    },
    reviewedInputs: { 'review-analysis': 'analysis.md', 'review-code': 'code.md' },
    executionInputs: { code: ['analysis.md'] },
    reviews: { 'review-analysis': 'approved', 'review-code': 'approved' }
  } satisfies LifecycleFacts;
  assert.equal(recommendNext(state).action, 'code');
  const currentCode = {
    ...state,
    artifacts: { ...state.artifacts, code: ['code.md', 'code-r2.md'] },
    executionInputs: { code: ['analysis-r2.md'] }
  } satisfies LifecycleFacts;
  assert.equal(recommendNext(currentCode).action, 'review-code');
});

void test('lifecycle facts route to re-execution after newly completed upstream reports', () => {
  const { repoRoot: root } = createTaskWorkspaceFixture('capability-upstream-rework-');
  try {
    const taskDir = path.join(root, 'task');
    fs.mkdirSync(taskDir, { recursive: true });
    const analysis = '# Analysis\n\n## 流程裁定\n\n- **本任务路径**：完整路径。\n- **判定依据**：需要独立审查。\n- **未满足的更高路径条件**：已选最高路径。\n- **升级触发条件**：无。\n';
    const review = (input: string) => `# Review\n\n- **审查输入**：\`${input}\`\n\n## 审查摘要\n\n- **总体结论**：通过\n- **发现（AI 可处理）**：0 阻塞项，0 主要，0 次要 / **人工校验**：0\n`;
    const reports: Record<string, string> = {
      'analysis.md': analysis, 'review-analysis.md': review('analysis.md'),
      'plan.md': '# Plan 1\n', 'review-plan.md': review('plan.md'),
      'code.md': '# Code 1\n', 'review-code.md': review('code.md')
    };
    for (const [name, content] of Object.entries(reports)) fs.writeFileSync(path.join(taskDir, name), content);
    fs.writeFileSync(path.join(taskDir, 'task.md'), '---\nid: TASK-20260101-000001\nstatus: active\ncurrent_step: code-review\n---\n\n# Task\n');
    addReceipt(taskDir, 'review-analysis.completed', 'review-analysis.md', 'analysis.md');
    addReceipt(taskDir, 'plan.completed', 'plan.md', 'analysis.md');
    addReceipt(taskDir, 'plan.completed', 'plan.md', 'review-analysis.md');
    addReceipt(taskDir, 'review-plan.completed', 'review-plan.md', 'plan.md');
    addReceipt(taskDir, 'code.completed', 'code.md', 'plan.md');
    addReceipt(taskDir, 'code.completed', 'code.md', 'review-plan.md');
    addReceipt(taskDir, 'review-code.completed', 'review-code.md', 'code.md');
    let content = completeReports(taskDir);
    let result = buildLifecycleFacts(taskDir, content);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(recommendNext(result.facts).reasonCode, 'LIFECYCLE_REVIEWED');

    fs.writeFileSync(path.join(taskDir, 'analysis-r2.md'), analysis);
    fs.writeFileSync(path.join(taskDir, 'review-analysis-r2.md'), review('analysis-r2.md'));
    addReceipt(taskDir, 'review-analysis.completed', 'review-analysis-r2.md', 'analysis-r2.md');
    content = completeReports(taskDir);
    result = buildLifecycleFacts(taskDir, content);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(recommendNext(result.facts).action, 'plan');
    assert.equal(buildStatusModel({
      taskId: 'TASK-20260101-000001', taskDir, taskMdPath: path.join(taskDir, 'task.md'), repoRoot: root,
      run: () => { throw new Error('git unavailable in fixture'); }
    }).recommendation, 'plan');

    fs.writeFileSync(path.join(taskDir, 'plan-r2.md'), '# Plan 2\n');
    fs.writeFileSync(path.join(taskDir, 'review-plan-r2.md'), review('plan-r2.md'));
    addReceipt(taskDir, 'plan.completed', 'plan-r2.md', 'analysis-r2.md');
    addReceipt(taskDir, 'plan.completed', 'plan-r2.md', 'review-analysis-r2.md');
    addReceipt(taskDir, 'review-plan.completed', 'review-plan-r2.md', 'plan-r2.md');
    content = completeReports(taskDir);
    result = buildLifecycleFacts(taskDir, content);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(recommendNext(result.facts).action, 'code');
    assert.equal(canStart('code', result.facts, { ...trigger, requestedAction: 'code' }).allowed, true);

    fs.writeFileSync(path.join(taskDir, 'code-r2.md'), '# Code 2\n');
    fs.writeFileSync(path.join(taskDir, 'review-code-r2.md'), review('code-r2.md'));
    addReceipt(taskDir, 'code.completed', 'code-r2.md', 'plan-r2.md');
    addReceipt(taskDir, 'code.completed', 'code-r2.md', 'review-plan-r2.md');
    addReceipt(taskDir, 'review-code.completed', 'review-code-r2.md', 'code-r2.md');
    content = completeReports(taskDir);
    result = buildLifecycleFacts(taskDir, content);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(recommendNext(result.facts).reasonCode, 'LIFECYCLE_REVIEWED');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('qualification diagnostics do not change lifecycle routing', () => {
  const stale = {
    ...facts('code'),
    artifacts: {
      analysis: ['analysis.md'], 'review-analysis': ['review-analysis.md'],
      plan: ['plan.md'], 'review-plan': ['review-plan.md'],
      code: ['code.md'], 'review-code': []
    },
    qualificationStale: true,
    qualificationStaleArtifacts: ['review-plan.md', 'analysis.md']
  } satisfies LifecycleFacts;

  const recommendation = recommendNext(stale);
  assert.deepEqual(recommendation, recommendNext({
    ...stale, qualificationStale: false, qualificationStaleArtifacts: []
  }));

  const recoveryFacts = { ...stale, recommendedAction: recommendation.action };
  const action = recommendation.action!;
  assert.equal(canStart(action, recoveryFacts, { ...trigger, requestedAction: action }).allowed, true);
  const busy = canStart(action, { ...recoveryFacts, executionBusy: true }, { ...trigger, requestedAction: action });
  assert.equal(busy.allowed, false);
  assert.equal(busy.reasonCode, 'EXECUTION_BUSY');
});

void test('qualification recovery only evaluates the latest active artifact in each family', () => {
  const { repoRoot: root } = createTaskWorkspaceFixture('capability-qualification-latest-');
  try {
    const taskDir = path.join(root, 'task');
    fs.mkdirSync(taskDir, { recursive: true });
    const content = qualificationTask();
    fs.writeFileSync(path.join(taskDir, 'task.md'), content);
    fs.writeFileSync(path.join(taskDir, 'analysis.md'), '# legacy analysis\n');
    const built = buildQualificationAudit(content);
    assert.equal(built.ok, true);
    if (!built.ok) return;
    fs.writeFileSync(path.join(taskDir, 'analysis-r2.md'), `# Current analysis\n\n## 流程裁定\n\n- **本任务路径**：完整路径。\n- **判定依据**：需要独立审查。\n- **未满足的更高路径条件**：已选最高路径。\n- **升级触发条件**：无。\n\n## \u8d44\u683c\u5ba1\u8ba1\n\n${renderQualificationAudit(built.audit)}\n`);

    const completedContent = recordCompletedReports(taskDir, content);
    fs.writeFileSync(path.join(taskDir, 'task.md'), completedContent);
    const result = buildLifecycleFacts(taskDir, completedContent, 'active');
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.facts.qualificationStale, false);
    assert.deepEqual(result.facts.qualificationStaleArtifacts, []);
    assert.equal(recommendNext(result.facts).action, 'review-analysis');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('an absent qualification audit does not mark the latest artifact stale', () => {
  const { repoRoot: root } = createTaskWorkspaceFixture('capability-qualification-optional-');
  try {
    const taskDir = path.join(root, 'task');
    fs.mkdirSync(taskDir, { recursive: true });
    const content = qualificationTask();
    fs.writeFileSync(path.join(taskDir, 'task.md'), content);
    fs.writeFileSync(path.join(taskDir, 'analysis.md'), '# Analysis without qualification audit\n');
    const completedContent = recordCompletedReports(taskDir, content);
    fs.writeFileSync(path.join(taskDir, 'task.md'), completedContent);
    const result = buildLifecycleFacts(taskDir, completedContent, 'active');
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.facts.qualificationStale, false);
    assert.deepEqual(result.facts.qualificationStaleArtifacts, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('explicit source provenance requires a matching artifact hash', () => {
  const result = canStart('analysis', {
    ...facts('completed'), artifactHashes: { 'review-code.md': 'a'.repeat(64) }
  }, {
    ...trigger, sourceArtifact: 'review-code.md', sourceSha256: 'b'.repeat(64)
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reasonCode, 'SOURCE_ARTIFACT_HASH_MISMATCH');
});

void test('approved reviews without latest input bindings cannot authorize downstream actions', () => {
  const stale = {
    ...facts('code-review'),
    artifacts: {
      analysis: ['analysis.md'], 'review-analysis': ['review-analysis.md'],
      plan: ['plan.md'], 'review-plan': ['review-plan.md'],
      code: ['code.md'], 'review-code': ['review-code.md']
    },
    reviews: {
      'review-analysis': 'approved', 'review-plan': 'approved', 'review-code': 'approved'
    } as LifecycleFacts['reviews'],
    reviewedInputs: {}
  } satisfies LifecycleFacts;

  const cases: Array<{ action: LifecycleAction; trigger: ExplicitTrigger; reasonCode: string }> = [
    {
      action: 'plan',
      trigger: { ...trigger, requestedAction: 'plan' },
      reasonCode: 'ANALYSIS_REVIEW_NOT_LATEST'
    },
    {
      action: 'code',
      trigger: { ...trigger, requestedAction: 'code' },
      reasonCode: 'PLAN_REVIEW_NOT_LATEST'
    },
    {
      action: 'code',
      trigger: { ...trigger, requestedAction: 'code', implementationInput: 'II-1' },
      reasonCode: 'CODE_REVIEW_NOT_LATEST'
    },
    {
      action: 'manual-validation',
      trigger: { ...trigger, requestedAction: 'manual-validation' },
      reasonCode: 'CODE_REVIEW_NOT_LATEST'
    },
    {
      action: 'validation-run',
      trigger: { ...trigger, requestedAction: 'validation-run' },
      reasonCode: 'CODE_REVIEW_NOT_LATEST'
    }
  ];

  for (const { action, trigger: actionTrigger, reasonCode } of cases) {
    const result = canStart(action, stale, actionTrigger);
    assert.equal(result.allowed, false, `${action} should reject a stale approval`);
    assert.equal(result.reasonCode, reasonCode);
  }
});

void test('lifecycle facts use completed review receipts rather than review body formatting', () => {
  const { repoRoot: root } = createTaskWorkspaceFixture('capability-review-receipt-');
  try {
    const taskDir = path.join(root, 'task');
    fs.mkdirSync(taskDir, { recursive: true });
    const artifacts = {
      'analysis.md': '# Analysis\n\n## 流程裁定\n\n- **本任务路径**：完整路径。\n- **判定依据**：需要独立审查。\n- **未满足的更高路径条件**：已选最高路径。\n- **升级触发条件**：无。\n',
      'review-analysis.md': '# Review\n\n- **审查输入**：analysis.md\n\n## 审查摘要\n\n- **总体结论**：通过\n- **发现（AI 可处理）**：0 阻塞项，0 主要，0 次要 / **人工校验**：0\n',
      'plan.md': '# Plan\n',
      'review-plan.md': '# Review\n\n- **审查输入**：plan.md\n\n## 审查摘要\n\n- **总体结论**：通过\n- **发现（AI 可处理）**：0 阻塞项，0 主要，0 次要 / **人工校验**：0\n',
      'code.md': '# Code\n',
      'review-code.md': '# Review\n\n- **审查输入**：code.md\n\n## 审查摘要\n\n- **总体结论**：通过\n- **发现（AI 可处理）**：0 阻塞项，0 主要，0 次要 / **人工校验**：0\n'
    };
    for (const [name, value] of Object.entries(artifacts)) fs.writeFileSync(path.join(taskDir, name), value);
    const receipt = (event: string, output: string, input: string) =>
      `| ${event} | ${output} | ${input} | ${sha256File(path.join(taskDir, input))} | 2026-01-01 00:00:00+00:00 |`;
    const content = recordCompletedReports(taskDir, [
      '---', 'id: TASK-20260101-000001', 'status: active', 'current_step: code-review', '---', '', '# Task', '',
      '## 产物生命周期收据', '',
      '| event | output | input | input_sha256 | completed_at |',
      '| --- | --- | --- | --- | --- |',
      receipt('review-analysis.completed', 'review-analysis.md', 'analysis.md'),
      receipt('plan.completed', 'plan.md', 'analysis.md'),
      receipt('plan.completed', 'plan.md', 'review-analysis.md'),
      receipt('review-plan.completed', 'review-plan.md', 'plan.md'),
      receipt('code.completed', 'code.md', 'plan.md'),
      receipt('code.completed', 'code.md', 'review-plan.md'),
      receipt('review-code.completed', 'review-code.md', 'code.md'),
      '', '## Activity Log', ''
    ].join('\n'));
    fs.writeFileSync(path.join(taskDir, 'task.md'), content);

    const result = buildLifecycleFacts(taskDir, content, 'active');
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.facts.reviewedInputs, {
      'review-analysis': 'analysis.md', 'review-plan': 'plan.md', 'review-code': 'code.md'
    });
    const withoutLog = content.replace(/\n## Activity Log\n[\s\S]*$/u, '');
    fs.writeFileSync(path.join(taskDir, 'task.md'), withoutLog);
    const withoutLogFacts = buildLifecycleFacts(taskDir, withoutLog, 'active');
    assert.equal(withoutLogFacts.ok, true);
    if (!withoutLogFacts.ok) return;
    assert.deepEqual(withoutLogFacts.facts.reviewedInputs, result.facts.reviewedInputs);
    assert.equal(canStart('plan', result.facts, { ...trigger, requestedAction: 'plan' }).allowed, true);
    assert.equal(canStart('code', result.facts, { ...trigger, requestedAction: 'code' }).allowed, true);
    const manualValidation = canStart('manual-validation', result.facts, { ...trigger, requestedAction: 'manual-validation' });
    assert.equal(manualValidation.allowed, false);
    assert.equal(manualValidation.reasonCode, 'CODE_REVIEW_IDENTITY_INVALID');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
