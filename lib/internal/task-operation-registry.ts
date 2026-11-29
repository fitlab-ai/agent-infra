import fs from 'node:fs';

import {
  accessSandboxTaskView,
  taskViewFromStatus,
  type SandboxTaskView,
  type TaskViewAccessEffect
} from '../sandbox/control/task-view.ts';
import { resolveTaskRef } from '../task/resolve-ref.ts';
import {
  PUBLIC_CLI_COMMAND_ALIASES,
  PUBLIC_CLI_SELECTOR_ALIASES,
  internalRouteSelector
} from './cli-route-inventory.ts';
import { hasSandboxControlMarker, sandboxTaskMarkerState } from '../sandbox/environment.ts';
export { resolveSandboxControlTransport } from '../sandbox/environment.ts';

export type TaskOperationDispatcher = 'public' | 'internal';
export type TaskOperationScope = 'task-bound' | 'non-task' | 'conditional';
export type TaskOperationEffect = TaskViewAccessEffect;
export type TaskRefSource = 'argv' | 'environment' | 'none' | 'delegated' | 'input';

export type TaskOperationDescriptor = Readonly<{
  dispatcher: TaskOperationDispatcher;
  command: string;
  selector: string | null;
  scope: TaskOperationScope;
  effect: TaskOperationEffect;
  taskRefSource: TaskRefSource;
  guardBeforeImport: true;
}>;

type TaskRefResolver = (command: string, args: readonly string[]) => string | null;

const descriptor = (
  dispatcher: TaskOperationDispatcher,
  command: string,
  selector: string | null,
  scope: TaskOperationScope,
  effect: TaskOperationEffect,
  taskRefSource: TaskRefSource = scope === 'non-task' ? 'none' : 'argv'
): TaskOperationDescriptor => ({ dispatcher, command, selector, scope, effect, taskRefSource, guardBeforeImport: true });

const noArgsDiagnostic = (command: string): TaskOperationDescriptor =>
  descriptor('public', command, null, 'non-task', 'diagnostic', 'none');

function internalTaskRoutes(): TaskOperationDescriptor[] {
  return [
    descriptor('internal', 'task-create', 'input', 'conditional', 'progress'),
    descriptor('internal', 'task-qualification', 'proposal', 'task-bound', 'progress'),
    descriptor('internal', 'task-qualification', 'confirm', 'task-bound', 'progress'),
    descriptor('internal', 'task-qualification', 'supersede', 'task-bound', 'progress'),
    descriptor('internal', 'task-qualification', 'revoke', 'task-bound', 'progress'),
    descriptor('internal', 'sandbox-control', 'serve', 'non-task', 'progress', 'none'),
    descriptor('internal', 'sandbox-control', 'execute', 'non-task', 'progress', 'none'),
    descriptor('internal', 'sandbox-control', 'recover', 'conditional', 'recovery', 'delegated'),
    descriptor('internal', 'sandbox-control', 'client', 'conditional', 'progress', 'delegated'),
    descriptor('internal', 'agent-client', 'next-steps', 'non-task', 'diagnostic', 'none'),
    descriptor('internal', 'agent-client', 'model-selection', 'non-task', 'diagnostic', 'none'),
    descriptor('internal', 'git-workflow', 'inspect', 'conditional', 'diagnostic'),
    descriptor('internal', 'git-workflow', 'preview-tree', 'conditional', 'diagnostic'),
    descriptor('internal', 'git-workflow', 'snapshot', 'conditional', 'diagnostic'),
    descriptor('internal', 'git-workflow', 'compare-trees', 'conditional', 'diagnostic'),
    descriptor('internal', 'git-workflow', 'commit', 'task-bound', 'progress', 'input'),
    descriptor('internal', 'git-workflow', 'push-rebased', 'task-bound', 'remote-write'),
    descriptor('internal', 'task-delivery', 'deliver', 'task-bound', 'remote-write'),
    descriptor('internal', 'release-workflow', 'inspect', 'non-task', 'diagnostic', 'none'),
    descriptor('internal', 'release-workflow', 'prepare', 'non-task', 'progress', 'none'),
    descriptor('internal', 'release-workflow', 'publish', 'non-task', 'remote-write', 'none'),
    descriptor('internal', 'release-workflow', 'post-prepare', 'non-task', 'progress', 'none'),
    descriptor('internal', 'release-workflow', 'post-publish', 'non-task', 'remote-write', 'none'),
    descriptor('internal', 'platform-release-notes', 'context', 'non-task', 'diagnostic', 'none'),
    descriptor('internal', 'platform-release-notes', 'stage', 'non-task', 'artifact-write', 'none'),
    descriptor('internal', 'platform-release-notes', 'publish', 'non-task', 'remote-write', 'none'),
    descriptor('internal', 'platform-security', 'read', 'non-task', 'diagnostic', 'none'),
    descriptor('internal', 'platform-security', 'dismiss', 'non-task', 'remote-write', 'none'),
    descriptor('internal', 'platform-metadata', 'init-labels', 'non-task', 'remote-write', 'none'),
    descriptor('internal', 'platform-metadata', 'init-milestones', 'non-task', 'remote-write', 'none'),
    descriptor('internal', 'platform-context', 'resolve', 'non-task', 'diagnostic', 'none'),
    descriptor('internal', 'platform-comment', 'list', 'non-task', 'diagnostic', 'none'),
    descriptor('internal', 'platform-comment', 'recover', 'non-task', 'recovery', 'none'),
    descriptor('internal', 'platform-comment', 'owner', 'task-bound', 'diagnostic'),
    descriptor('internal', 'platform-comment', 'backfill', 'task-bound', 'remote-write'),
    descriptor('internal', 'platform-comment', 'stage-summary', 'task-bound', 'artifact-write'),
    descriptor('internal', 'platform-comment', 'sync', 'task-bound', 'remote-write'),
    descriptor('internal', 'platform-issue', 'inspect', 'task-bound', 'diagnostic'),
    descriptor('internal', 'platform-issue', 'create', 'task-bound', 'remote-write'),
    descriptor('internal', 'platform-issue', 'bind', 'task-bound', 'remote-write'),
    descriptor('internal', 'platform-issue', 'sync', 'task-bound', 'remote-write'),
    descriptor('internal', 'platform-pr', 'inspect', 'task-bound', 'diagnostic'),
    descriptor('internal', 'platform-pr', 'summary-context', 'task-bound', 'diagnostic'),
    descriptor('internal', 'platform-pr', 'resolve-external', 'task-bound', 'remote-write'),
    descriptor('internal', 'platform-pr', 'create', 'task-bound', 'remote-write'),
    descriptor('internal', 'platform-pr', 'bind', 'task-bound', 'remote-write'),
    descriptor('internal', 'platform-pr', 'skip', 'task-bound', 'progress'),
    descriptor('internal', 'platform-pr', 'sync', 'task-bound', 'remote-write'),
    descriptor('internal', 'platform-pr', 'change-report', 'task-bound', 'remote-write'),
    descriptor('internal', 'platform-pr', 'summary-sync', 'task-bound', 'remote-write'),
    descriptor('internal', 'platform-pr', 'sync-in-labels', 'non-task', 'remote-write', 'none'),
    descriptor('internal', 'platform-pr', 'sync-watch-in-labels', 'task-bound', 'remote-write'),
    descriptor('internal', 'platform-pr-review', 'inspect', 'non-task', 'diagnostic', 'none'),
    descriptor('internal', 'platform-pr-review', 'list', 'non-task', 'diagnostic', 'none'),
    descriptor('internal', 'platform-pr-review', 'publish-pr', 'non-task', 'remote-write', 'none'),
    descriptor('internal', 'platform-pr-review', 'publish-task', 'task-bound', 'remote-write'),
    descriptor('internal', 'pr-review-grade', 'decide', 'non-task', 'diagnostic', 'none'),
    descriptor('internal', 'pr-review-grade', 'resolve-host', 'non-task', 'diagnostic', 'none'),
    descriptor('internal', 'pr-review-grade', 'verify-artifact', 'non-task', 'diagnostic', 'none'),
    descriptor('internal', 'platform-checks', 'inspect', 'conditional', 'diagnostic'),
    descriptor('internal', 'platform-checks', 'watch', 'conditional', 'diagnostic'),
    descriptor('internal', 'platform-checks', 'resolve-run', 'conditional', 'diagnostic'),
    descriptor('internal', 'platform-checks', 'logs', 'conditional', 'diagnostic'),
    descriptor('internal', 'task-context', 'resolve', 'task-bound', 'diagnostic'),
    descriptor('internal', 'task-workspace', 'resolve', 'non-task', 'diagnostic', 'none'),
    descriptor('internal', 'task-ledger', 'decision-next-id', 'task-bound', 'diagnostic'),
    descriptor('internal', 'task-ledger', 'stage-status', 'task-bound', 'diagnostic'),
    descriptor('internal', 'task-ledger', 'finding-upsert', 'task-bound', 'progress'),
    descriptor('internal', 'task-ledger', 'finding-respond', 'task-bound', 'progress'),
    descriptor('internal', 'task-ledger', 'finding-review', 'task-bound', 'progress'),
    descriptor('internal', 'task-ledger', 'decision-upsert', 'task-bound', 'progress'),
    descriptor('internal', 'task-ledger', 'rework-intent-upsert', 'task-bound', 'progress'),
    descriptor('internal', 'task-ledger', 'rework-intent-rebuild', 'task-bound', 'progress'),
    descriptor('internal', 'task-warning', 'list', 'task-bound', 'diagnostic'),
    descriptor('internal', 'task-warning', 'add', 'task-bound', 'progress'),
    descriptor('internal', 'task-warning', 'set-status', 'task-bound', 'progress'),
    descriptor('internal', 'task-activity', 'pr-review-inspect', 'task-bound', 'diagnostic'),
    descriptor('internal', 'task-activity', 'pr-review-start', 'task-bound', 'progress'),
    descriptor('internal', 'task-activity', 'pr-review-complete', 'task-bound', 'progress'),
    descriptor('internal', 'task-activity', 'pr-review-terminate', 'task-bound', 'progress'),
    descriptor('internal', 'task-artifact', 'inspect', 'task-bound', 'diagnostic'),
    descriptor('internal', 'task-artifact', 'init', 'task-bound', 'artifact-write'),
    descriptor('internal', 'task-artifact', 'preflight', 'task-bound', 'artifact-write'),
    descriptor('internal', 'task-artifact', 'finalize-local', 'task-bound', 'artifact-write'),
    descriptor('internal', 'task-review', 'preflight', 'task-bound', 'artifact-write'),
    descriptor('internal', 'task-review', 'finalize-summary', 'task-bound', 'progress'),
    descriptor('internal', 'task-event', 'event', 'task-bound', 'progress'),
    descriptor('internal', 'task-lifecycle', 'intent', 'task-bound', 'progress'),
    descriptor('internal', 'task-finalization', 'complete', 'task-bound', 'recovery'),
    descriptor('internal', 'task-platform-recovery', 'inspect', 'task-bound', 'diagnostic'),
    descriptor('internal', 'task-platform-recovery', 'recover', 'task-bound', 'recovery'),
    descriptor('internal', 'task-short-id', 'list', 'conditional', 'diagnostic'),
    descriptor('internal', 'task-short-id', 'list-verify', 'conditional', 'diagnostic'),
    descriptor('internal', 'task-short-id', 'alloc', 'task-bound', 'progress'),
    descriptor('internal', 'task-short-id', 'release', 'task-bound', 'progress'),
    descriptor('internal', 'task-short-id', 'resolve', 'task-bound', 'progress'),
    descriptor('internal', 'task-snapshot', 'snapshot', 'conditional', 'diagnostic'),
    descriptor('internal', 'task-verify', 'event', 'task-bound', 'terminal-verdict'),
    descriptor('internal', 'task-validate', 'snapshot', 'conditional', 'diagnostic'),
    descriptor('internal', 'task-validate', 'inplace', 'task-bound', 'progress'),
    descriptor('internal', 'manual-validation', 'transaction', 'task-bound', 'remote-write')
  ];
}

function publicTaskRoutes(): TaskOperationDescriptor[] {
  return [
    // Empty argv diagnostics are distinct from selectors accepted by command handlers.
    noArgsDiagnostic('agent-client'),
    descriptor('public', 'agent-client', 'list', 'non-task', 'diagnostic', 'none'),
    descriptor('public', 'agent-client', 'status', 'non-task', 'diagnostic', 'none'),
    descriptor('public', 'agent-client', 'enable', 'non-task', 'progress', 'none'),
    descriptor('public', 'agent-client', 'disable', 'non-task', 'progress', 'none'),
    descriptor('public', 'agent-client', 'configure', 'non-task', 'progress', 'none'),
    descriptor('public', 'cp', 'cp', 'non-task', 'remote-write', 'none'),
    noArgsDiagnostic('data'),
    descriptor('public', 'data', 'capture', 'non-task', 'diagnostic', 'none'),
    descriptor('public', 'data', 'verify', 'non-task', 'diagnostic', 'none'),
    descriptor('public', 'data', 'audit', 'non-task', 'diagnostic', 'none'),
    descriptor('public', 'data', 'repair', 'non-task', 'progress', 'none'),
    descriptor('public', 'data', 'export', 'non-task', 'diagnostic', 'none'),
    noArgsDiagnostic('decide'),
    descriptor('public', 'decide', 'decide', 'task-bound', 'progress'),
    descriptor('public', 'help', 'help', 'non-task', 'diagnostic', 'none'),
    descriptor('public', 'version', 'version', 'non-task', 'diagnostic', 'none'),
    descriptor('public', 'init', 'init', 'non-task', 'progress', 'none'),
    noArgsDiagnostic('merge'),
    descriptor('public', 'merge', 'merge', 'conditional', 'progress'),
    noArgsDiagnostic('run'),
    descriptor('public', 'run', 'create-task', 'conditional', 'progress'),
    descriptor('public', 'run', 'task-skill', 'task-bound', 'progress'),
    descriptor('public', 'run', 'recreate', 'task-bound', 'recovery'),
    noArgsDiagnostic('skill'),
    descriptor('public', 'skill', 'add', 'non-task', 'progress', 'none'),
    descriptor('public', 'skill', 'list', 'non-task', 'diagnostic', 'none'),
    descriptor('public', 'skill', 'remove', 'non-task', 'progress', 'none'),
    noArgsDiagnostic('sandbox'),
    descriptor('public', 'sandbox', 'ls', 'conditional', 'diagnostic'),
    descriptor('public', 'sandbox', 'show', 'conditional', 'diagnostic'),
    descriptor('public', 'sandbox', 'create', 'conditional', 'recovery'),
    descriptor('public', 'sandbox', 'exec', 'conditional', 'recovery'),
    descriptor('public', 'sandbox', 'start', 'conditional', 'recovery'),
    descriptor('public', 'sandbox', 'rm', 'conditional', 'cleanup'),
    descriptor('public', 'sandbox', 'prune', 'non-task', 'cleanup', 'none'),
    descriptor('public', 'sandbox', 'rebuild', 'non-task', 'progress', 'none'),
    descriptor('public', 'sandbox', 'refresh', 'non-task', 'progress', 'none'),
    descriptor('public', 'sandbox', 'vm', 'non-task', 'progress', 'none'),
    noArgsDiagnostic('server'),
    descriptor('public', 'server', 'start', 'non-task', 'progress', 'none'),
    descriptor('public', 'server', 'stop', 'non-task', 'progress', 'none'),
    descriptor('public', 'server', 'status', 'non-task', 'diagnostic', 'none'),
    descriptor('public', 'server', 'logs', 'non-task', 'diagnostic', 'none'),
    descriptor('public', 'server', '__daemon', 'non-task', 'progress', 'none'),
    noArgsDiagnostic('task'),
    descriptor('public', 'task', 'cat', 'task-bound', 'diagnostic'),
    descriptor('public', 'task', 'decisions', 'task-bound', 'diagnostic'),
    descriptor('public', 'task', 'files', 'task-bound', 'diagnostic'),
    descriptor('public', 'task', 'grep', 'task-bound', 'diagnostic'),
    descriptor('public', 'task', 'issue-body', 'task-bound', 'diagnostic'),
    descriptor('public', 'task', 'log', 'task-bound', 'diagnostic'),
    descriptor('public', 'task', 'ls', 'task-bound', 'diagnostic'),
    descriptor('public', 'task', 'show', 'task-bound', 'diagnostic'),
    descriptor('public', 'task', 'status', 'task-bound', 'diagnostic'),
    descriptor('public', 'sync', 'sync', 'non-task', 'progress', 'none'),
    descriptor('public', 'update', 'update', 'non-task', 'progress', 'none')
  ];
}

export const INTERNAL_OPERATION_DESCRIPTORS = Object.freeze(internalTaskRoutes());
export const PUBLIC_OPERATION_DESCRIPTORS = Object.freeze(publicTaskRoutes());
export const INTERNAL_DISPATCHER_ROUTES = Object.freeze([
  'task-create', 'task-qualification', 'sandbox-control', 'agent-client',
  'git-workflow', 'task-delivery', 'release-workflow', 'platform-release-notes', 'platform-security', 'platform-metadata', 'platform-context',
  'platform-comment', 'platform-issue', 'platform-pr', 'platform-pr-review', 'pr-review-grade',
  'platform-checks', 'task-context', 'task-workspace', 'task-ledger', 'task-warning', 'task-activity', 'task-artifact',
  'task-review', 'task-event', 'task-lifecycle',
  'task-finalization', 'task-platform-recovery', 'task-short-id', 'task-snapshot', 'task-verify', 'task-validate', 'manual-validation'
]);
export const PUBLIC_DISPATCHER_ROUTES = Object.freeze([
  'agent-client', 'cp', 'data', 'decide', 'help', 'init', 'merge', 'run', 'sandbox', 'server', 'skill', 'task', 'sync', 'update', 'version'
]);

function first(args: readonly string[]): string {
  return args[0] ?? '';
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index >= 0) return args[index + 1];
  const prefix = `${name}=`;
  return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function publicSelector(command: string, args: readonly string[]): string {
  if (command === 'agent-client' || command === 'data' || command === 'server' || command === 'sandbox' || command === 'skill' || command === 'task') {
    const selector = first(args);
    if (command === 'task') {
      return PUBLIC_CLI_SELECTOR_ALIASES.task[selector as keyof typeof PUBLIC_CLI_SELECTOR_ALIASES.task] ?? selector;
    }
    return selector;
  }
  if (command === 'run') {
    const skill = optionValue(args, '--skill');
    if (skill === 'create-task') return 'create-task';
    if (args.includes('--recreate')) return 'recreate';
    return skill ? 'task-skill' : '';
  }
  return command;
}

function descriptorsFor(dispatcher: TaskOperationDispatcher): readonly TaskOperationDescriptor[] {
  return dispatcher === 'internal' ? INTERNAL_OPERATION_DESCRIPTORS : PUBLIC_OPERATION_DESCRIPTORS;
}

export function resolveTaskOperation(
  dispatcher: TaskOperationDispatcher,
  command: string,
  args: readonly string[] = []
): TaskOperationDescriptor | null {
  const normalizedCommand = dispatcher === 'public'
    ? PUBLIC_CLI_COMMAND_ALIASES[command as keyof typeof PUBLIC_CLI_COMMAND_ALIASES] ?? command
    : command;
  if (dispatcher === 'public' && args.length === 0) {
    const rootHelp = descriptorsFor(dispatcher).find((item) => item.command === normalizedCommand && item.selector === null);
    if (rootHelp) return rootHelp;
  }
  const selector = dispatcher === 'internal' ? internalRouteSelector(normalizedCommand, args) : publicSelector(normalizedCommand, args);
  if (!selector) return null;
  return descriptorsFor(dispatcher).find((item) => item.command === normalizedCommand && item.selector !== null && item.selector === selector) ?? null;
}

export function resolveDelegatedTaskOperation(args: readonly string[]): TaskOperationDescriptor | null {
  const [operation, ...rest] = args;
  if (operation !== 'client' || !rest[0]) return null;
  return resolveTaskOperation('internal', rest[0], rest.slice(1));
}

function explicitTaskRefForOperation(
  dispatcher: TaskOperationDispatcher,
  command: string,
  args: readonly string[],
  selected: TaskOperationDescriptor
): string | null {
  if (selected.taskRefSource === 'none' || selected.taskRefSource === 'environment') return null;
  if (selected.taskRefSource === 'input') return inputTaskRefForOperation(args);
  if (command === 'sandbox-control' && args[0] === 'client') {
    return explicitTaskRefForOperation('internal', args[1] ?? '', args.slice(2), selected);
  }
  return taskRefResolvers[dispatcher](command, args);
}

function publicTaskRefForOperation(command: string, args: readonly string[]): string | null {
  if (command === 'decide' || command === 'run' || command === 'task') {
    return optionValue(args, '--task') ?? optionValue(args, '-t') ?? null;
  }
  if (command === 'sandbox') return publicSandboxTaskRef(args);
  return command === 'merge' ? null : first(args) || null;
}

function publicSandboxTaskRef(args: readonly string[]): string | null {
  const subcommand = first(args);
  if (!['create', 'exec', 'show', 'rm', 'start'].includes(subcommand)) return null;
  const targetIndex = (subcommand === 'exec' || subcommand === 'start') && args[1] === '--recreate' ? 2 : 1;
  return args[targetIndex] ?? null;
}

function internalTaskRefForOperation(command: string, args: readonly string[]): string | null {
  const platformTaskRef = internalPlatformTaskRef(command, args);
  if (platformTaskRef !== undefined) return platformTaskRef;
  const localTaskRef = internalLocalTaskRef(command, args);
  if (localTaskRef !== undefined) return localTaskRef;
  return first(args) || null;
}

function internalPlatformTaskRef(command: string, args: readonly string[]): string | null | undefined {
  if (command === 'platform-comment' || command === 'platform-issue') {
    return first(args) === 'list' ? null : args[1] ?? null;
  }
  if (command === 'platform-pr') return first(args) === 'sync-in-labels' ? null : args[1] ?? null;
  if (command === 'platform-pr-review') return optionValue(args, '--scope') ?? null;
  if (command === 'platform-checks') return args[1] ?? null;
  return undefined;
}

function internalLocalTaskRef(command: string, args: readonly string[]): string | null | undefined {
  if (command === 'task-context') return internalTaskContextRef(args);
  if (command === 'task-create' || command === 'task-short-id' && first(args) === 'list') return null;
  if (command === 'task-short-id') return args[1] ?? null;
  return undefined;
}

function internalTaskContextRef(args: readonly string[]): string | null {
  const taskArgs = args.slice(1);
  return optionValue(taskArgs, '--task')
    ?? optionValue(taskArgs, '-t')
    ?? taskArgs.find((arg) => !arg.startsWith('--'))
    ?? null;
}

const taskRefResolvers: Readonly<Record<TaskOperationDispatcher, TaskRefResolver>> = Object.freeze({
  public: publicTaskRefForOperation,
  internal: internalTaskRefForOperation
});

function inputTaskRefForOperation(args: readonly string[]): string | null {
  const inputPath = optionValue(args, '--input');
  if (!inputPath) return null;
  try {
    const input = JSON.parse(fs.readFileSync(inputPath, 'utf8')) as { taskRef?: unknown };
    return typeof input.taskRef === 'string' && input.taskRef.trim() ? input.taskRef.trim() : null;
  } catch {
    return null;
  }
}

function isTaskInputRef(taskRef: string): boolean {
  return /^TASK-\d{8}-\d{6}$/u.test(taskRef) || /^\d+$/u.test(taskRef);
}

function taskRefMatchesEnvironment(taskRef: string, taskId: string): boolean {
  if (/^TASK-\d{8}-\d{6}$/u.test(taskRef)) return taskRef === taskId;
  if (!/^\d+$/u.test(taskRef)) return true;
  try {
    const resolved = resolveTaskRef(taskRef);
    return resolved.ok && resolved.taskId === taskId;
  } catch {
    return false;
  }
}

function isSandboxExecutorRoute(
  dispatcher: TaskOperationDispatcher,
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv
): boolean {
  return dispatcher === 'internal'
    && command === 'sandbox-control'
    && first(args) === 'execute'
    && Boolean(env.AGENT_INFRA_EXECUTOR_MANIFEST)
    && Boolean(env.AGENT_INFRA_RUNTIME_DIR)
    && !hasSandboxControlMarker(env);
}

function viewFromEnvironment(env: NodeJS.ProcessEnv): SandboxTaskView {
  const statusDir = env.AGENT_INFRA_CONTROL_STATUS_DIR;
  if (!statusDir) {
    return { state: 'unknown', taskId: env.AGENT_INFRA_TASK_ID ?? null, observedSource: 'unknown', receipt: null, reasonCode: 'SANDBOX_TASK_VIEW_STATUS_MISSING' };
  }
  try {
    const view = taskViewFromStatus(JSON.parse(fs.readFileSync(`${statusDir}/status.json`, 'utf8')));
    if (view.taskId !== env.AGENT_INFRA_TASK_ID) {
      return {
        state: 'unknown', taskId: env.AGENT_INFRA_TASK_ID ?? null, observedSource: 'unknown', receipt: null,
        reasonCode: 'SANDBOX_TASK_VIEW_TASK_ID_MISMATCH'
      };
    }
    return view;
  } catch {
    return { state: 'unknown', taskId: env.AGENT_INFRA_TASK_ID ?? null, observedSource: 'unknown', receipt: null, reasonCode: 'SANDBOX_TASK_VIEW_STATUS_INVALID' };
  }
}

export function formatTaskViewDiagnostic(view: SandboxTaskView): string {
  const task = view.taskId ?? '-';
  const source = view.observedSource ?? '-';
  const reason = view.reasonCode ? ` reason=${view.reasonCode}` : '';
  return `Task view: ${view.state} task=${task} source=${source}${reason}\n`;
}

export class TaskViewOperationError extends Error {
  readonly code: string;
  readonly exitCode: number;
  constructor(code: string, message: string, exitCode = 1) {
    super(`${code}: ${message}`);
    this.name = 'TaskViewOperationError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

function isHelpRequest(args: readonly string[]): boolean {
  return args[0] === '--help' || args[0] === '-h' || args[0] === 'help';
}

function helpOperation(
  dispatcher: TaskOperationDispatcher,
  command: string,
  args: readonly string[]
): TaskOperationDescriptor {
  return resolveTaskOperation(dispatcher, command, args)
    ?? descriptor(dispatcher, command, 'help', 'non-task', 'diagnostic', 'none');
}

function requireCompleteTaskMarkers(
  dispatcher: TaskOperationDispatcher,
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  markerState: ReturnType<typeof sandboxTaskMarkerState>
): void {
  if (markerState !== 'incomplete' || isSandboxExecutorRoute(dispatcher, command, args, env)) return;
  throw new TaskViewOperationError(
    'SANDBOX_TASK_VIEW_MARKER_INVALID',
    'sandbox task markers are incomplete; refusing to infer host-direct authority'
  );
}

function operationForGuard(
  dispatcher: TaskOperationDispatcher,
  command: string,
  args: readonly string[]
): TaskOperationDescriptor | null {
  if (command === 'sandbox-control' && first(args) === 'client') return resolveDelegatedTaskOperation(args);
  return resolveTaskOperation(dispatcher, command, args);
}

function registeredOperation(
  dispatcher: TaskOperationDispatcher,
  command: string,
  args: readonly string[],
  markerState: ReturnType<typeof sandboxTaskMarkerState>
): TaskOperationDescriptor {
  const selected = operationForGuard(dispatcher, command, args);
  if (selected) return selected;
  if (markerState === 'task-bound') {
    throw new TaskViewOperationError(
      'TASK_VIEW_OPERATION_UNREGISTERED',
      `operation '${command} ${first(args)}' is not registered for a task-bound workspace`
    );
  }
  return descriptor(dispatcher, command, 'unregistered', 'non-task', 'diagnostic', 'none');
}

function taskBoundOperation(
  dispatcher: TaskOperationDispatcher,
  command: string,
  args: readonly string[],
  selected: TaskOperationDescriptor,
  env: NodeJS.ProcessEnv,
  options: Readonly<{ env?: NodeJS.ProcessEnv; taskView?: SandboxTaskView }>
): Readonly<{ descriptor: TaskOperationDescriptor; taskView: SandboxTaskView }> {
  const taskId = env.AGENT_INFRA_TASK_ID!;
  const taskView = options.taskView ?? viewFromEnvironment(env);
  if (taskView.state === 'not-applicable' && selected.effect !== 'cleanup') {
    throw new TaskViewOperationError('SANDBOX_TASK_VIEW_INVALID', 'task-bound operation has no applicable task view');
  }
  const access = accessSandboxTaskView(taskView, selected.effect);
  if (!access.allowed) throw new TaskViewOperationError(access.reasonCode ?? 'SANDBOX_TASK_VIEW_DENIED', access.message ?? 'task view denied');
  const taskRef = explicitTaskRefForOperation(dispatcher, command, args, selected);
  if (selected.taskRefSource === 'input' && (!taskRef || !isTaskInputRef(taskRef))) {
    throw new TaskViewOperationError(
      'SANDBOX_TASK_REF_INVALID',
      'task-bound input must contain a valid taskRef'
    );
  }
  if (taskRef && !taskRefMatchesEnvironment(taskRef, taskId)) {
    throw new TaskViewOperationError(
      'SANDBOX_TASK_REF_MISMATCH',
      `task-bound operation targets '${taskRef}', but the sandbox is bound to '${taskId}'`
    );
  }
  return { descriptor: selected, taskView };
}

export function guardTaskOperation(
  dispatcher: TaskOperationDispatcher,
  command: string,
  args: readonly string[] = [],
  options: Readonly<{ env?: NodeJS.ProcessEnv; taskView?: SandboxTaskView }> = {}
): Readonly<{ descriptor: TaskOperationDescriptor; taskView: SandboxTaskView | null }> {
  const env = options.env ?? process.env;
  if (isHelpRequest(args)) {
    return {
      descriptor: helpOperation(dispatcher, command, args),
      taskView: null
    };
  }
  const markerState = sandboxTaskMarkerState(env);
  requireCompleteTaskMarkers(dispatcher, command, args, env, markerState);
  const selected = registeredOperation(dispatcher, command, args, markerState);
  if (selected.scope === 'non-task' || markerState !== 'task-bound') return { descriptor: selected, taskView: null };
  return taskBoundOperation(dispatcher, command, args, selected, env, options);
}
