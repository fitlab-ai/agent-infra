import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { authorize } = require('../../../lib/sandbox/runtimes/codex-task-authorize.cjs') as {
  authorize: (args: string[], env: Record<string, string>, value: unknown, now: number,
    filesystem: { realpathSync: (path: string) => string; statSync: () => { isDirectory: () => boolean } }) => string[]
};

void test('only ordinary new invocations with a fresh matching projection gain exact roots', () => {
  const id = 'TASK-20261222-103656';
  const dirs = [`/task-workspace/active/${id}`, `/task-workspace/completed/${id}`];
  const env = { AGENT_INFRA_TASK_ID: id, AGENT_INFRA_CONTROL_GENERATION: 'generation' };
  const projection = { version: 1, taskId: id, generation: 'generation', containerId: 'instance', updatedAt: 10000, directories: dirs };
  const filesystem = { realpathSync: (value: string) => value, statSync: () => ({ isDirectory: () => true }) };
  assert.deepEqual(authorize([], env, projection, 10000, filesystem), dirs);
  assert.deepEqual(authorize(['--model', 'model'], env, projection, 10000, filesystem), dirs);
  assert.deepEqual(authorize(['inspect the task'], env, projection, 10000, filesystem), dirs);
  assert.deepEqual(authorize(['resume', 'session'], env, projection, 10000, filesystem), []);
  assert.deepEqual(authorize(['exec', 'command'], env, projection, 10000, filesystem), []);
  assert.deepEqual(authorize(['--yolo'], env, projection, 10000, filesystem), []);
  assert.deepEqual(authorize(['--add-dir', '/other'], env, projection, 10000, filesystem), []);
  assert.deepEqual(authorize([], env, projection, 11501, filesystem), []);
  assert.deepEqual(authorize([], { ...env, AGENT_INFRA_CONTROL_GENERATION: 'other' }, projection, 10000, filesystem), []);
  assert.deepEqual(authorize([], env, { ...projection, directories: ['/task-workspace', dirs[1]] }, 10000, filesystem), []);
});
