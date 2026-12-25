import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  buildProcessStartTimeQuery,
  getProcessIdentityState,
  parseDarwinStartTime,
  parseLinuxProcessStat,
  removePidFileIfMatches
} from '../../../lib/process-state.ts';
import { createTempDir } from '../../helpers.ts';

void test('parseDarwinStartTime accepts ps padding for single-digit days', () => {
  assert.equal(parseDarwinStartTime('Tue Sep  1 00:25:12 2026'), Date.UTC(2026, 8, 1, 0, 25, 12));
  assert.equal(parseDarwinStartTime('Mon Aug 31 16:00:00 2026'), Date.UTC(2026, 7, 31, 16, 0, 0));
  assert.equal(parseDarwinStartTime('invalid'), null);
});

void test('parseLinuxProcessStat handles spaces and closing parentheses in comm', () => {
  const fields = ['S', ...Array.from({ length: 18 }, (_, index) => String(index + 1)), '987654', '0'];
  assert.deepEqual(parseLinuxProcessStat(`42 (worker ) name) ${fields.join(' ')}`), {
    state: 'S',
    startTime: 987654
  });
  assert.equal(parseLinuxProcessStat(`42 (worker) ${['Z', ...fields.slice(1)].join(' ')}`)?.state, 'Z');
  assert.equal(parseLinuxProcessStat('not a proc stat line'), null);
});

void test('buildProcessStartTimeQuery uses argv without a shell on macOS and Windows', () => {
  assert.deepEqual(buildProcessStartTimeQuery(4321, 'darwin'), {
    command: 'ps',
    args: ['-p', '4321', '-o', 'lstart=']
  });

  const windows = buildProcessStartTimeQuery(4321, 'win32');
  assert.equal(windows?.command, 'powershell.exe');
  assert.deepEqual(windows?.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  assert.match(windows?.args[3] ?? '', /ProcessId = 4321/);
  assert.equal(buildProcessStartTimeQuery(4321, 'linux'), null);
});

void test('process identity state distinguishes a missing process from an uninspectable owner', () => {
  assert.equal(getProcessIdentityState({ pid: 999_999_999, startTime: 1 }, 'linux'), 'dead');
  assert.equal(getProcessIdentityState({ pid: process.pid, startTime: -1 }, process.platform), 'dead');
});

type ProcessIdentityRuntimeForTest = {
  probePid(pid: number): void;
  execFileSync(command: string, args: readonly string[], options: unknown): string;
};

const getProcessIdentityStateWithRuntime = getProcessIdentityState as unknown as (
  identity: { pid: number; startTime: number },
  platform: NodeJS.Platform,
  runtime: ProcessIdentityRuntimeForTest
) => 'alive' | 'dead' | 'unknown';

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

void test('Windows identity confirms exit after an unobservable start-time query', () => {
  const probes: number[] = [];
  const state = getProcessIdentityStateWithRuntime({ pid: 4321, startTime: 1 }, 'win32', {
    probePid(pid) {
      probes.push(pid);
      if (probes.length === 2) throw errno('ESRCH');
    },
    execFileSync() { return ''; }
  });

  assert.equal(state, 'dead');
  assert.deepEqual(probes, [4321, 4321]);
});

void test('Windows identity keeps unconfirmed query failures unknown', () => {
  for (const recheck of [undefined, 'EPERM', 'EACCES'] as const) {
    let probes = 0;
    const state = getProcessIdentityStateWithRuntime({ pid: 4321, startTime: 1 }, 'win32', {
      probePid() {
        probes += 1;
        if (probes === 2 && recheck) throw errno(recheck);
      },
      execFileSync() { return 'invalid start time'; }
    });
    assert.equal(state, 'unknown');
    assert.equal(probes, 2);
  }
});

void test('Windows identity confirms exit after a start-time query error', () => {
  let probes = 0;
  const state = getProcessIdentityStateWithRuntime({ pid: 4321, startTime: 1 }, 'win32', {
    probePid() {
      probes += 1;
      if (probes === 2) throw errno('ESRCH');
    },
    execFileSync() { throw errno('EIO'); }
  });
  assert.equal(state, 'dead');
  assert.equal(probes, 2);
});

void test('macOS identity state confirms exit after an unobservable start-time query', () => {
  const probes: number[] = [];
  const queries: Array<{ command: string; args: readonly string[] }> = [];

  const state = getProcessIdentityStateWithRuntime({ pid: 4321, startTime: 1 }, 'darwin', {
    probePid(pid) {
      probes.push(pid);
      if (probes.length === 2) throw errno('ESRCH');
    },
    execFileSync(command, args) {
      queries.push({ command, args });
      return '';
    }
  });

  assert.equal(state, 'dead');
  assert.deepEqual(probes, [4321, 4321]);
  assert.deepEqual(queries, [{ command: 'ps', args: ['-p', '4321', '-o', 'lstart='] }]);
});

void test('macOS identity state keeps unconfirmed query failures fail-closed', () => {
  for (const recheck of [undefined, 'EPERM', 'EACCES'] as const) {
    const probes: number[] = [];
    const state = getProcessIdentityStateWithRuntime({ pid: 4321, startTime: 1 }, 'darwin', {
      probePid(pid) {
        probes.push(pid);
        if (probes.length === 2 && recheck) throw errno(recheck);
      },
      execFileSync() {
        return 'not a Darwin process start time';
      }
    });

    assert.equal(state, 'unknown');
    assert.deepEqual(probes, [4321, 4321]);
  }
});

void test('macOS identity state confirms exit after a start-time query error', () => {
  const probes: number[] = [];
  const state = getProcessIdentityStateWithRuntime({ pid: 4321, startTime: 1 }, 'darwin', {
    probePid(pid) {
      probes.push(pid);
      if (probes.length === 2) throw errno('ESRCH');
    },
    execFileSync() { throw errno('EIO'); }
  });

  assert.equal(state, 'dead');
  assert.deepEqual(probes, [4321, 4321]);
});

void test('identity state does not recheck after a valid start-time observation', () => {
  const startTime = Date.UTC(2026, 8, 1, 0, 25, 12);
  const darwinProbes: number[] = [];
  const darwinState = getProcessIdentityStateWithRuntime({ pid: 4321, startTime }, 'darwin', {
    probePid(pid) { darwinProbes.push(pid); },
    execFileSync() { return 'Tue Sep  1 00:25:12 2026'; }
  });
  assert.equal(darwinState, 'alive');
  assert.deepEqual(darwinProbes, [4321]);

  const mismatchProbes: number[] = [];
  const mismatchState = getProcessIdentityStateWithRuntime({ pid: 4321, startTime: startTime + 1 }, 'darwin', {
    probePid(pid) { mismatchProbes.push(pid); },
    execFileSync() { return 'Tue Sep  1 00:25:12 2026'; }
  });
  assert.equal(mismatchState, 'dead');
  assert.deepEqual(mismatchProbes, [4321]);

  const windowsProbes: number[] = [];
  const windowsState = getProcessIdentityStateWithRuntime({ pid: 4321, startTime }, 'win32', {
    probePid(pid) { windowsProbes.push(pid); },
    execFileSync() { throw errno('ENOENT'); }
  });
  assert.equal(windowsState, 'unknown');
  assert.deepEqual(windowsProbes, [4321, 4321]);
});

void test('Linux identity state does not invoke injected macOS observers', () => {
  let probeCalls = 0;
  let queryCalls = 0;

  const state = getProcessIdentityStateWithRuntime({ pid: 999_999_999, startTime: 1 }, 'linux', {
    probePid() { probeCalls += 1; },
    execFileSync() {
      queryCalls += 1;
      return '';
    }
  });

  assert.equal(state, 'dead');
  assert.equal(probeCalls, 0);
  assert.equal(queryCalls, 0);
});

void test('Windows identity observes creation time after a permission-denied probe', () => {
  const startTime = Date.UTC(2026, 8, 1, 0, 25, 12);
  const calls: string[] = [];
  const runtime = {
    probePid() { calls.push('probe'); throw errno('EPERM'); },
    execFileSync() { calls.push('query'); return '2026-09-01T00:25:12.000Z'; }
  };
  assert.equal(getProcessIdentityStateWithRuntime({ pid: 4321, startTime }, 'win32', runtime), 'alive');
  assert.equal(getProcessIdentityStateWithRuntime({ pid: 4321, startTime: startTime + 1 }, 'win32', runtime), 'dead');
  assert.deepEqual(calls, ['probe', 'query', 'probe', 'query']);
});

void test('conditional cleanup preserves a replaced pid record', () => {
  const dir = createTempDir('server-process-state-race-');
  const pidFile = path.join(dir, 'server.pid');
  try {
    fs.writeFileSync(pidFile, '123\n');
    const oldSnapshot = fs.readFileSync(pidFile, 'utf8');
    fs.writeFileSync(pidFile, '456\n');

    assert.equal(removePidFileIfMatches(pidFile, oldSnapshot), false);
    assert.equal(fs.readFileSync(pidFile, 'utf8'), '456\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
