import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { createTempDir, INTERNAL_CLI_PATH } from '../../helpers.ts';
import type { NextStepCommand } from '../../../lib/agent-clients/next-steps.ts';
import type { getAgentClientModelSelection } from '../../../lib/agent-clients/registry.ts';

type NextStepsOutput = { status: 'rendered'; changed: false; commands: readonly NextStepCommand[]; diagnostics: readonly unknown[]; error: null };
type ErrorOutput = { error: { code: string; message: string } };
type ModelSelectionOutput = { context: ReturnType<typeof getAgentClientModelSelection> };

function canonical(enabled: readonly string[]) {
  return ['claude-code', 'codex', 'antigravity-cli', 'opencode', 'traecli'].map((id) => ({
    id,
    enabled: enabled.includes(id),
    installInSandbox: false
  }));
}

function fixture(config: unknown): string {
  const root = createTempDir('agent-client-next-steps-');
  fs.mkdirSync(path.join(root, '.agents'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.agents', '.airc.json'),
    typeof config === 'string' ? config : `${JSON.stringify(config, null, 2)}\n`
  );
  return root;
}

function run(root: string, args: string[]) {
  return spawnSync(
    process.execPath,
    [INTERNAL_CLI_PATH, 'agent-client', 'next-steps', ...args],
    { cwd: root, encoding: 'utf8' }
  );
}

void test('agent-client next-steps renders enabled built-ins and selected custom tools in text and JSON', () => {
  const root = fixture({
    project: 'demo',
    agentClients: canonical(['codex', 'antigravity-cli']),
    sandbox: {
      tools: {
        ids: ['acme'],
        definitions: {
          acme: {
            name: 'Acme',
            invoke: 'acme ${projectName}:${skillName}'
          }
        }
      }
    }
  });

  const text = run(root, ['--skill', 'review-code', '--task-ref', '16']);
  assert.equal(text.status, 0, text.stderr);
  assert.equal(
    text.stdout,
    '  - Codex: $review-code --task 16\n'
      + '  - Antigravity CLI: /review-code --task 16\n'
      + '  - Acme: acme demo:review-code --task 16\n'
  );
  assert.equal(text.stderr, '');

  const json = run(root, [
    '--skill', 'review-code',
    '--task-ref', 'TASK-20260718-232501',
    '--format', 'json'
  ]);
  assert.equal(json.status, 0, json.stderr);
  const payload = JSON.parse(json.stdout) as NextStepsOutput;
  assert.equal(payload.status, 'rendered');
  assert.equal(payload.changed, false);
  assert.equal(payload.commands.length, 3);
  assert.equal(payload.commands[0]!.command, '$review-code --task TASK-20260718-232501');
  assert.deepEqual(payload.diagnostics, []);
  assert.equal(payload.error, null);

  const versioned = run(root, [
    '--skill', 'post-release',
    '--task-ref', '16',
    '--version', '1.2.3'
  ]);
  assert.equal(versioned.status, 0, versioned.stderr);
  assert.equal(
    versioned.stdout,
    '  - Codex: $post-release 16 1.2.3\n'
      + '  - Antigravity CLI: /post-release 16 1.2.3\n'
      + '  - Acme: acme demo:post-release 16 1.2.3\n'
  );
});

void test('agent-client next-steps fails closed for legacy selection and preserves empty output semantics', () => {
  const legacy = fixture({ project: 'demo', tuis: ['opencode'], sandbox: { tools: { ids: [], definitions: {} } } });
  const legacyResult = run(legacy, ['--skill', 'commit']);
  assert.equal(legacyResult.status, 1);
  assert.equal((JSON.parse(legacyResult.stdout) as ErrorOutput).error.code, 'MISSING_AGENT_CLIENT');

  const empty = fixture({ project: 'demo', agentClients: canonical([]), sandbox: { tools: { ids: [], definitions: {} } } });
  const emptyResult = run(empty, ['--skill', 'commit']);
  assert.equal(emptyResult.status, 0, emptyResult.stderr);
  assert.equal(emptyResult.stdout, '');
});

void test('agent-client next-steps reports custom diagnostics without hiding valid commands', () => {
  const root = fixture({
    project: 'demo',
    agentClients: canonical(['codex']),
    sandbox: {
      tools: {
        ids: ['bad', 'good'],
        definitions: {
          bad: { name: 'Bad', invoke: 'bad ${unknown} ${skillName}' },
          good: { name: 'Good', invoke: 'good ${skillName}' }
        }
      }
    }
  });
  const result = run(root, ['--skill', 'commit']);

  assert.equal(result.status, 0);
  assert.equal(result.stdout, '  - Codex: $commit\n  - Good: good commit\n');
  assert.match(result.stderr, /INVALID_CUSTOM_TOOL_INVOCATION_PLACEHOLDER at sandbox\.tools\.definitions\.bad\.invoke/);
});

void test('agent-client next-steps includes selected custom tools when built-in clients are disabled', () => {
  const root = fixture({
    project: 'demo',
    agentClients: canonical([]),
    sandbox: {
      tools: {
        ids: ['beta', 'acme'],
        definitions: {
          acme: { name: 'Acme', invoke: 'acme ${skillName}' },
          beta: { name: 'Beta', invoke: 'beta ${skillName}' },
          unused: { name: 'Unused', invoke: 'unused ${skillName}' }
        }
      }
    }
  });
  const result = run(root, ['--skill', 'plan-task', '--task-ref', '03']);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '  - Beta: beta plan-task --task 03\n  - Acme: acme plan-task --task 03\n');
});

void test('agent-client next-steps fails closed for invalid config and arguments', () => {
  for (const [root, args, code] of [
    [fixture('{'), ['--skill', 'commit'], 'AGENT_CLIENT_CONFIG_INVALID'],
    [fixture({ project: 'demo', agentClients: [] }), ['--skill', 'commit'], 'MISSING_AGENT_CLIENT'],
    [fixture({ project: 'demo', agentClients: canonical([]) }), ['--unknown'], 'AGENT_CLIENT_PAYLOAD_INVALID'],
    [fixture({ project: 'demo', agentClients: canonical([]) }), ['--skill', 'commit', '--skill', 'test'], 'AGENT_CLIENT_PAYLOAD_INVALID'],
    [fixture({ project: 'demo', agentClients: canonical([]) }), ['--skill', 'commit', '--version', '1.2.3', '--version', '1.2.4'], 'AGENT_CLIENT_PAYLOAD_INVALID'],
    [fixture({ project: 'demo', agentClients: canonical([]) }), ['--skill', 'commit', '--version'], 'AGENT_CLIENT_PAYLOAD_INVALID'],
    [fixture({ project: 'demo', agentClients: canonical([]) }), ['--skill', 'commit', '--version', 'v1.2.3'], 'AGENT_CLIENT_RENDER_INVALID']
  ] as const) {
    const result = run(root, [...args]);
    assert.equal(result.status, 1);
    assert.equal((JSON.parse(result.stdout) as ErrorOutput).error.code, code);
  }
});

void test('agent-client next-steps preserves help priority and first argument error', () => {
  const root = fixture({ project: 'demo', agentClients: canonical([]) });
  const help = spawnSync(
    process.execPath,
    [INTERNAL_CLI_PATH, 'agent-client', '--help', '--unknown'],
    { cwd: root, encoding: 'utf8' }
  );
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stdout, 'Usage: agent-infra-internal agent-client <next-steps|model-selection> [options]\n');

  const invalidFormat = run(root, ['--skill', 'commit', '--format', 'yaml', '--unknown']);
  assert.equal(invalidFormat.status, 1);
  assert.deepEqual((JSON.parse(invalidFormat.stdout) as ErrorOutput).error, {
    code: 'AGENT_CLIENT_PAYLOAD_INVALID',
    message: "format must be 'text' or 'json'"
  });
});

void test('agent-client model-selection labels host-only guidance without inventing a catalog', () => {
  const root = fixture({ project: 'demo', agentClients: canonical(['claude-code']) });
  const result = spawnSync(
    process.execPath,
    [INTERNAL_CLI_PATH, 'agent-client', 'model-selection', '--client', 'claude-code', '--format', 'json'],
    { cwd: root, encoding: 'utf8' }
  );
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout) as ModelSelectionOutput;
  assert.equal(payload.context.kind, 'interactive-only');
  assert.equal(payload.context.command, '/model');
  assert.equal('models' in payload.context, false);
});
