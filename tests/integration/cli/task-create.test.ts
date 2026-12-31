import { taskWorkspaceProject, taskWorkspaceRoot } from '../../helpers.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { canonicalTaskCreateCandidate, validateTaskCreateCandidate } from '../../../lib/task/create.ts';
import { taskCreate } from '../../../lib/internal/task-create.ts';
import { createTask, type TaskCreateDependencies, type TaskCreateResult } from '../../../lib/task/create-service.ts';
import { platformResult } from '../../../lib/platform/types.ts';
import type { WorkflowWarningIntentResult } from '../../../lib/task/workflow-warning-intents.ts';
import { buildLifecycleFacts, recommendNext } from '../../../lib/task/capabilities.ts';
import { parseTaskQualification } from '../../../lib/task/qualification-audit.ts';
import { writeSandboxControlIdentitySentinel } from '../../../lib/sandbox/control/identity-sentinel.ts';
import { atomicWriteJson } from '../../../lib/sandbox/control/state.ts';
import { DEFAULT_SANDBOX_CONTROL_TIMING } from '../../../lib/sandbox/control/protocol.ts';
import { createTempDir } from '../../helpers.ts';

const internalCli = path.resolve('bin/internal-cli.ts');
const hostEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('AGENT_INFRA_CONTROL_')
    && key !== 'AGENT_INFRA_TASK_ID'
    && key !== 'AGENT_INFRA_RUNTIME_DIR'
    && key !== 'AGENT_INFRA_EXECUTOR_MANIFEST')
);

function homeEnvironment(root: string): NodeJS.ProcessEnv {
  return { HOME: root, USERPROFILE: root };
}

function fixture(): string {
  const root = createTempDir('agent-infra-task-create-cli-');
  fs.mkdirSync(path.join(taskWorkspaceRoot(root, root),  'active'), { recursive: true });
  fs.mkdirSync(path.join(root, '.agents', 'templates'), { recursive: true });
  fs.mkdirSync(path.join(root, '.agents', 'skills', 'create-task', 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({ project: taskWorkspaceProject(root), task: { shortIdLength: 2 }, platform: { type: null }, delivery: { remote: 'origin', baseRef: 'main' } }));
  fs.copyFileSync(path.resolve('.agents/templates/task.md'), path.join(root, '.agents', 'templates', 'task.md'));
  fs.copyFileSync(path.resolve('.agents/skills/create-task/config/verify.json'), path.join(root, '.agents', 'skills', 'create-task', 'config', 'verify.json'));
  return root;
}

function candidate() {
  return {
    version: 1,
    idempotencyKey: '12345678-1234-4123-8123-123456789abc',
    agent: 'codex',
    title: 'Create through internal CLI',
    type: 'feature',
    branchSlug: 'create-through-internal-cli',
    priority: 'Medium',
    effort: 'Low',
    description: 'Create a task through the deterministic host command.',
    taskInput: {
      sources: ['Integration test'], facts: [], constraints: [], decisions: [], alternatives: [],
      acceptanceCriteria: ['A task is persisted.'], openQuestions: []
    }
  };
}

function qualificationCandidate(alternativeCount = 2) {
  const base = candidate();
  return {
    ...base,
    title: 'Create a qualification-aware task through internal CLI',
    taskInput: {
      ...base.taskInput,
      constraints: ['Keep lifecycle routing deterministic.'],
      alternatives: Array.from({ length: alternativeCount }, (_, index) =>
        index === 0 ? 'Use the canonical task renderer.' : index === 1 ? 'Add a second qualification writer.' : `Candidate alternative ${index + 1}`)
    }
  };
}

void test('a locally created task remains progressable when Issue creation is blocked', async () => {
  const root = fixture();
  try {
    const created = await createTask(candidate(), {
      repoRoot: root,
      dependencies: {
        createIssue: () => Promise.resolve({
          ...platformResult('blocked', { error: { code: 'NETWORK_TIMEOUT', message: 'Issue creation timed out', retryable: true } }),
          task: { id: null, issueNumber: null }, issue: null
        }),
        addWarning: (): WorkflowWarningIntentResult => ({
          status: 'applied', changed: true, intent: 'add', taskId: null, entityId: null,
          before: null, after: null, warnings: [], operations: [], error: null
        })
      } satisfies Partial<TaskCreateDependencies>
    });
    assert.equal(created.status, 'degraded');
    assert.equal(created.warnings[0]?.code, 'ISSUE_CREATE_FAILED');
    assert.ok(created.task.id);
    assert.equal(fs.existsSync(path.join(taskWorkspaceRoot(root),  'active', created.task.id, 'task.md')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function waitForRequestAsync(requestsDir: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const request = fs.readdirSync(requestsDir).find((name) => name.endsWith('.json'));
    if (request) return request;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for a request in ${requestsDir}`);
}

async function runControlledTaskCreate(
  responseFor: (requestId: string) => object,
  options: { removeAcceptedMarkerAfterTerminal?: boolean } = {}
): Promise<{
  requestId: string;
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  const root = fixture();
  const input = path.join(root, 'candidate.json');
  const channelDir = path.join(root, 'control');
  const requestsDir = path.join(channelDir, 'requests');
  const responsesDir = path.join(channelDir, 'responses');
  const statusDir = path.join(root, 'status');
  const generation = 'task-create-test-generation';
  const controlRootId = 'a'.repeat(96);
  fs.writeFileSync(input, JSON.stringify(candidate()));
  fs.mkdirSync(requestsDir, { recursive: true });
  fs.mkdirSync(responsesDir);
  fs.mkdirSync(statusDir);
  const statusPath = path.join(statusDir, 'status.json');
  const brokerStatus = {
    version: 3,
    generation,
    broker: { pid: process.pid, startTime: 0, brokerId: 'task-create-test-broker' },
    state: 'healthy',
    reasonCode: null,
    activeRequestId: null,
    updatedAt: Date.now(),
    taskView: { state: 'not-applicable', taskId: null, observedSource: null, receipt: null, reasonCode: null }
  };
  atomicWriteJson(statusPath, brokerStatus);
  writeSandboxControlIdentitySentinel(statusDir, {
    version: 1,
    mode: 'branch-only',
    taskId: null,
    generation,
    controlRootId
  });
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', internalCli, 'task-create', '--input', input], {
    cwd: root,
    env: {
      ...hostEnvironment,
      ...homeEnvironment(root),
      AGENT_INFRA_SANDBOX: '1',
      AGENT_INFRA_CONTROL_GENERATION: generation,
      AGENT_INFRA_CONTROL_ROOT_ID: controlRootId,
      AGENT_INFRA_CONTROL_DIR: channelDir,
      AGENT_INFRA_CONTROL_STATUS_DIR: statusDir
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
  const result = new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
  const heartbeat = setInterval(() => atomicWriteJson(statusPath, { ...brokerStatus, updatedAt: Date.now() }), DEFAULT_SANDBOX_CONTROL_TIMING.controlTickMs);
  try {
    const requestName = await waitForRequestAsync(requestsDir, 10_000);
    const requestId = requestName.slice(0, -5);
    fs.writeFileSync(path.join(responsesDir, `${requestId}.accepted.json`), `${JSON.stringify({
      version: 2, id: requestId, phase: 'accepted', exitCode: null, stdout: '', stderr: '', error: null
    })}\n`);
    fs.writeFileSync(path.join(responsesDir, `${requestId}.json`), `${JSON.stringify(responseFor(requestId))}\n`);
    if (options.removeAcceptedMarkerAfterTerminal) {
      fs.rmSync(path.join(responsesDir, `${requestId}.accepted.json`));
    }
    return { requestId, exitCode: await result, stdout, stderr };
  } finally {
    clearInterval(heartbeat);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await result.catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

void test('task-create internal CLI persists a task and replays as no-op', () => {
  const root = fixture();
  const input = path.join(root, 'candidate.json');
  fs.writeFileSync(input, JSON.stringify(candidate()));
  try {
    const first = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', internalCli, 'task-create', '--input', input], {
      cwd: root, encoding: 'utf8', env: { ...hostEnvironment, ...homeEnvironment(root) }
    });
    assert.equal(first.status, 0, first.stderr || first.stdout);
    const applied = (JSON.parse(first.stdout) as TaskCreateResult);
    assert.equal(applied.status, 'applied');
    assert.equal(applied.task.state, 'active');
    assert.deepEqual(applied.operations.at(-1), { name: 'task:verify', status: 'pass', reasonCode: null });
    assert.match(applied.task.id!, /^TASK-\d{8}-\d{6}$/);
    assert.equal(fs.existsSync(path.join(taskWorkspaceRoot(root, root),  'active', applied.task.id!, 'task.md')), true);

    const second = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', internalCli, 'task-create', '--input', input], {
      cwd: root, encoding: 'utf8', env: { ...hostEnvironment, ...homeEnvironment(root) }
    });
    assert.equal(second.status, 0, second.stderr || second.stdout);
    const replayed = (JSON.parse(second.stdout) as TaskCreateResult);
    assert.equal(replayed.status, 'no-op');
    assert.equal(replayed.task.id, applied.task.id);
    assert.equal(replayed.task.state, 'active');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('task-create internal CLI keeps qualification tables separate and routes lifecycle facts', () => {
  const root = fixture();
  const input = path.join(root, 'candidate.json');
  fs.writeFileSync(input, JSON.stringify(qualificationCandidate()));
  try {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', internalCli, 'task-create', '--input', input], {
      cwd: root, encoding: 'utf8', env: { ...hostEnvironment, ...homeEnvironment(root) }
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const taskId = (JSON.parse(result.stdout) as TaskCreateResult).task.id!;
    const taskDir = path.join(taskWorkspaceRoot(root, root),  'active', taskId);
    const content = fs.readFileSync(path.join(taskDir, 'task.md'), 'utf8');
    const qualification = parseTaskQualification(content);
    assert.equal(qualification.ok, true);
    if (!qualification.ok) return;
    assert.deepEqual(qualification.qualification.constraints.map((row) => row.constraintId), ['C-1']);
    assert.deepEqual(qualification.qualification.candidates.map((row) => row.candidateId), ['A', 'B']);
    const facts = buildLifecycleFacts(taskDir, content);
    assert.equal(facts.ok, true);
    if (facts.ok) assert.equal(recommendNext(facts.facts).action, 'analysis');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('task-create internal CLI parses and routes 27 and 50 qualification candidates', () => {
  for (const alternativeCount of [27, 50]) {
    const root = fixture();
    const input = path.join(root, 'candidate.json');
    fs.writeFileSync(input, JSON.stringify(qualificationCandidate(alternativeCount)));
    try {
      const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', internalCli, 'task-create', '--input', input], {
        cwd: root, encoding: 'utf8', env: { ...hostEnvironment, ...homeEnvironment(root) }
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const taskId = (JSON.parse(result.stdout) as TaskCreateResult).task.id!;
      const taskDir = path.join(taskWorkspaceRoot(root, root),  'active', taskId);
      const content = fs.readFileSync(path.join(taskDir, 'task.md'), 'utf8');
      const qualification = parseTaskQualification(content);
      assert.equal(qualification.ok, true);
      if (!qualification.ok) continue;
      const ids = qualification.qualification.candidates.map((row) => row.candidateId);
      assert.equal(ids.length, alternativeCount);
      assert.equal(new Set(ids).size, alternativeCount);
      assert.equal(ids[26], 'AA');
      if (alternativeCount === 50) assert.equal(ids[49], 'AX');
      const facts = buildLifecycleFacts(taskDir, content);
      assert.equal(facts.ok, true);
      if (facts.ok) assert.equal(recommendNext(facts.facts).action, 'analysis');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

void test('task-create internal CLI rejects an invalid qualification template before active publication', () => {
  const root = fixture();
  const input = path.join(root, 'candidate.json');
  fs.writeFileSync(input, JSON.stringify(qualificationCandidate()));
  const templatePath = path.join(root, '.agents', 'templates', 'task.md');
  const template = fs.readFileSync(templatePath, 'utf8');
  fs.writeFileSync(templatePath, template.replace(
    '| candidate_id | statement | status | constraint_ids | impact | evidence |',
    '| candidate_id | statement | status | constraint_ids | impact |'
  ));
  try {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', internalCli, 'task-create', '--input', input], {
      cwd: root, encoding: 'utf8', env: { ...hostEnvironment, ...homeEnvironment(root) }
    });
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.equal((JSON.parse(result.stdout) as TaskCreateResult).error!.code, 'TASK_CREATE_QUALIFICATION_INVALID');
    assert.deepEqual(fs.readdirSync(path.join(taskWorkspaceRoot(root, root),  'active')), []);
    assert.equal(fs.existsSync(path.join(taskWorkspaceRoot(root, root),  'active', '.short-ids.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('task-create marks transport-preceding candidate schema rejection as unaccepted and repairable', () => {
  const root = fixture();
  const input = path.join(root, 'candidate.json');
  fs.writeFileSync(input, JSON.stringify({ ...candidate(), unexpected: true }));
  try {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', internalCli, 'task-create', '--input', input], {
      cwd: root, encoding: 'utf8', env: { ...hostEnvironment, ...homeEnvironment(root) }
    });
    assert.equal(result.status, 1, result.stderr || result.stdout);
    const payload = (JSON.parse(result.stdout) as TaskCreateResult);
    assert.equal(payload.status, 'failed');
    assert.equal(payload.error!.code, 'TASK_CREATE_PAYLOAD_INVALID');
    assert.deepEqual(payload.control, {
      requestId: null,
      accepted: false,
      recovery: 'new-request-id'
    });
    assert.deepEqual(fs.readdirSync(path.join(taskWorkspaceRoot(root, root),  'active')), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('task-create file read failure does not become an unaccepted schema rejection', async () => {
  const root = fixture();
  const input = path.join(root, 'candidate.json');
  fs.writeFileSync(input, JSON.stringify(candidate()));
  const originalLstat = fs.lstatSync;
  const originalWrite = Reflect.get<typeof process.stdout, 'write'>(process.stdout, 'write');
  const originalExitCode = process.exitCode;
  let stdout = '';
  try {
    function mockLstat(filePath: fs.PathLike, options?: undefined): fs.Stats;
    function mockLstat(filePath: fs.PathLike, options?: fs.StatSyncOptions & { bigint?: false; throwIfNoEntry: false }): fs.Stats | undefined;
    function mockLstat(filePath: fs.PathLike, options: fs.StatSyncOptions & { bigint: true; throwIfNoEntry: false }): fs.BigIntStats | undefined;
    function mockLstat(filePath: fs.PathLike, options?: fs.StatSyncOptions & { bigint?: false }): fs.Stats;
    function mockLstat(filePath: fs.PathLike, options: fs.StatSyncOptions & { bigint: true }): fs.BigIntStats;
    function mockLstat(filePath: fs.PathLike, options: fs.StatSyncOptions & { bigint: boolean; throwIfNoEntry?: false }): fs.Stats | fs.BigIntStats;
    function mockLstat(filePath: fs.PathLike, options?: fs.StatSyncOptions): fs.Stats | fs.BigIntStats | undefined;
    function mockLstat(filePath: fs.PathLike, options?: fs.StatSyncOptions): fs.Stats | fs.BigIntStats | undefined {
      const stat = originalLstat(filePath, options);
      if (path.resolve(String(filePath)) === input) fs.unlinkSync(input);
      return stat;
    }
    Object.assign(fs, { lstatSync: mockLstat } satisfies Pick<typeof fs, 'lstatSync'>);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout += String(chunk);
      return true;
    });
    await taskCreate(['--input', input]);
    const payload = (JSON.parse(stdout) as TaskCreateResult);
    assert.equal(process.exitCode, 1);
    assert.equal(payload.status, 'failed');
    assert.equal(payload.error!.code, 'ENOENT');
    assert.equal('control' in payload, false);
  } finally {
    Object.assign(fs, { lstatSync: originalLstat });
    process.stdout.write = originalWrite;
    process.exitCode = originalExitCode;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('task-create preserves controlled candidate content without changing the raw candidate digest', () => {
  const root = fixture();
  const input = path.join(root, 'candidate.json');
  const raw = {
    ...candidate(),
    title: 'Optical detail `@2x`',
    description: 'Description `@2x`; contact test@example.com; mention @alice; URL https://example.com/@2x',
    taskInput: {
      sources: ['source `@2x`'],
      facts: ['fact `@2x`'],
      constraints: ['constraint `@2x`'],
      decisions: ['decision `@2x`'],
      alternatives: ['alternative `@2x`'],
      acceptanceCriteria: ['acceptance `@2x`'],
      openQuestions: ['question `@2x`']
    }
  };
  const expectedDigest = createHash('sha256')
    .update(canonicalTaskCreateCandidate(validateTaskCreateCandidate(raw)))
    .digest('hex');
  fs.writeFileSync(input, JSON.stringify(raw));
  try {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', internalCli, 'task-create', '--input', input], {
      cwd: root, encoding: 'utf8', env: { ...hostEnvironment, ...homeEnvironment(root) }
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const taskId = (JSON.parse(result.stdout) as TaskCreateResult).task.id!;
    const task = fs.readFileSync(path.join(taskWorkspaceRoot(root, root),  'active', taskId, 'task.md'), 'utf8');
    assert.match(task, /^# 任务：Optical detail `@2x`$/m);
    assert.match(task, /Description `@2x`; contact test@example.com; mention @alice; URL https:\/\/example\.com\/@2x/);
    for (const field of ['source', 'fact', 'constraint', 'decision', 'alternative', 'acceptance', 'question']) {
      assert.match(task, new RegExp('^- ' + field + ' `@2x`$', 'm'));
    }
    assert.match(task, new RegExp(`^task_create_candidate_digest: ${expectedDigest}$`, 'm'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('task-create internal CLI rejects symbolic-link input without writing', () => {
  const root = fixture();
  const real = path.join(root, 'candidate.json');
  const linked = path.join(root, 'candidate-link.json');
  fs.writeFileSync(real, JSON.stringify(candidate()));
  fs.symlinkSync(real, linked);
  try {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', internalCli, 'task-create', '--input', linked], {
      cwd: root, encoding: 'utf8', env: { ...hostEnvironment, ...homeEnvironment(root) }
    });
    assert.equal(result.status, 1);
    assert.equal((JSON.parse(result.stdout) as TaskCreateResult).error!.code, 'TASK_CREATE_INPUT_INVALID');
    assert.deepEqual(fs.readdirSync(path.join(taskWorkspaceRoot(root, root),  'active')), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('task-create internal CLI returns controlled recovery evidence when the broker is unavailable', () => {
  const root = fixture();
  const input = path.join(root, 'candidate.json');
  const statusDir = path.join(root, 'status');
  const generation = 'controlled-generation';
  const controlRootId = 'a'.repeat(96);
  fs.writeFileSync(input, JSON.stringify(candidate()));
  fs.mkdirSync(statusDir);
  writeSandboxControlIdentitySentinel(statusDir, {
    version: 1, mode: 'branch-only', taskId: null, generation, controlRootId
  });
  try {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', internalCli, 'task-create', '--input', input], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...hostEnvironment,
        AGENT_INFRA_SANDBOX: '1',
        AGENT_INFRA_CONTROL_GENERATION: generation,
        AGENT_INFRA_CONTROL_ROOT_ID: controlRootId,
        AGENT_INFRA_CONTROL_DIR: path.join(root, 'control'),
        AGENT_INFRA_CONTROL_STATUS_DIR: statusDir
      }
    });
    assert.equal(result.status, 2, result.stderr || result.stdout);
    const payload = (JSON.parse(result.stdout) as TaskCreateResult);
    assert.equal(payload.status, 'blocked');
    assert.equal(payload.error!.code, 'SANDBOX_CONTROL_BROKER_UNAVAILABLE');
    assert.deepEqual(payload.control, {
      requestId: null,
      accepted: false,
      recovery: 'new-request-id'
    });
    assert.deepEqual(fs.readdirSync(path.join(taskWorkspaceRoot(root, root),  'active')), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('task-create preserves accepted evidence for a broker result-unknown terminal', async () => {
  const result = await runControlledTaskCreate((requestId) => ({
    version: 2, id: requestId, phase: 'rejected', exitCode: null, stdout: '',
    stderr: 'SANDBOX_CONTROL_RESULT_UNKNOWN: accepted execution ended without a provable result\n',
    error: { code: 'SANDBOX_CONTROL_RESULT_UNKNOWN', message: 'SANDBOX_CONTROL_RESULT_UNKNOWN: result unknown', retryable: false }
  }));
  assert.equal(result.exitCode, 1, result.stderr || result.stdout);
  const payload = (JSON.parse(result.stdout) as TaskCreateResult);
  assert.equal(payload.error!.code, 'SANDBOX_CONTROL_RESULT_UNKNOWN');
  assert.deepEqual(payload.control, {
    requestId: result.requestId,
    accepted: true,
    recovery: 'same-request-id'
  });
});

void test('task-create preserves accepted evidence when an accepted terminal response is invalid', async () => {
  const result = await runControlledTaskCreate((requestId) => ({
    version: 2, id: requestId, phase: 'completed', exitCode: 0, stdout: '', stderr: '', error: null,
    outputState: 'available', payload: null
  }), { removeAcceptedMarkerAfterTerminal: true });
  assert.equal(result.exitCode, 1, result.stderr || result.stdout);
  const payload = (JSON.parse(result.stdout) as TaskCreateResult);
  assert.equal(payload.error!.code, 'SANDBOX_CONTROL_RESPONSE_INVALID');
  assert.deepEqual(payload.control, {
    requestId: result.requestId,
    accepted: true,
    recovery: 'same-request-id'
  });
});
