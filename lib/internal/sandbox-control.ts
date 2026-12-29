import fs from 'node:fs';
import {
  recoverSandboxControl,
  requestSandboxControl,
  requestSandboxGitSign,
  SandboxControlClientError
} from '../sandbox/control/client.ts';
import { serveSandboxControl } from '../sandbox/control/server.ts';
import { runSandboxControlExecutor } from '../sandbox/control/executor.ts';
import type { HostSigningIdentity } from '../sandbox/control/git-sign.ts';
import { ensureInternalHandlerRoute, internalHandlerRoute } from './cli-route-inventory.ts';
import { parseTaskCreateResult, taskCreateExitCode } from '../task/create-service.ts';

function writeClientError(error: SandboxControlClientError): void {
  process.stderr.write(`${error.detail.message}\n`);
  if (error.requestId) process.stderr.write(`SANDBOX_CONTROL_REQUEST_ID: ${error.requestId}\n`);
}

function recoveredExitCode(response: Awaited<ReturnType<typeof recoverSandboxControl>>): number {
  if (response.phase !== 'completed') return response.exitCode ?? 1;
  try {
    const result = parseTaskCreateResult(JSON.parse(response.stdout));
    if (result.control?.requestId === response.id) return taskCreateExitCode(result);
  } catch {
    // Other control families use their own result envelopes.
  }
  return response.exitCode ?? 1;
}

function recoverControl(rest: string[]): void {
  if (rest.length !== 1 || !rest[0]) throw new Error('sandbox-control recover requires <request-id>');
  let response;
  try {
    response = recoverSandboxControl(rest[0]);
  } catch (error) {
    if (!(error instanceof SandboxControlClientError)) throw error;
    writeClientError(error);
    process.exitCode = error.detail.code === 'SANDBOX_CONTROL_RESULT_UNKNOWN' ? 1 : error.detail.retryable ? 75 : 1;
    return;
  }
  process.stdout.write(response.stdout);
  process.stderr.write(response.stderr);
  process.exitCode = response.phase === 'rejected'
    ? response.error?.retryable ? 75 : 1
    : recoveredExitCode(response);
}

function requestGitSign(args: string[]) {
  if (args.length !== 1 || !/^(?:[A-F0-9]{40}|[A-F0-9]{64})$/u.test(args[0]!)) throw new Error('git-sign requires a full fingerprint');
  return requestSandboxGitSign({ fingerprint: args[0]!, data: fs.readFileSync(0) });
}

function clientControl(rest: string[]): void {
  const [family = '', ...commandArgs] = rest;
  let response;
  try {
    if (family === 'git-sign') {
      response = requestGitSign(commandArgs);
    } else {
      response = requestSandboxControl({ family, args: commandArgs });
    }
  } catch (error) {
    if (!(error instanceof SandboxControlClientError)) throw error;
    writeClientError(error);
    process.exitCode = error.detail.retryable ? 75 : 1;
    return;
  }
  process.stdout.write(response.stdout);
  process.stderr.write(response.stderr);
  if (family === 'git-sign' && response.outputState === 'unavailable') {
    process.stderr.write('SANDBOX_CONTROL_SIGNING_OUTPUT_UNAVAILABLE\n');
    process.exitCode = 1;
    return;
  }
  if (response.phase === 'rejected') {
    process.stderr.write(response.error?.message ?? response.stderr);
    process.exitCode = response.error?.retryable ? 75 : 1;
  } else {
    process.exitCode = response.exitCode ?? 1;
  }
}

function executeControlArgs(rest: string[]): { request: string; nonce: string } {
  const requestIndex = rest.indexOf('--request');
  const nonceIndex = rest.indexOf('--nonce');
  const request = requestIndex >= 0 ? rest[requestIndex + 1] : undefined;
  const nonce = nonceIndex >= 0 ? rest[nonceIndex + 1] : undefined;
  if (!request || !nonce) throw new Error('sandbox-control execute requires --request and --nonce');
  return { request, nonce };
}

async function sandboxControl(args: string[]): Promise<void> {
  if (!ensureInternalHandlerRoute('sandbox-control', args)) return;
  const [operation, ...rest] = args;
  if (internalHandlerRoute('sandbox-control', 'serve', operation ?? '')) {
    const manifestIndex = rest.indexOf('--manifest');
    const manifest = manifestIndex >= 0 ? rest[manifestIndex + 1] : undefined;
    if (!manifest) throw new Error('sandbox-control serve requires --manifest');
    const controller = new AbortController();
    const abort = () => controller.abort();
    process.once('SIGINT', abort);
    process.once('SIGTERM', abort);
    try {
      const signingIdentity = process.connected ? await new Promise<HostSigningIdentity | undefined>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('SANDBOX_CONTROL_BROKER_STARTUP_TIMEOUT')), 2_000);
        const disconnected = () => { clearTimeout(timer); reject(new Error('SANDBOX_CONTROL_BROKER_STARTUP_CLOSED')); };
        process.once('disconnect', disconnected);
        process.once('message', (message: unknown) => {
          clearTimeout(timer);
          process.off('disconnect', disconnected);
          const value = message as { signingIdentity?: HostSigningIdentity | null } | null;
          resolve(value?.signingIdentity ?? undefined);
        });
      }) : undefined;
      if (process.connected) process.disconnect?.();
      await serveSandboxControl(manifest, controller.signal, { signingIdentity });
    } finally {
      process.off('SIGINT', abort);
      process.off('SIGTERM', abort);
    }
    return;
  }
  if (internalHandlerRoute('sandbox-control', 'execute', operation ?? '')) {
    const { request, nonce } = executeControlArgs(rest);
    await runSandboxControlExecutor(request, nonce);
    return;
  }
  if (internalHandlerRoute('sandbox-control', 'recover', operation ?? '')) {
    recoverControl(rest);
    return;
  }
  if (internalHandlerRoute('sandbox-control', 'client', operation ?? '')) {
    clientControl(rest);
    return;
  }
  throw new Error('Usage: agent-infra-internal sandbox-control serve --manifest <path> | execute --request <path> --nonce <nonce> | client <family> [args...] | recover <request-id>');
}

export { sandboxControl };
