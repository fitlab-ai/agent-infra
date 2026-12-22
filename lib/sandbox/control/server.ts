import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { getProcessStartTime } from '../../process-state.ts';
import { assertGitWorktreeBinding } from '../../git/worktree-identity.ts';
import {
  controlError,
  DEFAULT_SANDBOX_CONTROL_TIMING,
  SANDBOX_CONTROL_MAX_RESPONSE_BYTES,
  SANDBOX_CONTROL_MAX_TERMINAL_RECORD_BYTES,
  type SandboxControlManifest,
  type SandboxControlRequest,
  type SandboxControlResponse,
  type SandboxControlTimingPolicy
} from './protocol.ts';
import { prepareSandboxControlExecution, type PreparedSandboxControlExecution, type SandboxControlExecutionResult } from './executor.ts';
import {
  atomicWriteJsonNoReplace,
  atomicWriteJson,
  createSandboxControlPayload,
  cleanupStaleSandboxControlLease,
  executionPath,
  readJsonFile,
  readActiveLease,
  readExecution,
  readSandboxControlPayload,
  readSandboxControlResultEvidence,
  readSandboxControlTerminalResult,
  createSandboxControlTerminalResult,
  sandboxControlEncodedJsonBytes,
  sandboxControlGenerationUsage,
  sanitizeSandboxControlOutput,
  sanitizeSandboxControlResult,
  payloadPath,
  writeSandboxControlPayload,
  writeSandboxControlReservation,
  writeSandboxControlResultEvidence,
  writeSandboxControlTerminalResult,
  terminateSandboxControlExecution,
  writeSandboxControlStatus,
  readSandboxControlStatus
} from './state.ts';
import { validateSandboxControlRequest } from './protocol.ts';
import {
  requestAuditFields,
  resultAuditFields,
  appendCriticalAudit,
  appendDiagnosticAudit,
  createSandboxControlAuditContext,
  writeSandboxControlTransition,
  readSandboxControlTransition
} from './audit.ts';
import { parseTaskControlOperation } from '../../task/control-authority.ts';
import {
  parseControlOutput,
  classifySandboxControlRecovery,
  findSandboxControlRecoveryOperation,
  operationRecoveryBinding,
  SANDBOX_CONTROL_REQUIRED_COMPLETION_PHASES
} from '../../task/control-recovery.ts';
import { readLifecycleJournalEvidence } from '../../task/lifecycle.ts';
import { resolveTaskRef } from '../../task/resolve-ref.ts';
import { loadShortIdByTaskId } from '../../task/short-id.ts';
import { inspectSandboxControlContainer, type ContainerObservation } from './container-identity.ts';
import {
  acquireSandboxControlBrokerStartup,
  isSandboxControlRootQuiescing,
  readSandboxControlManifest
} from './lifecycle.ts';
import type { BrokerOwner } from './lifecycle.ts';
import { nextSandboxControlBackoff } from './timing.ts';
import { readTaskFinalizationReceipt } from '../../task/finalization.ts';
import { validateSandboxControlIdentity } from './identity-sentinel.ts';
import {
  mergeSandboxTaskView,
  taskViewForManifest,
  type SandboxTaskView,
} from './task-view.ts';
import { taskCreateOutputUnavailableResult } from '../../task/create-service.ts';
import { codexTaskProjection, codexTaskProjectionDir } from './codex-task-projection.ts';

type ActiveExecution = {
  request: SandboxControlRequest;
  prepared: PreparedSandboxControlExecution;
  result: SandboxControlExecutionResult | null;
  resultEvidenceWritten: boolean;
  failure: unknown;
  settled: boolean;
};

function appendBrokerAudit(
  manifest: SandboxControlManifest,
  event: string,
  fields: Record<string, string | number | boolean | null> = {}
): void {
  appendDiagnosticAudit(manifest, event, { source: 'broker', ...fields });
}

function operationKey(request: SandboxControlRequest): string | null {
  if (request.family === 'task-create') return 'create';
  try {
    const operation = parseTaskControlOperation(request.family, request.args);
    return operation.family === 'task-lifecycle' ? operation.request.intent : null;
  } catch {
    return null;
  }
}

function recoveryOperationKey(request: SandboxControlRequest): string | null {
  return operationKey(request);
}

function terminalResultMatchesRequest(
  request: SandboxControlRequest,
  terminalResult: ReturnType<typeof readSandboxControlTerminalResult>
): boolean {
  const operation = operationKey(request);
  const candidates = operation ? [operation] : [];
  return candidates.some((candidate) => createHash('sha256').update(`${request.family}\0${candidate}`, 'utf8').digest('hex') === terminalResult.intentDigest);
}

function criticalRequestPhase(
  manifest: SandboxControlManifest,
  request: SandboxControlRequest,
  phase: Parameters<typeof createSandboxControlAuditContext>[1]['phase'],
  outcome: Parameters<typeof createSandboxControlAuditContext>[1]['outcome'],
  reference?: string | null
): void {
  const context = createSandboxControlAuditContext(manifest, {
    requestId: request.id,
    family: request.family,
    operation: operationKey(request),
    phase,
    outcome
  });
  appendCriticalAudit(manifest, context, { reference: reference ?? null });
  writeSandboxControlTransition(manifest, { requestId: request.id, phase, reference });
}


function assertRealDirectory(directory: string, parent?: string): void {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('SANDBOX_CONTROL_CHANNEL_INVALID');
  if (parent && path.dirname(fs.realpathSync.native(directory)) !== fs.realpathSync.native(parent)) {
    throw new Error('SANDBOX_CONTROL_CHANNEL_INVALID');
  }
}

function responsePath(manifest: SandboxControlManifest, id: string): string {
  return path.join(manifest.channelDir, 'responses', `${id}.json`);
}

function acceptedResponsePath(manifest: SandboxControlManifest, id: string): string {
  return path.join(manifest.channelDir, 'responses', `${id}.accepted.json`);
}

export function writeSandboxControlResponse(manifest: SandboxControlManifest, response: SandboxControlResponse): boolean {
  const filePath = responsePath(manifest, response.id);
  const normalized = {
    ...response,
    stdout: sanitizeSandboxControlOutput(manifest, response.stdout),
    stderr: sanitizeSandboxControlOutput(manifest, response.stderr)
  } satisfies SandboxControlResponse;
  const terminal = sandboxControlEncodedJsonBytes(normalized) <= SANDBOX_CONTROL_MAX_TERMINAL_RECORD_BYTES
    ? normalized
    : {
      ...normalized,
      stdout: '',
      stderr: 'SANDBOX_CONTROL_OUTPUT_UNAVAILABLE: terminal output exceeded the compact record limit\n',
      error: {
        code: 'SANDBOX_CONTROL_OUTPUT_UNAVAILABLE',
        message: 'SANDBOX_CONTROL_OUTPUT_UNAVAILABLE: terminal output exceeded the compact record limit',
        retryable: false
      }
    } satisfies SandboxControlResponse;
  try {
    atomicWriteJsonNoReplace(filePath, terminal);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'SANDBOX_CONTROL_TERMINAL_ALREADY_EXISTS') throw error;
    let persisted: unknown;
    try {
      persisted = readJsonFile(filePath);
    } catch {
      throw new Error('SANDBOX_CONTROL_TERMINAL_READBACK_FAILED');
    }
    if (JSON.stringify(persisted) !== JSON.stringify(terminal)) {
      throw new Error('SANDBOX_CONTROL_TERMINAL_CONFLICT');
    }
    return true;
  }
  let persisted: unknown;
  try {
    persisted = readJsonFile(filePath);
  } catch {
    throw new Error('SANDBOX_CONTROL_TERMINAL_READBACK_FAILED');
  }
  if (JSON.stringify(persisted) !== JSON.stringify(terminal)) {
    throw new Error('SANDBOX_CONTROL_TERMINAL_READBACK_FAILED');
  }
  return true;
}

function payloadReference(payload: ReturnType<typeof createSandboxControlPayload>) {
  return {
    version: payload.version,
    id: payload.id,
    generation: payload.generation,
    stdoutBytes: payload.stdoutBytes,
    stderrBytes: payload.stderrBytes,
    stdoutSha256: payload.stdoutSha256,
    stderrSha256: payload.stderrSha256
  };
}

function payloadMatchesEvidence(
  payload: ReturnType<typeof readSandboxControlPayload>,
  evidence: ReturnType<typeof readSandboxControlResultEvidence>
): boolean {
  return payload.id === evidence.id
    && payload.generation === evidence.generation
    && payload.stdoutBytes === evidence.stdoutBytes
    && payload.stderrBytes === evidence.stderrBytes
    && payload.stdoutSha256 === evidence.stdoutSha256
    && payload.stderrSha256 === evidence.stderrSha256;
}

function outputMatchesEvidence(output: string, bytes: number, sha256: string): boolean {
  return Buffer.byteLength(output, 'utf8') === bytes
    && createHash('sha256').update(output, 'utf8').digest('hex') === sha256;
}

export function genericRecoveryResponse(
  request: SandboxControlRequest,
  exitCode: number,
  payload: ReturnType<typeof readSandboxControlPayload> | null,
  cause: 'publish' | 'recovery' = 'recovery'
): SandboxControlResponse {
  const outputUnavailable = request.family === 'task-create' && !payload;
  return {
    version: 2,
    id: request.id,
    phase: 'completed',
    exitCode,
    stdout: outputUnavailable ? `${JSON.stringify(taskCreateOutputUnavailableResult(request.id))}\n` : '',
    stderr: payload ? '' : cause === 'publish'
        ? 'SANDBOX_CONTROL_OUTPUT_UNAVAILABLE: output payload was not retained\n'
        : 'SANDBOX_CONTROL_OUTPUT_UNAVAILABLE: broker restarted after executor completion\n',
    error: null,
    outputState: payload ? 'available' : 'unavailable',
    payload: payload ? payloadReference(payload) : null
  };
}

type RecoveryDomainEvidence = Readonly<{
  domain: Readonly<Record<string, unknown>> | null;
  journal?: ReturnType<typeof readLifecycleJournalEvidence>;
}>;

function resolvedTaskCreateEvidence(
  manifest: SandboxControlManifest, taskId: string, shortId: string | null, state: unknown
): Readonly<Record<string, unknown>> {
  try {
    const resolved = resolveTaskRef(taskId, { repoRoot: manifest.repoRoot });
    const shortIds = loadShortIdByTaskId(manifest.repoRoot);
    return {
      consistent: resolved.ok && resolved.taskId === taskId && resolved.state === state
        && (state === 'active' ? shortIds.get(taskId) === shortId : !shortIds.has(taskId)),
      taskId,
      shortId
    };
  } catch {
    return { consistent: false };
  }
}

function taskCreateOutputIdentity(output: Record<string, unknown>): { taskId: string | null; shortId: string | null; state: unknown } {
  const task = output.task && typeof output.task === 'object' && !Array.isArray(output.task)
    ? output.task as Record<string, unknown> : null;
  const taskId = typeof task?.id === 'string' ? task.id : null;
  const shortId = typeof task?.shortId === 'string' ? task.shortId : null;
  const state = task?.state;
  return { taskId, shortId, state };
}

function taskCreateDomainEvidence(
  manifest: SandboxControlManifest,
  output: Record<string, unknown> | null
): Readonly<Record<string, unknown>> {
  if (!output || !['applied', 'no-op', 'degraded'].includes(String(output.status))) {
    return { consistent: false };
  }
  const { taskId, shortId, state } = taskCreateOutputIdentity(output);
  if (!taskId || !['active', 'blocked', 'completed', 'archive'].includes(String(state))) return { consistent: false };
  if (state === 'active' ? !shortId : output.status !== 'no-op' || shortId !== null) return { consistent: false };
  return resolvedTaskCreateEvidence(manifest, taskId, shortId, state);
}

function lifecycleDomainEvidence(
  manifest: SandboxControlManifest, taskRef: string | null,
  terminalResult: ReturnType<typeof readSandboxControlTerminalResult>
): RecoveryDomainEvidence {
  if (!taskRef || !terminalResult.targetState) return { domain: null };
  const journal = readLifecycleJournalEvidence(manifest.repoRoot, taskRef);
  try {
    const resolved = resolveTaskRef(taskRef, { repoRoot: manifest.repoRoot });
    const shortIds = loadShortIdByTaskId(manifest.repoRoot);
    const shortIdMatches = terminalResult.targetState === 'active'
      ? shortIds.has(resolved.ok ? resolved.taskId : taskRef)
      : !shortIds.has(resolved.ok ? resolved.taskId : taskRef);
    return {
      domain: { consistent: resolved.ok && resolved.state === terminalResult.targetState && shortIdMatches },
      journal
    };
  } catch {
    return { domain: { consistent: false }, journal };
  }
}

function readRecoveryDomain(
  manifest: SandboxControlManifest,
  request: SandboxControlRequest,
  operation: ReturnType<typeof findSandboxControlRecoveryOperation>,
  terminalResult: ReturnType<typeof readSandboxControlTerminalResult>,
  payloadOutput: string | null
): RecoveryDomainEvidence {
  if (!operation) return { domain: null };
  const taskRef = 'args' in request ? request.args[0] ?? null : manifest.taskId;
  const output = parseControlOutput(payloadOutput);
  if (!taskRef && operation.family !== 'task-create') {
    return { domain: null };
  }

  if (operation.family === 'task-lifecycle') {
    return lifecycleDomainEvidence(manifest, taskRef, terminalResult);
  }

  if (operation.family === 'task-create') {
    return { domain: taskCreateDomainEvidence(manifest, output) };
  }
  return { domain: null };
}

function readCommittedCriticalPhases(manifest: SandboxControlManifest, requestId: string): readonly string[] {
  return SANDBOX_CONTROL_REQUIRED_COMPLETION_PHASES.filter((phase) => {
    try {
      readSandboxControlTransition(manifest, requestId, phase);
      return true;
    } catch {
      return false;
    }
  });
}

export function recoveryResponse(
  manifest: SandboxControlManifest,
  request: SandboxControlRequest,
  evidence: ReturnType<typeof readSandboxControlResultEvidence>,
  payload: ReturnType<typeof readSandboxControlPayload> | null,
  terminalResult: ReturnType<typeof readSandboxControlTerminalResult>
): SandboxControlResponse | null {
  const operationName = recoveryOperationKey(request);
  const operation = operationName ? findSandboxControlRecoveryOperation(request.family, operationName) : null;
  if (!operation) return null;
  if (payload) {
    const payloadTerminal = createSandboxControlTerminalResult(manifest, {
      id: request.id, family: request.family, operation: operationName
    }, payload.stdout);
    if (JSON.stringify(payloadTerminal) !== JSON.stringify(terminalResult)) return unknown(request.id);
  }
  const recovery = readRecoveryDomain(manifest, request, operation, terminalResult, payload?.stdout ?? null);
  const binding = operationRecoveryBinding(request.id, manifest.generation, manifest.taskId, request.family, operationName!);
  const decision = classifySandboxControlRecovery({
    operation,
    binding,
    startedCommitted: true,
    terminalResult,
    criticalPhases: readCommittedCriticalPhases(manifest, request.id),
    domain: recovery.domain,
    journal: recovery.journal
  });
  if (decision.outcome === 'unknown' || decision.outcome === 'in-progress') return unknown(request.id);
  if (decision.outcome === 'not-executed') return notExecuted(request.id);
  if (decision.outcome !== 'success' && decision.outcome !== 'failure') return null;
  return genericRecoveryResponse(request, evidence.exitCode, payload);
}

function availableTerminalMatchesEvidence(
  response: SandboxControlResponse, evidence: ReturnType<typeof readSandboxControlResultEvidence>,
  payload: ReturnType<typeof readSandboxControlPayload> | null, payloadInvalid: boolean
): { valid: boolean; payloadReferenced: boolean } {
  const reference = response.payload;
  return {
    valid: !payloadInvalid && payload !== null && response.stdout === '' && response.stderr === ''
      && reference !== undefined && reference !== null
      && reference.version === payload.version
      && reference.id === payload.id
      && reference.generation === payload.generation
      && reference.stdoutBytes === payload.stdoutBytes
      && reference.stderrBytes === payload.stderrBytes
      && reference.stdoutSha256 === payload.stdoutSha256
      && reference.stderrSha256 === payload.stderrSha256
      && payloadMatchesEvidence(payload, evidence),
    payloadReferenced: true
  };
}

function terminalMatchesEvidence(
  request: SandboxControlRequest,
  response: SandboxControlResponse,
  evidence: ReturnType<typeof readSandboxControlResultEvidence>,
  payload: ReturnType<typeof readSandboxControlPayload> | null,
  payloadInvalid: boolean
): { valid: boolean; payloadReferenced: boolean } {
  if (response.version !== 2 || response.id !== request.id || response.phase !== 'completed'
    || response.exitCode !== evidence.exitCode || response.error !== null) {
    return { valid: false, payloadReferenced: false };
  }
  if (response.outputState === 'available') {
    return availableTerminalMatchesEvidence(response, evidence, payload, payloadInvalid);
  }
  if (response.outputState === 'unavailable') {
    const causes = ['recovery', 'publish'] as const;
    const valid = causes.some((cause) => JSON.stringify(response)
      === JSON.stringify(genericRecoveryResponse(request, evidence.exitCode, null, cause)));
    return { valid, payloadReferenced: false };
  }
  return {
    valid: response.payload === undefined
      && outputMatchesEvidence(response.stdout, evidence.stdoutBytes, evidence.stdoutSha256)
      && outputMatchesEvidence(response.stderr, evidence.stderrBytes, evidence.stderrSha256),
    payloadReferenced: false
  };
}

function publishExecutionResult(
  manifest: SandboxControlManifest,
  request: SandboxControlRequest,
  result: SandboxControlExecutionResult,
  brokerOwns: () => boolean
): boolean {
  const normalized = sanitizeSandboxControlResult(manifest, result);
  writeSandboxControlTerminalResult(manifest, {
    id: request.id,
    family: request.family,
    operation: operationKey(request)
  }, normalized.stdout);
  if (fs.existsSync(path.join(manifest.processingDir, request.id, 'transitions'))) {
    criticalRequestPhase(manifest, request, 'completed', normalized.exitCode === 0 ? 'success' : 'failure');
    criticalRequestPhase(manifest, request, 'evidence-written', normalized.exitCode === 0 ? 'success' : 'failure');
    criticalRequestPhase(manifest, request, 'publish-authorized', normalized.exitCode === 0 ? 'success' : 'failure');
  }
  let terminal: SandboxControlResponse = {
    version: 2, id: request.id, phase: 'completed', exitCode: normalized.exitCode,
    stdout: normalized.stdout, stderr: normalized.stderr, error: null
  };
  if (sandboxControlEncodedJsonBytes(terminal) > SANDBOX_CONTROL_MAX_TERMINAL_RECORD_BYTES) {
    let payload: ReturnType<typeof createSandboxControlPayload> | null;
    try {
      payload = createSandboxControlPayload(manifest, request.id, normalized);
      const usage = sandboxControlGenerationUsage(manifest);
      if (usage.bytes + sandboxControlEncodedJsonBytes(payload) <= SANDBOX_CONTROL_MAX_RESPONSE_BYTES) {
        writeSandboxControlPayload(manifest, request.id, normalized);
      } else {
        payload = null;
      }
    } catch {
      payload = null;
    }
    terminal = genericRecoveryResponse(request, normalized.exitCode, payload, 'publish');
  }
  if (!brokerOwns()) return false;
  const committed = writeSandboxControlResponse(manifest, terminal);
  if (committed && fs.existsSync(path.join(manifest.processingDir, request.id, 'transitions'))) {
    criticalRequestPhase(manifest, request, 'published-committed', normalized.exitCode === 0 ? 'success' : 'failure');
  }
  return committed;
}

function writeAcceptedResponse(manifest: SandboxControlManifest, response: SandboxControlResponse): void {
  atomicWriteJsonNoReplace(acceptedResponsePath(manifest, response.id), response);
}

function removeAcceptedResponse(manifest: SandboxControlManifest, id: string): void {
  fs.rmSync(acceptedResponsePath(manifest, id), { force: true });
}

function rejected(id: string, error: unknown): SandboxControlResponse {
  const detail = controlError(error);
  return { version: 2, id, phase: 'rejected', exitCode: null, stdout: '', stderr: `${detail.message}\n`, error: detail };
}

function unknown(id: string): SandboxControlResponse {
  const error = {
    code: 'SANDBOX_CONTROL_RESULT_UNKNOWN',
    message: 'SANDBOX_CONTROL_RESULT_UNKNOWN: accepted execution ended without a provable result; inspect domain state before retrying',
    retryable: false
  };
  return { version: 2, id, phase: 'rejected', exitCode: null, stdout: '', stderr: `${error.message}\n`, error };
}

function notExecuted(id: string): SandboxControlResponse {
  const error = {
    code: 'SANDBOX_CONTROL_NOT_EXECUTED',
    message: 'SANDBOX_CONTROL_NOT_EXECUTED: request was claimed but never accepted; retry with a new request id',
    retryable: true
  };
  return { version: 2, id, phase: 'rejected', exitCode: null, stdout: '', stderr: `${error.message}\n`, error };
}

function consumeRequest(directory: string, id: string): void {
  try {
    fs.writeFileSync(path.join(directory, id), '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('SANDBOX_CONTROL_REQUEST_REPLAYED');
    throw error;
  }
}

function claimRequest(manifest: SandboxControlManifest, requestPath: string, id: string): string {
  const directory = path.join(manifest.processingDir, id);
  fs.mkdirSync(directory, { mode: 0o700 });
  const claimed = path.join(directory, 'request.json');
  try {
    fs.renameSync(requestPath, claimed);
    return claimed;
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function bindingReason(manifest: SandboxControlManifest): string | null {
  try {
    assertGitWorktreeBinding(manifest.repoRoot, manifest.worktreeRoot, manifest.branch);
    return null;
  } catch {
    return 'SANDBOX_WORKTREE_BINDING_LOST';
  }
}

function assertCurrentSandboxControlIdentity(manifest: SandboxControlManifest, manifestPath: string): void {
  const result = validateSandboxControlIdentity({
    publicStatusDir: manifest.publicStatusDir,
    root: path.dirname(path.resolve(manifestPath)),
    mode: manifest.mode,
    taskId: manifest.taskId,
    generation: manifest.generation,
    controlRootId: manifest.controlRootId
  });
  if (result.state !== 'valid') {
    throw new Error(`SANDBOX_CONTROL_IDENTITY_${result.state.replaceAll('-', '_').toUpperCase()}`);
  }
}

function readTerminalAndPayload(
  manifest: SandboxControlManifest, id: string, processingDirectory: string,
  request: SandboxControlRequest | null, resultEvidence: ReturnType<typeof readSandboxControlResultEvidence> | null
) {
  let terminalResult: ReturnType<typeof readSandboxControlTerminalResult> | null = null;
  let payload: ReturnType<typeof readSandboxControlPayload> | null = null;
  let payloadInvalid = false;
  const terminalResultPathValue = path.join(processingDirectory, 'terminal-result.json');
  if (fs.existsSync(terminalResultPathValue)) {
    try {
      terminalResult = readSandboxControlTerminalResult(terminalResultPathValue);
      if (terminalResult.requestId !== id || terminalResult.generation !== manifest.generation
        || !request || !terminalResultMatchesRequest(request, terminalResult)) {
        terminalResult = null;
      }
    } catch {
      terminalResult = null;
    }
  }
  const publishedPayloadPath = payloadPath(manifest, id);
  if (fs.existsSync(publishedPayloadPath)) {
    try {
      payload = readSandboxControlPayload(publishedPayloadPath);
      if (payload.id !== id || payload.generation !== manifest.generation
        || (resultEvidence !== null && !payloadMatchesEvidence(payload, resultEvidence))) {
        payloadInvalid = true;
      }
    } catch {
      payloadInvalid = true;
    }
  }
  return { terminalResult, payload, payloadInvalid };
}

function readProcessingEvidence(manifest: SandboxControlManifest, id: string, processingDirectory: string) {
  let resultEvidence: ReturnType<typeof readSandboxControlResultEvidence> | null = null;
  let request: SandboxControlRequest | null = null;
  try {
    const rawRequest = JSON.parse(fs.readFileSync(path.join(processingDirectory, 'request.json'), 'utf8')) as Record<string, unknown>;
    request = validateSandboxControlRequest(rawRequest, manifest);
  } catch {
    // Missing or malformed request evidence remains fail-closed below.
  }
  const resultPath = path.join(processingDirectory, 'result.json');
  if (fs.existsSync(resultPath)) {
    try {
      resultEvidence = readSandboxControlResultEvidence(resultPath);
      if (resultEvidence.id !== id || resultEvidence.generation !== manifest.generation) {
        resultEvidence = null;
      }
    } catch {
      resultEvidence = null;
    }
  }
  const { terminalResult, payload, payloadInvalid } = readTerminalAndPayload(manifest, id, processingDirectory, request, resultEvidence);
  return { request, resultEvidence, terminalResult, payload, payloadInvalid };
}

function terminalPayloadInvalid(
  response: SandboxControlResponse, payload: ReturnType<typeof readSandboxControlPayload> | null, payloadInvalid: boolean
): boolean {
  return !response.payload || payloadInvalid || !payload
    || response.payload.version !== payload.version
    || response.payload.id !== payload.id
    || response.payload.generation !== payload.generation
    || response.payload.stdoutBytes !== payload.stdoutBytes
    || response.payload.stderrBytes !== payload.stderrBytes
    || response.payload.stdoutSha256 !== payload.stdoutSha256
    || response.payload.stderrSha256 !== payload.stderrSha256;
}

function readExistingTerminal(
  existingResponse: string, id: string, payload: ReturnType<typeof readSandboxControlPayload> | null, payloadInvalid: boolean
): SandboxControlResponse | null {
  if (!fs.existsSync(existingResponse)) return null;
  try {
    const response = JSON.parse(fs.readFileSync(existingResponse, 'utf8')) as SandboxControlResponse;
    const terminal = response.version === 2 && response.id === id
      && (response.phase === 'completed' || response.phase === 'rejected');
    if (terminal && response.outputState === 'available') {
      if (terminalPayloadInvalid(response, payload, payloadInvalid)) throw new Error('payload missing or mismatched');
    } else if (terminal && ((response.outputState !== undefined && response.outputState !== 'unavailable')
      || response.payload !== undefined && response.payload !== null)) {
      throw new Error('payload state invalid');
    }
    if (!terminal) throw new Error('SANDBOX_CONTROL_RESPONSE_LAYOUT_INVALID');
    return response;
  } catch {
    throw new Error('SANDBOX_CONTROL_RESPONSE_LAYOUT_INVALID');
  }
}

function terminateRecoveredExecution(execution: ReturnType<typeof readExecution>, id: string): void {
  if (!terminateSandboxControlExecution(execution)) {
    throw new Error(`SANDBOX_CONTROL_EXECUTION_STILL_RUNNING: ${id}`);
  }
}

function cleanupProcessing(manifest: SandboxControlManifest, id: string, directory: string, payloadReferenced: boolean): void {
  removeAcceptedResponse(manifest, id);
  fs.rmSync(directory, { recursive: true, force: true });
  if (!payloadReferenced) fs.rmSync(payloadPath(manifest, id), { force: true });
}

function prepareProcessingRecovery(
  manifest: SandboxControlManifest, id: string, descriptor: string, existingResponse: string,
  processingDirectory: string, transitionProtocolActive: boolean, startedCommitted: boolean, brokerOwns: () => boolean
) {
  const execution = readExecution(descriptor);
  const evidence = readProcessingEvidence(manifest, id, processingDirectory);
  if (transitionProtocolActive && startedCommitted && !evidence.terminalResult) {
    if (!brokerOwns()) return { kind: 'ownership-lost' } as const;
    terminateRecoveredExecution(execution, id);
    appendDiagnosticAudit(manifest, 'orphan-tree-terminated', { requestId: id });
    writeSandboxControlResponse(manifest, unknown(id));
    return { kind: 'retain' } as const;
  }
  if (transitionProtocolActive && !startedCommitted && evidence.terminalResult) return { kind: 'retain' } as const;
  terminateRecoveredExecution(execution, id);
  if (!brokerOwns()) return { kind: 'ownership-lost' } as const;
  appendDiagnosticAudit(manifest, 'orphan-tree-terminated', { requestId: id });
  const existing = readExistingTerminal(existingResponse, id, evidence.payload, evidence.payloadInvalid);
  return { kind: 'ready', evidence, existing } as const;
}

function publishWithoutTerminalResult(
  manifest: SandboxControlManifest, id: string, evidence: ReturnType<typeof readProcessingEvidence>,
  brokerOwns: () => boolean
) {
  if (!brokerOwns()) return { kind: 'ownership-lost' } as const;
  const { request, resultEvidence, payload, payloadInvalid } = evidence;
  if (!resultEvidence || !request || payloadInvalid) return { kind: 'retain' } as const;
  if (request.family === 'task-create' && resultEvidence.exitCode === 0 && payload === null) {
    writeSandboxControlResponse(manifest, genericRecoveryResponse(request, resultEvidence.exitCode, null));
    return { kind: 'cleanup' } as const;
  }
  writeSandboxControlResponse(manifest, unknown(id));
  return { kind: 'retain' } as const;
}

function publishRecoveredResponse(
  manifest: SandboxControlManifest, id: string, recovered: SandboxControlResponse, transitionProtocolActive: boolean
): boolean {
  writeSandboxControlResponse(manifest, recovered);
  const preserveRecoveryEvidence = recovered.error?.code === 'SANDBOX_CONTROL_RESULT_UNKNOWN';
  if (transitionProtocolActive && !preserveRecoveryEvidence) {
    writeSandboxControlTransition(manifest, { requestId: id, phase: 'recovered' });
  }
  return !preserveRecoveryEvidence;
}

function publishUnclaimedRecovery(
  manifest: SandboxControlManifest, id: string, transitionProtocolActive: boolean,
  startedCommitted: boolean, brokerOwns: () => boolean
) {
  if (!brokerOwns()) return { kind: 'ownership-lost' } as const;
  if (transitionProtocolActive && startedCommitted) {
    writeSandboxControlResponse(manifest, unknown(id));
    return { kind: 'retain' } as const;
  }
  writeSandboxControlResponse(manifest, notExecuted(id));
  return { kind: 'cleanup' } as const;
}

function prepareProcessingEntry(
  manifest: SandboxControlManifest, id: string, descriptor: string, existingResponse: string,
  processingDirectory: string, transitionProtocolActive: boolean, startedCommitted: boolean, brokerOwns: () => boolean
) {
  if (!fs.existsSync(descriptor)) {
    return publishUnclaimedRecovery(manifest, id, transitionProtocolActive, startedCommitted, brokerOwns);
  }
  const prepared = prepareProcessingRecovery(manifest, id, descriptor, existingResponse, processingDirectory,
    transitionProtocolActive, startedCommitted, brokerOwns);
  if (prepared.kind !== 'ready') return prepared;
  const { evidence, existing } = prepared;
  const { request, resultEvidence, terminalResult, payload, payloadInvalid } = evidence;
  if (existing) {
    if (!request || !resultEvidence) return { kind: 'retain' } as const;
    if (!terminalResult && request.family !== 'task-create') return { kind: 'retain' } as const;
    return { kind: 'reconcile', request, resultEvidence, response: existing, payload, payloadInvalid } as const;
  }
  if (!terminalResult) {
    return publishWithoutTerminalResult(manifest, id, evidence, brokerOwns);
  }
  if (!brokerOwns()) return { kind: 'ownership-lost' } as const;
  if (!resultEvidence || !request || payloadInvalid) return { kind: 'retain' } as const;
  return { kind: 'recover', request, resultEvidence, terminalResult, payload } as const;
}

function recoverProcessing(manifest: SandboxControlManifest, brokerOwns: () => boolean): boolean {
  for (const entry of fs.readdirSync(manifest.processingDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9-]{16,64}$/.test(entry.name)) continue;
    if (!brokerOwns()) return false;
    const descriptor = executionPath(manifest, entry.name);
    const existingResponse = responsePath(manifest, entry.name);
    const processingDirectory = path.join(manifest.processingDir, entry.name);
    const transitionsDirectory = path.join(processingDirectory, 'transitions');
    const transitionProtocolActive = fs.existsSync(transitionsDirectory);
    const startedCommitted = fs.existsSync(path.join(transitionsDirectory, 'started-committed.json'));
    const prepared = prepareProcessingEntry(manifest, entry.name, descriptor, existingResponse, processingDirectory,
      transitionProtocolActive, startedCommitted, brokerOwns);
    let payloadReferenced: boolean;
    switch (prepared.kind) {
      case 'ownership-lost': return false;
      case 'retain': continue;
      case 'cleanup':
        payloadReferenced = false;
        break;
      case 'reconcile': {
        const reconciliation = terminalMatchesEvidence(
          prepared.request, prepared.response, prepared.resultEvidence, prepared.payload, prepared.payloadInvalid
        );
        if (!reconciliation.valid) continue;
        payloadReferenced = reconciliation.payloadReferenced;
        break;
      }
      case 'recover': {
        const recovered = recoveryResponse(manifest, prepared.request, prepared.resultEvidence, prepared.payload, prepared.terminalResult);
        if (!recovered) continue;
        if (!publishRecoveredResponse(manifest, entry.name, recovered, transitionProtocolActive)) continue;
        payloadReferenced = Boolean(prepared.payload);
        break;
      }
    }
    if (!brokerOwns()) return false;
    cleanupProcessing(manifest, entry.name, processingDirectory, payloadReferenced);
  }
  return true;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sandboxControlSafeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => {
    const normalized = key.toUpperCase();
    return !normalized.startsWith('AGENT_INFRA_CONTROL_')
      && normalized !== 'AGENT_INFRA_TASK_ID'
      && normalized !== 'AGENT_INFRA_RUNTIME_DIR'
      && normalized !== 'AGENT_INFRA_EXECUTOR_MANIFEST';
  }));
}

function validateClaimedRequest(
  manifest: SandboxControlManifest, claimed: string, reasonCode: string | null, active: ActiveExecution | null
): SandboxControlRequest {
  if (reasonCode) throw new Error(reasonCode);
  if (active) throw new Error('SANDBOX_CONTROL_BUSY');
  return validateSandboxControlRequest(JSON.parse(fs.readFileSync(claimed, 'utf8')), manifest);
}

function gateValidatedRequest(
  manifest: SandboxControlManifest, request: SandboxControlRequest, claimed: string,
  bindingCheck: (manifest: SandboxControlManifest) => string | null
): void {
  criticalRequestPhase(manifest, request, 'validated', 'in-progress');
  appendBrokerAudit(manifest, 'request-validated', {
    ...requestAuditFields(manifest, request),
    requestPath: claimed
  });
  if (bindingCheck(manifest)) throw new Error('SANDBOX_WORKTREE_BINDING_LOST');
  if (readActiveLease(manifest)) throw new Error('SANDBOX_CONTROL_HANDOFF_ACTIVE');
  criticalRequestPhase(manifest, request, 'gated', 'in-progress');
  appendBrokerAudit(manifest, 'request-gates-passed', {
    ...requestAuditFields(manifest, request),
    requestPath: claimed,
    bindingChecked: true,
    handoffLeaseChecked: true
  });
}

function reserveRequestExecution(
  manifest: SandboxControlManifest, request: SandboxControlRequest, claimed: string, options: { internalCliPath?: string }
): void {
  criticalRequestPhase(manifest, request, 'reserved', 'in-progress');
  writeSandboxControlReservation(manifest, request.id, sandboxControlGenerationUsage(manifest));
  appendBrokerAudit(manifest, 'executor-reservation-written', {
    ...requestAuditFields(manifest, request),
    requestPath: claimed,
    executionPath: executionPath(manifest, request.id)
  });
  appendBrokerAudit(manifest, 'executor-prepare-start', {
    ...requestAuditFields(manifest, request),
    requestPath: claimed,
    executorCwd: manifest.repoRoot,
    executorEntry: options.internalCliPath ?? process.argv[1] ?? null
  });
}

function retryResultEvidence(
  manifest: SandboxControlManifest, execution: ActiveExecution, result: SandboxControlExecutionResult
): void {
  try {
    execution.result = sanitizeSandboxControlResult(manifest, result);
    writeSandboxControlResultEvidence(manifest, execution.request.id, execution.result);
    execution.resultEvidenceWritten = true;
    execution.failure = null;
    execution.settled = true;
  } catch (error) {
    execution.failure = error;
  }
}

function publishSettledExecution(
  manifest: SandboxControlManifest, execution: ActiveExecution, brokerOwns: () => boolean
): boolean {
  if (execution.result && execution.resultEvidenceWritten) {
    return publishExecutionResult(manifest, execution.request, execution.result, brokerOwns);
  }
  return writeSandboxControlResponse(manifest, unknown(execution.request.id));
}

function cleanupPublishedExitExecution(
  manifest: SandboxControlManifest, execution: ActiveExecution,
  result: SandboxControlExecutionResult, brokerOwns: () => boolean
): boolean {
  if (publishExecutionResult(manifest, execution.request, result, brokerOwns)) {
    if (brokerOwns()) {
      removeAcceptedResponse(manifest, execution.request.id);
      fs.rmSync(path.join(manifest.processingDir, execution.request.id), { recursive: true, force: true });
      return true;
    }
  }
  return false;
}

function finishActiveExecutionOnExit(
  manifest: SandboxControlManifest, execution: ActiveExecution, brokerOwns: () => boolean
): void {
  const owned = brokerOwns();
  if (owned && execution.result && !execution.resultEvidenceWritten) {
    retryResultEvidence(manifest, execution, execution.result);
  }
  if (owned && execution.result && execution.resultEvidenceWritten
    && cleanupPublishedExitExecution(manifest, execution, execution.result, brokerOwns)) return;
  execution.prepared.terminate(owned);
  if (owned && brokerOwns() && !execution.resultEvidenceWritten) {
    writeSandboxControlResponse(manifest, unknown(execution.request.id));
  }
}

function registerExecutionCompletion(
  manifest: SandboxControlManifest, request: SandboxControlRequest,
  preparedExecution: PreparedSandboxControlExecution, execution: ActiveExecution
): void {
  preparedExecution.completion.then(
    (result) => {
      execution.result = sanitizeSandboxControlResult(manifest, result);
      appendBrokerAudit(manifest, 'executor-completed', {
        ...requestAuditFields(manifest, request),
        ...resultAuditFields(execution.result),
        childPid: preparedExecution.execution.child.pid,
        childStartTime: preparedExecution.execution.child.startTime
      });
      try {
        writeSandboxControlResultEvidence(manifest, request.id, execution.result);
        execution.resultEvidenceWritten = true;
        execution.settled = true;
        appendBrokerAudit(manifest, 'executor-result-evidence-written', {
          ...requestAuditFields(manifest, request),
          resultPath: path.join(manifest.processingDir, request.id, 'result.json'),
          ...resultAuditFields(execution.result)
        });
      } catch (error) {
        execution.failure = error;
        appendBrokerAudit(manifest, 'executor-result-evidence-failed', {
          ...requestAuditFields(manifest, request),
          errorType: error instanceof Error ? error.name : typeof error,
        });
      }
    },
    (error) => {
      execution.failure = error;
      execution.settled = true;
      appendBrokerAudit(manifest, 'executor-failed', {
        ...requestAuditFields(manifest, request),
        childPid: preparedExecution.execution.child.pid,
        childStartTime: preparedExecution.execution.child.startTime,
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  );
}

function recordAcceptedRequest(
  manifest: SandboxControlManifest, request: SandboxControlRequest, id: string
): void {
  criticalRequestPhase(manifest, request, 'accepted-authorized', 'in-progress');
  writeAcceptedResponse(manifest, {
    version: 2, id, phase: 'accepted', exitCode: null, stdout: '', stderr: '', error: null
  });
  writeSandboxControlTransition(manifest, { requestId: request.id, phase: 'accepted-committed' });
  appendBrokerAudit(manifest, 'request-accepted', {
    ...requestAuditFields(manifest, request),
    acceptedPath: acceptedResponsePath(manifest, id),
    executionPhase: 'prepared'
  });
}

type PreparedStartResult = 'continue' | 'break' | 'next' | { startError: unknown };

function requestFileNames(requestsDir: string, quiescing: boolean): string[] {
  return quiescing ? [] : fs.readdirSync(requestsDir).sort().filter((name) => /^[a-f0-9-]{16,64}\.json$/.test(name));
}

function acceptAndStartPrepared(
  manifest: SandboxControlManifest, request: SandboxControlRequest, id: string,
  prepared: PreparedSandboxControlExecution, execution: ActiveExecution, brokerOwns: () => boolean
): PreparedStartResult {
  registerExecutionCompletion(manifest, request, prepared, execution);
  if (!brokerOwns()) {
    prepared.terminate(false);
    return 'continue';
  }
  recordAcceptedRequest(manifest, request, id);
  if (!brokerOwns()) {
    prepared.terminate(false);
    return 'break';
  }
  try {
    criticalRequestPhase(manifest, request, 'start-authorized', 'in-progress', `${prepared.execution.child.pid}`);
    appendBrokerAudit(manifest, 'executor-start', {
      ...requestAuditFields(manifest, request),
      childPid: prepared.execution.child.pid,
      childStartTime: prepared.execution.child.startTime,
      executionPath: executionPath(manifest, request.id)
    });
    prepared.start(brokerOwns);
  } catch (error) {
    return { startError: error };
  }
  return 'next';
}

type SandboxControlServeOptions = {
  timing?: SandboxControlTimingPolicy;
  inspectContainer?: (manifest: SandboxControlManifest) => Promise<ContainerObservation>;
  bindingCheck?: (manifest: SandboxControlManifest) => string | null;
  prepareExecution?: typeof prepareSandboxControlExecution;
  internalCliPath?: string;
};

function readBrokerStartupInputs(manifestPath: string, options: SandboxControlServeOptions) {
  const timing = options.timing ?? DEFAULT_SANDBOX_CONTROL_TIMING;
  const inspectContainer = options.inspectContainer ?? ((value: SandboxControlManifest) => inspectSandboxControlContainer(value));
  const bindingCheck = options.bindingCheck ?? bindingReason;
  const prepareExecution = options.prepareExecution ?? prepareSandboxControlExecution;
  const manifest = readSandboxControlManifest(manifestPath);
  const root = path.dirname(manifestPath);
  assertCurrentSandboxControlIdentity(manifest, manifestPath);
  const startTime = getProcessStartTime(process.pid);
  if (!startTime) throw new Error('SANDBOX_CONTROL_BROKER_IDENTITY_UNAVAILABLE');
  return { timing, inspectContainer, bindingCheck, prepareExecution, manifest, root, startTime };
}

export async function serveSandboxControl(
  manifestPath: string,
  signal: AbortSignal = new AbortController().signal,
  options: SandboxControlServeOptions = {}
): Promise<void> {
  const { timing, inspectContainer, bindingCheck, prepareExecution, manifest, root, startTime } =
    readBrokerStartupInputs(manifestPath, options);
  const brokerId = randomUUID();
  const releaseStartup = await acquireSandboxControlBrokerStartup(root, { pid: process.pid, startTime, brokerId });
  const requestsDir = path.join(manifest.channelDir, 'requests');
  const responsesDir = path.join(manifest.channelDir, 'responses');
  const consumedDir = path.join(root, 'consumed');
  const broker: BrokerOwner = {
    version: 3,
    pid: process.pid,
    startTime,
    brokerId,
    token: manifest.token,
    generation: manifest.generation
  };
  const brokerPath = path.join(root, 'broker.json');
  const brokerRecord = `${JSON.stringify(broker)}\n`;
  const brokerOwns = (): boolean => {
    try {
      return fs.readFileSync(brokerPath, 'utf8') === brokerRecord;
    } catch {
      return false;
    }
  };
  function initializeBrokerFiles(): boolean {
    for (const directory of [manifest.channelDir, requestsDir, responsesDir, consumedDir, manifest.publicStatusDir, manifest.processingDir]) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    assertRealDirectory(manifest.channelDir);
    assertRealDirectory(requestsDir, manifest.channelDir);
    assertRealDirectory(responsesDir, manifest.channelDir);
    assertRealDirectory(consumedDir, root);
    assertRealDirectory(manifest.publicStatusDir, root);
    assertRealDirectory(manifest.processingDir, root);
    fs.writeFileSync(brokerPath, brokerRecord, { mode: 0o600, flag: 'wx' });
    if (isSandboxControlRootQuiescing(root)) {
      if (fs.readFileSync(brokerPath, 'utf8') === brokerRecord) fs.unlinkSync(brokerPath);
      return false;
    }
    return true;
  }
  try {
    if (!initializeBrokerFiles()) return;
  } finally {
    releaseStartup();
  }
  function readInitialTaskView() {
    let startupReceipt: unknown = null;
    if (manifest.taskId) {
      try {
        startupReceipt = readTaskFinalizationReceipt(manifest.repoRoot, manifest.taskId);
      } catch {
        startupReceipt = {};
      }
    }
    const initialTaskView = taskViewForManifest({ ...manifest, receipt: startupReceipt });
    return readPublishedTaskView(initialTaskView, 'merge');
  }
  function readPublishedTaskView(fallback: SandboxTaskView, mode: 'merge' | 'replace'): SandboxTaskView {
    try {
      const previous = readSandboxControlStatus(manifest.publicStatusDir);
      if (previous.generation === manifest.generation) {
        return mode === 'merge' ? mergeSandboxTaskView(fallback, previous.taskView) : previous.taskView;
      }
    } catch {
      // Keep the phase's existing view when the projection cannot be used.
    }
    return fallback;
  }
  const initialTaskView = readInitialTaskView();
  function isCurrentManifest(): boolean {
    let current: SandboxControlManifest;
    try {
      current = readSandboxControlManifest(manifestPath);
      assertCurrentSandboxControlIdentity(current, manifestPath);
    } catch {
      return false;
    }
    return current.token === manifest.token && current.generation === manifest.generation;
  }
  let lastState = '';
  let lastTaskView = '';
  let lastStatusAt = 0;
  let nextBindingCheckAt = 0;
  let nextContainerHeartbeatAt = Date.now() + timing.containerHeartbeatMs;
  let containerReasonCode: string | null = null;
  let containerBackoffMs = timing.parkedBindingInitialMs;
  let bindingReasonCode: string | null = null;
  let bindingBackoffMs: number = timing.parkedBindingInitialMs;
  function applyContainerHeartbeat(observation: ContainerObservation): void {
    if (observation.state === 'found') {
      containerReasonCode = null;
      containerBackoffMs = timing.parkedBindingInitialMs;
      nextContainerHeartbeatAt = Date.now() + timing.containerHeartbeatMs;
    } else {
      const missing = observation.state === 'absent';
      containerReasonCode = missing ? 'SANDBOX_CONTROL_CONTAINER_ABSENT' : 'SANDBOX_CONTROL_CONTAINER_UNKNOWN';
      appendDiagnosticAudit(manifest, missing ? 'container-heartbeat-absent' : 'container-heartbeat-unknown', {
        reason: observation.state === 'unknown' ? observation.reason : 'recorded container was not found'
      });
      const backoff = nextSandboxControlBackoff(containerBackoffMs, timing.slowCheckMs);
      nextContainerHeartbeatAt = Date.now() + backoff.delayMs;
      containerBackoffMs = backoff.nextDelayMs;
    }
  }

  function refreshAvailability(): { reasonCode: string | null; now: number } | null {
    let reasonCode: string | null = null;
    try {
      if (!brokerOwns()) return null;
      if (cleanupStaleSandboxControlLease(manifest)) {
        if (!brokerOwns()) return null;
        appendBrokerAudit(manifest, 'lease-stale-cleanup');
      }
      if (readActiveLease(manifest)) reasonCode = 'SANDBOX_CONTROL_HANDOFF_ACTIVE';
    } catch {
      reasonCode = 'SANDBOX_CONTROL_HANDOFF_ACTIVE';
    }
    const now = Date.now();
    if (now >= nextBindingCheckAt) {
      bindingReasonCode = bindingCheck(manifest);
      if (bindingReasonCode) {
        const backoff = nextSandboxControlBackoff(bindingBackoffMs, timing.slowCheckMs);
        nextBindingCheckAt = now + backoff.delayMs;
        bindingBackoffMs = backoff.nextDelayMs;
      } else {
        nextBindingCheckAt = now + timing.slowCheckMs;
        bindingBackoffMs = timing.parkedBindingInitialMs;
      }
    }
    reasonCode ??= containerReasonCode;
    reasonCode ??= bindingReasonCode;
    return { reasonCode, now };
  }

  function publishAndCleanupSettled(settledExecution: ActiveExecution | null): boolean {
    if (!settledExecution) return true;
    if (!brokerOwns()) return false;
    if (!publishSettledExecution(manifest, settledExecution, brokerOwns)) return false;
    appendBrokerAudit(manifest, 'executor-result-published', {
      ...requestAuditFields(manifest, settledExecution.request),
      resultAvailable: settledExecution.result !== null,
      resultEvidenceWritten: settledExecution.resultEvidenceWritten,
      ...(settledExecution.result ? resultAuditFields(settledExecution.result) : {})
    });
    if (!brokerOwns()) return false;
    removeAcceptedResponse(manifest, settledExecution.request.id);
    fs.rmSync(path.join(manifest.processingDir, settledExecution.request.id), { recursive: true, force: true });
    return true;
  }

  function releaseBrokerRecord(): void {
    if (brokerOwns()) {
      appendDiagnosticAudit(manifest, 'broker-stop', { pid: broker.pid, brokerId: broker.brokerId });
      try {
        if (fs.readFileSync(brokerPath, 'utf8') === brokerRecord) fs.unlinkSync(brokerPath);
      } catch {
        // A newer owner or recovery path owns the record.
      }
    }
  }

  function publishBrokerStarting(taskView: SandboxTaskView): boolean {
    writeSandboxControlStatus(manifest, broker, 'starting', null, null, Date.now(), taskView);
    if (!brokerOwns()) return false;
    appendBrokerAudit(manifest, 'broker-start', {
      pid: broker.pid,
      brokerId: broker.brokerId
    });
    return true;
  }

  let firstRoundTaskView: SandboxTaskView | null = null;
  try {
    if (!brokerOwns() || isSandboxControlRootQuiescing(root)) return;
    if (!publishBrokerStarting(initialTaskView)) return;
    if (!recoverProcessing(manifest, brokerOwns)) return;
    firstRoundTaskView = readPublishedTaskView(initialTaskView, 'replace');
  } finally {
    if (firstRoundTaskView === null) releaseBrokerRecord();
  }

  let active = null as ActiveExecution | null;
  let taskView = firstRoundTaskView;
  function publishCodexTaskProjection(reasonCode: string | null, now: number): void {
    if (manifest.mode !== 'task-bound' || !manifest.taskId) return;
    try {
      const directory = codexTaskProjectionDir(root, manifest.taskId, manifest.generation);
      const markerPath = path.join(directory, 'verified.json');
      const markerStat = fs.lstatSync(markerPath);
      if (!markerStat.isFile() || markerStat.isSymbolicLink()) return;
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Record<string, unknown>;
      const verified = marker.version === 1 && marker.taskId === manifest.taskId
        && marker.generation === manifest.generation && marker.containerId === manifest.containerIdentity.id;
      let receipt: unknown = null;
      try { receipt = readTaskFinalizationReceipt(manifest.repoRoot, manifest.taskId); } catch { receipt = {}; }
      const view = taskViewForManifest({ ...manifest, receipt });
      const projection = codexTaskProjection({
        taskId: manifest.taskId, generation: manifest.generation, containerId: manifest.containerIdentity.id,
        view, healthy: reasonCode === null && !isSandboxControlRootQuiescing(root), verified, now
      });
      if (brokerOwns()) atomicWriteJson(path.join(directory, 'status.json'), projection, 0o644, false);
    } catch {
      // Missing or invalid host evidence never creates an authorization; an older projection expires.
    }
  }
  function publishBrokerStatus(reasonCode: string | null, now: number, taskView: SandboxTaskView, requestId: string | null): void {
    const state = reasonCode ? 'parked' : requestId !== null ? 'busy' : 'healthy';
    const stateKey = `${state}:${reasonCode ?? ''}:${requestId ?? ''}`;
    const taskViewKey = JSON.stringify(taskView);
    if (brokerOwns() && (stateKey !== lastState || taskViewKey !== lastTaskView || now - lastStatusAt >= timing.controlTickMs)) {
      writeSandboxControlStatus(manifest, broker, state, reasonCode, requestId, now, taskView);
      publishCodexTaskProjection(reasonCode, now);
      lastStatusAt = now;
      lastTaskView = taskViewKey;
    }
    if (brokerOwns() && stateKey !== lastState) {
      appendBrokerAudit(manifest, 'broker-state', { state, reasonCode, requestId });
      lastState = stateKey;
    }
  }

  function beginBrokerRound(): boolean {
    if (!brokerOwns() || !isCurrentManifest()) return false;
    if (active?.result && !active.resultEvidenceWritten) {
      retryResultEvidence(manifest, active, active.result);
    }
    return true;
  }

  function prepareRoundPublication() {
    let settledExecution: ActiveExecution | null = null;
    if (active?.settled) {
      if (!brokerOwns()) return null;
      settledExecution = active;
      active = null;
    }
    const availability = refreshAvailability();
    if (!availability) return null;
    return {
      ...availability,
      settledExecution
    };
  }

  function publishCurrentRound() {
    const publication = prepareRoundPublication();
    if (!publication) return null;
    const { reasonCode, now, settledExecution } = publication;
    publishBrokerStatus(reasonCode, now, taskView, active?.request.id ?? null);
    if (!publishAndCleanupSettled(settledExecution)) return null;
    return { reasonCode };
  }

  async function runBroker(): Promise<void> {
    try {
      while (!signal.aborted) {
        if (!beginBrokerRound()) break;
        const heartbeatNow = Date.now();
        if (heartbeatNow >= nextContainerHeartbeatAt) {
          let observation: ContainerObservation;
          try {
            observation = await inspectContainer(manifest);
          } catch (error) {
            observation = { state: 'unknown', reason: controlError(error).code };
          }
          if (!brokerOwns()) break;
          applyContainerHeartbeat(observation);
        }

        const publication = publishCurrentRound();
        if (!publication) break;
        const { reasonCode } = publication;

        let retiring = false;
        const quiescing = isSandboxControlRootQuiescing(root);
        if (quiescing && !active) break;
        const pendingRequests = requestFileNames(requestsDir, quiescing).values();
        function nextAdmittedRequest() {
          for (const name of pendingRequests) {
            const id = name.slice(0, -5);
            const source = path.join(requestsDir, name);
            let claimed: string | null = null;
            let validatedRequest: SandboxControlRequest | null = null;
            let prepared: PreparedSandboxControlExecution | null = null;
            function compensateStartFailure(error: unknown, request: SandboxControlRequest, execution: PreparedSandboxControlExecution): boolean {
              appendBrokerAudit(manifest, 'executor-start-failed', {
                ...requestAuditFields(manifest, request),
                errorType: error instanceof Error ? error.name : typeof error,
              });
              const owned = brokerOwns();
              execution.terminate(owned);
              if (!owned || !brokerOwns()) {
                active = null;
                retiring = true;
                return false;
              }
              writeSandboxControlResponse(manifest, unknown(id));
              if (!brokerOwns()) {
                active = null;
                retiring = true;
                return false;
              }
              removeAcceptedResponse(manifest, id);
              fs.rmSync(path.join(manifest.processingDir, id), { recursive: true, force: true });
              active = null;
              claimed = null;
              if (!brokerOwns()) {
                retiring = true;
                return false;
              }
              appendBrokerAudit(manifest, 'executor-gate-failed', { requestId: id });
              return true;
            }
            function rejectRequest(error: unknown): boolean {
              if (prepared) {
                try { prepared.terminate(brokerOwns()); } catch { /* cleanup is best effort after a failed admission */ }
                prepared = null;
                active = null;
              }
              if (!brokerOwns()) {
                retiring = true;
                return false;
              }
              const detail = controlError(error);
              appendBrokerAudit(manifest, 'request-rejected', {
                requestId: id,
                requestFamily: validatedRequest?.family ?? null,
                sandboxTaskId: manifest.taskId,
                requestPath: claimed,
                errorCode: detail.code,
                errorRetryable: detail.retryable,
                errorType: error instanceof Error ? error.name : typeof error,
              });
              writeSandboxControlResponse(manifest, rejected(id, error));
              if (!brokerOwns()) {
                retiring = true;
                return false;
              }
              removeAcceptedResponse(manifest, id);
              if (claimed) fs.rmSync(path.dirname(claimed), { recursive: true, force: true });
              return true;
            }
            function claimAndReserve(): { request: SandboxControlRequest; claimPath: string } | null {
              if (isSandboxControlRootQuiescing(root)) {
                retiring = true;
                return null;
              }
              if (!brokerOwns()) {
                retiring = true;
                return null;
              }
              const claimPath = claimRequest(manifest, source, id);
              claimed = claimPath;
              appendBrokerAudit(manifest, 'request-claimed', {
                requestId: id,
                requestSourcePath: source,
                requestClaimedPath: claimPath,
                requestProcessingDir: path.dirname(claimPath)
              });
              if (!brokerOwns()) {
                retiring = true;
                return null;
              }
              consumeRequest(consumedDir, id);
              if (!brokerOwns()) {
                retiring = true;
                return null;
              }
              const request = validateClaimedRequest(manifest, claimPath, reasonCode, active);
              validatedRequest = request;
              gateValidatedRequest(manifest, request, claimPath, bindingCheck);
              reserveRequestExecution(manifest, request, claimPath, options);
              return { request, claimPath };
            }
            function startPrepared(request: SandboxControlRequest, preparedExecution: PreparedSandboxControlExecution | null): 'continue' | 'break' | 'next' {
              if (!preparedExecution) throw new Error('SANDBOX_CONTROL_EXECUTION_PREPARE_INVALID');
              criticalRequestPhase(manifest, request, 'prepared', 'in-progress', `${preparedExecution.execution.child.pid}`);
              appendBrokerAudit(manifest, 'executor-prepared', {
                ...requestAuditFields(manifest, request),
                requestPath: claimed,
                executorCwd: manifest.repoRoot,
                childPid: preparedExecution.execution.child.pid,
                childStartTime: preparedExecution.execution.child.startTime,
                childProcessGroupId: preparedExecution.execution.child.processGroupId,
                executionPath: executionPath(manifest, request.id)
              });
              const execution: ActiveExecution = {
                request, prepared: preparedExecution, result: null,
                resultEvidenceWritten: false, failure: null, settled: false
              };
              active = execution;
              const start = acceptAndStartPrepared(manifest, request, id, preparedExecution, execution, brokerOwns);
              if (typeof start === 'object') {
                if (!compensateStartFailure(start.startError, request, preparedExecution)) return 'break';
                return 'continue';
              }
              if (start !== 'next') {
                active = null;
                retiring = true;
              }
              return start;
            }
            try {
              const admission = claimAndReserve();
              if (!admission) return null;
              const { request, claimPath } = admission;
              return {
                prepare: () => prepareExecution({
                  manifest, manifestPath, request, requestPath: claimPath,
                  internalCliPath: options.internalCliPath ?? process.argv[1]!
                }),
                start: (value: PreparedSandboxControlExecution | null) => {
                  prepared = value;
                  return startPrepared(request, prepared);
                },
                reject: rejectRequest
              };
            } catch (error) {
              if (!rejectRequest(error)) return null;
            }
          }
          return null;
        }
        for (let admission = nextAdmittedRequest(); admission; admission = nextAdmittedRequest()) {
          let shouldStopScanning: boolean;
          try {
            shouldStopScanning = admission.start(await admission.prepare()) === "break";
          } catch (error) {
            shouldStopScanning = !admission.reject(error);
          }
          if (shouldStopScanning) break;
        }
        if (retiring || !brokerOwns()) break;
        await delay(timing.controlTickMs);
      }
    } finally {
      if (active) {
        finishActiveExecutionOnExit(manifest, active, brokerOwns);
      }
      publishCodexTaskProjection('SANDBOX_CONTROL_BROKER_STOPPED', Date.now());
      releaseBrokerRecord();
    }
  }

  return runBroker();
}
