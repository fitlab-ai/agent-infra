import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  assertGitWorktreeBinding,
  normalizeCanonicalPath,
  sameFilesystemEntry
} from '../../../../lib/git/worktree-identity.ts';
import { createTempDir } from '../../../helpers.ts';

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

void test('platform path fallback normalizes Windows identity without folding POSIX case', () => {
  assert.equal(
    normalizeCanonicalPath('C:\\Repo\\Feature', 'win32'),
    normalizeCanonicalPath('c:/repo/feature', 'win32')
  );
  assert.notEqual(
    normalizeCanonicalPath('/Repo/Feature', 'darwin'),
    normalizeCanonicalPath('/repo/feature', 'darwin')
  );
});

void test('filesystem identity recognizes two canonical names for the same directory', () => {
  const root = createTempDir('worktree-identity-');
  assert.equal(sameFilesystemEntry(root, path.join(root, '.')), true);
});

void test('linked worktree binding accepts the same common directory and rejects another repository', () => {
  const root = createTempDir('worktree-binding-');
  const main = path.join(root, 'main');
  const linked = path.join(root, 'linked');
  const unrelated = path.join(root, 'unrelated');
  fs.mkdirSync(main);
  git(main, ['init', '-q']);
  git(main, ['config', 'user.name', 'Test']);
  git(main, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(main, 'source.txt'), 'base\n');
  git(main, ['add', 'source.txt']);
  git(main, ['commit', '-qm', 'base']);
  git(main, ['worktree', 'add', '-qb', 'feature', linked]);

  const identity = assertGitWorktreeBinding(main, linked, 'feature');
  assert.equal(identity.worktreeRoot, fs.realpathSync.native(linked));
  assert.equal(identity.branch, 'feature');

  fs.mkdirSync(unrelated);
  git(unrelated, ['init', '-qb', 'feature']);
  git(unrelated, ['config', 'user.name', 'Test']);
  git(unrelated, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(unrelated, 'source.txt'), 'unrelated\n');
  git(unrelated, ['add', 'source.txt']);
  git(unrelated, ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'unrelated']);
  assert.throws(
    () => assertGitWorktreeBinding(main, unrelated, 'feature'),
    /different Git common directories/
  );
});

void test('linked worktree binding recognizes only the branch of a merge rebase', () => {
  const root = createTempDir('worktree-rebase-binding-');
  const main = path.join(root, 'main');
  const linked = path.join(root, 'linked');
  const sibling = path.join(root, 'sibling');
  fs.mkdirSync(main);
  git(main, ['init', '-qb', 'main']);
  git(main, ['config', 'user.name', 'Test']);
  git(main, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(main, 'source.txt'), 'base\n');
  git(main, ['add', 'source.txt']);
  git(main, ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'base']);
  git(main, ['worktree', 'add', '-qb', 'feature/nested', linked]);
  git(main, ['worktree', 'add', '--detach', sibling, 'main']);
  fs.writeFileSync(path.join(linked, 'source.txt'), 'feature\n');
  git(linked, ['-c', 'commit.gpgsign=false', 'commit', '-qam', 'feature']);
  fs.writeFileSync(path.join(main, 'source.txt'), 'main\n');
  git(main, ['-c', 'commit.gpgsign=false', 'commit', '-qam', 'main']);

  const rebase = (args: string[]) => spawnSync('git', ['-c', 'commit.gpgsign=false', 'rebase', ...args, 'main'], {
    cwd: linked, encoding: 'utf8', stdio: 'pipe'
  });
  for (const backend of [[], ['--merge']]) {
    const result = rebase(backend);
    assert.equal(result.status, 1, result.stderr);
    try {
      assert.equal(assertGitWorktreeBinding(main, linked, 'feature/nested').branch, 'feature/nested');
      assert.throws(() => assertGitWorktreeBinding(main, linked, 'wrong'), /SANDBOX_CONTROL_WORKTREE_INVALID/);
      assert.throws(() => assertGitWorktreeBinding(main, sibling, 'feature/nested'), /SANDBOX_CONTROL_WORKTREE_INVALID/);
    } finally {
      git(linked, ['rebase', '--abort']);
    }
    assert.equal(assertGitWorktreeBinding(main, linked, 'feature/nested').branch, 'feature/nested');
  }

  assert.equal(rebase(['--apply']).status, 1);
  try {
    assert.throws(() => assertGitWorktreeBinding(main, linked, 'feature/nested'), /SANDBOX_CONTROL_WORKTREE_INVALID/);
  } finally {
    git(linked, ['rebase', '--abort']);
  }

  git(linked, ['checkout', '--detach', 'feature/nested']);
  assert.throws(() => assertGitWorktreeBinding(main, linked, 'feature/nested'), /SANDBOX_CONTROL_WORKTREE_INVALID/);
  assert.equal(rebase(['--merge']).status, 1);
  try {
    assert.throws(() => assertGitWorktreeBinding(main, linked, 'feature/nested'), /SANDBOX_CONTROL_WORKTREE_INVALID/);
  } finally {
    git(linked, ['rebase', '--abort']);
  }
});
