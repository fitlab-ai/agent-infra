import assert from 'node:assert/strict';
import test from 'node:test';
import { matchSandboxBindMounts, projectionOutsideWritableMounts } from '../../../lib/sandbox/recovery.ts';

void test('only exact writable task mounts satisfy the declared host bindings', () => {
  const expected = [
    { hostPaths: ['/host/active/TASK-20261222-103656'], containerPath: '/task-workspace/active/TASK-20261222-103656', readOnly: false },
    { hostPaths: ['/host/completed/TASK-20261222-103656'], containerPath: '/task-workspace/completed/TASK-20261222-103656', readOnly: false }
  ];
  const actual = expected.map((item) => ({ Type: 'bind', Source: item.hostPaths[0], Destination: item.containerPath, RW: true }));
  assert.equal(matchSandboxBindMounts('docker', expected, actual), true);
  assert.equal(matchSandboxBindMounts('docker', [], actual), false);
  assert.equal(matchSandboxBindMounts('docker', [expected[0]!, expected[0]!], actual), false);
  assert.equal(matchSandboxBindMounts('docker', expected, actual.slice(0, 1)), false);
  assert.equal(matchSandboxBindMounts('docker', expected, [actual[0]!, { ...actual[1]!, RW: false }]), false);
  assert.equal(matchSandboxBindMounts('docker', expected, [actual[0]!, { ...actual[1]!, Source: '/host/completed/OTHER' }]), false);
  assert.equal(matchSandboxBindMounts('docker', expected, [...actual, actual[0]!]), false);
  assert.equal(matchSandboxBindMounts('docker', expected, [...actual, { ...actual[0]!, Destination: `${expected[0]!.containerPath}/nested` }]), false);
});

void test('projection must be outside all writable bind sources', () => {
  const resolve = (value: string) => value;
  assert.equal(projectionOutsideWritableMounts('/host/private/task', [{ Type: 'bind', Source: '/host/task', Destination: '/task', RW: true }], resolve), true);
  assert.equal(projectionOutsideWritableMounts('/host/private/task', [{ Type: 'bind', Source: '/host/private', Destination: '/private', RW: true }], resolve), false);
  assert.equal(projectionOutsideWritableMounts('/host/private/task', [{ Type: 'bind', Source: '/host/private/task', Destination: '/private', RW: true }], resolve), false);
  assert.equal(projectionOutsideWritableMounts('/host/private/task', [{ Type: 'bind', Source: '/host/other', Destination: '/other' }], resolve), false);
  assert.equal(projectionOutsideWritableMounts('/host/private/task', [{ Type: 'bind', Source: '/host/other', Destination: '/run/agent-infra/codex-task/other', RW: true }], resolve), false);
  assert.equal(projectionOutsideWritableMounts('/host/private/task', [{ Type: 'bind', Source: '/host/unknown', RW: true }], () => { throw new Error('unavailable'); }), false);
});
