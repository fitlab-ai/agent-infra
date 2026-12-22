import { taskWorkspaceProject, taskWorkspaceRoot } from '../../helpers.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { createTempDir, CLI_PATH } from '../../helpers.ts';

const SCRIPT = path.resolve(process.cwd(), '.agents/scripts/task-short-id.js');

function mkFixture(): { repoRoot: string } {
  const repoRoot = createTempDir('task-grep-');
  spawnSync('git', ['init', '--quiet'], { cwd: repoRoot });
  const agentsDir = path.join(repoRoot, '.agents');
  fs.mkdirSync(path.join(agentsDir, 'scripts'), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(agentsDir, 'scripts', 'task-short-id.js'));
  fs.writeFileSync(
    path.join(agentsDir, '.airc.json'),
    JSON.stringify({ project: taskWorkspaceProject(repoRoot), task: { shortIdLength: 2 } })
  );
  for (const state of ['active', 'blocked', 'completed']) {
    fs.mkdirSync(path.join(taskWorkspaceRoot(repoRoot), state), { recursive: true });
  }
  return { repoRoot };
}

// Write a task dir with the given artifacts under a flat workspace state.
function writeTask(
  repoRoot: string,
  state: 'active' | 'blocked' | 'completed',
  taskId: string,
  files: Record<string, string>
): void {
  const dir = path.join(taskWorkspaceRoot(repoRoot),  state, taskId);
  fs.mkdirSync(dir, { recursive: true });
  if (!files['task.md']) {
    fs.writeFileSync(path.join(dir, 'task.md'), `---\nid: ${taskId}\nbranch: feat\n---\n# ${taskId}\n`);
  }
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
}

// Write a task dir under the archive YYYY/MM/DD layout.
function writeArchiveTask(repoRoot: string, taskId: string, files: Record<string, string>): void {
  const dir = path.join(taskWorkspaceRoot(repoRoot),  'archive', '2026', '06', '18', taskId, 'local');
  fs.mkdirSync(dir, { recursive: true });
  if (!files['task.md']) {
    fs.writeFileSync(path.join(dir, 'task.md'), `---\nid: ${taskId}\nbranch: feat\n---\n# ${taskId}\n`);
  }
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
}

function alloc(repoRoot: string, taskId: string): void {
  spawnSync('node', [SCRIPT, 'alloc', taskId], { cwd: repoRoot, encoding: 'utf8' });
}

function runCli(args: string[], cwd: string) {
  return spawnSync('node', [CLI_PATH, ...args], { cwd, encoding: 'utf8' });
}

void test('matches a literal pattern and prints taskId, short id, file stem and line number', () => {
  const { repoRoot } = mkFixture();
  const taskId = 'TASK-20260101-000001';
  writeTask(repoRoot, 'active', taskId, { 'analysis.md': 'first line\nhas needle here\nlast line\n' });
  alloc(repoRoot, taskId);

  const out = runCli(['task', 'grep', 'needle', '--task', taskId], repoRoot);
  assert.equal(out.status, 0, out.stderr);
  // Active task carries its short id (#01); line number is 1-based; stem drops '.md'.
  assert.equal(out.stdout, `${taskId} 01 analysis:2: has needle here\n`);
});

void test('no scope fails closed without a unique current task context', () => {
  const { repoRoot } = mkFixture();
  const a = 'TASK-20260101-000001';
  const b = 'TASK-20260101-000002';
  const c = 'TASK-20260101-000003';
  writeTask(repoRoot, 'active', a, { 'analysis.md': 'KEYWORD in active\n' });
  writeTask(repoRoot, 'blocked', b, { 'analysis.md': 'KEYWORD in blocked\n' });
  writeTask(repoRoot, 'completed', c, { 'analysis.md': 'KEYWORD in completed\n' });
  alloc(repoRoot, a);

  const out = runCli(['task', 'grep', 'KEYWORD'], repoRoot);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /no active task matches current branch/);
});

void test('-i / --ignore-case toggles case sensitivity', () => {
  const { repoRoot } = mkFixture();
  const taskId = 'TASK-20260101-000001';
  writeTask(repoRoot, 'active', taskId, { 'analysis.md': 'lowercase needle\n' });
  alloc(repoRoot, taskId);

  // Case-sensitive by default: no match -> exit 1, empty stdout.
  const sensitive = runCli(['task', 'grep', 'NEEDLE', '--task', taskId], repoRoot);
  assert.equal(sensitive.status, 1);
  assert.equal(sensitive.stdout, '');

  // -i matches.
  const ignore = runCli(['task', 'grep', '-i', 'NEEDLE', '--task', taskId], repoRoot);
  assert.equal(ignore.status, 0, ignore.stderr);
  assert.match(ignore.stdout, /analysis:1: lowercase needle/);

  // --ignore-case is the long form.
  const ignoreLong = runCli(['task', 'grep', '--ignore-case', 'NEEDLE', '--task', taskId], repoRoot);
  assert.equal(ignoreLong.status, 0, ignoreLong.stderr);
});

void test('pattern is matched literally, not as a regex', () => {
  const { repoRoot } = mkFixture();
  const taskId = 'TASK-20260101-000001';
  writeTask(repoRoot, 'active', taskId, {
    'analysis.md': 'literal a.c here\nregex would match abc\nbracket [x] here\nbare x here\nstar a*c here\ngreedy aaac here\n'
  });
  alloc(repoRoot, taskId);

  const dot = runCli(['task', 'grep', 'a.c', '--task', taskId], repoRoot);
  assert.equal(dot.status, 0, dot.stderr);
  assert.match(dot.stdout, /literal a\.c here/);
  assert.doesNotMatch(dot.stdout, /match abc/); // '.' must NOT match 'b'

  const bracket = runCli(['task', 'grep', '[x]', '--task', taskId], repoRoot);
  assert.equal(bracket.status, 0, bracket.stderr);
  assert.match(bracket.stdout, /bracket \[x\] here/);
  assert.doesNotMatch(bracket.stdout, /bare x here/); // '[x]' must NOT match a bare 'x'

  const star = runCli(['task', 'grep', 'a*c', '--task', taskId], repoRoot);
  assert.equal(star.status, 0, star.stderr);
  assert.match(star.stdout, /star a\*c here/);
  assert.doesNotMatch(star.stdout, /greedy aaac here/); // 'a*c' must NOT match 'aaac'
});

void test('a ref narrows the scan to a single task', () => {
  const { repoRoot } = mkFixture();
  const a = 'TASK-20260101-000001';
  const b = 'TASK-20260101-000002';
  writeTask(repoRoot, 'active', a, { 'analysis.md': 'shared KEYWORD a\n' });
  writeTask(repoRoot, 'active', b, { 'analysis.md': 'shared KEYWORD b\n' });
  alloc(repoRoot, a);
  alloc(repoRoot, b);

  const out = runCli(['task', 'grep', 'KEYWORD', '--task', a], repoRoot);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /KEYWORD a/);
  assert.doesNotMatch(out.stdout, /KEYWORD b/);
});

void test('an artifact selector (name or number) narrows the scan to a single file', () => {
  const { repoRoot } = mkFixture();
  const taskId = 'TASK-20260101-000001';
  const dir = path.join(taskWorkspaceRoot(repoRoot),  'active', taskId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'task.md'), `---\nid: ${taskId}\nbranch: feat\n---\n# ${taskId}\nKEYWORD task\n`);
  fs.writeFileSync(path.join(dir, 'analysis.md'), 'KEYWORD analysis\n');
  // task.md is artifact #1, analysis.md is #2 (oldest mtime first).
  fs.utimesSync(path.join(dir, 'task.md'), 1000, 1000);
  fs.utimesSync(path.join(dir, 'analysis.md'), 2000, 2000);
  alloc(repoRoot, taskId);

  const byName = runCli(['task', 'grep', 'KEYWORD', '--task', taskId, 'analysis'], repoRoot);
  assert.equal(byName.status, 0, byName.stderr);
  assert.match(byName.stdout, /analysis:1: KEYWORD analysis/);
  assert.doesNotMatch(byName.stdout, /KEYWORD task/);

  const byNumber = runCli(['task', 'grep', 'KEYWORD', '--task', taskId, '2'], repoRoot);
  assert.equal(byNumber.status, 0, byNumber.stderr);
  assert.equal(byNumber.stdout, byName.stdout);
});

void test('no match exits 1 with empty stdout', () => {
  const { repoRoot } = mkFixture();
  const taskId = 'TASK-20260101-000001';
  writeTask(repoRoot, 'active', taskId, { 'analysis.md': 'nothing relevant\n' });
  alloc(repoRoot, taskId);

  const out = runCli(['task', 'grep', 'does-not-exist-zzz', '--task', taskId], repoRoot);
  assert.equal(out.status, 1);
  assert.equal(out.stdout, '');
});

void test('an omitted scope does not scan the full tree or reach archived tasks', () => {
  const { repoRoot } = mkFixture();
  const live = 'TASK-20260101-000001';
  const archived = 'TASK-20259999-000099';
  writeTask(repoRoot, 'active', live, { 'analysis.md': 'ARCHKEY live\n' });
  writeArchiveTask(repoRoot, archived, { 'analysis.md': 'ARCHKEY archived\n' });
  alloc(repoRoot, live);

  const out = runCli(['task', 'grep', 'ARCHKEY'], repoRoot);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /no active task matches current branch/);
});

void test('a TASK-id ref does reach an archived task', () => {
  const { repoRoot } = mkFixture();
  const archived = 'TASK-20259999-000099';
  writeArchiveTask(repoRoot, archived, { 'analysis.md': 'ARCHKEY archived\n' });

  const out = runCli(['task', 'grep', 'ARCHKEY', '--task', archived], repoRoot);
  assert.equal(out.status, 0, out.stderr);
  // Archived task has no short id -> token omitted.
  assert.equal(out.stdout, `${archived} analysis:1: ARCHKEY archived\n`);
});

void test('-- ends option parsing so a pattern can start with a dash', () => {
  const { repoRoot } = mkFixture();
  const taskId = 'TASK-20260101-000001';
  writeTask(repoRoot, 'active', taskId, { 'analysis.md': 'flag like -i token\nplain line\n' });
  alloc(repoRoot, taskId);

  const out = runCli(['task', 'grep', '--task', taskId, '--', '-i'], repoRoot);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /analysis:1: flag like -i token/);
  assert.doesNotMatch(out.stdout, /plain line/);
});

void test('grep --help prints usage and exits zero', () => {
  const { repoRoot } = mkFixture();
  const out = runCli(['task', 'grep', '--help'], repoRoot);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /Usage: ai task grep/);
});

void test('grep with no pattern prints usage and exits non-zero', () => {
  const { repoRoot } = mkFixture();
  const out = runCli(['task', 'grep'], repoRoot);
  assert.equal(out.status, 1);
  assert.match(out.stdout, /Usage: ai task grep/);
});

void test('argument errors retain their precedence and diagnostics', () => {
  const { repoRoot } = mkFixture();
  const cases: Array<[string[], string]> = [
    [['--task', 'one', '-t', 'two', '--help'], "ai task grep: duplicate option '--task'\n"],
    [['--task', '--help'], 'ai task grep: --task requires a value\n'],
    [['--unknown', '--help'], 'ai task grep: unknown flag: --unknown\n'],
    [['--task=one'], 'ai task grep: --task=... is not supported; use --task <ref> or -t <ref>\n'],
    [['--current', '--task', 'one', 'needle', 'extra', 'more'], 'ai task grep: --current and --task are mutually exclusive\n'],
    [['needle', 'extra', 'more'], 'ai task grep: too many arguments\n']
  ];
  for (const [args, stderr] of cases) {
    const out = runCli(['task', 'grep', ...args], repoRoot);
    assert.equal(out.status, 1);
    assert.equal(out.stdout, '');
    assert.equal(out.stderr, stderr);
  }
  const help = runCli(['task', 'grep', '--help', '--unknown'], repoRoot);
  assert.equal(help.status, 0);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /^Usage: ai task grep/);
});
