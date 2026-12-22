import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { CLI_PATH } from '../../helpers.ts';

const hostEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !key.startsWith('AGENT_INFRA_CONTROL_')
  && !['AGENT_INFRA_SANDBOX', 'AGENT_INFRA_TASK_ID', 'AGENT_INFRA_RUNTIME_DIR'].includes(key)
)) as NodeJS.ProcessEnv;

function runCli(args: string[], env: NodeJS.ProcessEnv = hostEnv) {
  return spawnSync('node', [CLI_PATH, ...args], { encoding: 'utf8', env });
}

void test('ai task without subcommand prints USAGE and exits non-zero', () => {
  const out = runCli(['task']);
  assert.equal(out.status, 1);
  assert.match(out.stdout, /Usage: ai task <command>/);
  assert.match(out.stdout, /ls \[--all/);
  assert.match(out.stdout, /show \[--task <ref> \| -t <ref>\]/);
});

void test('public root help in a task-bound workspace preserves each command’s output and exit code', () => {
  const cliEnv = { ...hostEnv, NODE_NO_WARNINGS: '1' };
  const taskEnv = {
    ...cliEnv,
    AGENT_INFRA_SANDBOX: '1',
    AGENT_INFRA_TASK_ID: 'TASK-20261116-150024',
    AGENT_INFRA_CONTROL_GENERATION: 'generation-1',
    AGENT_INFRA_CONTROL_DIR: '/control',
    AGENT_INFRA_CONTROL_STATUS_DIR: '/status',
    AGENT_INFRA_RUNTIME_DIR: '/runtime'
  };

  const usageCommands = [
    ['task', 1], ['t', 1], ['sandbox', 1], ['s', 1], ['data', 1],
    ['agent-client', 0], ['decide', 1], ['merge', 1], ['cp', 1]
  ] as const;

  for (const [command, expectedStatus] of usageCommands) {
    const host = runCli([command], cliEnv);
    const bound = runCli([command], taskEnv);
    assert.match(`${host.stdout}${host.stderr}`, /Usage: ai /, `${command}: host usage`);
    assert.equal(host.status, expectedStatus, `${command}: host exit code`);
    assert.equal(bound.status, host.status, `${command}: exit code`);
    assert.equal(bound.stdout, host.stdout, `${command}: stdout`);
    assert.equal(bound.stderr, host.stderr, `${command}: stderr`);
  }
});

void test('ai task --help prints USAGE and exits zero', () => {
  const out = runCli(['task', '--help']);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /Usage: ai task <command>/);
});

void test('ai task ls --help prints subcommand USAGE', () => {
  const out = runCli(['task', 'ls', '--help']);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /Usage: ai task ls/);
});

void test('ai task show --help prints subcommand USAGE', () => {
  const out = runCli(['task', 'show', '--help']);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /Usage: ai task show/);
});

void test('ai task status --help prints subcommand USAGE', () => {
  const out = runCli(['task', 'status', '--help']);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /Usage: ai task status/);
});

void test('ai task log --help prints subcommand USAGE', () => {
  const out = runCli(['task', 'log', '--help']);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /Usage: ai task log/);
});

void test('ai task grep --help prints subcommand USAGE', () => {
  const out = runCli(['task', 'grep', '--help']);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /Usage: ai task grep/);
});

void test('ai task <unknown> reports error', () => {
  const out = runCli(['task', 'wat']);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /Unknown task command: wat/);
});

void test('top-level USAGE lists the task command under Commands', () => {
  const out = runCli(['help']);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /Usage: ai <command>/);
  assert.match(out.stdout, /^\s+task, t\s+Read-only views/m);
});
