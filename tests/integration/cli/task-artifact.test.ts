import { taskWorkspaceRoot } from '../../helpers.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { createTempDir, INTERNAL_CLI_PATH, sandboxControlSafeEnv } from '../../helpers.ts';
import { getArtifactSchema, renderArtifactSkeleton } from '../../../lib/task/artifact-schema.ts';
import { canonicalSemanticDigest } from '../../../lib/task/artifact-operations.ts';
import { sha256File } from '../../../lib/task/artifact-receipts.ts';
import type { ArtifactContextResult } from '../../../lib/task/artifact-lifecycle.ts';
import type { ArtifactFileResult } from '../../../lib/task/artifact-operations.ts';
import type { LocalArtifactFinalizationResult } from '../../../lib/task/local-artifact-finalization.ts';
import type { CompletionFact } from '../../../lib/task/completion-facts.ts';

const STANDARD_ANALYSIS = '# Analysis\n\n## 流程裁定\n\n- **本任务路径**：标准路径。\n- **判定依据**：夹具需要技术方案。\n- **未满足的更高路径条件**：不涉及高风险边界。\n- **升级触发条件**：发现高风险边界。\n';
const ANALYSIS_DECISION = '- **本任务路径**：标准路径。\n- **判定依据**：夹具需要技术方案。\n- **未满足的更高路径条件**：不涉及高风险边界。\n- **升级触发条件**：发现高风险边界。';

function fixture() {
  const root = createTempDir('task-artifact-cli-');
  spawnSync('git', ['init', '-q'], { cwd: root });
  const id = 'TASK-20260101-000001';
  const dir = path.join(taskWorkspaceRoot(root),  'active', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'task.md'), `---\nid: ${id}\ncurrent_step: requirement-analysis-review\n---\n\n# Task\n\n## Activity Log\n\n- 2026-01-01 00:00:00+00:00 — **Plan Task (Round 1) [started]** by codex — started\n`);
  fs.writeFileSync(path.join(dir, 'analysis.md'), STANDARD_ANALYSIS);
  const analysisPath = path.join(dir, 'analysis.md');
  const facts = [{
    event: 'analyze.completed', output: 'analysis.md', outputSha256: sha256File(analysisPath),
    semanticDigest: canonicalSemanticDigest(STANDARD_ANALYSIS), requestId: 'fixture-analysis', result: 'completed', lifecycleInputs: []
  }];
  fs.writeFileSync(path.join(dir, 'task.md'), fs.readFileSync(path.join(dir, 'task.md'), 'utf8')
    .replace('current_step: requirement-analysis-review', `current_step: requirement-analysis-review\ncompletion_facts: '${JSON.stringify(facts)}'`)
    .replace('## Activity Log\n\n- 2026-01-01 00:00:00+00:00 — **Plan Task (Round 1) [started]** by codex — started\n',
      '## Activity Log\n\n- 2026-01-01 00:00:00+00:00 — **Analyze Task (Round 1) [started]** by codex — started\n- 2026-01-01 00:00:01+00:00 — **Analyze Task (Round 1)** by codex — completed → analysis.md\n'));
  return { root, id, dir };
}

function run(root: string, args: string[]) {
  return spawnSync('node', [INTERNAL_CLI_PATH, 'task-artifact', ...args], { cwd: root, encoding: 'utf8', env: sandboxControlSafeEnv() });
}

function localArtifact(family: 'analysis' | 'plan' | 'code', suffix = ''): string {
  let content = renderArtifactSkeleton({ taskId: 'TASK-20260101-000001', family, artifact: `${family}.md` })
    .replaceAll('<!-- artifact-slot:empty -->', '内容');
  content = content.replace(`## 状态核对\n<!-- artifact-section:${family}:state-check -->\n内容`, `## 状态核对\n<!-- artifact-section:${family}:state-check -->\n\`\`\`text\nagent-infra-internal task-snapshot TASK-20260101-000001 --format text\n\`\`\``);
  if (family === 'analysis') content = content.replace('## 流程裁定\n<!-- artifact-section:analysis:flow-decision -->\n内容', `## 流程裁定\n<!-- artifact-section:analysis:flow-decision -->\n${ANALYSIS_DECISION}`);
  if (family === 'code') content = content.replace('## 证据原文\n<!-- artifact-section:code:evidence -->\n内容', '## 证据原文\n<!-- artifact-section:code:evidence -->\n验证输出');
  return `${content}${suffix}`;
}

void test('task-artifact inspect returns one read-only JSON context', () => {
  const f = fixture();
  const before = fs.readdirSync(f.dir).sort();
  const out = run(f.root, [f.id, 'inspect', '--family', 'plan']);
  assert.equal(out.status, 0, `${out.stderr}\n${out.stdout}`);
  const result = JSON.parse(out.stdout) as ArtifactContextResult;
  assert.equal(result.status, 'ready');
  assert.equal(result.changed, false);
  assert.deepEqual(result.next, { round: 1, name: 'plan.md' });
  assert.equal(result.inputs[0]!.name, 'analysis.md');
  assert.deepEqual(fs.readdirSync(f.dir).sort(), before);
});

void test('task-artifact init creates a non-semantic skeleton and is idempotent', () => {
  const f = fixture();
  const first = run(f.root, [f.id, 'init', '--family', 'plan', '--artifact', 'plan.md']);
  assert.equal(first.status, 0, `${first.stderr}\n${first.stdout}`);
  const created = JSON.parse(first.stdout) as Pick<ArtifactFileResult, 'status'>;
  assert.equal(created.status, 'applied');
  const content = fs.readFileSync(path.join(f.dir, 'plan.md'), 'utf8');
  assert.match(content, /artifact-context:TASK-20260101-000001:plan:1/);
  for (const section of getArtifactSchema('plan')!.sections) {
    const marker = `artifact-section:plan:${section.id}`;
    assert.equal(content.split(marker).length - 1, 1);
  }

  const before = fs.readFileSync(path.join(f.dir, 'plan.md'));
  const second = run(f.root, [f.id, 'init', '--family', 'plan', '--artifact', 'plan.md']);
  assert.equal(second.status, 0, `${second.stderr}\n${second.stdout}`);
  assert.equal((JSON.parse(second.stdout) as Pick<ArtifactFileResult, 'status'>).status, 'no-op');
  assert.deepEqual(fs.readFileSync(path.join(f.dir, 'plan.md')), before);
});

void test('task-artifact init rejects an existing historical artifact before no-op', () => {
  const f = fixture();
  const artifact = path.join(f.dir, 'plan.md');
  fs.writeFileSync(artifact, 'historical plan artifact\n');
  fs.writeFileSync(path.join(f.dir, 'task.md'), fs.readFileSync(path.join(f.dir, 'task.md'), 'utf8')
    .replace('Plan Task (Round 1) [started]', 'Plan Task (Round 1)')
    .replace('— started\n', '— completed\n')
    .replace('## Activity Log\n', '## Activity Log\n\n- 2026-01-01 00:01:00+00:00 — **Plan Task (Round 2) [started]** by codex — started\n'));
  const before = fs.readFileSync(artifact);

  const stale = run(f.root, [f.id, 'init', '--family', 'plan', '--artifact', 'plan.md']);

  assert.equal(stale.status, 1, `${stale.stderr}\n${stale.stdout}`);
  assert.equal((JSON.parse(stale.stdout) as { error: { code: string } }).error.code, 'ARTIFACT_INIT_CONTEXT_INVALID');
  assert.deepEqual(fs.readFileSync(artifact), before);
});

void test('task-artifact revalidates a directly repaired formal artifact', () => {
  const f = fixture();
  const artifact = path.join(f.dir, 'plan.md');
  let content = renderArtifactSkeleton({ taskId: f.id, family: 'plan', artifact: path.basename(artifact) }).replaceAll('<!-- artifact-slot:empty -->', 'content');
  content = content.replace('## 状态核对\n<!-- artifact-section:plan:state-check -->\ncontent', '## 状态核对\n<!-- artifact-section:plan:state-check -->\n```text\nagent-infra-internal task-snapshot TASK-20260101-000001 --format text\n```');
  fs.writeFileSync(artifact, content.replace('## 问题理解\n', '## 问题理解：\n'));
  const finalizer = run(f.root, [f.id, 'finalize-local', '--family', 'plan', '--artifact', 'plan.md']);
  assert.equal(finalizer.status, 1, finalizer.stdout);
  fs.writeFileSync(artifact, content);
  const repaired = run(f.root, [f.id, 'finalize-local', '--family', 'plan', '--artifact', 'plan.md']);
  assert.equal(repaired.status, 0, `${repaired.stderr}\n${repaired.stdout}`);
  const result = JSON.parse(repaired.stdout) as LocalArtifactFinalizationResult;
  assert.equal(result.status, 'passed');
  assert.match(fs.readFileSync(artifact, 'utf8'), /^## 问题理解$/m);
});

void test('task-artifact reports usage and domain failures with nonzero exit codes', () => {
  const f = fixture();
  const usage = run(f.root, [f.id, 'inspect', '--family']);
  assert.equal(usage.status, 2);
  assert.equal((JSON.parse(usage.stdout) as { error: { code: string } }).error.code, 'ARTIFACT_PAYLOAD_INVALID');
  const unknown = run(f.root, [f.id, 'inspect', '--family', 'unknown']);
  assert.equal(unknown.status, 2);
  assert.equal((JSON.parse(unknown.stdout) as ArtifactContextResult).error!.code, 'ARTIFACT_FAMILY_UNKNOWN');
});

void test('task-artifact finalize-local returns stable digests without mutating a valid artifact', () => {
  const f = fixture();
  const artifact = path.join(f.dir, 'plan.md');
  fs.writeFileSync(artifact, localArtifact('plan'));
  const before = fs.readFileSync(artifact);

  const out = run(f.root, [f.id, 'finalize-local', '--family', 'plan', '--artifact', 'plan.md']);

  assert.equal(out.status, 0, out.stderr);
  const result = JSON.parse(out.stdout) as LocalArtifactFinalizationResult;
  assert.equal(result.status, 'passed');
  assert.equal(result.changed, false);
  assert.match(result.artifactSha256!, /^[0-9a-f]{64}$/);
  assert.match(result.semanticDigest!, /^[0-9a-f]{64}$/);
  assert.deepEqual(fs.readFileSync(artifact), before);
});

void test('task-artifact preflight validates the current formal artifact without changing it', () => {
  const f = fixture();
  const artifact = path.join(f.dir, 'plan.md');
  fs.writeFileSync(artifact, localArtifact('plan'));
  const baseline = fs.readFileSync(artifact);

  const preflight = run(f.root, [f.id, 'preflight', '--family', 'plan', '--artifact', 'plan.md']);

  assert.equal(preflight.status, 0, `${preflight.stderr}\n${preflight.stdout}`);
  const result = JSON.parse(preflight.stdout) as LocalArtifactFinalizationResult;
  assert.equal(result.status, 'passed');
  assert.deepEqual(fs.readFileSync(artifact), baseline);
  assert.match(result.artifactSha256!, /^[0-9a-f]{64}$/);
  assert.match(result.semanticDigest!, /^[0-9a-f]{64}$/);
});

void test('task-artifact finalize-local uses repository config from a nested working directory', () => {
  const f = fixture();
  const configDir = path.join(f.root, '.agents', 'skills', 'plan-task', 'config');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'verify.json'), JSON.stringify({
    checks: { artifact: { schema: 'plan' } }
  }));
  let content = renderArtifactSkeleton({ taskId: f.id, family: 'plan', artifact: 'plan.md', locale: 'en' }).replaceAll('<!-- artifact-slot:empty -->', 'content');
  content = content.replace('## State Check\n<!-- artifact-section:plan:state-check -->\ncontent', '## State Check\n<!-- artifact-section:plan:state-check -->\n```text\nagent-infra-internal task-snapshot TASK-20260101-000001 --format text\n```');
  fs.writeFileSync(path.join(f.dir, 'plan.md'), content);
  const nested = path.join(f.root, 'nested');
  fs.mkdirSync(nested);

  const out = run(nested, [f.id, 'finalize-local', '--family', 'plan', '--artifact', 'plan.md']);

  assert.equal(out.status, 0, `${out.stderr}\n${out.stdout}`);
  const result = JSON.parse(out.stdout) as LocalArtifactFinalizationResult;
  assert.equal(result.status, 'passed');
  assert.deepEqual(result.diagnostics, []);
});

void test('task-artifact refinalizes a changed passed artifact directly', () => {
  const f = fixture();
  const artifact = path.join(f.dir, 'plan.md');
  fs.writeFileSync(artifact, localArtifact('plan'));

  const first = run(f.root, [f.id, 'finalize-local', '--family', 'plan', '--artifact', 'plan.md']);
  assert.equal(first.status, 0, first.stderr);
  const before = JSON.parse(first.stdout) as LocalArtifactFinalizationResult;
  fs.appendFileSync(artifact, '\n补充证据\n');

  const second = run(f.root, [f.id, 'finalize-local', '--family', 'plan', '--artifact', 'plan.md']);
  assert.equal(second.status, 0, second.stderr);
  const after = JSON.parse(second.stdout) as LocalArtifactFinalizationResult;
  assert.equal(after.status, 'passed');
  assert.notEqual(after.artifactSha256, before.artifactSha256);
});

void test('task-artifact revalidates required evidence after a successful finalization', () => {
  const f = fixture();
  const artifact = path.join(f.dir, 'plan.md');
  fs.writeFileSync(artifact, localArtifact('plan'));

  const first = run(f.root, [f.id, 'finalize-local', '--family', 'plan', '--artifact', 'plan.md']);
  assert.equal(first.status, 0, first.stderr);
  fs.writeFileSync(artifact, fs.readFileSync(artifact, 'utf8').replace('```text\nagent-infra-internal task-snapshot TASK-20260101-000001 --format text\n```', 'status unavailable'));

  const second = run(f.root, [f.id, 'finalize-local', '--family', 'plan', '--artifact', 'plan.md']);

  assert.equal(second.status, 1, second.stderr);
  const result = JSON.parse(second.stdout) as LocalArtifactFinalizationResult;
  assert.equal(result.status, 'failed');
  assert.equal(result.diagnostics[0]!.code, 'LOCAL_STATUS_COMMAND_MISSING');
});

void test('task-artifact finalize-local reports one-line heading diagnostics and revalidates a direct edit', () => {
  const f = fixture();
  const artifact = path.join(f.dir, 'analysis.md');
  fs.appendFileSync(path.join(f.dir, 'task.md'), '- 2026-01-01 00:01:00+00:00 — **Analyze Task (Round 1) [started]** by codex — started\n');
  fs.writeFileSync(artifact, localArtifact('analysis').replace('## 需求来源\n', '## 需求来源：\n'));

  const failed = run(f.root, [f.id, 'finalize-local', '--family', 'analysis', '--artifact', 'analysis.md']);
  assert.equal(failed.status, 1);
  const failure = JSON.parse(failed.stdout) as LocalArtifactFinalizationResult;
  assert.equal(failure.status, 'failed');
  assert.equal(failure.diagnostics[0]!.code, 'LOCAL_SECTION_HEADING_TRAILING_PUNCTUATION');
  fs.writeFileSync(artifact, fs.readFileSync(artifact, 'utf8').replace('## 需求来源：\n', '## 需求来源\n'));
  const passed = run(f.root, [f.id, 'finalize-local', '--family', 'analysis', '--artifact', 'analysis.md']);
  assert.equal(passed.status, 0, passed.stderr);
  const success = JSON.parse(passed.stdout) as LocalArtifactFinalizationResult;
  assert.equal(success.status, 'passed');
  assert.notEqual(success.semanticDigest, failure.semanticDigest);
});

void test('task-artifact finalize-local rejects invalid analysis flow decisions and accepts a direct repair', () => {
  const f = fixture();
  const artifact = path.join(f.dir, 'analysis.md');
  fs.appendFileSync(path.join(f.dir, 'task.md'), '- 2026-01-01 00:01:00+00:00 — **Analyze Task (Round 1) [started]** by codex — started\n');
  const valid = localArtifact('analysis');
  const taskBefore = fs.readFileSync(path.join(f.dir, 'task.md'), 'utf8');

  for (const invalid of [
    valid.replace(ANALYSIS_DECISION, ''),
    valid.replace(ANALYSIS_DECISION, `${ANALYSIS_DECISION}\n- **本任务路径**：完整路径。`),
    valid.replace('**本任务路径**：标准路径。', '**本任务路径**：未知路径。')
  ]) {
    fs.writeFileSync(artifact, invalid);
    const failed = run(f.root, [f.id, 'finalize-local', '--family', 'analysis', '--artifact', 'analysis.md']);
    assert.equal(failed.status, 1, `${failed.stderr}\n${failed.stdout}`);
    const result = JSON.parse(failed.stdout) as LocalArtifactFinalizationResult;
    assert.equal(result.status, 'failed');
    assert.ok(result.diagnostics.some((item: { code: string }) => item.code === 'LOCAL_FLOW_DECISION_INVALID'));
    assert.equal(fs.readFileSync(path.join(f.dir, 'task.md'), 'utf8'), taskBefore);
  }

  fs.writeFileSync(artifact, valid);
  const repaired = run(f.root, [f.id, 'finalize-local', '--family', 'analysis', '--artifact', 'analysis.md']);
  assert.equal(repaired.status, 0, `${repaired.stderr}\n${repaired.stdout}`);
  assert.equal((JSON.parse(repaired.stdout) as LocalArtifactFinalizationResult).status, 'passed');
});

void test('task-artifact finalize-local supports direct code report repair', () => {
  const f = fixture();
  const planPath = path.join(f.dir, 'plan.md');
  fs.writeFileSync(planPath, '# Plan\n');
  const planFacts = [{
    event: 'plan.completed', output: 'plan.md', outputSha256: sha256File(planPath),
    semanticDigest: canonicalSemanticDigest('# Plan\n'), requestId: 'fixture-plan', result: 'completed'
  }];
  const taskPath = path.join(f.dir, 'task.md');
  const task = fs.readFileSync(taskPath, 'utf8');
  const currentFacts = JSON.parse(task.match(/^completion_facts: '(.+)'$/m)![1]!) as CompletionFact[];
  fs.writeFileSync(taskPath, task
    .replace(/^completion_facts: '(.+)'$/m, `completion_facts: '${JSON.stringify([...currentFacts, ...planFacts])}'`)
    .replace('## Activity Log\n\n', '## Activity Log\n\n- 2026-01-01 00:00:02+00:00 — **Plan Task (Round 1) [started]** by codex — started\n- 2026-01-01 00:00:03+00:00 — **Plan Task (Round 1)** by codex — completed → plan.md\n'));
  const artifact = path.join(f.dir, 'code.md');
  fs.appendFileSync(path.join(f.dir, 'task.md'), '- 2026-01-01 00:01:00+00:00 — **Code Task (Round 1) [started]** by codex — started\n');
  fs.writeFileSync(artifact, localArtifact('code').replace('## 测试结果\n', '## 测试结果：\n'));

  const failed = run(f.root, [f.id, 'finalize-local', '--family', 'code', '--artifact', 'code.md']);
  assert.equal(failed.status, 1);
  const failure = JSON.parse(failed.stdout) as LocalArtifactFinalizationResult;
  assert.equal(failure.diagnostics[0]!.code, 'LOCAL_SECTION_HEADING_TRAILING_PUNCTUATION');
  fs.writeFileSync(artifact, fs.readFileSync(artifact, 'utf8').replace('## 测试结果：', '## 测试结果'));
  const passed = run(f.root, [f.id, 'finalize-local', '--family', 'code', '--artifact', 'code.md']);
  assert.equal(passed.status, 0, passed.stderr);
  const success = JSON.parse(passed.stdout) as LocalArtifactFinalizationResult;
  assert.equal(success.status, 'passed');
  assert.notEqual(success.semanticDigest, failure.semanticDigest);
});

void test('task-artifact finalize-local ignores fenced headings and commands', () => {
  const f = fixture();
  const artifact = path.join(f.dir, 'plan.md');
  fs.writeFileSync(artifact, [
    '# plan',
    '```markdown',
    '## 问题理解',
    '```',
    '## 约束条件',
    '内容',
    '## 方案对比',
    '内容',
    '## 技术方法',
    '内容',
    '## 实施步骤',
    '内容',
    '## 文件清单',
    '内容',
    '## 验证策略',
    '内容',
    '## 状态核对',
    '```text',
    'agent-infra-internal task-snapshot TASK-20260101-000001 --format text',
    '```'
  ].join('\n'));

  const out = run(f.root, [f.id, 'finalize-local', '--family', 'plan', '--artifact', 'plan.md']);
  assert.equal(out.status, 1);
  const result = JSON.parse(out.stdout) as LocalArtifactFinalizationResult;
  assert.ok(result.diagnostics.some((item: { code: string }) => item.code === 'LOCAL_ARTIFACT_MISSING_SECTION'));
});
