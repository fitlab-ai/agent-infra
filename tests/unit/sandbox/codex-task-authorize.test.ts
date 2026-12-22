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
  for (const args of [
    ['-m', 'gpt-6.1-terra', '-c', 'model_reasoning_effort=high', '-c', 'service_tier=fast'],
    ['-m', 'gpt-6.2-sol', '-c', 'model_reasoning_effort=medium', '-c', 'service_tier=fast'],
    ['-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort=medium', '-c', 'service_tier=standard'],
    ['-m', 'gpt-6.1-terra', '-c', 'model_reasoning_effort=high'],
    ['-m', 'gpt-6.2-sol', '-c', 'model_reasoning_effort=medium'],
  ]) assert.deepEqual(authorize(args, env, projection, 10000, filesystem), dirs, args.join(' '));
  for (const args of [
    ['-c', 'sandbox_mode=workspace-write'], ['-c', 'approval_policy=never'],
    ['-c', 'sandbox_workspace_write.network_access=true'], ['--sandbox', 'workspace-write'],
    ['--ask-for-approval', 'never'], ['-c', 'model_reasoning_effort=low'],
    ['-c', 'service_tier=unknown'], ['-c', 'service_tier=fast', '-c', 'service_tier=fast'],
    ['-c', 'service_tier=fast', '-c', 'service_tier=standard'],
    ['-c', 'model_reasoning_effort=high', '-c', 'model_reasoning_effort=medium'],
    ['-c', 'model_reasoning_effort=high', 'resume', 'session'], ['-c'],
  ]) assert.deepEqual(authorize(args, env, projection, 10000, filesystem), [], args.join(' '));
  assert.deepEqual(authorize(['inspect the task'], env, projection, 10000, filesystem), dirs);
  assert.deepEqual(authorize(['resume', 'session'], env, projection, 10000, filesystem), []);
  assert.deepEqual(authorize(['exec', 'command'], env, projection, 10000, filesystem), []);
  assert.deepEqual(authorize(['--yolo'], env, projection, 10000, filesystem), []);
  assert.deepEqual(authorize(['--add-dir', '/other'], env, projection, 10000, filesystem), []);
  assert.deepEqual(authorize([], env, projection, 11501, filesystem), []);
  assert.deepEqual(authorize([], { ...env, AGENT_INFRA_CONTROL_GENERATION: 'other' }, projection, 10000, filesystem), []);
  assert.deepEqual(authorize([], env, { ...projection, directories: ['/task-workspace', dirs[1]] }, 10000, filesystem), []);
});
