import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { resolveCommandFromAbsolutePath } from '../../command-resolution.ts';
import { isSandboxSigningEnabled, parseHostSigningConfig, resolveHostGpgProgram } from '../host-signing.ts';
import { runEngine } from '../shell.ts';
import { discoverExactContainer } from '../engines/docker-exact-discovery.ts';

export type HostSigningIdentity = Readonly<{
  program: string;
  fingerprint: string;
  home: string;
  env: NodeJS.ProcessEnv;
  configuredKey: string;
  configuredProgram: string | null;
}>;

export async function signWithHostGpg(
  identity: HostSigningIdentity,
  data: Buffer,
  timeoutMs = 120_000
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (!/^(?:[A-F0-9]{40}|[A-F0-9]{64})$/u.test(identity.fingerprint)) {
    throw new Error('SANDBOX_CONTROL_SIGNING_IDENTITY_INVALID');
  }
  if (!path.isAbsolute(identity.program) || !path.isAbsolute(identity.home)) throw new Error('SANDBOX_CONTROL_SIGNING_IDENTITY_INVALID');
  return new Promise((resolve, reject) => {
    const child = spawn(identity.program, [
      '--homedir', identity.home, '--status-fd=2', '-bsau', `${identity.fingerprint}!`
    ], { env: identity.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.stdin.on('error', () => { /* The exit status reports an early GPG failure. */ });
    let timedOut = false;
    let forceTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      forceTimer = setTimeout(() => child.kill('SIGKILL'), 2_000);
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      resolve({
        exitCode: timedOut ? 1 : (code ?? 1),
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8') + (timedOut ? '\nSANDBOX_CONTROL_SIGNING_TIMEOUT\n' : '')
      });
    });
    child.stdin.end(data);
  });
}

type SigningConfiguration = Readonly<{
  home: string;
  env: NodeJS.ProcessEnv;
  untrustedRoots: readonly string[];
  gpgHome?: string;
  systemConfig?: string;
}>;

function canonicalPath(value: string): string {
  try { return fs.realpathSync.native(value); } catch { return path.resolve(value); }
}

function inside(candidate: string, roots: readonly string[]): boolean {
  const target = canonicalPath(candidate);
  return roots.some((root) => {
    const relative = path.relative(canonicalPath(root), target);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  });
}

function trustedSigningEnvironment(config: SigningConfiguration) {
  if (!path.isAbsolute(config.home)) throw new Error('SANDBOX_CONTROL_SIGNING_HOME_INVALID');
  const home = fs.realpathSync.native(config.home);
  const pathValue = process.platform === 'win32' ? config.env.Path ?? config.env.PATH ?? '' : config.env.PATH ?? '';
  const safePath = pathValue.split(path.delimiter)
    .filter((item) => path.isAbsolute(item) && !inside(item, config.untrustedRoots)).join(path.delimiter);
  if (!safePath) throw new Error('SANDBOX_CONTROL_SIGNING_PROGRAM_NOT_FOUND');
  const allowedEnvironment = new Set(['USER', 'LOGNAME', 'LANG', 'LC_ALL', 'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'GPG_TTY', 'GNUPGHOME', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']);
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: safePath };
  if (config.systemConfig) {
    if (!path.isAbsolute(config.systemConfig) || inside(config.systemConfig, config.untrustedRoots)) throw new Error('SANDBOX_CONTROL_UNTRUSTED_SIGNING_CONFIG');
    env.GIT_CONFIG_SYSTEM = config.systemConfig;
  }
  for (const [key, value] of Object.entries(config.env)) {
    if (allowedEnvironment.has(key.toUpperCase()) && value !== undefined) env[key] = value;
  }
  const gitCandidate = resolveCommandFromAbsolutePath('git', process.platform, env);
  if (!gitCandidate) throw new Error('SANDBOX_CONTROL_SIGNING_PROGRAM_NOT_FOUND');
  const git = fs.realpathSync.native(gitCandidate);
  if (inside(git, config.untrustedRoots)) throw new Error('SANDBOX_CONTROL_UNTRUSTED_SIGNING_PROGRAM');
  return { home, env, git };
}

function trustedSigningConfigReader(home: string, env: NodeJS.ProcessEnv, git: string, untrustedRoots: readonly string[]) {
  const read = (args: string[]): string | null => {
    let value: string | null = null;
    const entries: string[] = [];
    const pattern = args.includes('--get-regexp');
    const query = args.filter((arg) => arg !== '--null').map((arg) => arg === '--get' ? '--get-all' : arg);
    for (const scope of ['--system', '--global']) {
      let result: Buffer;
      try {
        result = execFileSync(git, ['config', scope, '--includes', '--show-origin', '-z', ...query], {
          cwd: home, env, stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (error) {
        if ((error as { status?: number }).status === 1) continue;
        throw error;
      }
      const fields = result.toString('utf8').split('\0');
      if (fields.at(-1) === '') fields.pop();
      if (fields.length % 2 !== 0) throw new Error('SANDBOX_CONTROL_SIGNING_CONFIG_INVALID');
      for (let i = 0; i < fields.length; i += 2) {
        const origin = fields[i]!;
        if (!origin.startsWith('file:')) throw new Error('SANDBOX_CONTROL_UNTRUSTED_SIGNING_CONFIG');
        const originPath = path.resolve(home, origin.slice(5));
        if (inside(originPath, untrustedRoots)) throw new Error('SANDBOX_CONTROL_UNTRUSTED_SIGNING_CONFIG');
        const entry = fields[i + 1]!;
        if (pattern) {
          const separator = entry.indexOf('\n');
          if (separator < 0) throw new Error('SANDBOX_CONTROL_SIGNING_CONFIG_INVALID');
          entries.push(entry);
        } else {
          value = entry;
        }
      }
    }
    return pattern ? entries.length ? `${entries.join('\0')}\0` : null : value;
  };
  return read;
}

function trustedGpgHome(config: SigningConfiguration, home: string, env: NodeJS.ProcessEnv, git: string, gpg: string, accept: (candidate: string) => boolean): string {
  const gpgconfName = process.platform === 'win32' ? 'gpgconf.exe' : 'gpgconf';
  const adjacentGpgconf = path.join(path.dirname(gpg), gpgconfName);
  const gpgconf = config.gpgHome ? null : resolveHostGpgProgram(adjacentGpgconf, env, execFileSync, home, { gitCommand: git, accept });
  const gpgHome = config.gpgHome ?? execFileSync(gpgconf!, ['--list-dirs', 'homedir'], { cwd: home, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  let nativeGpgHome = gpgHome;
  if (process.platform === 'win32' && /^\/[a-zA-Z]\//u.test(gpgHome)) {
    const gitExecPath = execFileSync(git, ['--exec-path'], { cwd: home, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const gitUsrBin = fs.realpathSync.native(path.resolve(gitExecPath, '..', '..', '..', 'usr', 'bin'));
    if (path.dirname(gpg).toLowerCase() !== gitUsrBin.toLowerCase() || !gpgconf || fs.realpathSync.native(path.dirname(gpgconf)).toLowerCase() !== gitUsrBin.toLowerCase()) {
      throw new Error('SANDBOX_CONTROL_SIGNING_HOME_INVALID');
    }
    const cygpath = fs.realpathSync.native(path.join(gitUsrBin, 'cygpath.exe'));
    if (path.dirname(cygpath).toLowerCase() !== gitUsrBin.toLowerCase() || inside(cygpath, config.untrustedRoots)) throw new Error('SANDBOX_CONTROL_UNTRUSTED_SIGNING_PROGRAM');
    nativeGpgHome = execFileSync(cygpath, ['-w', '--', gpgHome], { cwd: home, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  }
  if (!path.isAbsolute(nativeGpgHome) || inside(nativeGpgHome, config.untrustedRoots)) throw new Error('SANDBOX_CONTROL_SIGNING_HOME_INVALID');
  return gpgHome;
}

function selectSigningFingerprint(listing: string, key: string): string {
  const fingerprints: string[] = [];
  let canSign = false;
  for (const line of listing.split('\n')) {
    const fields = line.split(':');
    if (fields[0] === 'pub' || fields[0] === 'sub') {
      canSign = /s/u.test(fields[11] ?? '') && !/[redi]/u.test(fields[1] ?? '');
    } else if (fields[0] === 'fpr' && canSign) {
      if (/^(?:[A-F0-9]{40}|[A-F0-9]{64})$/u.test(fields[9] ?? '')) fingerprints.push(fields[9]!);
      canSign = false;
    }
  }
  const exact = /^(?:0x)?([A-F0-9]{40}|[A-F0-9]{64})!$/iu.exec(key.trim());
  const selected = exact ? fingerprints.filter((fingerprint) => fingerprint === exact[1]!.toUpperCase()) : fingerprints;
  if (selected.length !== 1) throw new Error('SANDBOX_CONTROL_SIGNING_KEY_AMBIGUOUS');
  return selected[0]!;
}

export function resolveTrustedSigningIdentity(config: SigningConfiguration): HostSigningIdentity {
  const { home, env, git } = trustedSigningEnvironment(config);
  const read = trustedSigningConfigReader(home, env, git, config.untrustedRoots);
  const signing = parseHostSigningConfig(read);
  if (!isSandboxSigningEnabled(signing)) throw new Error('SANDBOX_CONTROL_SIGNING_DISABLED');
  const key = signing.signingKey;
  const program = signing.program;
  if (!key) throw new Error('SANDBOX_CONTROL_SIGNING_CONFIG_INVALID');
  if (program && /[\\/]/u.test(program) && !path.isAbsolute(program)) throw new Error('SANDBOX_CONTROL_UNTRUSTED_SIGNING_PROGRAM');
  const accept = (candidate: string) => !inside(candidate, config.untrustedRoots);
  const gpg = fs.realpathSync.native(resolveHostGpgProgram(program, env, execFileSync, home, { gitCommand: git, accept }));
  const gpgHome = trustedGpgHome(config, home, env, git, gpg, accept);
  const listing = execFileSync(gpg, ['--homedir', gpgHome, '--batch', '--with-colons', '--fingerprint', '--fingerprint', '--list-keys', '--', key], {
    cwd: home, env, stdio: ['ignore', 'pipe', 'pipe']
  }).toString('utf8');
  const fingerprint = selectSigningFingerprint(listing, key);
  return { program: gpg, fingerprint, home: gpgHome, env, configuredKey: key, configuredProgram: program };
}

function writableMountRoots(mounts: Array<{ Type?: unknown; Source?: unknown; RW?: unknown }>): string[] {
  const untrustedRoots: string[] = [];
  for (const mount of mounts) {
    if (typeof mount.RW !== 'boolean' || typeof mount.Type !== 'string') throw new Error('SANDBOX_CONTROL_MOUNT_IDENTITY_INVALID');
    if (!mount.RW || mount.Type === 'tmpfs') continue;
    if (typeof mount.Source !== 'string' || !path.isAbsolute(mount.Source)) throw new Error('SANDBOX_CONTROL_MOUNT_IDENTITY_INVALID');
    untrustedRoots.push(mount.Source);
  }
  return untrustedRoots;
}

export function resolveSandboxHostSigningIdentity(params: Readonly<{
  engine: string; container: string; labels: Readonly<Record<string, string>>; home?: string; systemConfig?: string;
}>): HostSigningIdentity {
  const inspected = JSON.parse(runEngine(params.engine, 'docker', ['inspect', params.container], { noInput: true })) as Array<{
    Id?: unknown; Mounts?: Array<{ Type?: unknown; Source?: unknown; RW?: unknown }>;
  }>;
  if (!Array.isArray(inspected) || inspected.length !== 1 || typeof inspected[0]?.Id !== 'string'
    || !/^[a-f0-9]{64}$/u.test(inspected[0].Id) || !Array.isArray(inspected[0].Mounts)) {
    throw new Error('SANDBOX_CONTROL_CONTAINER_IDENTITY_INVALID');
  }
  const exact = discoverExactContainer(params.engine, inspected[0].Id);
  if (exact.state !== 'found' || Object.entries(params.labels).some(([key, value]) => exact.labels[key] !== value)) {
    throw new Error('SANDBOX_CONTROL_CONTAINER_IDENTITY_INVALID');
  }
  const untrustedRoots = writableMountRoots(inspected[0].Mounts);
  return resolveTrustedSigningIdentity({ home: params.home ?? os.homedir(), env: process.env, untrustedRoots, systemConfig: params.systemConfig });
}
