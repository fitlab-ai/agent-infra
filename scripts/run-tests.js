#!/usr/bin/env node

import { spawn } from 'cross-spawn';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { terminateProcessTree } from './process-tree.js';
import { acquireTestRunLock, releaseTestRunLock, testRunLockEnv } from './test-run-lock.js';
import { testConcurrencyFromEnv } from './test-concurrency.js';

const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => {
    const normalized = key.toUpperCase();
    return normalized !== 'NODE_TEST_CONTEXT'
      && normalized !== 'AGENT_INFRA_SANDBOX'
      && !normalized.startsWith('AGENT_INFRA_CONTROL_')
      && normalized !== 'AGENT_INFRA_TASK_ID'
      && normalized !== 'AGENT_INFRA_RUNTIME_DIR';
  })
);
const testIsolationModule = fileURLToPath(new URL('./test-status-mount-isolation.cjs', import.meta.url));
env.NODE_OPTIONS = [env.NODE_OPTIONS, `--require=${testIsolationModule}`].filter(Boolean).join(' ');
const args = process.argv.slice(2);
const skipBuild = args[0] === '--skip-build';
if (skipBuild) args.shift();
const signals = process.platform === 'win32'
  ? ['SIGINT', 'SIGTERM']
  : ['SIGHUP', 'SIGINT', 'SIGTERM'];
let activeChild;
let receivedSignal;
let terminationPromise;
let testRunLock;
const isolatedHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-infra-test-home-')));
const isolatedGitConfig = path.join(isolatedHome, '.gitconfig');
fs.writeFileSync(isolatedGitConfig, '[user]\n\tname = Agent Infra Test\n\temail = agent-infra-test@example.invalid\n');
env.HOME = isolatedHome;
env.USERPROFILE = isolatedHome;
env.GIT_CONFIG_GLOBAL = isolatedGitConfig;
env.AGENT_INFRA_TEST_HOME = isolatedHome;

function forwardSignal(signal) {
  receivedSignal ??= signal;
  if (!activeChild || terminationPromise) return;
  terminationPromise = terminateProcessTree(activeChild, signal);
}

for (const signal of signals) {
  process.on(signal, forwardSignal);
}

function run(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      env,
      stdio: 'inherit',
      detached: process.platform !== 'win32'
    });
    activeChild = child;
    terminationPromise = undefined;
    if (receivedSignal) forwardSignal(receivedSignal);
    child.once('error', async (error) => {
      if (activeChild === child) activeChild = undefined;
      if (terminationPromise) await terminationPromise;
      reject(error);
    });
    child.once('close', async (code, signal) => {
      if (activeChild === child) activeChild = undefined;
      if (terminationPromise) await terminationPromise;
      resolve({ code, signal });
    });
  });
}

function finish(result) {
  const signal = result.signal ?? receivedSignal;
  if (signal) {
    for (const registeredSignal of signals) {
      process.off(registeredSignal, forwardSignal);
    }
    process.kill(process.pid, signal);
    return false;
  }
  if (result.code !== 0) {
    process.exitCode = result.code ?? 1;
    return false;
  }
  return true;
}

try {
  const testConcurrency = testConcurrencyFromEnv(env);
  const projectRoot = fileURLToPath(new URL('..', import.meta.url));
  testRunLock = await acquireTestRunLock(projectRoot);
  Object.assign(env, testRunLockEnv(testRunLock));
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const buildSucceeded = skipBuild || finish(await run(npm, ['run', 'build']));
  if (buildSucceeded) {
    finish(await run(process.execPath, [
      '--experimental-strip-types',
      '--no-warnings',
      '--test',
      '--test-concurrency',
      String(testConcurrency),
      ...args
    ]));
  }
} catch (error) {
  if (receivedSignal) {
    finish({ code: null, signal: receivedSignal });
  } else {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
} finally {
  fs.rmSync(isolatedHome, { recursive: true, force: true });
  releaseTestRunLock(testRunLock);
  for (const signal of signals) {
    process.off(signal, forwardSignal);
  }
}
