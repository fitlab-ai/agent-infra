import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTempDir, onPlatforms } from '../../../helpers.ts';
import { resolveSandboxHostSigningIdentity, resolveTrustedSigningIdentity } from '../../../../lib/sandbox/control/git-sign.ts';
import { readSandboxSigningState, resolveHostGpgProgram } from '../../../../lib/sandbox/host-signing.ts';
import { executeRequest } from '../../../../lib/sandbox/control/executor.ts';
import { serveSandboxControl } from '../../../../lib/sandbox/control/server.ts';
import { writeSandboxControlIdentitySentinel } from '../../../../lib/sandbox/control/identity-sentinel.ts';
import { resolveRecoverySigningIdentity, startSandboxControlBroker } from '../../../../lib/sandbox/recovery.ts';
import type { SandboxConfig } from '../../../../lib/sandbox/config.ts';
import type { SandboxControlManifest } from '../../../../lib/sandbox/control/protocol.ts';

const available = spawnSync('gpg', ['--version'], { stdio: 'ignore' }).status === 0;

void test('sandbox signing enablement respects explicit opt-out and manual signing', () => {
  const root = createTempDir('sandbox-signing-policy-');
  const globalConfig = path.join(root, 'gitconfig');
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig };
  const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
  const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  try {
    execFileSync('git', ['init', '-q', root], { env, stdio: 'ignore' });
    const common = '[user]\n signingkey = ABCD\n[gpg]\n format = openpgp\n program = gpg\n';
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    const params = { config: { home: root, worktreeBase: path.dirname(root), project: 'fixture' } as SandboxConfig,
      engine: 'native', branch: path.basename(root), container: 'fixture', workspace: { mode: 'branch-only' as const } };
    const selected = { program: '/fixture/gpg', fingerprint: 'A'.repeat(40), home: root, env: {}, configuredKey: 'ABCD', configuredProgram: 'gpg' };
    let resolutions = 0;
    const resolveIdentity = () => { resolutions += 1; return selected; };
    fs.writeFileSync(globalConfig, `${common}[commit]\n gpgsign = no\n[tag]\n gpgsign = no\n`);
    assert.equal(readSandboxSigningState(root, root, env).needsGpg, false);
    assert.equal(resolveRecoverySigningIdentity(params, resolveIdentity), undefined);
    assert.equal(resolutions, 0);
    fs.writeFileSync(globalConfig, `${common}[commit]\n gpgsign = false\n[tag]\n gpgsign = true\n`);
    assert.equal(readSandboxSigningState(root, root, env).needsGpg, true);
    assert.deepEqual(resolveRecoverySigningIdentity(params, resolveIdentity), selected);
    assert.equal(resolutions, 1);
    fs.writeFileSync(globalConfig, common);
    assert.equal(readSandboxSigningState(root, root, env).needsGpg, true);
    assert.deepEqual(resolveRecoverySigningIdentity(params, resolveIdentity), selected);
    assert.equal(resolutions, 2);
  } finally {
    if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
    if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('writable repository settings cannot grant disabled host signing', () => {
  const root = createTempDir('sandbox-signing-trust-');
  const home = path.join(root, 'host');
  const worktreeBase = path.join(root, 'worktrees');
  const repo = path.join(worktreeBase, 'fixture');
  fs.mkdirSync(home);
  fs.mkdirSync(repo, { recursive: true });
  const globalConfig = path.join(home, '.gitconfig');
  const systemConfig = path.join(home, 'system.gitconfig');
  fs.writeFileSync(systemConfig, '');
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig };
  const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
  const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  try {
    execFileSync('git', ['init', '-q', repo], { env, stdio: 'ignore' });
    const common = '[user]\n signingkey = ABCD\n[gpg]\n format = openpgp\n program = /nonexistent/isolated-gpg\n';
    fs.writeFileSync(globalConfig, `${common}[commit]\n gpgsign = no\n[tag]\n gpgsign = no\n`);
    execFileSync('git', ['-C', repo, 'config', '--local', 'commit.gpgsign', 'true'], { env, stdio: 'ignore' });
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    const params = { config: { home, worktreeBase, project: 'fixture' } as SandboxConfig,
      engine: 'native', branch: 'fixture', container: 'fixture', workspace: { mode: 'branch-only' as const } };
    assert.equal(readSandboxSigningState(home, repo, env).needsGpg, true);
    assert.throws(() => resolveRecoverySigningIdentity(params, () => resolveTrustedSigningIdentity({
      home, env, systemConfig, untrustedRoots: [repo]
    })), /SANDBOX_CONTROL_SIGNING_DISABLED/);
    fs.writeFileSync(globalConfig, `${common}[commit]\n gpgsign = yes\n[tag]\n gpgsign = no\n`);
    execFileSync('git', ['-C', repo, 'config', '--local', 'commit.gpgsign', 'false'], { env, stdio: 'ignore' });
    let resolved = false;
    assert.equal(resolveRecoverySigningIdentity(params, () => { resolved = true; throw new Error('must not resolve'); }), undefined);
    assert.equal(resolved, false);
    const included = path.join(repo, 'untrusted.gitconfig');
    fs.writeFileSync(included, '[commit]\n gpgsign = yes\n');
    fs.writeFileSync(globalConfig, common);
    execFileSync('git', ['config', '--file', globalConfig, 'include.path', included], { env, stdio: 'ignore' });
    assert.throws(() => resolveTrustedSigningIdentity({ home, env, systemConfig, untrustedRoots: [repo] }), /SANDBOX_CONTROL_UNTRUSTED_SIGNING_CONFIG/);
  } finally {
    if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
    if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('host signer signs exact bytes with a protected isolated signing key', { skip: onPlatforms('linux', 'darwin').skip || !available }, async () => {
  const root = createTempDir('sandbox-git-sign-');
  const home = path.join(root, 'custom-gpg-home');
  fs.mkdirSync(home, { mode: 0o700 });
  const systemConfig = path.join(root, 'system.gitconfig');
  fs.writeFileSync(systemConfig, '');
  const env = { PATH: process.env.PATH, HOME: root, GNUPGHOME: home, LANG: 'C' };
  const gpg = (args: string[], input?: Buffer | string): Buffer => execFileSync('gpg', ['--homedir', home, ...args], {
    env, input, stdio: ['pipe', 'pipe', 'pipe']
  });
  try {
    gpg(['--batch', '--pinentry-mode', 'loopback', '--passphrase-fd', '0', '--quick-generate-key', 'Sandbox Test <sandbox-test@example.invalid>', 'ed25519', 'sign', '1d'], 'isolated-test-passphrase\n');
    const lines = gpg(['--batch', '--with-colons', '--list-keys']).toString('utf8');
    const fingerprint = lines.split('\n').find((line) => line.startsWith('fpr:'))?.split(':')[9];
    assert.ok(fingerprint);
    const payload = Buffer.from([0, 255, 128, 10, 42, 0, 65]);
    const warmup = path.join(root, 'warmup');
    fs.writeFileSync(warmup, 'isolated test');
    gpg(['--batch', '--pinentry-mode', 'loopback', '--passphrase-fd', '0', '--output', path.join(root, 'warmup.sig'), '--detach-sign', warmup], 'isolated-test-passphrase\n');
    const program = fs.realpathSync(resolveHostGpgProgram(null, env, execFileSync, root));
    fs.writeFileSync(path.join(root, '.gitconfig'), `[user]\n signingkey = ${fingerprint}\n[gpg]\n program = ${program}\n`);
    const identity = resolveTrustedSigningIdentity({ home: root, gpgHome: home, systemConfig, env, untrustedRoots: [path.join(root, 'worktree')] });
    assert.equal(identity.program, program);
    assert.equal(identity.fingerprint, fingerprint);
    const discovered = resolveTrustedSigningIdentity({ home: root, systemConfig, env, untrustedRoots: [path.join(root, 'worktree')] });
    assert.equal(discovered.home, home);
    assert.equal(discovered.fingerprint, fingerprint);
    assert.throws(() => resolveTrustedSigningIdentity({ home: root, systemConfig, env, untrustedRoots: [home] }), /SANDBOX_CONTROL_SIGNING_HOME_INVALID/);
    const manifest: SandboxControlManifest = { engine: 'test', repoRoot: root, worktreeRoot: root, project: 'test', container: 'test', containerIdentity: { id: 'test', labels: {} }, branch: 'test', mode: 'branch-only', taskId: null, token: 'test-token', generation: 'test-generation', controlRootId: 'a'.repeat(64), channelDir: path.join(root, 'channel'), publicStatusDir: path.join(root, 'public'), processingDir: path.join(root, 'processing'), runtimeDir: path.join(root, 'runtime') };
    const request = { version: 5 as const, id: '12345678-1234-1234-1234-123456789abc', family: 'git-sign' as const, fingerprint, data: payload.toString('base64') };
    const result = await executeRequest(manifest, path.join(root, 'manifest.json'), request, { signingIdentity: identity });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /^-----BEGIN PGP SIGNATURE-----/);
    assert.match(result.stderr, /\[GNUPG:\] SIG_CREATED /);
    const mismatch = await executeRequest(manifest, path.join(root, 'manifest.json'), { ...request, fingerprint: 'A'.repeat(40) }, { signingIdentity: identity });
    assert.notEqual(mismatch.exitCode, 0);
    assert.match(mismatch.stderr, /SANDBOX_CONTROL_SIGNING_IDENTITY_MISMATCH/);
    const signature = path.join(root, 'signature.asc');
    fs.writeFileSync(signature, result.stdout);
    const verifyHome = path.join(root, 'verify-home');
    fs.mkdirSync(verifyHome, { mode: 0o700 });
    const verifyEnv = { PATH: process.env.PATH, HOME: root, GNUPGHOME: verifyHome, LANG: 'C' };
    execFileSync(program, ['--homedir', verifyHome, '--batch', '--import'], {
      env: verifyEnv, input: gpg(['--export', fingerprint]), stdio: ['pipe', 'pipe', 'pipe']
    });
    const verified = spawnSync('sh', [path.resolve('lib/sandbox/runtimes/sandbox-gpg.sh'), '--keyid-format=long', '--status-fd=1', '--verify', signature, '-'], {
      env: verifyEnv, input: payload, encoding: 'utf8'
    });
    assert.equal(verified.status, 0, verified.stderr);
    assert.match(verified.stdout, /\[GNUPG:\] VALIDSIG /);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const bridge = path.join(bin, 'agent-infra-internal');
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    const gitEnv = { ...verifyEnv, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull };
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    git('init', '-q');
    git('config', 'user.name', 'Sandbox Test');
    git('config', 'user.email', 'sandbox-test@example.invalid');
    git('config', 'user.signingkey', fingerprint);
    git('config', 'gpg.openpgp.program', path.resolve('lib/sandbox/runtimes/sandbox-gpg.sh'));
    const control = path.join(root, 'control-root');
    for (const dir of ['channel', 'public', 'processing', 'runtime']) fs.mkdirSync(path.join(control, dir), { recursive: true });
    const containerId = 'b'.repeat(64);
    const controlManifest = { ...manifest, engine: 'native', containerIdentity: { id: containerId, labels: {} }, branch: git('branch', '--show-current').toString('utf8').trim(), repoRoot: repo, worktreeRoot: repo, channelDir: 'channel', publicStatusDir: 'public', processingDir: 'processing', runtimeDir: 'runtime', controlRootId: 'a'.repeat(96) };
    const manifestPath = path.join(control, 'manifest.json');
    fs.writeFileSync(manifestPath, `${JSON.stringify(controlManifest)}\n`);
    writeSandboxControlIdentitySentinel(path.join(control, 'public'), {
      version: 1, mode: 'branch-only', taskId: null, generation: manifest.generation, controlRootId: controlManifest.controlRootId
    });
    const controller = new AbortController();
    const server = serveSandboxControl(manifestPath, controller.signal, {
      signingIdentity: identity,
      internalCliPath: path.resolve('bin/internal-cli.ts'),
      bindingCheck: () => null,
      inspectContainer: () => Promise.resolve({ state: 'found', id: containerId, running: true, labels: {} })
    });
    try {
      const waitFor = async (file: string) => {
        const deadline = Date.now() + 15_000;
        while (!fs.existsSync(file) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        assert.ok(fs.existsSync(file), `Timed out waiting for ${file}`);
      };
      await waitFor(path.join(control, 'public', 'status.json'));
      const requestId = '12345678-1234-4234-8234-123456789abc';
      fs.writeFileSync(path.join(control, 'channel', 'requests', `${requestId}.json`), `${JSON.stringify({ ...request, id: requestId })}\n`);
      const responsePath = path.join(control, 'channel', 'responses', `${requestId}.json`);
      await waitFor(responsePath);
      const response = JSON.parse(fs.readFileSync(responsePath, 'utf8'));
      assert.equal(response.exitCode, 0, JSON.stringify(response));
      assert.match(response.stdout, /^-----BEGIN PGP SIGNATURE-----/);
      assert.match(response.stderr, /\[GNUPG:\] SIG_CREATED /);
      fs.writeFileSync(bridge, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --experimental-strip-types ${JSON.stringify(path.resolve('bin/internal-cli.ts'))} "$@"\n`, { mode: 0o700 });
      const brokerEnv = { ...gitEnv, AGENT_INFRA_SANDBOX: '1', AGENT_INFRA_CONTROL_GENERATION: manifest.generation, AGENT_INFRA_CONTROL_ROOT_ID: controlManifest.controlRootId, AGENT_INFRA_CONTROL_DIR: path.join(control, 'channel'), AGENT_INFRA_CONTROL_STATUS_DIR: path.join(control, 'public') };
      const gitAsync = (...args: string[]) => new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn('git', args, { cwd: repo, env: brokerEnv, stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stderr }));
      });
      fs.writeFileSync(path.join(repo, 'content'), 'broker test\n');
      git('add', 'content');
      const commit = await gitAsync('commit', '-q', '-S', '-m', 'broker signed commit');
      assert.equal(commit.code, 0, commit.stderr);
      const tag = await gitAsync('tag', '-s', 'broker-tag', '-m', 'broker signed tag');
      assert.equal(tag.code, 0, tag.stderr);
      git('verify-commit', 'HEAD');
      git('verify-tag', 'broker-tag');
      controller.abort();
      await server;
      fs.rmSync(path.join(control, 'public', 'status.json'));
      const before = git('rev-parse', 'HEAD').toString('utf8');
      fs.writeFileSync(path.join(repo, 'content'), 'disconnected\n');
      git('add', 'content');
      const disconnected = await gitAsync('commit', '-q', '-S', '-m', 'must fail');
      assert.notEqual(disconnected.code, 0);
      assert.match(disconnected.stderr, /SANDBOX_CONTROL_BROKER_UNAVAILABLE/);
      assert.equal(git('rev-parse', 'HEAD').toString('utf8'), before);
    } finally {
      controller.abort();
      await server;
    }
    const docker = path.join(bin, 'docker');
    const inspection = JSON.stringify({ Id: containerId, State: { Running: true }, Config: { Labels: { fixture: 'bound' } }, Mounts: [{ Type: 'bind', Source: repo, RW: true }] });
    fs.writeFileSync(docker, `#!/bin/sh\nif [ "$1" = container ] && [ "$2" = ls ]; then printf '%s\\n' ${containerId}; elif [ "$1" = inspect ]; then printf '%s\\n' '[${inspection}]'; else printf '%s\\n' '${inspection}'; fi\n`, { mode: 0o700 });
    const savedEnv = { ...process.env };
    let brokerPid: number | undefined;
    try {
      for (const key of Object.keys(process.env)) if (key.startsWith('AGENT_INFRA_')) delete process.env[key];
      Object.assign(process.env, { HOME: root, GNUPGHOME: home, PATH: `${bin}${path.delimiter}${savedEnv.PATH}`, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull });
      const hostIdentity = resolveSandboxHostSigningIdentity({ engine: 'native', container: containerId, labels: { fixture: 'bound' }, home: root, systemConfig });
      assert.equal(hostIdentity.fingerprint, fingerprint);
      await startSandboxControlBroker(repo, manifestPath, hostIdentity);
      brokerPid = (JSON.parse(fs.readFileSync(path.join(control, 'broker.json'), 'utf8')) as { pid: number }).pid;
      const brokerEnv = { ...gitEnv, AGENT_INFRA_SANDBOX: '1', AGENT_INFRA_CONTROL_GENERATION: manifest.generation, AGENT_INFRA_CONTROL_ROOT_ID: controlManifest.controlRootId, AGENT_INFRA_CONTROL_DIR: path.join(control, 'channel'), AGENT_INFRA_CONTROL_STATUS_DIR: path.join(control, 'public') };
      const commit = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn('git', ['commit', '-q', '-S', '-m', 'private IPC commit'], { cwd: repo, env: brokerEnv, stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stderr }));
      });
      assert.equal(commit.code, 0, commit.stderr);
      git('verify-commit', 'HEAD');
    } finally {
      if (brokerPid) {
        process.kill(brokerPid, 'SIGTERM');
        const deadline = Date.now() + 5_000;
        while (fs.existsSync(path.join(control, 'broker.json')) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(fs.existsSync(path.join(control, 'broker.json')), false);
      }
      for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
      Object.assign(process.env, savedEnv);
    }
    gpg(['--batch', '--pinentry-mode', 'loopback', '--passphrase-fd', '0', '--quick-add-key', fingerprint, 'ed25519', 'sign', '1d'], 'isolated-test-passphrase\n');
    const keyLines = gpg(['--batch', '--with-colons', '--fingerprint', '--fingerprint', '--list-keys']).toString('utf8').split('\n');
    const subIndex = keyLines.findIndex((line) => line.startsWith('sub:'));
    const subFingerprint = keyLines.slice(subIndex + 1).find((line) => line.startsWith('fpr:'))?.split(':')[9];
    assert.ok(subIndex >= 0 && subFingerprint);
    fs.writeFileSync(path.join(root, '.gitconfig'), `[user]\n signingkey = ${subFingerprint}!\n[gpg]\n program = ${program}\n`);
    const exact = resolveTrustedSigningIdentity({ home: root, gpgHome: home, systemConfig, env, untrustedRoots: [path.join(root, 'worktree')] });
    assert.equal(exact.fingerprint, subFingerprint);
    const signedBySubkey = await executeRequest(manifest, path.join(root, 'manifest.json'), { ...request, fingerprint: subFingerprint }, { signingIdentity: exact });
    assert.equal(signedBySubkey.exitCode, 0, signedBySubkey.stderr);
    assert.match(signedBySubkey.stderr, /\[GNUPG:\] SIG_CREATED /);
    assert.ok(signedBySubkey.stderr.includes(subFingerprint));
    execFileSync(program, ['--homedir', verifyHome, '--batch', '--import'], {
      env: verifyEnv, input: gpg(['--export', fingerprint]), stdio: ['pipe', 'pipe', 'pipe']
    });
    fs.writeFileSync(signature, signedBySubkey.stdout);
    const subVerified = spawnSync('sh', [path.resolve('lib/sandbox/runtimes/sandbox-gpg.sh'), '--keyid-format=long', '--status-fd=1', '--verify', signature, '-'], {
      env: verifyEnv, input: payload, encoding: 'utf8'
    });
    assert.equal(subVerified.status, 0, subVerified.stderr);
    assert.ok(subVerified.stdout.includes(`[GNUPG:] VALIDSIG ${subFingerprint}`));
    fs.writeFileSync(path.join(root, '.gitconfig'), `[user]\n signingkey = ${fingerprint}\n[gpg]\n program = ${program}\n`);
    assert.throws(() => resolveTrustedSigningIdentity({ home: root, gpgHome: home, systemConfig, env, untrustedRoots: [path.join(root, 'worktree')] }), /SANDBOX_CONTROL_SIGNING_KEY_AMBIGUOUS/);
    const untrusted = path.join(root, 'worktree');
    fs.mkdirSync(untrusted);
    const included = path.join(untrusted, 'config');
    fs.writeFileSync(included, '[user]\n signingkey = untrusted\n');
    fs.appendFileSync(path.join(root, '.gitconfig'), `[include]\n path = ${included}\n`);
    assert.throws(() => resolveTrustedSigningIdentity({ home: root, gpgHome: home, systemConfig, env, untrustedRoots: [untrusted] }), /SANDBOX_CONTROL_UNTRUSTED_SIGNING_CONFIG/);

  } finally {
    spawnSync('gpgconf', ['--homedir', home, '--kill', 'gpg-agent'], { env, stdio: 'ignore' });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
