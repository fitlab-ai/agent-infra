import assert from 'node:assert/strict';
import test from 'node:test';
import { codexTaskProjection } from '../../../lib/sandbox/control/codex-task-projection.ts';

void test('projection grants only two exact directories for a verified current active task', () => {
  const input = {
    taskId: 'TASK-20261222-103656', generation: 'generation-1', containerId: 'container-1',
    view: { state: 'current', taskId: 'TASK-20261222-103656', observedSource: 'active', receipt: null, reasonCode: null } as const,
    healthy: true, verified: true, now: 1234
  };
  const expected = {
    version: 1, taskId: input.taskId, generation: input.generation, containerId: input.containerId,
    updatedAt: 1234, directories: ['/task-workspace/active/TASK-20261222-103656', '/task-workspace/completed/TASK-20261222-103656']
  };
  assert.deepEqual(codexTaskProjection(input), expected);
  assert.equal(codexTaskProjection({ ...input, verified: false }), null);
  assert.equal(codexTaskProjection({ ...input, healthy: false }), null);
  assert.equal(codexTaskProjection({ ...input, view: { ...input.view, state: 'unknown' } }), null);
  assert.equal(codexTaskProjection({ ...input, view: { ...input.view, taskId: 'TASK-20261222-000000' } }), null);
  assert.equal(codexTaskProjection({ ...input, taskId: '../other' }), null);
});
