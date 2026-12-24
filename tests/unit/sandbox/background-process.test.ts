import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { runProbe } from '../../../lib/sandbox/shell.ts';
import { resolveGitWorktreeIdentity } from '../../../lib/git/worktree-identity.ts';
import { getProcessIdentityState } from '../../../lib/process-state.ts';

void test('container probes hide their child window and retain their options', () => {
  const result = runProbe('wsl.exe', ['--exec', 'docker', 'info'], {
    timeout: 1234,
    spawnFn: ((_command, _args, options) => {
      assert.equal(options?.windowsHide, true);
      assert.equal(options?.timeout, 1234);
      assert.deepEqual(options?.stdio, ['pipe', 'pipe', 'pipe']);
      return { status: 0, stdout: '', stderr: '' };
    }) as typeof childProcess.spawnSync
  });
  assert.equal(result.status, 0);
});

void test('worktree identity Git queries hide their child windows', () => {
  const original = childProcess.execFileSync;
  let calls = 0;
  try {
    childProcess.execFileSync = ((_command, args, options) => {
      assert.equal(options?.windowsHide, true);
      calls++;
      return (args as string[])[0] === 'symbolic-ref' ? 'main' : process.cwd();
    }) as typeof childProcess.execFileSync;
    syncBuiltinESMExports();
    assert.equal(resolveGitWorktreeIdentity(process.cwd()).branch, 'main');
    assert.equal(calls, 3);
  } finally {
    childProcess.execFileSync = original;
    syncBuiltinESMExports();
  }
});

void test('Windows process identity queries hide their child windows', () => {
  const startTime = Date.parse('2026-09-01T00:25:12.000Z');
  const state = getProcessIdentityState({ pid: 4321, startTime }, 'win32', {
    probePid() {},
    execFileSync: ((_command, _args, options) => {
      assert.equal(options?.windowsHide, true);
      return '2026-09-01T00:25:12.000Z';
    }) as typeof childProcess.execFileSync
  });
  assert.equal(state, 'alive');
});
