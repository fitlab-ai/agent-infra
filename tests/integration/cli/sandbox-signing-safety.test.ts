import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadFreshEsm, onPlatforms } from '../../helpers.ts';

void test('effective Git settings respect conditional includes and local opt-out', async () => {
  const sandbox = await loadFreshEsm<any>('lib/sandbox/commands/create.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-signing-config-'));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home);
  const env = { PATH: process.env.PATH ?? '', ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), HOME: home, XDG_CONFIG_HOME: path.join(root, 'xdg'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig') };
  try {
    execFileSync('git', ['init', '-q', repo], { env, stdio: 'ignore' });
    const include = path.join(root, 'include');
    fs.writeFileSync(include, '[commit]\n gpgsign = true\n[gpg]\n format = openpgp\n program = global-signer\n[user]\n signingkey = A\n');
    fs.writeFileSync(env.GIT_CONFIG_GLOBAL, `[includeIf "gitdir:${repo.replaceAll('\\', '/')}/.git"]\n path = ${include.replaceAll('\\', '/')}\n`);
    const invoke = (cmd: string, args: string[]) => {
      const output = path.join(root, 'output');
      const fd = fs.openSync(output, 'w+');
      try {
        execFileSync(cmd, args, { env, stdio: ['ignore', fd, 'ignore'] });
        return fs.readFileSync(output, 'utf8');
      } finally { fs.closeSync(fd); }
    };
    const on = sandbox.readHostSigningConfig(home, repo, env, invoke);
    assert.equal(on.commitSign, true);
    assert.equal(on.format, 'openpgp');
    assert.equal(on.signingKey, 'A');
    assert.equal(on.program, 'global-signer');
    execFileSync('git', ['-C', repo, 'config', '--local', 'gpg.openpgp.program', 'local-signer'], { env, stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'config', '--local', 'commit.gpgsign', 'false'], { env, stdio: 'ignore' });
    const off = sandbox.readHostSigningConfig(home, repo, env, invoke);
    assert.equal(off.commitSign, false);
    assert.equal(off.tagSign, false);
    assert.equal(off.program, 'local-signer');
    fs.appendFileSync(include, '[gpg "openpgp"]\n program = global-openpgp\n');
    execFileSync('git', ['-C', repo, 'config', '--local', '--unset', 'gpg.openpgp.program'], { env, stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'config', '--local', 'gpg.program', 'local-legacy'], { env, stdio: 'ignore' });
    assert.equal(sandbox.readHostSigningConfig(home, repo, env, invoke).program, 'local-legacy');
    const dummyCache = path.join(home, '.agent-infra', 'gpg-cache', 'fixture');
    fs.mkdirSync(dummyCache, { recursive: true });
    fs.writeFileSync(path.join(dummyCache, 'secret.asc'), 'dummy fixture');
    const calls: string[] = [];
    const statDescriptor = Object.getOwnPropertyDescriptor(fs, 'lstatSync')!;
    const stat = fs.lstatSync;
    let cacheAccesses = 0;
    Object.defineProperty(fs, 'lstatSync', { ...statDescriptor, value: (file: string, options?: any) => {
      if (String(file).includes('.agent-infra')) cacheAccesses++;
      return stat(file, options as never);
    } });
    try {
      const state = sandbox.readHostSigningState(home, repo, 'fixture', env, (cmd: string, args: string[]) => {
        calls.push(cmd);
        if (cmd !== 'git') throw new Error('unexpected signer probe');
        return invoke(cmd, args);
      });
      assert.equal(state.needsGpg, false);
      assert.equal(state.cachedGpg, null);
      assert.ok(calls.length > 0 && calls.every((cmd) => cmd === 'git'));
      assert.equal(cacheAccesses, 0);
    } finally { Object.defineProperty(fs, 'lstatSync', statDescriptor); }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('Windows does not read or persist a cache without ACL proof', async () => {
  const sandbox = await loadFreshEsm<any>('lib/sandbox/commands/create.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-cache-safety-'));
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const cache = path.join(root, '.agent-infra', 'gpg-cache', 'fixture');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, 'secret.asc'), 'dummy fixture');
  const statDescriptor = Object.getOwnPropertyDescriptor(fs, 'lstatSync')!;
  let accesses = 0;
  Object.defineProperty(fs, 'lstatSync', { ...statDescriptor, value: (...args: any[]) => {
    accesses++;
    return (statDescriptor.value as any)(...args);
  } });
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    assert.equal(sandbox.readGpgCache(root, 'fixture', () => { throw new Error('keyring was probed'); }), null);
    assert.equal(sandbox.writeGpgCache(root, 'fixture', Buffer.from('public'), Buffer.from('secret'), 'fingerprint'), false);
    assert.equal(accesses, 0);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const custom = path.join(bin, 'custom.exe');
    fs.writeFileSync(custom, 'fixture', { mode: 0o700 });
    const gitRoot = path.join(root, 'git');
    const gitExec = path.join(gitRoot, 'mingw64', 'libexec', 'git-core');
    fs.mkdirSync(gitExec, { recursive: true });
    const bundledDir = path.join(gitRoot, 'usr', 'bin');
    fs.mkdirSync(bundledDir, { recursive: true });
    const program = path.join(bundledDir, 'gpg.exe');
    fs.writeFileSync(program, 'fixture', { mode: 0o700 });
    const git = () => gitExec;
    assert.equal(sandbox.resolveHostGpgProgram(null, { Path: bin }, git, root), program);
    assert.equal(sandbox.resolveHostGpgProgram('gpg', { Path: bin }, git, root), program);
    assert.equal(sandbox.resolveHostGpgProgram('gpg.exe', { Path: bin }, git, root), program);
    assert.equal(sandbox.resolveHostGpgProgram('custom', { Path: bin }, git, root), custom);
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
    Object.defineProperty(fs, 'lstatSync', statDescriptor);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('one selected host program is used for fingerprint and both selected-key exports', async () => {
  const sandbox = await loadFreshEsm<any>('lib/sandbox/commands/create.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-signing-program-'));
  const calls: Array<[string, string[]]> = [];
  const imports: string[] = [];
  const statDescriptor = Object.getOwnPropertyDescriptor(fs, 'lstatSync')!;
  let cacheChecks = 0;
  Object.defineProperty(fs, 'lstatSync', { ...statDescriptor, value: (...args: any[]) => {
    cacheChecks++;
    return (statDescriptor.value as any)(...args);
  } });
  try {
    const result = sandbox.syncGpgKeys('container', root, 'fixture', (command: string, args: string[], options: { cwd: string }) => {
      if (calls.length === 0) assert.equal(cacheChecks, 0);
      assert.equal(options.cwd, root);
      calls.push([command, args]);
      return Buffer.from(args[0] === '--list-secret-keys' ? 'isolated-keyring-A-B' : args[2] === 'A' ? `isolated-${args[0]}-A` : 'isolated-A-and-B');
    }, () => '', {
      signingKey: 'A', gpgProgram: 'fixture-signer', cachedOverride: null, repoPath: root,
      dockerExecFn: (_cmd: string, _args: string[], options: { input: Buffer }) => {
        imports.push(options.input.toString());
        return Buffer.alloc(0);
      }, dockerRunSafeFn: () => ''
    });
    assert.equal(result, true);
    assert.deepEqual(calls, [
      ['fixture-signer', ['--export', '--', 'A']],
      ['fixture-signer', ['--export-secret-keys', '--', 'A']],
      ['fixture-signer', ['--list-secret-keys', '--with-colons']]
    ]);
    assert.deepEqual(imports, ['isolated---export-A', 'isolated---export-secret-keys-A']);
  } finally { Object.defineProperty(fs, 'lstatSync', statDescriptor); fs.rmSync(root, { recursive: true, force: true }); }
});

void test('container Git projection overrides shared repository signing settings', async () => {
  const sandbox = await loadFreshEsm<any>('lib/sandbox/commands/create.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-git-projection-'));
  const repo = path.join(root, 'repo');
  const env = { PATH: process.env.PATH ?? '', ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'global') };
  try {
    fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '');
    execFileSync('git', ['init', '-q', repo], { env, stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'config', '--local', 'commit.gpgsign', 'false'], { env, stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'config', '--local', 'user.signingkey', 'B'], { env, stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'config', '--local', 'gpg.program', '/host/legacy-signer'], { env, stdio: 'ignore' });
    const projection = sandbox.signingProjectionEntries({ commitSign: true, tagSign: false, format: 'openpgp', signingKey: 'A', configured: true });
    const containerEnv = { ...env, ...Object.fromEntries(projection) };
    const output = path.join(root, 'out');
    const read = (key: string) => {
      const fd = fs.openSync(output, 'w+');
      try {
        execFileSync('git', ['-C', repo, 'config', '--get', key], { env: containerEnv, stdio: ['ignore', fd, 'ignore'] });
        return fs.readFileSync(output, 'utf8').trim();
      } finally { fs.closeSync(fd); }
    };
    assert.equal(read('commit.gpgsign'), 'true');
    assert.equal(read('gpg.format'), 'openpgp');
    assert.equal(read('user.signingkey'), 'A');
    assert.equal(read('gpg.openpgp.program'), 'gpg');
    const sanitized = sandbox.sanitizeGitConfig('[includeIf "gitdir:/host/repo"] # comment\n path = /host/private\n[gpg.openpgp]\n program = /host/dotted\n[gpg "openpgp"]\n program = /host/quoted\n[user] ; comment\n name = Fixture\n[core]\n bare\n[alias]\n multi = "line\\ntext"\n', '/host/home', { stripIncludes: true });
    assert.equal(sanitized.includes('/host/private'), false);
    assert.equal(sanitized.includes('/host/dotted'), false);
    assert.equal(sanitized.includes('/host/quoted'), false);
    const sanitizedFile = path.join(root, 'sanitized');
    fs.writeFileSync(sanitizedFile, sanitized);
    const readSanitized = (...args: string[]) => {
      const fd = fs.openSync(output, 'w+');
      try {
        execFileSync('git', ['config', '--file', sanitizedFile, ...args], { env, stdio: ['ignore', fd, 'ignore'] });
        return fs.readFileSync(output, 'utf8').trim();
      } finally { fs.closeSync(fd); }
    };
    assert.equal(readSanitized('--get', 'user.name'), 'Fixture');
    assert.equal(readSanitized('--bool', '--get', 'core.bare'), 'true');
    assert.equal(readSanitized('--get', 'alias.multi'), 'line\ntext');
    const effective = sandbox.readHostSigningConfig(root, repo, containerEnv, (cmd: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      const fd = fs.openSync(output, 'w+');
      try { execFileSync(cmd, args, { env: options.env, stdio: ['ignore', fd, 'ignore'] }); return fs.readFileSync(output, 'utf8'); }
      finally { fs.closeSync(fd); }
    });
    assert.equal(effective.program, 'gpg');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

void test('a selected key export failure never imports or falls back to all keys', async () => {
  const sandbox = await loadFreshEsm<any>('lib/sandbox/commands/create.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-signing-failure-'));
  const calls: string[][] = [];
  let imports = 0;
  try {
    assert.throws(() => sandbox.syncGpgKeys('container', root, 'fixture', (command: string, args: string[]) => {
      calls.push([command, ...args]);
      if (args[0] === '--export') return Buffer.from('isolated-public');
      throw new Error('selected secret export failed');
    }, () => '', {
      signingKey: 'A', gpgProgram: 'fixture-signer',
      dockerExecFn: () => { imports++; return Buffer.alloc(0); }, dockerRunSafeFn: () => ''
    }), /selected secret export failed/);
    assert.deepEqual(calls, [
      ['fixture-signer', '--export', '--', 'A'], ['fixture-signer', '--export-secret-keys', '--', 'A']
    ]);
    assert.equal(imports, 0);
    assert.deepEqual(fs.readdirSync(root), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

void test('option-shaped selected key cannot become an export option', async () => {
  const sandbox = await loadFreshEsm<any>('lib/sandbox/commands/create.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-signing-operand-'));
  try {
    for (const failure of ['--export', '--export-secret-keys']) {
      const calls: string[][] = [];
      let imports = 0;
      const result = sandbox.syncGpgKeys('container', root, 'fixture', (_cmd: string, args: string[]) => {
        calls.push(args);
        if (args[1] === '--version') return Buffer.from('synthetic version output');
        if (failure === '--export-secret-keys' && args[0] === '--export') return Buffer.from('synthetic public key');
        return Buffer.alloc(0);
      }, () => '', {
        signingKey: '--version', cachedOverride: null, gpgProgram: 'fixture-signer',
        dockerExecFn: () => { imports++; return Buffer.alloc(0); }, dockerRunSafeFn: () => ''
      });
      assert.equal(result, false);
      assert.deepEqual(calls, failure === '--export'
        ? [['--export', '--', '--version']]
        : [['--export', '--', '--version'], ['--export-secret-keys', '--', '--version']]);
      assert.equal(imports, 0);
      assert.equal(fs.existsSync(path.join(root, '.agent-infra')), false);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

void test('POSIX cache validates files and rejects unsafe directory or linked secret', onPlatforms('linux', 'darwin'), async () => {
  const sandbox = await loadFreshEsm<any>('lib/sandbox/commands/create.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-posix-cache-'));
  // The sandbox maps system-owned ancestors to an untrusted UID; simulate the
  // normal root ownership only for those ancestors, not the cache objects.
  const original = fs.lstatSync;
  const descriptor = Object.getOwnPropertyDescriptor(fs, 'lstatSync')!;
  Object.defineProperty(fs, 'lstatSync', { ...descriptor, value: (file: string, options?: any) => {
    const result = original(file, options as never) as any;
    if (String(file) === path.parse(root).root || String(file) === os.tmpdir()) {
      Object.defineProperty(result, 'uid', { value: options?.bigint ? 0n : 0 });
    }
    return result;
  } });
  try {
    const dir = path.join(root, '.agent-infra', 'gpg-cache', 'fixture');
    const fingerprint = sandbox.currentKeyringFingerprint(root, () => 'isolated-keyring');
    assert.equal(sandbox.writeGpgCache(root, 'fixture', 'public', 'secret', fingerprint), true);
    assert.equal(sandbox.readGpgCache(root, 'fixture', () => 'isolated-keyring')?.sec.toString(), 'secret');
    fs.writeFileSync(path.join(dir, 'secret.asc'), 'changed', { mode: 0o600 });
    assert.equal(sandbox.readGpgCache(root, 'fixture', () => 'isolated-keyring'), null);
    const outside = path.join(root, 'outside');
    fs.writeFileSync(outside, 'isolated-outside', { mode: 0o600 });
    const secret = path.join(dir, 'secret.asc');
    const openDescriptor = Object.getOwnPropertyDescriptor(fs, 'openSync')!;
    const originalOpen = fs.openSync;
    let swapped = false;
    Object.defineProperty(fs, 'openSync', { ...openDescriptor, value: (file: string, flags: any, mode?: any) => {
      if (!swapped && String(file) === secret) {
        swapped = true;
        fs.renameSync(secret, `${secret}.saved`);
        fs.symlinkSync(outside, secret);
      }
      return originalOpen(file, flags, mode);
    } });
    try {
      assert.equal(sandbox.readGpgCache(root, 'fixture', () => 'isolated-keyring'), null);
      assert.equal(swapped, true);
    } finally { Object.defineProperty(fs, 'openSync', openDescriptor); }
    fs.unlinkSync(secret);
    fs.renameSync(`${secret}.saved`, secret);
    fs.unlinkSync(secret);
    fs.symlinkSync(outside, secret);
    assert.equal(sandbox.readGpgCache(root, 'fixture', () => 'isolated-keyring'), null);
    assert.equal(sandbox.writeGpgCache(root, 'fixture', 'public', 'secret', fingerprint), false);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'isolated-outside');
    fs.unlinkSync(path.join(dir, 'secret.asc'));
    fs.chmodSync(dir, 0o777);
    assert.equal(sandbox.writeGpgCache(root, 'fixture', 'public', 'secret', fingerprint), false);
    assert.equal(fs.existsSync(path.join(dir, 'secret.asc')), false);
  } finally {
    Object.defineProperty(fs, 'lstatSync', descriptor);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('include-only opt-in reaches an ordinary Git commit; local opt-out does not invoke the signer', onPlatforms('linux', 'darwin'), async () => {
  const sandbox = await loadFreshEsm<any>('lib/sandbox/commands/create.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-ordinary-commit-'));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'container-bin');
  const hostBin = path.join(root, 'host-bin');
  const trace = path.join(root, 'signer-trace');
  fs.mkdirSync(home); fs.mkdirSync(bin); fs.mkdirSync(hostBin);
  const signer = path.join(hostBin, 'gpg');
  fs.writeFileSync(signer, '#!/bin/sh\nprintf "%s\\n" "$@" >> "$FIXTURE_TRACE"\nexit 73\n', { mode: 0o700 });
  fs.copyFileSync(signer, path.join(bin, 'gpg'));
  fs.chmodSync(path.join(bin, 'gpg'), 0o700);
  const global = path.join(home, '.gitconfig');
  const env = { ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: global,
    XDG_CONFIG_HOME: path.join(root, 'xdg'), GNUPGHOME: path.join(root, 'empty-gnupg'),
    PATH: `${hostBin}${path.delimiter}${process.env.PATH ?? ''}`, FIXTURE_TRACE: trace,
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const invoke = (cmd: string, args: string[], selectedEnv = env) => {
    const output = path.join(root, 'command-output');
    const fd = fs.openSync(output, 'w+');
    try {
      execFileSync(cmd, args, { env: selectedEnv, stdio: ['ignore', fd, 'ignore'] });
      return fs.readFileSync(output, 'utf8');
    } finally { fs.closeSync(fd); }
  };
  try {
    execFileSync('git', ['init', '-q', repo], { env, stdio: 'ignore' });
    const include = path.join(root, 'host-only-include');
    fs.writeFileSync(include, `[commit]\n gpgsign = true\n[gpg]\n format = openpgp\n program = ${signer}\n[user]\n signingkey = A\n`);
    fs.writeFileSync(global, `[includeIf "gitdir:${repo}/.git"]\n path = ${include}\n`);
    for (const key of ['commit.gpgsign', 'gpg.format', 'user.signingkey']) {
      const origin = invoke('git', ['-C', repo, 'config', '--includes', '--show-origin', '--show-scope', '--get-all', key]);
      assert.ok(origin.startsWith(`global\tfile:${include}\t`));
      assert.equal(origin.trim().split('\n').length, 1);
    }
    const queryConfig = path.join(root, 'query-only');
    fs.writeFileSync(queryConfig, '[user]\n signingkey = B\n');
    const queryEnv = { ...env, GIT_CONFIG: queryConfig };
    assert.equal(invoke('git', ['-C', repo, 'config', '--get', 'user.signingkey'], queryEnv).trim(), 'B');
    const signing = sandbox.readHostSigningConfig(home, repo, queryEnv, (cmd: string, args: string[], options: { env: typeof env }) => invoke(cmd, args, options.env));
    assert.throws(() => execFileSync('git', ['-C', repo, 'commit', '--allow-empty', '-m', 'host dispatch'], { env: queryEnv, stdio: 'ignore' }));
    assert.ok(fs.readFileSync(trace, 'utf8').split('\n').includes('A'));
    fs.unlinkSync(trace);
    assert.equal(signing.commitSign, true);
    assert.equal(signing.signingKey, 'A');
    const outputDir = path.join(root, 'projected');
    const projected = sandbox.writeSanitizedGitconfig({ home, hostConfigDir: outputDir, stripGpg: false, stripIncludes: true, repoRoot: repo });
    assert.equal(fs.readFileSync(projected, 'utf8').includes(include), false);
    assert.equal(fs.readFileSync(projected, 'utf8').includes(signer), false);
    const projectedEnv = { ...env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, GIT_CONFIG_GLOBAL: projected, ...Object.fromEntries(sandbox.signingProjectionEntries(signing)) };
    const containerQueryEnv = { ...projectedEnv, GIT_CONFIG: queryConfig };
    const containerSigning = sandbox.readHostSigningConfig(home, repo, {}, (cmd: string, args: string[]) =>
      invoke('env', ['-u', 'GIT_CONFIG', cmd, ...args], containerQueryEnv));
    assert.equal(containerSigning.signingKey, 'A');
    assert.equal(containerSigning.commitSign, true);
    assert.equal(containerSigning.program, 'gpg');
    const overrideEnv = { ...containerQueryEnv, GIT_CONFIG_PARAMETERS: "'user.signingkey'='B'" };
    const overridden = sandbox.readHostSigningConfig(home, repo, {}, (cmd: string, args: string[]) =>
      invoke('env', ['-u', 'GIT_CONFIG', cmd, ...args], overrideEnv));
    assert.equal(overridden.signingKey, 'B');
    assert.equal(Object.values(projectedEnv).some((value) => String(value).includes(signer) || String(value).includes(include)), false);
    for (const [key, value] of [['commit.gpgsign', 'true'], ['gpg.format', 'openpgp'], ['user.signingkey', 'A'], ['gpg.openpgp.program', 'gpg']]) {
      assert.equal(invoke('git', ['-C', repo, 'config', '--get', key!], projectedEnv).trim(), value);
    }
    assert.throws(() => execFileSync('git', ['-C', repo, 'commit', '--allow-empty', '-m', 'isolated fixture'], { env: projectedEnv, stdio: 'ignore' }));
    assert.ok(fs.readFileSync(trace, 'utf8').split('\n').includes('A'));
    fs.unlinkSync(trace);
    execFileSync('git', ['-C', repo, 'config', '--local', 'commit.gpgsign', 'false'], { env, stdio: 'ignore' });
    const disabled = sandbox.readHostSigningState(home, repo, 'fixture', env, (cmd: string, args: string[]) => invoke(cmd, args));
    assert.equal(disabled.needsGpg, false);
    const disabledEnv = { ...env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, GIT_CONFIG_GLOBAL: projected, ...Object.fromEntries(sandbox.signingProjectionEntries(disabled.signing)) };
    execFileSync('git', ['-C', repo, 'commit', '--allow-empty', '-m', 'isolated opt-out'], { env: disabledEnv, stdio: 'ignore' });
    assert.equal(fs.existsSync(trace), false);
    assert.equal(invoke('git', ['-C', repo, 'cat-file', 'commit', 'HEAD'], disabledEnv).includes('\ngpgsig '), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

void test('the cache fingerprint changes when the selected program target changes', onPlatforms('linux', 'darwin'), async () => {
  const sandbox = await loadFreshEsm<any>('lib/sandbox/commands/create.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-program-identity-'));
  try {
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    const program = path.join(root, 'signer');
    fs.writeFileSync(first, 'first'); fs.writeFileSync(second, 'second');
    fs.symlinkSync(first, program);
    const firstFingerprint = sandbox.currentKeyringFingerprint(root, () => 'same-isolated-keyring', program);
    fs.unlinkSync(program); fs.symlinkSync(second, program);
    const secondFingerprint = sandbox.currentKeyringFingerprint(root, () => 'same-isolated-keyring', program);
    assert.equal(typeof firstFingerprint, 'string');
    assert.equal(typeof secondFingerprint, 'string');
    assert.notEqual(firstFingerprint, secondFingerprint);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

void test('resolved default signer matches real Git dispatch in an isolated fixture', onPlatforms('linux', 'darwin'), async () => {
  const sandbox = await loadFreshEsm<any>('lib/sandbox/commands/create.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-real-git-dispatch-'));
  const repo = path.join(root, 'repo');
  const execPath = path.join(root, 'git-exec');
  const pathDir = path.join(repo, 'relative', 'bin');
  const trace = path.join(root, 'trace');
  fs.mkdirSync(execPath);
  fs.mkdirSync(path.join(execPath, 'gpg'));
  fs.mkdirSync(pathDir, { recursive: true });
  fs.writeFileSync(path.join(pathDir, 'gpg'), '#!/bin/sh\nprintf path > "$FIXTURE_TRACE"\nexit 73\n', { mode: 0o700 });
  const env = { PATH: `relative/bin${path.delimiter}/usr/bin${path.delimiter}/bin`, HOME: root,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'global'), GIT_EXEC_PATH: execPath,
    FIXTURE_TRACE: trace, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  try {
    fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '');
    execFileSync('git', ['init', '-q', repo], { env, stdio: 'ignore' });
    const git = (cmd: string, args: string[]) => {
      const out = path.join(root, 'git-output');
      const fd = fs.openSync(out, 'w+');
      try { execFileSync(cmd, args, { env, stdio: ['ignore', fd, 'ignore'] }); return fs.readFileSync(out, 'utf8'); }
      finally { fs.closeSync(fd); }
    };
    const resolved = sandbox.resolveHostGpgProgram(null, env, git, repo);
    assert.throws(() => execFileSync('git', ['-C', repo, 'commit', '-S', '--allow-empty', '-m', 'fixture'], { env, stdio: 'ignore' }));
    assert.equal(fs.readFileSync(trace, 'utf8'), 'path');
    assert.equal(resolved, path.join(pathDir, 'gpg'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

void test('manual OpenPGP signing requires a selected key when no switch is configured', async () => {
  const sandbox = await loadFreshEsm<any>('lib/sandbox/commands/create.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-manual-signing-'));
  const program = path.join(root, process.platform === 'win32' ? 'signer.exe' : 'signer');
  fs.writeFileSync(program, 'fixture', { mode: 0o700 });
  const missing = () => { throw Object.assign(new Error('not configured'), { status: 1 }); };
  const calls: string[] = [];
  let selectedKey = false;
  let commitSigning = false;
  const invoke = (cmd: string, args: string[]) => {
    calls.push(cmd);
    if (cmd !== 'git') throw new Error('unexpected keyring probe or export');
    if (args.includes('--exec-path')) return root;
    if (args.includes('--get-regexp')) return `gpg.program\n${program}\0`;
    if (args.includes('gpg.format')) return 'openpgp\n';
    if (commitSigning && args.includes('commit.gpgsign')) return 'true\n';
    if (selectedKey && args.includes('user.signingkey')) return 'A\n';
    return missing();
  };
  try {
    const programOnly = sandbox.readHostSigningState(root, root, 'fixture', { HOME: root, PATH: root }, invoke);
    assert.equal(programOnly.needsGpg, false);
    assert.equal(programOnly.cachedGpg, null);
    assert.equal(calls.every((cmd) => cmd === 'git'), true);
    selectedKey = true;
    const state = sandbox.readHostSigningState(root, root, 'fixture', { HOME: root, PATH: root }, invoke);
    assert.equal(state.needsGpg, true);
    assert.equal(state.signing.signingKey, 'A');
    assert.equal(state.gpgProgram, program);
    assert.equal(calls.includes(program), false);
    selectedKey = false;
    commitSigning = true;
    const optedIn = sandbox.readHostSigningState(root, root, 'fixture', { HOME: root, PATH: root }, invoke);
    assert.equal(optedIn.needsGpg, true);
    assert.equal(optedIn.signing.signingKey, null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


void test('format alone does not opt into key probing or export', async () => {
  const sandbox = await loadFreshEsm<any>('lib/sandbox/commands/create.js');
  const calls: string[] = [];
  const state = sandbox.readHostSigningState('/unused', '/unused', 'fixture', {}, (cmd: string, args: string[]) => {
    calls.push(cmd);
    if (cmd !== 'git') throw new Error('unexpected signer probe');
    if (args.includes('gpg.format')) return 'openpgp\n';
    throw Object.assign(new Error('not configured'), { status: 1 });
  });
  assert.equal(state.needsGpg, false);
  assert.equal(state.cachedGpg, null);
  assert.ok(calls.every((cmd) => cmd === 'git'));
});
