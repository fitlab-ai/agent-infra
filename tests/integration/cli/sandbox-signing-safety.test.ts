import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createTempDir, loadFreshEsm, onPlatforms } from '../../helpers.ts';

void test('effective Git settings respect conditional includes and local opt-out', async () => {
  const sandbox = await loadFreshEsm<any>('lib/sandbox/commands/create.js');
  const root = createTempDir('sandbox-signing-config-');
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
    execFileSync('git', ['-C', repo, 'config', '--local', 'user.signingkey', ''], { env, stdio: 'ignore' });
    assert.throws(() => sandbox.readHostSigningConfig(home, repo, env, invoke), /Git signing key is empty/);
    fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[broken\n');
    assert.throws(() => sandbox.readHostSigningConfig(home, repo, env, invoke));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('Windows discovers Git bundled GPG', async () => {
  const sandbox = await loadFreshEsm<any>('lib/sandbox/commands/create.js');
  const root = createTempDir('sandbox-cache-safety-');
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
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
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('resolved default signer matches real Git dispatch in an isolated fixture', onPlatforms('linux', 'darwin'), async () => {
  const sandbox = await loadFreshEsm<any>('lib/sandbox/commands/create.js');
  const root = createTempDir('sandbox-real-git-dispatch-');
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
  const root = createTempDir('sandbox-manual-signing-');
  const program = path.join(root, process.platform === 'win32' ? 'signer.exe' : 'signer');
  fs.writeFileSync(program, 'fixture', { mode: 0o700 });
  const missing = () => { throw Object.assign(new Error('not configured'), { status: 1 }); };
  const calls: string[] = [];
  let selectedKey = false;
  let commitSigning = false;
  let configuredProgram = true;
  const invoke = (cmd: string, args: string[]) => {
    calls.push(cmd);
    if (cmd !== 'git') throw new Error('unexpected keyring probe or export');
    if (args.includes('--exec-path')) return root;
    if (args.includes('--get-regexp') && configuredProgram) return `gpg.program\n${program}\0`;
    if (args.includes('gpg.format')) return 'openpgp\n';
    if (commitSigning && args.includes('commit.gpgsign')) return 'true\n';
    if (selectedKey && args.includes('user.signingkey')) return 'A\n';
    return missing();
  };
  try {
    const programOnly = sandbox.readHostSigningConfig(root, root, { HOME: root, PATH: root }, invoke);
    assert.equal(programOnly.manualGpg, false);
    assert.equal(calls.every((cmd) => cmd === 'git'), true);
    selectedKey = true;
    const state = sandbox.readHostSigningConfig(root, root, { HOME: root, PATH: root }, invoke);
    assert.equal(state.manualGpg, true);
    assert.equal(state.signingKey, 'A');
    assert.equal(state.program, program);
    assert.equal(calls.includes(program), false);
    selectedKey = false;
    commitSigning = true;
    const optedIn = sandbox.readHostSigningConfig(root, root, { HOME: root, PATH: root }, invoke);
    assert.equal(optedIn.commitSign, true);
    assert.equal(optedIn.signingKey, null);
    commitSigning = false;
    configuredProgram = false;
    const formatOnly = sandbox.readHostSigningConfig(root, root, { HOME: root, PATH: root }, invoke);
    assert.equal(formatOnly.manualGpg, false);
    assert.equal(calls.every((cmd) => cmd === 'git'), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
