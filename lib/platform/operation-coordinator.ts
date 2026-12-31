import { recoverPlatformOperations } from '../task/platform-operation-recovery.ts';
import { operationId, readPlatformOperationJournal, recordPlatformOperation } from '../task/platform-operation-journal.ts';
import type { PlatformError, PlatformResult } from './types.ts';
import { taskCommentDefiniteFailure, type CoordinateInput, type OperationResult } from './operation-coordination-types.ts';

function persistenceError(error: unknown, fallback: string, message: string): PlatformError {
  const value = error as { code?: string; message?: string };
  return { code: value.code || fallback, message: value.message || message, retryable: true };
}

function queuePlatformWrite<T extends OperationResult>(input: CoordinateInput<T>): string | T {
  try { return recordPlatformOperation({ ...input.operation, state: 'queued' }).id; }
  catch (error) { return input.persistenceFailure(persistenceError(error, 'PLATFORM_OPERATION_JOURNAL_WRITE_FAILED', 'Unable to queue platform operation')); }
}

async function drainPreviousOperations<T extends OperationResult>(input: CoordinateInput<T>, operationId: string) {
  const boundedPr = input.operation.kind === 'pull-request' && input.operation.dependency === 'required';
  const selection = boundedPr || input.operation.kind === 'issue-metadata' && input.operation.issueMetadata?.state === 'closed'
    ? 'all' : input.operation.dependency;
  const drained = input.drain
    ? await input.drain(input.operation.taskRef, operationId, input.agent, input.operation.cwd)
    : await recoverPlatformOperations(input.operation.taskRef, selection, {
      agent: input.agent, client: input.client, cwd: input.operation.cwd, excludeId: operationId,
      ...(boundedPr ? { beforeId: operationId } : {})
    });
  return { drained, boundedPr };
}

function blockedByPrevious<T extends OperationResult>(input: CoordinateInput<T>, error: { code: string; message: string; retryable?: boolean } | null): T {
  return input.block(error ? { ...error, retryable: error.code === 'TASK_COMMENT_WRITE_REJECTED' ? false : true } : {
    code: 'PLATFORM_OPERATION_QUEUE_BLOCKED',
    message: 'A previous platform operation is still unresolved; the current write remains queued',
    retryable: true
  });
}

function markPending<T extends OperationResult>(input: CoordinateInput<T>): T | null {
  try { recordPlatformOperation({ ...input.operation, state: 'pending' }); return null; }
  catch (error) { return input.persistenceFailure(persistenceError(error, 'PLATFORM_OPERATION_JOURNAL_WRITE_FAILED', 'Unable to mark platform operation as started')); }
}

async function executePlatformWrite<T extends OperationResult>(input: CoordinateInput<T>): Promise<T> {
  try { return await input.execute(); }
  catch (error) {
    const value = error as { code?: string; message?: string };
    return input.block({ code: value.code || 'PLATFORM_WRITE_FAILED', message: value.message || String(error), retryable: true });
  }
}

function operationTerminalState(output: OperationResult, kind: CoordinateInput<OperationResult>['operation']['kind']): 'succeeded' | 'failed' | 'unknown' {
  if ((output.status === 'applied' || output.status === 'no-op') && !output.error && !(output.warnings?.length)) return 'succeeded';
  if (kind === 'task-comment' && taskCommentDefiniteFailure(output)) return 'failed';
  if (kind === 'task-comment' && output.operations?.some((entry) => entry.name === 'comment:write' && entry.status === 'failed')) return 'unknown';
  return output.status === 'failed' && output.error?.retryable === false ? 'failed' : 'unknown';
}

function persistOperationOutcome<T extends OperationResult>(input: CoordinateInput<T>, output: T): T | null {
  try {
    recordPlatformOperation({ ...input.operation, state: operationTerminalState(output, input.operation.kind),
      lastCode: output.error?.code ?? output.warnings?.[0]?.code ?? null });
    return null;
  } catch (error) { return input.persistenceFailure(persistenceError(error, 'PLATFORM_OPERATION_JOURNAL_WRITE_FAILED', 'Unable to persist platform operation outcome')); }
}

async function taskCommentBarrier<T extends OperationResult>(input: CoordinateInput<T>): Promise<T | null> {
  try {
    let operations = readPlatformOperationJournal(input.operation.taskRef, input.operation.cwd).operations;
    if (operations.some((operation) => operation.id === operationId(input.operation) && operation.state === 'failed'
      && operation.lastCode === 'TASK_COMMENT_WRITE_REJECTED')) return input.block({
      code: 'TASK_COMMENT_WRITE_REJECTED', message: 'The previous task comment write was rejected', retryable: false
    });
    let unresolved = operations.find((operation) =>
      operation.kind === 'task-comment' && operation.target === input.operation.target
      && (operation.state === 'pending' || operation.state === 'unknown'));
    if (unresolved?.state === 'unknown') {
      const previousId = unresolved.id;
      const readback: { result: PlatformResult | null } = { result: null };
      const recovered = await recoverPlatformOperations(input.operation.taskRef, 'all', {
        agent: input.agent, client: input.client, cwd: input.operation.cwd, limit: 1, attempts: 1,
        expectedHeadId: previousId, onTaskCommentRecovered: (id, verified) => { if (id === previousId) readback.result = verified; }
      });
      if (recovered.recovered.includes(previousId) && previousId === operationId(input.operation) && input.recovered && readback.result) {
        return input.recovered(readback.result);
      }
      operations = readPlatformOperationJournal(input.operation.taskRef, input.operation.cwd).operations;
      unresolved = operations.find((operation) => operation.kind === 'task-comment' && operation.target === input.operation.target
        && (operation.state === 'pending' || operation.state === 'unknown'));
    }
    if (unresolved) return input.block({
      code: 'PLATFORM_OPERATION_OUTCOME_UNKNOWN',
      message: 'A previous task comment operation must be verified before another write',
      retryable: true
    });
  } catch (error) {
    return input.persistenceFailure(persistenceError(error, 'PLATFORM_OPERATION_JOURNAL_READ_FAILED', 'Unable to inspect previous task comment operations'));
  }
  return null;
}

async function coordinatePlatformWrite<T extends OperationResult>(input: CoordinateInput<T>): Promise<T> {
  if (input.operation.kind === 'task-comment') {
    const barrier = await taskCommentBarrier(input);
    if (barrier) return barrier;
  }
  const queued = queuePlatformWrite(input);
  if (typeof queued !== 'string') return queued;
  const { drained } = await drainPreviousOperations(input, queued);
  if (drained.status !== 'applied' && drained.status !== 'no-op') return blockedByPrevious(input, drained.error);
  const pendingFailure = markPending(input);
  if (pendingFailure) return pendingFailure;
  const output = await executePlatformWrite(input);
  return persistOperationOutcome(input, output) ?? output;
}

export { coordinatePlatformWrite };
