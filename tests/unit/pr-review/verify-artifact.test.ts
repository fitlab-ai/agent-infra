import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { verifyInProcess } from '../../../lib/task/verification-engine.ts';
import { createTempDir } from '../../helpers.ts';

const HEAD = 'a'.repeat(40);

function fixtureRoot(): string {
  const root = createTempDir('verify-artifact-');
  const configDir = path.join(root, '.agents', 'skills', 'review-pr', 'config');
  fs.mkdirSync(configDir, { recursive: true });
  fs.copyFileSync(path.resolve('templates/.agents/skills/review-pr/config/verify.zh-CN.json'), path.join(configDir, 'verify.json'));
  return root;
}

function validArtifact(): string {
  return [
    '# PR 审查报告',
    '',
    '## 状态核对',
    '',
    'PS> agent-infra-internal task-snapshot TASK-1 --format text',
    '',
    '## 身份信息',
    '',
    '- **PR 编号**：42',
    '',
    '## 证据清单',
    '',
    `- **被审 head SHA**：${HEAD}`,
    '- **审查模式**：verify',
    '- **证据场景**：S1',
    '- **receipt**：r1-abc',
    '',
    '## 覆盖矩阵',
    '',
    '| 检视面 | 证据 | 结论 | 未覆盖/缺口 |',
    '|--------|------|------|-------------|',
    '| 需求边界 | 证据 | 结论 | 缺口 |',
    '',
    '## 问题清单',
    '',
    '（无）',
    '',
    '## 发布结果',
    '',
    '- **正式 Review 状态**：applied',
    '',
    '## 证据原文',
    '',
    '$ echo verified',
    ''
  ].join('\n');
}

async function runVerify(root: string, fileName: string, content: string) {
  const artifactPath = path.join(root, fileName);
  fs.writeFileSync(artifactPath, content);
  return verifyInProcess({
    mode: 'checks',
    skillName: 'review-pr',
    taskDir: root,
    artifactFile: fileName,
    checks: ['artifact'],
    repositoryRoot: root
  });
}

void test('verify-artifact passes a complete standalone pr-review artifact without task context', async () => {
  const root = fixtureRoot();
  try {
    const result = await runVerify(root, 'pr-review.md', validArtifact());
    assert.equal(result.status, 'pass', result.message);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('verify-artifact fails when the reviewed head SHA is missing', async () => {
  const root = fixtureRoot();
  try {
    const content = validArtifact().replace(`- **被审 head SHA**：${HEAD}\n`, '');
    const result = await runVerify(root, 'pr-review.md', content);
    assert.equal(result.status, 'fail');
    assert.match(result.message, /required pattern/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('verify-artifact requires the state-check command inside the State Check section', async () => {
  const root = fixtureRoot();
  try {
    const content = validArtifact()
      .replace('PS> agent-infra-internal task-snapshot TASK-1 --format text\n', '')
      .replace('$ echo verified', 'C:\\work> agent-infra-internal task-snapshot TASK-1 --format text\n$ echo verified');
    const result = await runVerify(root, 'pr-review.md', content);
    assert.equal(result.status, 'fail');
    assert.match(result.message, /state-check section/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('verify-artifact fails when the evidence scenario is missing', async () => {
  const root = fixtureRoot();
  try {
    const content = validArtifact().replace('- **证据场景**：S1\n', '');
    const result = await runVerify(root, 'pr-review.md', content);
    assert.equal(result.status, 'fail');
    assert.match(result.message, /required pattern/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('verify-artifact fails when the review mode is missing', async () => {
  const root = fixtureRoot();
  try {
    const content = validArtifact().replace('- **审查模式**：verify\n', '');
    const result = await runVerify(root, 'pr-review.md', content);
    assert.equal(result.status, 'fail');
    assert.match(result.message, /required pattern/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('verify-artifact fails when the receipt is missing', async () => {
  const root = fixtureRoot();
  try {
    const content = validArtifact().replace('- **receipt**：r1-abc\n', '');
    const result = await runVerify(root, 'pr-review.md', content);
    assert.equal(result.status, 'fail');
    assert.match(result.message, /required pattern/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('verify-artifact reports missing required sections', async () => {
  const root = fixtureRoot();
  try {
    const content = validArtifact().replace('## 覆盖矩阵', '## 缺失的段');
    const result = await runVerify(root, 'pr-review.md', content);
    assert.equal(result.status, 'fail');
    assert.match(result.message, /missing sections/);
    assert.match(result.message, /覆盖矩阵/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
