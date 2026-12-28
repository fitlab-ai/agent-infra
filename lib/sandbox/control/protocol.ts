import { createHash } from 'node:crypto';
import { validateTaskCreateCandidate, type TaskCreateCandidateV1 } from '../../task/create.ts';
import type { ProcessIdentity } from '../../process-state.ts';
import type { SandboxTaskView } from './task-view.ts';

export const SANDBOX_CONTROL_MAX_BYTES = 64 * 1024;
export const SANDBOX_CONTROL_MAX_LOGICAL_RECORDS = 1024;
export const SANDBOX_CONTROL_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
export const SANDBOX_CONTROL_MAX_TERMINAL_RECORD_BYTES = 1024 * 1024;
export const SANDBOX_CONTROL_RESERVATION_BYTES = SANDBOX_CONTROL_MAX_TERMINAL_RECORD_BYTES + 4 * 1024;
export const SANDBOX_CONTROL_STATUS_STALE_MS = 1_500;
export const SANDBOX_CONTROL_FUTURE_SKEW_MS = 1_000;
export const SANDBOX_CONTROL_FAMILIES = ['task-lifecycle', 'task-create', 'git-sign'] as const;
export type SandboxControlTimingPolicy = Readonly<{
  controlTickMs: number;
  parkedBindingInitialMs: number;
  slowCheckMs: number;
  containerHeartbeatMs: number;
  quiesceDeadlineMs: number;
}>;
export const DEFAULT_SANDBOX_CONTROL_TIMING: SandboxControlTimingPolicy = Object.freeze({
  controlTickMs: 250,
  parkedBindingInitialMs: 1_000,
  slowCheckMs: 5_000,
  containerHeartbeatMs: 5_000,
  quiesceDeadlineMs: 7_000
} as const);

export type SandboxControlFamily = typeof SANDBOX_CONTROL_FAMILIES[number];
export type SandboxControlContainerIdentity = Readonly<{
  id: string;
  labels: Readonly<Record<string, string>>;
}>;
export type SandboxControlManifestBase = Readonly<{
  engine: string; repoRoot: string; worktreeRoot: string; project: string; container: string;
  containerIdentity: SandboxControlContainerIdentity;
  branch: string; mode: 'task-bound' | 'branch-only'; taskId: string | null; token: string;
  generation: string; controlRootId: string; channelDir: string; publicStatusDir: string; processingDir: string;
}>;
export type SandboxControlManifest = SandboxControlManifestBase & Readonly<{ runtimeDir: string }>;
export type SandboxControlBrokerOwner = ProcessIdentity & Readonly<{
  version: 3;
  brokerId: string;
  token: string;
  generation: string;
}>;
export type SandboxControlExecutorGateV2 = Readonly<{
  version: 2;
  nonce: string;
  owner: SandboxControlBrokerOwner;
  requestId: string;
  signingIdentity?: import('./git-sign.ts').HostSigningIdentity;
}>;
type RequestBase = Readonly<{ version: 5; id: string }>;
export type SandboxTaskCommandRequest = RequestBase & Readonly<{
  family: 'task-lifecycle'; args: string[];
}>;
export type SandboxTaskCreateRequest = RequestBase & Readonly<{
  family: 'task-create'; candidate: TaskCreateCandidateV1;
}>;
export type SandboxGitSignRequest = RequestBase & Readonly<{ family: 'git-sign'; fingerprint: string; data: string }>;
export type SandboxControlRequest = SandboxTaskCommandRequest | SandboxTaskCreateRequest | SandboxGitSignRequest;
export type SandboxControlError = Readonly<{ code: string; message: string; retryable: boolean }>;
export type SandboxControlResultEvidence = Readonly<{
  version: 1;
  id: string;
  generation: string;
  exitCode: number;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutSha256: string;
  stderrSha256: string;
  captureState: 'metadata-only';
}>;
export type SandboxControlPayloadReference = Readonly<{
  version: 1;
  id: string;
  generation: string;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutSha256: string;
  stderrSha256: string;
}>;
export type SandboxControlPayload = SandboxControlPayloadReference & Readonly<{
  stdout: string;
  stderr: string;
}>;
export type SandboxControlReservation = Readonly<{
  version: 1;
  id: string;
  generation: string;
  logicalRecords: 1;
  bytes: number;
  createdAt: number;
}>;
export type SandboxControlResponse = Readonly<{
  version: 2; id: string; phase: 'accepted' | 'completed' | 'rejected'; exitCode: number | null;
  stdout: string; stderr: string; error: SandboxControlError | null;
  outputState?: 'available' | 'unavailable';
  payload?: SandboxControlPayloadReference | null;
}>;
export type SandboxControlStatus = Readonly<{
  version: 3; generation: string; broker: ProcessIdentity & { brokerId: string };
  state: 'starting' | 'healthy' | 'busy' | 'parked'; reasonCode: string | null;
  activeRequestId: string | null; updatedAt: number; taskView: SandboxTaskView;
}>;
export type SandboxControlLease = Readonly<{
  version: 2; generation: string; nonce: string; owner: ProcessIdentity;
  issuedAt: number; expiresAt: number; taskId: string | null; branch: string; reason: string;
}>;
export type SandboxControlExecution = Readonly<{
  version: 2; generation: string; requestId: string; nonce: string;
  child: ProcessIdentity & { processGroupId: number | null };
  phase: 'prepared' | 'running' | 'terminating'; updatedAt: number;
}>;

export class SandboxControlProtocolError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, message: string, retryable = false) {
    super(`${code}: ${message}`);
    this.name = 'SandboxControlProtocolError';
    this.code = code;
    this.retryable = retryable;
  }
}

function fail(code: string, message: string, retryable = false): never {
  throw new SandboxControlProtocolError(code, message, retryable);
}

function validResultEvidenceKeys(evidence: Partial<SandboxControlResultEvidence> | null): boolean {
  const keys = evidence && typeof evidence === 'object' ? Object.keys(evidence).sort().join(',') : '';
  return keys === 'captureState,exitCode,generation,id,stderrBytes,stderrSha256,stdoutBytes,stdoutSha256,version';
}

function validResultEvidenceIdentity(evidence: Partial<SandboxControlResultEvidence> | null): boolean {
  return evidence?.version === 1
    && typeof evidence.id === 'string' && /^[a-f0-9-]{16,64}$/u.test(evidence.id)
    && typeof evidence.generation === 'string' && evidence.generation.length > 0;
}

function validResultEvidenceOutputSize(evidence: Partial<SandboxControlResultEvidence> | null): boolean {
  return Number.isSafeInteger(evidence?.exitCode)
    && Number.isSafeInteger(evidence?.stdoutBytes) && (evidence?.stdoutBytes as number) >= 0
    && Number.isSafeInteger(evidence?.stderrBytes) && (evidence?.stderrBytes as number) >= 0
    && (evidence?.stdoutBytes as number) + (evidence?.stderrBytes as number) <= SANDBOX_CONTROL_MAX_RESPONSE_BYTES;
}

function validResultEvidenceDigests(evidence: Partial<SandboxControlResultEvidence> | null): boolean {
  return typeof evidence?.stdoutSha256 === 'string' && /^[a-f0-9]{64}$/u.test(evidence.stdoutSha256)
    && typeof evidence.stderrSha256 === 'string' && /^[a-f0-9]{64}$/u.test(evidence.stderrSha256);
}

function validResultEvidence(value: unknown): value is SandboxControlResultEvidence {
  const evidence = value as Partial<SandboxControlResultEvidence> | null;
  return validResultEvidenceKeys(evidence)
    && validResultEvidenceIdentity(evidence)
    && validResultEvidenceOutputSize(evidence)
    && validResultEvidenceDigests(evidence)
    && evidence?.captureState === 'metadata-only';
}

export function parseSandboxControlResultEvidence(value: unknown): SandboxControlResultEvidence {
  if (!validResultEvidence(value)) throw new Error('SANDBOX_CONTROL_RESULT_EVIDENCE_INVALID');
  return value;
}

function validPayloadIdentity(
  payload: Partial<SandboxControlPayloadReference> | null,
  id: string,
  generation: string
): boolean {
  const keys = payload && typeof payload === 'object' ? Object.keys(payload).sort().join(',') : '';
  return keys === 'generation,id,stderrBytes,stderrSha256,stdoutBytes,stdoutSha256,version'
    && payload?.version === 1
    && payload.id === id
    && payload.generation === generation;
}

function validPayloadByteCounts(payload: Partial<SandboxControlPayloadReference> | null): boolean {
  return Number.isSafeInteger(payload?.stdoutBytes) && (payload?.stdoutBytes as number) >= 0
    && Number.isSafeInteger(payload?.stderrBytes) && (payload?.stderrBytes as number) >= 0
    && (payload?.stdoutBytes as number) + (payload?.stderrBytes as number) <= SANDBOX_CONTROL_MAX_RESPONSE_BYTES;
}

function validPayloadDigests(payload: Partial<SandboxControlPayloadReference> | null): boolean {
  return typeof payload?.stdoutSha256 === 'string' && /^[a-f0-9]{64}$/u.test(payload.stdoutSha256)
    && typeof payload?.stderrSha256 === 'string' && /^[a-f0-9]{64}$/u.test(payload.stderrSha256);
}

function validPayloadOutputMetadata(payload: Partial<SandboxControlPayloadReference> | null): boolean {
  return validPayloadByteCounts(payload) && validPayloadDigests(payload);
}

function validPayloadReference(value: unknown, id: string, generation: string): value is SandboxControlPayloadReference {
  const payload = value as Partial<SandboxControlPayloadReference> | null;
  return validPayloadIdentity(payload, id, generation) && validPayloadOutputMetadata(payload);
}

export function parseSandboxControlPayload(value: unknown): SandboxControlPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('SANDBOX_CONTROL_PAYLOAD_INVALID');
  const payload = value as Partial<SandboxControlPayload>;
  const reference: Partial<SandboxControlPayloadReference> = {
    version: payload.version,
    id: payload.id,
    generation: payload.generation,
    stdoutBytes: payload.stdoutBytes,
    stderrBytes: payload.stderrBytes,
    stdoutSha256: payload.stdoutSha256,
    stderrSha256: payload.stderrSha256
  };
  const keys = Object.keys(payload).sort().join(',');
  if (keys !== 'generation,id,stderr,stderrBytes,stderrSha256,stdout,stdoutBytes,stdoutSha256,version'
    || !validPayloadReference(reference, reference.id as string, reference.generation as string)
    || typeof payload.stdout !== 'string' || typeof payload.stderr !== 'string'
    || Buffer.byteLength(payload.stdout, 'utf8') !== payload.stdoutBytes
    || Buffer.byteLength(payload.stderr, 'utf8') !== payload.stderrBytes
    || createHash('sha256').update(payload.stdout, 'utf8').digest('hex') !== payload.stdoutSha256
    || createHash('sha256').update(payload.stderr, 'utf8').digest('hex') !== payload.stderrSha256) {
    throw new Error('SANDBOX_CONTROL_PAYLOAD_INVALID');
  }
  return payload as SandboxControlPayload;
}

export function parseSandboxControlReservation(value: unknown): SandboxControlReservation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('SANDBOX_CONTROL_RESERVATION_INVALID');
  const reservation = value as Partial<SandboxControlReservation>;
  const keys = Object.keys(reservation).sort().join(',');
  if (keys !== 'bytes,createdAt,generation,id,logicalRecords,version'
    || reservation.version !== 1
    || typeof reservation.id !== 'string' || !/^[a-f0-9-]{16,64}$/u.test(reservation.id)
    || typeof reservation.generation !== 'string' || reservation.generation.length === 0
    || reservation.logicalRecords !== 1
    || !Number.isSafeInteger(reservation.bytes) || (reservation.bytes as number) < SANDBOX_CONTROL_RESERVATION_BYTES
    || !Number.isSafeInteger(reservation.createdAt)) {
    throw new Error('SANDBOX_CONTROL_RESERVATION_INVALID');
  }
  return reservation as SandboxControlReservation;
}

export function isSandboxControlFamily(value: string): value is SandboxControlFamily {
  return SANDBOX_CONTROL_FAMILIES.includes(value as SandboxControlFamily);
}

function hasRequestKeys(request: Record<string, unknown>, expected: readonly string[]): boolean {
  return Object.keys(request).sort().join(',') === expected.join(',');
}

function validRequestHeader(request: Record<string, unknown>): boolean {
  return request.version === 5 && typeof request.id === 'string'
    && /^[a-f0-9-]{16,64}$/.test(request.id)
    && typeof request.family === 'string' && isSandboxControlFamily(request.family);
}

function isTaskCreateRequestShape(request: Record<string, unknown>): boolean {
  return hasRequestKeys(request, ['candidate', 'family', 'id', 'version']);
}

function isTaskCommandRequestShape(
  request: Record<string, unknown>
): request is Record<string, unknown> & { args: string[] } {
  return hasRequestKeys(request, ['args', 'family', 'id', 'version'])
    && Array.isArray(request.args) && request.args.every((arg) => typeof arg === 'string');
}

function validateGitSignRequest(request: Record<string, unknown>): SandboxGitSignRequest {
  if (!hasRequestKeys(request, ['data', 'family', 'fingerprint', 'id', 'version'])
    || typeof request.fingerprint !== 'string' || !/^(?:[A-F0-9]{40}|[A-F0-9]{64})$/u.test(request.fingerprint)
    || typeof request.data !== 'string'
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(request.data)
    || Buffer.from(request.data, 'base64').toString('base64') !== request.data) {
    fail('SANDBOX_CONTROL_REQUEST_INVALID', 'git-sign request schema is invalid');
  }
  return request as SandboxGitSignRequest;
}

export function validateSandboxControlRequest(
  value: unknown,
  manifest: SandboxControlManifest
): SandboxControlRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('SANDBOX_CONTROL_REQUEST_INVALID', 'request must be an object');
  }
  const request = value as Record<string, unknown>;
  if (!validRequestHeader(request)) fail('SANDBOX_CONTROL_REQUEST_INVALID', 'request schema or authorization is invalid');
  if (Buffer.byteLength(JSON.stringify(request), 'utf8') > SANDBOX_CONTROL_MAX_BYTES) {
    fail('SANDBOX_CONTROL_REQUEST_TOO_LARGE', 'request exceeds the control limit');
  }
  if (request.family === 'git-sign') {
    return validateGitSignRequest(request);
  }
  if (request.family === 'task-create') {
    if (!isTaskCreateRequestShape(request)) {
      fail('SANDBOX_CONTROL_REQUEST_INVALID', 'request schema or authorization is invalid');
    }
    return { ...request, candidate: validateTaskCreateCandidate(request.candidate) } as SandboxTaskCreateRequest;
  }
  if (!isTaskCommandRequestShape(request)) {
    fail('SANDBOX_CONTROL_REQUEST_INVALID', 'request schema or authorization is invalid');
  }
  if (request.args[1] === 'complete') {
    fail('SANDBOX_CONTROL_COMMAND_DENIED', 'complete must use task-finalization');
  }
  if (manifest.mode !== 'task-bound' || !manifest.taskId) {
    fail(
      'SANDBOX_CONTROL_BRANCH_ONLY',
      "branch-only sandboxes cannot coordinate tasks; return to the host and run 'ai sandbox start --recreate <task-ref-or-correct-branch>'"
    );
  }
  return request as SandboxTaskCommandRequest;
}

export function bindSandboxControlTask(request: SandboxControlRequest, taskId: string): string[] {
  if (request.family !== 'task-lifecycle') {
    fail('SANDBOX_CONTROL_REQUEST_INVALID', `${request.family} requests do not bind a current task`);
  }
  if (request.args.length === 0) fail('SANDBOX_CONTROL_REQUEST_INVALID', 'command arguments are required');
  return [taskId, ...request.args.slice(1)];
}

export function controlError(error: unknown): SandboxControlError {
  if (error instanceof SandboxControlProtocolError) {
    return { code: error.code, message: error.message, retryable: error.retryable };
  }
  const message = error instanceof Error ? error.message : String(error);
  const code = /^([A-Z][A-Z0-9_]+)/.exec(message)?.[1] ?? 'SANDBOX_CONTROL_INTERNAL_ERROR';
  const retryable = new Set([
    'SANDBOX_CONTROL_BUSY',
    'SANDBOX_CONTROL_HANDOFF_ACTIVE',
    'SANDBOX_WORKTREE_BINDING_LOST'
  ]).has(code);
  return { code, message, retryable };
}
