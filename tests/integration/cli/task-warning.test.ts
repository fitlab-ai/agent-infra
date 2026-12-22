import { taskWorkspaceRoot } from '../../helpers.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { createTempDir, INTERNAL_CLI_PATH } from '../../helpers.ts';

function fixture() {
  const root = createTempDir('task-warning-cli-');
  spawnSync('git', ['init', '-q'], { cwd: root });
  const id = 'TASK-20260101-000001';
  const dir = path.join(taskWorkspaceRoot(root),  'active', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'task.md'), `---\nid: ${id}\nstatus: active\nupdated_at: old\nagent_infra_version: v0.9.11-alpha.0\n---\n# Task\n\n## Review Disagreement Ledger\n\n| id | stage | round | severity | status | evidence |\n|----|-------|-------|----------|--------|----------|\n\n## Activity Log\n`);
  return { root, id, file: path.join(dir, 'task.md') };
}

function run(root: string, args: string[]) {
  return spawnSync('node', [INTERNAL_CLI_PATH, 'task-warning', ...args], { cwd: root, encoding: 'utf8' });
}

void test('task-warning add/list/set-status preserves structured warning data', () => {
  const f = fixture();
  try {
    const added = run(f.root, [f.id, 'add', '--step', 'issue-sync', '--severity', 'IMPORTANT', '--code', 'SYNC', '--target', 'task', '--message', 'failed | once', '--action', 'retry']);
    assert.equal(added.status, 0, added.stderr);
    assert.equal(JSON.parse(added.stdout).entityId, 'WW-1');
    const listed = run(f.root, [f.id, 'list', '--status', 'open']);
    assert.equal(JSON.parse(listed.stdout).warnings[0].message, 'failed | once');
    const resolved = run(f.root, [f.id, 'set-status', '--id', 'WW-1', '--status', 'resolved', '--resolution', 'done']);
    assert.equal(resolved.status, 0, resolved.stderr);
    assert.equal(JSON.parse(resolved.stdout).after.status, 'resolved');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

void test('task-warning rejects invalid enum values without changing task.md', () => {
  const f = fixture();
  try {
    const before = fs.readFileSync(f.file);
    const result = run(f.root, [f.id, 'add', '--step', 'x', '--severity', 'LOW', '--code', 'X', '--target', 'x', '--message', 'x', '--action', 'x']);
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).error.code, 'WARNING_PAYLOAD_INVALID');
    assert.deepEqual(fs.readFileSync(f.file), before);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

void test('task-warning preserves dry-run, duplicate-option, and validation-priority behavior', () => {
  const f = fixture();
  try {
    const before = fs.readFileSync(f.file);
    const planned = run(f.root, [f.id, 'add', '--step', 'issue-sync', '--severity', 'IMPORTANT', '--code', 'SYNC', '--target', 'task', '--message', 'failed', '--action', 'retry', '--dry-run']);
    assert.equal(planned.status, 0, planned.stderr);
    assert.equal(JSON.parse(planned.stdout).status, 'planned');
    assert.deepEqual(fs.readFileSync(f.file), before);

    const duplicate = run(f.root, [f.id, 'list', '--status', 'open', '--status', 'closed']);
    assert.equal(duplicate.status, 1);
    assert.equal(JSON.parse(duplicate.stdout).error.message, "duplicate option '--status'");

    const invalid = run(f.root, [f.id, 'set-status', '--step', 'issue-sync']);
    assert.equal(invalid.status, 1);
    assert.equal(JSON.parse(invalid.stdout).error.message, "set-status does not accept 'step'");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
