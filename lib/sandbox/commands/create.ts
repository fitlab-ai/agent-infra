import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { ExecFileSyncOptions, StdioOptions } from 'node:child_process';
import { parseArgs } from 'node:util';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import { listAgentClientAdapters } from '../../agent-clients/registry.ts';
import type { SandboxAlias } from '../tool-types.ts';
import { loadConfig } from '../config.ts';
import {
  assertValidBranchName,
  containerName,
  containerNameCandidates,
  parsePositiveIntegerOption,
  sandboxBranchLabel,
  sandboxImageConfigLabel,
  sandboxImageRefreshLabel,
  sandboxLabel,
  sandboxRuntimeCapabilityLabel,
  sandboxTaskIdLabel,
  sandboxWorkspaceModeLabel,
  shareBranchDir,
  shareCommonDir,
  shellConfigDir,
  worktreeDirCandidates
} from '../constants.ts';
import { prepareDockerfile } from '../dockerfile.ts';
import {
  assertBuildProxyCompatibility,
  buildProxyFailureHint,
  prepareBuildProxy,
  redactBuildProxyValues
} from '../build-proxy.ts';
import { detectEngine, ensureDocker } from '../engine.ts';
import {
  commandForEngine,
  execEngine,
  run,
  runEngine,
  runOk,
  runOkEngine,
  runSafe,
  runSafeEngine,
  runVerboseEngine
} from '../shell.ts';
import {
  parseSandboxWorkspaceIdentity,
  resolveSandboxTarget,
  sameSandboxWorkspaceIdentity
} from '../workspace-identity.ts';
import type { SandboxWorkspaceKey } from '../workspace-identity.ts';
import {
  createSandboxCapabilityPlan,
  runSandboxHooks,
  runBoundedSandboxHookCommand
} from '../agent-client-reconciler.ts';
import { tmpfsSeedStagingPath, tmpfsSeedTargetPath, toolConfigDirCandidates } from '../tools.ts';
import type { SandboxTool, TmpfsSeedEntry } from '../tools.ts';
import {
  assertFreshSandboxReady,
  hydrateTmpfsSeedEntries,
  prepareTmpfsMounts,
  startSandboxControlBroker
} from '../recovery.ts';
import {
  acquireSandboxControlReplacement,
  assertSandboxControlCutoverSnapshot,
  beginSandboxControlReplacement,
  captureSandboxControlCutoverSnapshot,
  commitSandboxControlReplacement,
  quiesceSandboxControlRoot,
  recoverSandboxControlReplacement,
  readSandboxControlManifest
} from '../control/lifecycle.ts';
import { atomicWriteJson } from '../control/state.ts';
import { inspectSandboxControlContainer } from '../control/container-identity.ts';
import { hostJoin, toEnginePath, volumeArg } from '../engines/wsl2-paths.ts';
import { sandboxCoreBindMounts } from '../mounts.ts';
import { materializeSandboxGitMetadata } from '../git-metadata.ts';
import { removeWorktreeDir } from '../managed-fs.ts';
import { createCleanPermit, inspectWorktree } from '../worktree-safety.ts';
import { assertGitWorktreeBinding } from '../../git/worktree-identity.ts';
import { discoverExactContainer } from '../engines/docker-exact-discovery.ts';
import {
  assertSandboxTaskSource,
  finalizeSandboxControlManifest,
  materializeSandboxControl,
  materializeSandboxWorkspaceView,
  prepareSandboxWorkspaceMountTargets,
  prepareSandboxCompletedTaskMountSource,
  sandboxControlPaths,
} from '../workspace-view.ts';
import { clipboardHostDir, CONTAINER_CLIPBOARD_MOUNT } from '../clipboard/paths.ts';
import { validateSelinuxDisableEnv } from '../engines/selinux.ts';
import { dotfilesCacheDir, materializeDotfiles } from '../dotfiles.ts';
import { ensureSandboxDiscoveryReadmes } from '../readme-scaffold.ts';
import { removeDirRecursive } from '../../remove-dir.ts';
import { redactCommandError } from '../redaction.ts';
import { detectHostTimezone } from '../host-timezone.ts';
import {
  buildImageSignature,
  buildSandboxImageArgs,
  isRefreshDisabled,
  isRefreshDue,
  parseImageLabels,
  parseRefreshTimestamp
} from '../image-build.ts';


const SANDBOX_ALIAS_BLOCK_BEGIN = '# >>> agent-infra managed aliases >>>';
const SANDBOX_ALIAS_BLOCK_END = '# <<< agent-infra managed aliases <<<';
const CONTAINER_HOME = '/home/devuser';
const CONTAINER_SHELL_CONFIG_MOUNT = `${CONTAINER_HOME}/.host-shell-config`;
const USAGE = `Usage: ai sandbox create <branch> [base] [--cpu <n>] [--memory <n>] [--no-refresh] [--inherit-proxy|-P] [--inherit-build-proxy|-B]

Host aliases:
  ${'~'}/.agent-infra/aliases/sandbox.sh is auto-created on first run and exposed
  as ${CONTAINER_HOME}/.bash_aliases inside the sandbox container (the host
  shell-config directory is bind-mounted at ${CONTAINER_SHELL_CONFIG_MOUNT} and
  symlinked into $HOME).

Proxy:
  --inherit-proxy, -P  Copy non-empty standard host proxy variables into the
                       container environment through the private env file.
  --inherit-build-proxy, -B  Pass uppercase HTTP_PROXY, HTTPS_PROXY, and NO_PROXY
                             to managed image build steps for this invocation.`;
const HOST_PROXY_ENV_KEYS = [
  'http_proxy',
  'HTTP_PROXY',
  'https_proxy',
  'HTTPS_PROXY',
  'all_proxy',
  'ALL_PROXY',
  'no_proxy',
  'NO_PROXY'
] as const;
const MANAGED_GITHUB_GIT_CONFIG = [
  '[credential]',
  '\thelper = !gh auth git-credential',
  '[credential "https://github.com"]',
  '\thelper =',
  '\thelper = !gh auth git-credential',
  '[url "https://github.com/"]',
  '\tinsteadOf = git@github.com:'
];

type SandboxCreateConfig = ReturnType<typeof loadConfig>;
type ResolvedTool = { tool: SandboxTool; dir: string };
type TmpfsSeedPlanEntry = TmpfsSeedEntry & {
  volumeArgs: string[];
};
type RuntimeCheck = { name: string; cmd: string[] };
type GpgCache = { pub: Buffer; sec: Buffer } | null;
type ExecSyncOptions = ExecFileSyncOptions & {
  input?: Buffer | string;
  env?: NodeJS.ProcessEnv;
  stdio?: StdioOptions;
  encoding?: BufferEncoding;
};
type ExecSyncFn = (cmd: string, args: string[], options?: ExecSyncOptions) => Buffer | string;
type EngineExecFn = (engine: string, cmd: string, args: string[], opts?: ExecFileSyncOptions) => Buffer | string;
type EngineRunFn = (engine: string, cmd: string, args: string[], opts?: { cwd?: string; env?: NodeJS.ProcessEnv }) => string;
type EngineRunSafeFn = (engine: string, cmd: string, args: string[], opts?: { cwd?: string; env?: NodeJS.ProcessEnv; stdio?: StdioOptions }) => string;
type EngineRunVerboseFn = (engine: string, cmd: string, args: string[], opts?: { cwd?: string; env?: NodeJS.ProcessEnv }) => void;
type DirectRunSafeFn = (cmd: string, args: string[], opts?: { cwd?: string; stdio?: StdioOptions }) => string;
type HostShellConfig = {
  hostDir: string;
  mounts: Array<{ hostPath: string; containerPath: string }>;
};

function resolveToolDirs(config: Pick<SandboxCreateConfig, 'project'>, tools: SandboxTool[], branch: string): ResolvedTool[] {
  return tools.map((tool) => {
    const candidates = toolConfigDirCandidates(tool, config.project, branch);
    return {
      tool,
      dir: candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0] ?? ''
    };
  });
}

export function hostShellConfigDir(home: string, project: string, branch: string): string {
  return shellConfigDir(
    { shellConfigBase: hostJoin(home, '.agent-infra', 'config', project) },
    branch
  );
}

export function buildClipboardVolumeArgs(engine: string, home: string): string[] {
  return [
    '-v',
    volumeArg(engine, clipboardHostDir(home), CONTAINER_CLIPBOARD_MOUNT, ':ro')
  ];
}

function reportRuntimeChecks(
  checks: Array<{ name: string; ok: boolean }>,
  toolChecks: Array<{ name: string; ok: boolean; hint: string }>
): void {
  for (const check of checks) {
    p.log.info(`  ${check.ok ? pc.green('✓') : pc.yellow('?')} ${check.name}`);
  }
  for (const check of toolChecks) {
    p.log.info(`  ${check.ok ? pc.green('✓') : pc.yellow('?')} ${check.name}`);
    if (!check.ok) {
      p.log.warn(`    ${check.hint}`);
    }
  }

}

function runtimeChecks(runtimes: string[]): RuntimeCheck[] {
  const checks: RuntimeCheck[] = [];
  if (runtimes.some((runtime) => runtime.startsWith('node'))) {
    checks.push({ name: 'Node.js', cmd: ['node', '--version'] });
  }
  if (runtimes.some((runtime) => runtime.startsWith('java'))) {
    checks.push({ name: 'Java', cmd: ['java', '-version'] });
    checks.push({ name: 'Maven', cmd: ['mvn', '--version'] });
  }
  if (runtimes.includes('python3')) {
    checks.push({ name: 'Python', cmd: ['python3', '--version'] });
  }
  return checks;
}

export function detectGpgConfig(gitconfig: string): boolean {
  return /\bgpgsign\s*=\s*true\b/i.test(gitconfig) || /^\s*\[gpg(?:\s|"|\])/im.test(gitconfig);
}

function scanSafeDirectories(lines: string[]): { existingDirectories: Set<string>; firstSafeSectionIndex: number } {
  const existingDirectories = new Set<string>();
  let firstSafeSectionIndex = -1;
  let inSafeSection = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const sectionMatch = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (sectionMatch) {
      inSafeSection = (sectionMatch[1] ?? '').trim().toLowerCase() === 'safe';
      if (inSafeSection && firstSafeSectionIndex === -1) {
        firstSafeSectionIndex = index;
      }
      continue;
    }

    if (!inSafeSection) {
      continue;
    }

    const directoryMatch = line.match(/^\s*directory\s*=\s*(.+?)\s*$/i);
    if (directoryMatch) {
      existingDirectories.add((directoryMatch[1] ?? '').trim());
    }
  }

  return { existingDirectories, firstSafeSectionIndex };
}

function appendSafeDirectories(lines: string[], repoRoot: string): string[] {
  if (!repoRoot) {
    return lines;
  }

  const requiredDirectories = ['/workspace', repoRoot];
  const { existingDirectories, firstSafeSectionIndex } = scanSafeDirectories(lines);

  const missingDirectories = requiredDirectories
    .filter((directory) => !existingDirectories.has(directory));
  if (missingDirectories.length === 0) {
    return lines;
  }

  if (firstSafeSectionIndex === -1) {
    return [
      ...lines,
      '[safe]',
      ...missingDirectories.map((directory) => `\tdirectory = ${directory}`)
    ];
  }

  const updatedLines = [...lines];
  let insertIndex = updatedLines.length;
  for (let index = firstSafeSectionIndex + 1; index < updatedLines.length; index += 1) {
    if (/^\s*\[([^\]]+)\]\s*$/.test(updatedLines[index] ?? '')) {
      insertIndex = index;
      break;
    }
  }

  updatedLines.splice(
    insertIndex,
    0,
    ...missingDirectories.map((directory) => `\tdirectory = ${directory}`)
  );
  return updatedLines;
}

function normalizeContainerHomeSeparators(content: string): string {
  const containerHomePattern = new RegExp(`${escapeRegExp(CONTAINER_HOME)}\\S*`, 'g');
  return content.replace(containerHomePattern, (value) => value.replaceAll('\\', '/'));
}

function isGitHubCliCredentialHelper(line: string): boolean {
  const helperMatch = line.match(/^\s*helper\s*=\s*(.+?)\s*$/i);
  if (!helperMatch) {
    return false;
  }

  const helper = (helperMatch[1] ?? '').trim().replace(/^"(.*)"$/, '$1');
  return /^!\s*(?:"[^"]*[\\/]+gh"|(?:\S*[\\/]+)?gh)\s+auth\s+git-credential(?:\s|$)/i.test(helper);
}

function shouldStripGitConfigLine(line: string, currentSection: string, currentSectionName: string): boolean {
  if (currentSection === 'credential' && isGitHubCliCredentialHelper(line)) {
    return true;
  }
  if (
    /^url\s+"https:\/\/github\.com\/"$/i.test(currentSectionName)
    && /^\s*insteadOf\s*=\s*git@github\.com:\s*$/i.test(line)
  ) {
    return true;
  }

  return false;
}

function filterGitSigningConfig(content: string, stripGpg: boolean, stripIncludes: boolean): string {
  const parsed = execFileSync('git', ['config', '--file', '-', '--no-includes', '--null', '--list'], {
    input: content, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe']
  });
  const entries = parsed.split('\0').filter(Boolean).map((entry) => {
    const newline = entry.indexOf('\n');
    return { key: newline < 0 ? entry : entry.slice(0, newline), value: newline < 0 ? null : entry.slice(newline + 1) };
  });
  const keep = ({ key }: { key: string }): boolean => {
    const first = key.indexOf('.');
    const section = key.slice(0, first).toLowerCase();
    const variable = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
    if (stripIncludes && (section === 'include' || section === 'includeif')) return false;
    if (section === 'gpg' && (stripGpg || variable === 'program')) return false;
    if (stripGpg && ['commit.gpgsign', 'tag.gpgsign', 'user.signingkey'].includes(key.toLowerCase())) return false;
    return true;
  };
  if (entries.every(keep)) return content;
  const quote = (value: string): string => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\t', '\\t').replaceAll('\b', '\\b')}"`;
  const lines: string[] = [];
  let previousSection = '';
  for (const { key, value } of entries.filter(keep)) {
    const first = key.indexOf('.');
    const last = key.lastIndexOf('.');
    const section = key.slice(0, first);
    const subsection = first === last ? '' : ` ${quote(key.slice(first + 1, last))}`;
    const name = key.slice(last + 1);
    const header = `[${section}${subsection}]`;
    if (header !== previousSection) lines.push(header);
    previousSection = header;
    const rendered = value !== null && value === value.trim() && value !== '' && !/[#;"\\\n\r\t\b]/.test(value) ? value : quote(value ?? '');
    lines.push(`\t${name}${value === null ? '' : ` = ${rendered}`}`);
  }
  return lines.join('\n');
}

export function sanitizeGitConfig(
  gitconfig: string,
  home: string,
  { stripGpg = false, stripIncludes = false, repoRoot = '' }: { stripGpg?: boolean; stripIncludes?: boolean; repoRoot?: string } = {}
): string {
  const posixHome = home.replaceAll('\\', '/');
  const normalizedGitconfig = gitconfig
    .replaceAll(home, CONTAINER_HOME)
    .replaceAll(posixHome, CONTAINER_HOME);
  const lines = filterGitSigningConfig(normalizeContainerHomeSeparators(normalizedGitconfig), stripGpg, stripIncludes)
    .replace(/\[difftool "sourcetree"\][^\[]*/gs, '')
    .replace(/\[mergetool "sourcetree"\][^\[]*/gs, '')
    .split(/\r?\n/);

  const sanitized = [];
  let currentSection = '';
  let currentSectionName = '';

  for (const line of lines) {
    const sectionMatch = line.match(/^\s*\[([^\]]+)\]\s*(?:[#;].*)?$/);
    if (sectionMatch) {
      const sectionName = (sectionMatch[1] ?? '').trim();
      currentSectionName = sectionName;
      currentSection = ((sectionName.match(/^([^\s"]+)/)?.[1]) ?? '').toLowerCase();
      sanitized.push(line);
      continue;
    }

    if (shouldStripGitConfigLine(line, currentSection, currentSectionName)) {
      continue;
    }

    sanitized.push(line);
  }

  return [
    ...appendSafeDirectories(sanitized, repoRoot),
    ...MANAGED_GITHUB_GIT_CONFIG
  ].join('\n');
}

export function hostHasGpgKeys(home: string, execFn: ExecSyncFn = execFileSync, program = 'gpg'): boolean {
  return currentKeyringFingerprint(home, execFn, program) !== null;
}

export function writeSanitizedGitconfig({
  home,
  hostConfigDir,
  stripGpg,
  stripIncludes = false,
  repoRoot
}: {
  home: string;
  hostConfigDir: string;
  stripGpg: boolean;
  stripIncludes?: boolean;
  repoRoot: string;
}): string {
  const gitconfigPath = hostJoin(home, '.gitconfig');
  // Always emit a sanitized .gitconfig, even when the host has none. The
  // container ~/.gitconfig is a symlink into the bound shell-config directory;
  // a missing file would leave the symlink dangling and drop the default
  // safe.directory entries the image relies on.
  const sourceContent = fs.existsSync(gitconfigPath)
    ? fs.readFileSync(gitconfigPath, 'utf8')
    : '';

  fs.mkdirSync(hostConfigDir, { recursive: true });
  const targetPath = path.join(hostConfigDir, '.gitconfig');
  const gitconfig = sanitizeGitConfig(sourceContent, home, { stripGpg, stripIncludes, repoRoot });
  fs.writeFileSync(targetPath, gitconfig, 'utf8');
  return targetPath;
}

// Files inside the host shell-config bind that need to be exposed in $HOME.
// Keep in sync with the symlink block in lib/sandbox/runtimes/ai-tools.dockerfile.
const SHELL_CONFIG_SYMLINKS = ['.gitconfig', '.gitignore_global', '.stCommitMsg', '.bash_aliases'];

export function ensureShellConfigSymlinks(engine: string, container: string, execFn: EngineExecFn = execEngine): void {
  // Idempotent symlink setup. Avoid a shell command here because Windows .cmd
  // engine shims would interpret metacharacters in a `bash -lc` script before
  // forwarding it to Docker.
  for (const file of SHELL_CONFIG_SYMLINKS) {
    execFn(engine, 'docker', [
      'exec', container, 'ln', '-sf', `.host-shell-config/${file}`, `${CONTAINER_HOME}/${file}`
    ], { stdio: 'ignore' });
  }
}

export function prepareHostShellConfig({
  home,
  project,
  branch,
  repoRoot,
  stripIncludes = false
}: {
  home: string;
  project: string;
  branch: string;
  repoRoot: string;
  stripIncludes?: boolean;
}): HostShellConfig {
  const hostDir = hostShellConfigDir(home, project, branch);
  removeDirRecursive(hostDir);
  fs.mkdirSync(hostDir, { recursive: true });

  writeSanitizedGitconfig({
    home,
    hostConfigDir: hostDir,
    stripGpg: true,
    stripIncludes,
    repoRoot
  });

  for (const file of ['.gitignore_global', '.stCommitMsg']) {
    const hostPath = hostJoin(home, file);
    if (!fs.existsSync(hostPath)) {
      continue;
    }

    fs.copyFileSync(hostPath, path.join(hostDir, file));
  }

  const aliasesPath = sandboxAliasesPath(home);
  if (fs.existsSync(aliasesPath)) {
    fs.copyFileSync(aliasesPath, path.join(hostDir, '.bash_aliases'));
  }

  // Single directory bind keeps virtiofs happy: per-file rewrites inside no
  // longer race the bind layer like individual single-file binds do.
  const mounts = [{ hostPath: hostDir, containerPath: CONTAINER_SHELL_CONFIG_MOUNT }];

  return { hostDir, mounts };
}

function validateGpgCacheHome(home: string, uid: number): string {
  const resolvedHome = fs.realpathSync.native(path.resolve(home));
  const root = path.parse(resolvedHome).root;
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || (rootStat.uid !== 0 && rootStat.uid !== uid)
    || (rootStat.mode & 0o022) !== 0) throw new Error('Unsafe GPG cache root');
  let current = root;
  for (const segment of path.relative(root, resolvedHome).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current);
    const trustedSticky = stat.uid === 0 && (stat.mode & 0o1000) !== 0;
    if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== uid)
      || ((stat.mode & 0o022) !== 0 && !trustedSticky)) throw new Error('Unsafe GPG cache ancestor');
  }
  if (fs.lstatSync(resolvedHome).uid !== uid) throw new Error('GPG cache home owner mismatch');
  return resolvedHome;
}

function secureGpgCacheDirectory(home: string, project: string, create: boolean): string {
  if (process.platform === 'win32' || typeof process.getuid !== 'function' || !fs.constants.O_NOFOLLOW
    || !project || project === '.' || project === '..' || /[\\/]/.test(project)) {
    throw new Error('GPG cache protection unavailable');
  }
  const uid = process.getuid();
  let current = validateGpgCacheHome(home, uid);
  for (const segment of ['.agent-infra', 'gpg-cache', project]) {
    current = path.join(current, segment);
    if (create && !fs.existsSync(current)) fs.mkdirSync(current, { mode: 0o700 });
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o022) !== 0) {
      throw new Error('Unsafe GPG cache directory');
    }
  }
  if ((fs.lstatSync(current).mode & 0o077) !== 0) throw new Error('GPG cache directory is not private');
  return current;
}

function openSecureGpgCacheFile(file: string): number {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid!()
    || (before.mode & 0o077) !== 0 || before.nlink !== 1) throw new Error('Unsafe GPG cache file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.uid !== before.uid || opened.dev !== before.dev || opened.ino !== before.ino
      || (opened.mode & 0o077) !== 0 || opened.nlink !== 1) throw new Error('GPG cache file changed');
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function readSecureGpgCacheFile(file: string): Buffer {
  const fd = openSecureGpgCacheFile(file);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    const bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd, { bigint: true });
    const current = fs.lstatSync(file, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs
      || current.dev !== after.dev || current.ino !== after.ino) throw new Error('GPG cache file changed');
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function normalizeSigningKey(signingKey: unknown): string | null {
  if (typeof signingKey !== 'string') {
    return null;
  }

  const trimmed = signingKey.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readEffectiveGpgProgram(read: (args: string[]) => string | null): { program: string | null; configured: boolean } {
  const entries = read(['--null', '--get-regexp', '^gpg\\.(program|openpgp\\.program)$']);
  const programs = entries?.split('\0').filter(Boolean).map((entry) => {
    const newline = entry.indexOf('\n');
    if (newline < 0) throw new Error('Invalid Git signing program configuration');
    return entry.slice(newline + 1);
  }) ?? [];
  const program = programs.length ? programs[programs.length - 1]! : null;
  if (program !== null && program.trim() === '') throw new Error('Empty Git signing program');
  return { program, configured: entries !== null };
}

export function readHostSigningConfig(
  home: string,
  repoPath: string,
  env: NodeJS.ProcessEnv = { ...process.env, HOME: home },
  execFn: ExecSyncFn = execFileSync
): { commitSign: boolean; tagSign: boolean; format: string; signingKey: string | null; program: string | null; configured: boolean; manualGpg: boolean } {
  const gitEnv = { ...env };
  for (const key of Object.keys(gitEnv)) {
    if (key.toUpperCase() === 'GIT_CONFIG') delete gitEnv[key];
  }
  const read = (args: string[]): string | null => {
    try {
      return execFn('git', ['-C', repoPath, 'config', '--includes', ...args], {
        encoding: 'utf8', env: gitEnv, stdio: ['ignore', 'pipe', 'pipe']
      }).toString();
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'status' in error && error.status === 1) return null;
      throw error;
    }
  };
  const commitValue = read(['--type=bool', '--get', 'commit.gpgsign']);
  const tagValue = read(['--type=bool', '--get', 'tag.gpgsign']);
  const formatValue = read(['--get', 'gpg.format']);
  const keyValue = read(['--get', 'user.signingkey']);
  const commitSign = (commitValue ?? 'false').trim() === 'true';
  const tagSign = (tagValue ?? 'false').trim() === 'true';
  const format = (formatValue ?? 'openpgp').trim();
  const signingKey = normalizeSigningKey(keyValue);
  if (keyValue !== null && signingKey === null) throw new Error('Git signing key is empty');
  const { program, configured: programConfigured } = readEffectiveGpgProgram(read);
  const configured = [commitValue, tagValue, formatValue, keyValue].some((value) => value !== null) || programConfigured;
  const manualGpg = commitValue === null && tagValue === null && programConfigured && signingKey !== null;
  return { commitSign, tagSign, format, signingKey, program, configured, manualGpg };
}

function hostGpgCandidates(name: string, executable: string, gitExecPath: string, env: NodeJS.ProcessEnv, repoPath: string): string[] {
  const pathValue = process.platform === 'win32'
    ? env[Object.keys(env).sort().find((key) => key.toUpperCase() === 'PATH') ?? 'PATH']
    : env.PATH;
  return /[\\/]/.test(executable)
    ? [path.resolve(repoPath, executable)]
    : [
      path.resolve(gitExecPath, executable),
      ...(process.platform === 'win32' && /^gpg(?:\.exe)?$/i.test(name)
        ? [path.resolve(gitExecPath, '..', '..', '..', 'usr', 'bin', executable)] : []),
      ...(pathValue ?? '').split(path.delimiter).map((directory) => path.resolve(repoPath, directory || '.', executable))
    ];
}

export function resolveHostGpgProgram(program: string | null, env: NodeJS.ProcessEnv, execFn: ExecSyncFn = execFileSync, repoPath = process.cwd()): string {
  const name = program ?? 'gpg';
  const executable = process.platform === 'win32' && !path.extname(name) ? `${name}.exe` : name;
  const gitExecPath = execFn('git', ['-C', repoPath, '--exec-path'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  if (!gitExecPath) throw new Error('Unable to determine the Git executable path');
  for (const candidate of hostGpgCandidates(name, executable, gitExecPath, env, repoPath)) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (!fs.statSync(candidate).isFile()) continue;
      return candidate;
    } catch { /* Try the next location in Git's search path. */ }
  }
  throw new Error('Unable to find the Git OpenPGP signing program');
}

export function signingProjectionEntries(signing: { commitSign: boolean; tagSign: boolean; format: string; signingKey: string | null; configured: boolean }): Array<[string, string]> {
  if (!signing.configured || signing.format !== 'openpgp') return [];
  const config: Array<[string, string]> = [
    ['commit.gpgsign', String(signing.commitSign)],
    ['tag.gpgsign', String(signing.tagSign)],
    ['gpg.format', 'openpgp'],
    ['gpg.openpgp.program', 'gpg']
  ];
  if (signing.signingKey !== null) config.push(['user.signingkey', signing.signingKey]);
  return [
    ['GIT_CONFIG_COUNT', String(config.length)],
    ...config.flatMap(([key, value], index): Array<[string, string]> => [
      [`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]
    ])
  ];
}

export function readHostSigningState(home: string, repoPath: string, project: string, env: NodeJS.ProcessEnv, execFn: ExecSyncFn = execFileSync): {
  signing: ReturnType<typeof readHostSigningConfig>; needsGpg: boolean; gpgProgram: string; cachedGpg: GpgCache;
} {
  const signing = readHostSigningConfig(home, repoPath, env, execFn);
  const needsGpg = signing.format === 'openpgp' && (signing.commitSign || signing.tagSign || signing.manualGpg);
  if (!needsGpg) return { signing, needsGpg, gpgProgram: 'gpg', cachedGpg: null };
  const gpgProgram = resolveHostGpgProgram(signing.program, env, execFn, repoPath);
  return {
    signing, needsGpg, gpgProgram,
    cachedGpg: readGpgCache(home, project, execFn, signing.signingKey, gpgProgram, repoPath)
  };
}

function prepareHostSigning(config: Pick<SandboxCreateConfig, 'home' | 'project'>, worktree: string, tools: ResolvedTool[], message: (text: string) => void) {
  const state = readHostSigningState(config.home, worktree, config.project, { ...process.env, HOME: config.home });
  if (state.signing.format !== 'openpgp' && (state.signing.commitSign || state.signing.tagSign)) {
    message(`OpenPGP key synchronization skipped for Git signing format: ${state.signing.format}`);
  }
  const signingEntries = signingProjectionEntries(state.signing);
  if (signingEntries.length && tools.some(({ tool }) =>
    Object.keys(tool.envVars ?? {}).some((key) => /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/i.test(key)))) {
    throw new Error('Conflicting Git configuration environment in sandbox tools');
  }
  return { ...state, signingEntries };
}

function verifyContainerSigning(engine: string, container: string, signing: ReturnType<typeof readHostSigningConfig>, needsGpg: boolean, signingEntries: Array<[string, string]>): void {
  if (signingEntries.length === 0) return;
  const actual = readHostSigningConfig(CONTAINER_HOME, '/workspace', {}, (_cmd, args, options) =>
    execEngine(engine, 'docker', ['exec', container, 'env', '-u', 'GIT_CONFIG', 'git', ...args], { ...options, env: process.env }));
  if (actual.commitSign !== signing.commitSign || actual.tagSign !== signing.tagSign
    || actual.format !== 'openpgp' || actual.signingKey !== signing.signingKey || actual.program !== 'gpg') {
    throw new Error('Sandbox effective Git signing configuration does not match the host');
  }
  if (needsGpg) execEngine(engine, 'docker', ['exec', container, 'gpg', '--version'], { stdio: 'ignore' });
}

function normalizeWorktreePath(worktreePath: string): string {
  if (!worktreePath) {
    return '';
  }

  const wslMount = process.platform === 'win32'
    ? worktreePath.match(/^\/mnt\/([A-Za-z])(?:\/(.*))?$/)
    : null;
  const hostPath = wslMount
    ? `${wslMount[1]!.toUpperCase()}:\\${(wslMount[2] ?? '').replace(/\//g, '\\')}`
    : worktreePath;

  try {
    const normalized = fs.existsSync(hostPath) ? fs.realpathSync(hostPath) : path.resolve(hostPath);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  } catch {
    const normalized = path.resolve(hostPath);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  }
}

export function getGitSigningKey({
  home,
  repoPath = null,
  execFn = execFileSync
}: {
  home?: string;
  repoPath?: string | null;
  execFn?: ExecSyncFn;
} = {}): string | null {
  if (!home) {
    throw new Error('Git signing home is required');
  }
  try {
    const output = execFn('git', [
      ...(repoPath ? ['-C', repoPath] : []),
      'config',
      ...(repoPath ? [] : ['--global']),
      'user.signingKey'
    ], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const signingKey = normalizeSigningKey(output.toString());
    if (signingKey === null) throw new Error('Git signing key is empty');
    return signingKey;
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'status' in error && error.status === 1) {
      return null;
    }
    throw error;
  }
}

export function currentKeyringFingerprint(home: string, execFn: ExecSyncFn = execFileSync, program = 'gpg', cwd?: string): string | null {
  const hostEnv = { ...process.env, HOME: home };
  try {
    let programIdentity = program;
    if (path.isAbsolute(program)) {
      const stat = fs.statSync(program, { bigint: true });
      programIdentity += `\0${fs.realpathSync.native(program)}\0${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
    }
    const keyring = execFn(program, ['--list-secret-keys', '--with-colons'], {
      encoding: 'utf8',
      env: hostEnv,
      cwd,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const keyringText = keyring.toString();
    if (!keyringText || keyringText.trim().length === 0) {
      return null;
    }
    return createHash('sha256').update(programIdentity).update('\0').update(keyringText).digest('hex');
  } catch {
    return null;
  }
}

export function readGpgCache(
  home: string,
  project: string,
  execFn: ExecSyncFn = execFileSync,
  signingKey: string | null = null,
  program = 'gpg',
  cwd?: string
): GpgCache {
  // Node's POSIX mode bits do not establish owner-only access on NTFS.
  if (process.platform === 'win32') return null;
  try {
    const cacheDir = secureGpgCacheDirectory(home, project, false);
    const pubPath = path.join(cacheDir, 'public.asc');
    const secPath = path.join(cacheDir, 'secret.asc');
    const statePath = path.join(cacheDir, 'state.json');
    const state = JSON.parse(readSecureGpgCacheFile(statePath).toString('utf8')) as {
      fingerprint?: unknown; signingKey?: unknown; publicSha256?: unknown; secretSha256?: unknown;
    };
    if (typeof state?.fingerprint !== 'string' || state.fingerprint.length === 0) {
      return null;
    }
    if (normalizeSigningKey(state.signingKey) !== normalizeSigningKey(signingKey)) {
      return null;
    }

    const currentFingerprint = currentKeyringFingerprint(home, execFn, program, cwd);
    if (currentFingerprint !== state.fingerprint) {
      return null;
    }

    const pub = readSecureGpgCacheFile(pubPath);
    const sec = readSecureGpgCacheFile(secPath);
    if (pub.length === 0 || sec.length === 0
      || createHash('sha256').update(pub).digest('hex') !== state.publicSha256
      || createHash('sha256').update(sec).digest('hex') !== state.secretSha256) {
      return null;
    }

    return { pub, sec };
  } catch {
    return null;
  }
}

export function writeGpgCache(
  home: string,
  project: string,
  pub: Buffer | string,
  sec: Buffer | string,
  fingerprint: string | null,
  signingKey: string | null = null
): boolean {
  // Do not persist a secret where owner-only access cannot be verified.
  if (process.platform === 'win32') return false;
  if (!fingerprint) {
    return false;
  }

  try {
    const cacheDir = secureGpgCacheDirectory(home, project, true);
    for (const name of ['public.asc', 'secret.asc', 'state.json']) {
      const file = path.join(cacheDir, name);
      if (fs.lstatSync(file, { throwIfNoEntry: false })) {
        const fd = openSecureGpgCacheFile(file);
        fs.closeSync(fd);
      }
    }
    const state: { fingerprint: string; signingKey?: string; publicSha256: string; secretSha256: string } = {
      fingerprint,
      publicSha256: createHash('sha256').update(pub).digest('hex'),
      secretSha256: createHash('sha256').update(sec).digest('hex')
    };
    const normalizedSigningKey = normalizeSigningKey(signingKey);
    if (normalizedSigningKey) {
      state.signingKey = normalizedSigningKey;
    }

    const tempDir = fs.mkdtempSync(path.join(cacheDir, '.pending-'));
    try {
      fs.writeFileSync(path.join(tempDir, 'public.asc'), pub, { mode: 0o600, flag: 'wx' });
      fs.writeFileSync(path.join(tempDir, 'secret.asc'), sec, { mode: 0o600, flag: 'wx' });
      fs.writeFileSync(path.join(tempDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      for (const name of ['public.asc', 'secret.asc', 'state.json']) {
        fs.renameSync(path.join(tempDir, name), path.join(cacheDir, name));
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }

    return true;
  } catch {
    return false;
  }
}

export function syncGpgKeys(
  container: string,
  home: string,
  project: string,
  execFn: ExecSyncFn = execFileSync,
  runSafeFn: DirectRunSafeFn = runSafe,
  options: {
    cachedOverride?: GpgCache;
    repoPath?: string | null;
    signingKey?: string | null;
    gpgProgram?: string;
    dockerExecFn?: ExecSyncFn;
    dockerRunSafeFn?: DirectRunSafeFn;
  } = {}
): boolean {
  const {
    cachedOverride = null,
    repoPath = null,
    signingKey: signingKeyOverride,
    gpgProgram = 'gpg',
    dockerExecFn = execFn,
    dockerRunSafeFn = runSafeFn
  } = options;
  const hostEnv = { ...process.env, HOME: home };
  const resolveKeyCache = (): { cached: GpgCache | null; signingKey: string | null } => {
    if (Object.hasOwn(options, 'signingKey') && signingKeyOverride === undefined) {
      throw new Error('Git signing key state is unavailable');
    }
    let signingKey = normalizeSigningKey(signingKeyOverride);
    const resolvedSigningKey = Object.hasOwn(options, 'signingKey');
    // Allow callers to supply a pre-computed cache read so we don't re-invoke
    // `gpg --list-secret-keys` just to decide the progress message.
    if (cachedOverride === null && !resolvedSigningKey) {
      signingKey = getGitSigningKey({ repoPath, home, execFn });
    }
    const cached = Object.hasOwn(options, 'cachedOverride')
      ? cachedOverride
      : readGpgCache(home, project, execFn, signingKey, gpgProgram, repoPath ?? undefined);
    return { cached, signingKey };
  };
  const { cached, signingKey } = resolveKeyCache();
  let pubKeys = cached?.pub ?? null;
  let secKeys = cached?.sec ?? null;

  const exportAndCacheKeys = (): boolean => {
    const exportArgs = signingKey ? ['--export', '--', signingKey] : ['--export'];
    const exportSecretArgs = signingKey
      ? ['--export-secret-keys', '--', signingKey]
      : ['--export-secret-keys'];

    pubKeys = Buffer.from(execFn(gpgProgram, exportArgs, {
      env: hostEnv,
      cwd: repoPath ?? undefined,
      stdio: ['ignore', 'pipe', 'pipe']
    }));
    if (!pubKeys || pubKeys.length === 0) {
      return false;
    }

    secKeys = Buffer.from(execFn(gpgProgram, exportSecretArgs, {
      env: hostEnv,
      cwd: repoPath ?? undefined,
      stdio: ['ignore', 'pipe', 'pipe']
    }));
    if (!secKeys || secKeys.length === 0) {
      return false;
    }

    const fingerprint = currentKeyringFingerprint(home, execFn, gpgProgram, repoPath ?? undefined);
    if (fingerprint) {
      const written = writeGpgCache(home, project, pubKeys, secKeys, fingerprint, signingKey);
      if (!written) {
        process.stderr.write(
          'Warning: failed to cache GPG keys; next sandbox create may prompt again.\n'
        );
      }
    }

    return true;
  };
  if (!cached && !exportAndCacheKeys()) {
    return false;
  }

  const importKeys = (): void => {
    dockerExecFn('docker', ['exec', '-i', container, 'gpg', '--import'], {
      input: pubKeys ?? undefined,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    dockerExecFn('docker', ['exec', '-i', container, 'gpg', '--batch', '--import'], {
      input: secKeys ?? undefined,
      stdio: ['pipe', 'pipe', 'pipe']
    });
  };
  importKeys();

  dockerRunSafeFn('docker', ['exec', container, 'gpgconf', '--launch', 'gpg-agent'], { stdio: ['ignore', 'pipe', 'pipe'] });
  return true;
}

// Docker `--env-file` parsing has no quoting/escaping support and treats
// leading '#' as a comment. Newlines split entries, so reject them outright.
// Other shell metacharacters are safe because the values are not expanded.
function formatEnvFileEntry(key: string, value: string): string {
  if (String(key).includes('\n') || String(value).includes('\n')) {
    throw new Error(`Container environment variable ${key} must not contain newlines`);
  }
  return `${key}=${value}`;
}

export function collectHostProxyEntries(env: NodeJS.ProcessEnv): Array<[string, string]> {
  const entriesByExactKey = new Map(Object.entries(env));
  return HOST_PROXY_ENV_KEYS.flatMap((key) => {
    const value = entriesByExactKey.get(key);
    return typeof value === 'string' && value !== '' ? [[key, value]] : [];
  });
}

export function buildContainerEnvFile(
  resolvedTools: ResolvedTool[],
  engine: string,
  runSafeEngineFn: EngineRunSafeFn = runSafeEngine,
  options: {
    additionalEntries?: Array<[string, string]>;
    mkdtempFn?: typeof fs.mkdtempSync;
    writeFileFn?: typeof fs.writeFileSync;
    chmodFn?: typeof fs.chmodSync;
    rmFn?: typeof fs.rmSync;
    tmpDir?: string;
    runSafeFn?: DirectRunSafeFn;
  } = {}
): { dockerArgs: string[]; cleanup: () => void } {
  const {
    additionalEntries = [],
    mkdtempFn = fs.mkdtempSync,
    writeFileFn = fs.writeFileSync,
    chmodFn = fs.chmodSync,
    rmFn = removeDirRecursive as typeof fs.rmSync,
    tmpDir = os.tmpdir(),
    runSafeFn = runSafe
  } = options;

  const entries: Array<[string, string]> = resolvedTools.flatMap(({ tool }) => Object.entries(tool.envVars ?? {}));
  entries.push(...additionalEntries);
  const appendGitHubToken = (): void => {
    const hasEnvironmentToken = Boolean(process.env.GH_TOKEN);
    const engineOptions = hasEnvironmentToken && engine !== 'wsl2' && runSafeEngineFn === runSafeEngine
      ? { stdio: ['ignore', 'pipe', 'pipe'] as StdioOptions } : undefined;
    let ghToken = engineOptions
      ? runSafeEngineFn(engine, 'gh', ['auth', 'token'], engineOptions)
      : runSafeEngineFn(engine, 'gh', ['auth', 'token']);
    if (!ghToken && engine === 'wsl2') {
      const hostOptions = hasEnvironmentToken && runSafeFn === runSafe
        ? { stdio: ['ignore', 'pipe', 'pipe'] as StdioOptions } : undefined;
      ghToken = hostOptions ? runSafeFn('gh', ['auth', 'token'], hostOptions) : runSafeFn('gh', ['auth', 'token']);
    }
    if (ghToken) {
      entries.push(['GH_TOKEN', ghToken]);
    }
  };
  appendGitHubToken();

  if (entries.length === 0) {
    return { dockerArgs: [], cleanup: () => {} };
  }

  const dir = mkdtempFn(path.join(tmpDir, 'agent-infra-env-'));
  try {
    chmodFn(dir, 0o700);
    const envPath = path.join(dir, 'env');
    const content = `${entries.map(([key, value]) => formatEnvFileEntry(key, value)).join('\n')}\n`;
    writeFileFn(envPath, content, { mode: 0o600 });
    chmodFn(envPath, 0o600);

    return {
      dockerArgs: ['--env-file', toEnginePath(engine, envPath)],
      cleanup: () => {
        try {
          rmFn(dir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup only.
        }
      }
    };
  } catch (error) {
    try {
      rmFn(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup only.
    }
    throw error;
  }
}

export function buildDotfilesVolumeArgs(
  engine: string,
  snapshotDir: string | null | undefined,
  existsFn: typeof fs.existsSync = fs.existsSync
): string[] {
  if (!snapshotDir || !existsFn(snapshotDir)) {
    return [];
  }
  return ['-v', volumeArg(engine, snapshotDir, '/dotfiles', ':ro')];
}

export function assertBranchAvailable(
  repoRoot: string,
  branch: string,
  { allowedWorktrees = [], runFn = runSafe }: { allowedWorktrees?: string[]; runFn?: DirectRunSafeFn } = {}
): void {
  const normalizedAllowedWorktrees = new Set(allowedWorktrees.map((worktree) => normalizeWorktreePath(worktree)));
  const output = runFn('git', ['-C', repoRoot, 'worktree', 'list', '--porcelain'], { stdio: ['ignore', 'pipe', 'pipe'] });
  if (!output) {
    return;
  }

  let currentWorktree = '';
  for (const line of output.split('\n')) {
    if (line.startsWith('worktree ')) {
      currentWorktree = line.slice('worktree '.length).trim();
      continue;
    }
    if (!line.startsWith('branch refs/heads/')) {
      continue;
    }

    const usedBranch = line.slice('branch refs/heads/'.length).trim();
    if (usedBranch === branch) {
      if (normalizedAllowedWorktrees.has(normalizeWorktreePath(currentWorktree))) {
        continue;
      }
      throw new Error(
        `Branch '${branch}' is already checked out at '${currentWorktree}'.\n`
        + `Use a different branch name, or run 'git switch <other>' in that worktree first.`
      );
    }
  }
}

export function sandboxAliasesPath(home: string): string {
  return hostJoin(home, '.agent-infra', 'aliases', 'sandbox.sh');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripManagedSandboxAliasBlocks(content: string): string {
  const blockPattern = new RegExp(
    `${escapeRegExp(SANDBOX_ALIAS_BLOCK_BEGIN)}[\\s\\S]*?${escapeRegExp(SANDBOX_ALIAS_BLOCK_END)}\\n?`,
    'g'
  );
  return content.replace(blockPattern, '').trimEnd();
}

function isLegacyManagedSandboxAliasFile(
  content: string,
  aliases: readonly SandboxAlias[]
): boolean {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return false;
  }

  const aliasPattern = new RegExp(
    `^alias (${aliases.map((alias) => escapeRegExp(alias.name)).join('|')})=`
  );
  return lines.every((line) => aliasPattern.test(line));
}

function registrySandboxAliases(): readonly SandboxAlias[] {
  return listAgentClientAdapters().flatMap((adapter) => adapter.sandbox.aliases);
}

function renderSandboxAliases(aliases: readonly SandboxAlias[]): string {
  return `${aliases.map((alias) =>
    `alias ${alias.name}='${alias.command.replaceAll("'", "'\\''")}'`
  ).join('\n')}\n`;
}

export function ensureSandboxAliasesFile(
  home: string,
  aliases: readonly SandboxAlias[] = registrySandboxAliases()
): { created: boolean; path: string } {
  const aliasesPath = sandboxAliasesPath(home);
  const managedBlock =
    `${SANDBOX_ALIAS_BLOCK_BEGIN}\n${renderSandboxAliases(aliases)}${SANDBOX_ALIAS_BLOCK_END}\n`;
  fs.mkdirSync(path.dirname(aliasesPath), { recursive: true });
  const created = !fs.existsSync(aliasesPath);
  let existing = '';

  if (!created) {
    existing = fs.readFileSync(aliasesPath, 'utf8');
  }

  const userContent = isLegacyManagedSandboxAliasFile(existing, aliases)
    ? ''
    : stripManagedSandboxAliasBlocks(existing);
  const nextContent = userContent
    ? `${userContent}\n\n${managedBlock}`
    : managedBlock;

  if (created || nextContent !== existing) {
    fs.writeFileSync(aliasesPath, nextContent, 'utf8');
  }

  return { created, path: aliasesPath };
}

export function commandErrorMessage(error: unknown): string {
  const stderr = typeof error === 'object' && error !== null && 'stderr' in error
    ? String(error.stderr).trim()
    : '';
  const message = error instanceof Error
    ? error.message
    : typeof error === 'object' && error !== null && 'message' in error
      ? String(error.message)
      : 'Command failed';
  return redactCommandError(stderr || message);
}

function runTaskCommand(cmd: string, args: string[], opts: { cwd?: string; noInput?: boolean } = {}): string {
  try {
    return run(cmd, args, opts);
  } catch (error) {
    throw new Error(commandErrorMessage(error));
  }
}

function runEngineTaskCommand(engine: string, cmd: string, args: string[], opts: { cwd?: string; noInput?: boolean } = {}): string {
  const command = commandForEngine(engine, cmd, args);
  return runTaskCommand(command.cmd, command.args, opts);
}

// `docker run` args for mounting a tool's containerMount as an in-container
// tmpfs. containerMount is an in-container path, so it is NOT engine-converted.
export function buildTmpfsRunArgs(containerMount: string, tmpfs: { size?: string; exec?: boolean }): string[] {
  const size = tmpfs.size ?? '512m';
  const options = ['rw', ...(tmpfs.exec ? ['exec'] : []), `size=${size}`];
  return ['--tmpfs', `${containerMount}:${options.join(',')}`];
}

export function buildImage(
  config: Pick<SandboxCreateConfig, 'project' | 'imageName' | 'repoRoot'> & { engine?: string | null },
  tools: SandboxTool[],
  dockerfilePath: string,
  imageSignature: string,
  {
    engine,
    runFn = runEngine,
    runSafeFn = runSafeEngine,
    runVerboseFn = runVerboseEngine,
    env = process.env,
    refresh = false,
    lastRefresh,
    buildProxyArgs = [],
    buildEnv
  }: {
    engine?: string;
    runFn?: EngineRunFn;
    runSafeFn?: EngineRunSafeFn;
    runVerboseFn?: EngineRunVerboseFn;
    env?: NodeJS.ProcessEnv;
    refresh?: boolean;
    lastRefresh?: number;
    buildProxyArgs?: string[];
    buildEnv?: NodeJS.ProcessEnv;
  } = {}
): void {
  const selectedEngine = engine ?? detectEngine({ engine: config.engine });
  runVerboseFn(
    selectedEngine,
    'docker',
    buildSandboxImageArgs(config, tools, dockerfilePath, imageSignature, {
      engine: selectedEngine,
      runFn,
      runSafeFn,
      env,
      refresh,
      lastRefresh,
      buildProxyArgs
    }),
    { cwd: config.repoRoot, env: buildEnv }
  );
}

function readImageLabels(config: Pick<SandboxCreateConfig, 'imageName'> & Pick<SandboxCreateConfig, 'project'>, engine: string): Record<string, string> {
  return parseImageLabels(runSafeEngine(engine, 'docker', [
    'image',
    'inspect',
    '--format',
    '{{ json .Config.Labels }}',
    config.imageName
  ], { stdio: ['ignore', 'pipe', 'pipe'] }));
}

function readProjectInitCommandDigest(controlRoot: string): string | null {
  const markerPath = path.join(controlRoot, 'project-init.json');
  if (!fs.existsSync(markerPath)) return null;
  try {
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { version?: unknown; commandSha256?: unknown };
    return marker.version === 1 && typeof marker.commandSha256 === 'string' && /^[a-f0-9]{64}$/.test(marker.commandSha256)
      ? marker.commandSha256
      : null;
  } catch {
    return null;
  }
}

function writeProjectInitCommandDigest(controlRoot: string, commandSha256: string): void {
  atomicWriteJson(path.join(controlRoot, 'project-init.json'), { version: 1, commandSha256 });
}

export async function create(
  args: string[],
  {
    runProjectInitCommand = true,
    workspace: workspaceOverride
  }: { runProjectInitCommand?: boolean; workspace?: SandboxWorkspaceKey } = {}
): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      cpu: { type: 'string' },
      memory: { type: 'string' },
      'no-refresh': { type: 'boolean' },
      'inherit-proxy': { type: 'boolean', short: 'P' },
      'inherit-build-proxy': { type: 'boolean', short: 'B' },
      help: { type: 'boolean', short: 'h' }
    }
  });

  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  if (positionals.length < 1 || positionals.length > 2) {
    throw new Error(USAGE);
  }

  validateSelinuxDisableEnv();
  const config = loadConfig();
  const [branchOrTaskId = '', base] = positionals;
  const resolvedTarget = resolveSandboxTarget(branchOrTaskId, config.repoRoot);
  const selectWorkspace = (): SandboxWorkspaceKey => {
    return workspaceOverride?.mode === 'task-bound'
      && resolvedTarget.workspace.mode === 'task-bound'
      && workspaceOverride.taskId === resolvedTarget.workspace.taskId
      ? resolvedTarget.workspace
      : workspaceOverride ?? resolvedTarget.workspace;
  };
  const workspace = selectWorkspace();
  const target = { ...resolvedTarget, workspace };
  const branch = target.branch;
  assertValidBranchName(branch);
  const createEffectiveConfig = () => {
    return {
      ...config,
      vm: {
        ...config.vm,
        cpu: parsePositiveIntegerOption(values.cpu, '--cpu') ?? config.vm.cpu,
        memory: parsePositiveIntegerOption(values.memory, '--memory') ?? config.vm.memory
      }
    };
  };
  const effectiveConfig = createEffectiveConfig();
  const worktreeCandidates = worktreeDirCandidates(effectiveConfig, branch);
  assertBranchAvailable(config.repoRoot, branch, { allowedWorktrees: worktreeCandidates });
  const capabilityPlan = createSandboxCapabilityPlan(effectiveConfig);
  const tools = [...capabilityPlan.tools];
  const resolvedTools = resolveToolDirs(effectiveConfig, tools, branch);
  const prepareHookResults = await runSandboxHooks({
    hooks: capabilityPlan.hooksByPhase.prepare,
    phase: 'prepare',
    context: {
      config: effectiveConfig,
      plan: capabilityPlan,
      create: {
        hostHome: effectiveConfig.home,
        hostEnv: { ...process.env },
        project: effectiveConfig.project,
        resolvedTools
      }
    },
    runCommand: runBoundedSandboxHookCommand
  });
  const prepareFailure = prepareHookResults.find((result) => result.status === 'fatal');
  if (prepareFailure) {
    throw new Error(prepareFailure.message ?? `Sandbox hook '${prepareFailure.hookId}' failed.`);
  }
  const effectiveResolvedTools = resolvedTools;
  const container = containerName(effectiveConfig, branch);
  const controlPaths = sandboxControlPaths({
    base: effectiveConfig.controlBase,
    project: effectiveConfig.project,
    container,
    identity: target.workspace
  });
  const selectWorktree = (): string => {
    return worktreeCandidates.find((candidate) => fs.existsSync(candidate)) ?? worktreeCandidates[0] ?? '';
  };
  const worktree = selectWorktree();
  let ownedWorktreeDir = false;
  let worktreeCreated = false;
  let worktreeAddAttempted = false;
  let createdBranch = false;
  let containerPublished = false;
  let failedContainerId: string | null = null;
  const failedLease: { current: ReturnType<typeof acquireSandboxControlReplacement> | null } = { current: null };
  let failureControlRootOwned = false;
  let failureWorkspaceViewRoot: string | null = null;
  let createdHead: string | null = null;
  const shareCommon = shareCommonDir(effectiveConfig);
  const shareBranch = shareBranchDir(effectiveConfig, branch);
  const preparedDockerfile = prepareDockerfile(effectiveConfig, capabilityPlan.image);
  const baseBranch = base ?? runSafe('git', ['-C', effectiveConfig.repoRoot, 'branch', '--show-current'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const expectedImageSignature = buildImageSignature(preparedDockerfile, tools);
  const engine = detectEngine(effectiveConfig);
  let createdTmpfsSeedPlan: TmpfsSeedPlanEntry[] = [];

  p.intro(pc.cyan('AI Sandbox'));
  p.log.info(
    `Project: ${pc.bold(effectiveConfig.project)} | Branch: ${pc.bold(branch)} | Base: ${pc.bold(baseBranch || 'HEAD')}`
  );
  for (const result of prepareHookResults) {
    if (result.status === 'warning' && result.message) p.log.warn(result.message);
  }

  const removeFailedContainer = (ref: string | null): void => {
    if (!ref) return;
    const observed = discoverExactContainer(engine, ref);
    if (observed.state !== 'found'
      || observed.labels[sandboxLabel(effectiveConfig)] !== ''
      || observed.labels[sandboxBranchLabel(effectiveConfig)] !== branch
      || observed.labels[sandboxWorkspaceModeLabel(effectiveConfig)] !== target.workspace.mode
      || observed.labels[sandboxRuntimeCapabilityLabel(effectiveConfig)] !== capabilityPlan.runtimeSignature
      || (target.workspace.mode === 'task-bound'
        && observed.labels[sandboxTaskIdLabel(effectiveConfig)] !== target.workspace.taskId)) return;
    runSafeEngine(engine, 'docker', ['stop', ref], { stdio: ['ignore', 'pipe', 'pipe'] });
    runSafeEngine(engine, 'docker', ['rm', ref], { stdio: ['ignore', 'pipe', 'pipe'] });
  };

  const retainOrReleaseFailedLease = (lease: ReturnType<typeof acquireSandboxControlReplacement>): void => {
    if (!containerPublished) {
      failedLease.current = lease;
      return;
    }
    try {
      lease.release();
    } catch {
      // Preserve the original cutover failure and its evidence.
    }
  };

  const inspectRollbackWorktree = () => {
    if (fs.existsSync(controlPaths.manifestPath)) {
      throw new Error('control identity exists; ownership cannot be confirmed');
    }
    let remaining: string[];
    try {
      remaining = runEngine(engine, 'docker', ['ps', '-a', '--format', '{{.Names}}'])
        .split('\n').map((name) => name.trim()).filter(Boolean);
    } catch (cause) {
      throw new Error('container absence could not be confirmed', { cause });
    }
    if (containerNameCandidates(effectiveConfig, branch).some((name) => remaining.includes(name))) {
      throw new Error('container absence could not be confirmed');
    }
    if (failedContainerId !== null && discoverExactContainer(engine, failedContainerId).state !== 'absent') {
      throw new Error('container identity absence could not be confirmed');
    }
    const inspection = inspectWorktree(worktree);
    if (inspection.status !== 'clean' || inspection.snapshot.branch !== branch
      || !createdHead || inspection.snapshot.head !== createdHead) {
      throw new Error('worktree identity or clean state could not be confirmed');
    }
    const ignored = run('git', ['-C', worktree, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { noInput: true });
    if (ignored) throw new Error(`ignored files retained: ${ignored.split('\0').map((name) => JSON.stringify(name)).join(', ')}`);

    return inspection.snapshot;
  };

  const rollbackCreatedWorktree = (residuals: string[]): void => {
    let rollbackLease: ReturnType<typeof acquireSandboxControlReplacement> | null = null;
    let worktreeRemoved = false;
    const controlRootExisted = fs.existsSync(controlPaths.root);
    try {
      rollbackLease = failedLease.current ?? acquireSandboxControlReplacement(controlPaths.root);
      rollbackLease.assertOwned();
      const snapshot = inspectRollbackWorktree();
      rollbackLease.assertOwned();
      removeWorktreeDir(effectiveConfig.repoRoot, effectiveConfig.worktreeBase, worktree,
        createCleanPermit(snapshot));
      worktreeRemoved = true;
      if (failedLease.current && failureControlRootOwned) {
        rollbackLease.assertOwned();
        if (failureWorkspaceViewRoot) removeDirRecursive(failureWorkspaceViewRoot);
        for (const name of fs.readdirSync(controlPaths.root)) {
          if (name !== 'replacement.json') removeDirRecursive(path.join(controlPaths.root, name));
        }
      }
    } catch (cleanupError) {
      const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
      residuals.push(worktreeRemoved
        ? `worktree removed; control cleanup failed at ${controlPaths.root}: ${detail}`
        : `worktree retained at ${worktree}: ${detail}`);
    } finally {
      if (rollbackLease) {
        try {
          rollbackLease.release();
          if (!controlRootExisted || (failedLease.current && failureControlRootOwned)) fs.rmdirSync(controlPaths.root);
        } catch {
          // Preserve non-empty or concurrently acquired control roots.
        }
      }
    }
    failedLease.current = null;
  };

  const rollbackUnpublishedWorktree = (residuals: string[]): void => {
    if (containerPublished) return;
    if (worktreeCreated && ownedWorktreeDir) {
      rollbackCreatedWorktree(residuals);
    } else if (worktreeAddAttempted && fs.existsSync(worktree)) {
      residuals.push(`worktree ownership is unconfirmed; retained at ${worktree}`);
    } else if (ownedWorktreeDir && fs.existsSync(worktree)) {
      try {
        fs.rmdirSync(worktree);
      } catch (cleanupError) {
        residuals.push(`worktree directory retained at ${worktree}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
      }
    }
  };

  const reportCreateFailure = (error: unknown): never => {
    const residuals: string[] = [];
    rollbackUnpublishedWorktree(residuals);
    if (failedLease.current) {
      try { failedLease.current.release(); } catch { /* Preserve the original failure. */ }
    }
    if (failureControlRootOwned && fs.existsSync(controlPaths.root)) {
      residuals.push(`control directory retained at ${controlPaths.root}: safe cleanup was not completed`);
    }
    if (!containerPublished && createdBranch) {
      residuals.push(`new branch '${branch}' retained: safe concurrent deletion could not be guaranteed`);
    }
    if (residuals.length > 0) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message}\n${residuals.join('\n')}`, { cause: error });
    }
    throw error;
  };

  try {
    p.log.step('Checking container engine...');
    await ensureDocker(effectiveConfig, (detail: string) => {
      p.log.info(`  ${detail}`);
    });
    p.log.success('Docker is ready');

    const ensureImage = (): void => {
      const imageExists = runOkEngine(engine, 'docker', ['image', 'inspect', effectiveConfig.imageName], { stdio: ['ignore', 'pipe', 'pipe'] });
      const imageLabels = imageExists ? readImageLabels(effectiveConfig, engine) : {};
      const currentImageSignature = imageLabels[sandboxImageConfigLabel(effectiveConfig)] ?? '';
      const currentLastRefresh = parseRefreshTimestamp(imageLabels[sandboxImageRefreshLabel(effectiveConfig)] ?? '');
      const signatureStale = !imageExists || currentImageSignature !== expectedImageSignature;
      const now = Date.now();
      const refreshDue = imageExists
        && !signatureStale
        && !isRefreshDisabled(process.env, values['no-refresh'] ?? false)
        && isRefreshDue(currentLastRefresh, now, effectiveConfig.refreshIntervalDays);
      const needsImageBuild = signatureStale || refreshDue;

      const buildOrReuseImage = (): void => {
        if (needsImageBuild) {
          if (values['inherit-build-proxy'] && effectiveConfig.dockerfile) {
            throw new Error('Build proxy inheritance is unavailable with a custom sandbox Dockerfile.');
          }
          const buildProxy = prepareBuildProxy(
            values['inherit-build-proxy'] ?? false,
            process.env,
            engine
          );
          if (values['inherit-build-proxy']) assertBuildProxyCompatibility(engine);
          const buildRefresh = !imageExists || refreshDue;
          const buildLastRefresh = buildRefresh ? now : currentLastRefresh || 0;

          p.log.step(
            refreshDue
              ? 'Refreshing stale image...'
              : imageExists
                ? 'Rebuilding stale image...'
                : 'Building image for first use...'
          );
          try {
            buildImage(
              effectiveConfig,
              tools,
              preparedDockerfile.path,
              expectedImageSignature,
              {
                engine,
                refresh: buildRefresh,
                lastRefresh: buildLastRefresh,
                buildProxyArgs: buildProxy.args,
                buildEnv: buildProxy.env
              }
            );
            p.log.success(
              refreshDue
                ? 'Image refreshed'
                : imageExists
                  ? 'Image rebuilt'
                  : 'Image built'
            );
          } catch (error) {
            const reportBuildFailure = (): void => {
              if (refreshDue && !signatureStale && imageExists) {
                p.log.warn(
                  'Scheduled sandbox image refresh failed; continuing with the existing image. ' +
                  redactBuildProxyValues(commandErrorMessage(error), buildProxy.redactionValues)
                  + (values['inherit-build-proxy'] ? ` ${buildProxyFailureHint(engine)}` : '')
                );
              } else {
                const hint = values['inherit-build-proxy'] ? `\n${buildProxyFailureHint(engine)}` : '';
                throw new Error(
                  `${redactBuildProxyValues(commandErrorMessage(error), buildProxy.redactionValues)}${hint}`
                );
              }
            };
            reportBuildFailure();

          }
        } else {
          p.log.step(`Using existing image ${effectiveConfig.imageName}`);
        }
      };
      buildOrReuseImage();
    };
    ensureImage();

    await p.tasks([
      {
        title: 'Setting up git worktree',
        task: (message: (text: string) => void) => {
          if (fs.existsSync(worktree) && fs.readdirSync(worktree).length > 0) {
            return `Worktree exists at ${worktree}`;
          }

          const branchExists = runOk('git', [
            '-C',
            effectiveConfig.repoRoot,
            'show-ref',
            '--verify',
            '--quiet',
            `refs/heads/${branch}`
          ], { stdio: ['ignore', 'pipe', 'pipe'] });

          fs.mkdirSync(path.dirname(worktree), { recursive: true });
          if (!fs.existsSync(worktree)) {
            fs.mkdirSync(worktree);
            ownedWorktreeDir = true;
          }
          if (branchExists) {
            message(`Using existing branch '${branch}'...`);
          } else {
            message(`Creating branch '${branch}' from '${baseBranch}'...`);
            run('git', ['-C', effectiveConfig.repoRoot, 'branch', branch, baseBranch], { noInput: true });
            createdBranch = true;
          }
          worktreeAddAttempted = true;
          run('git', [
            '-C', effectiveConfig.repoRoot, 'worktree', 'add', worktree, branch
          ], { noInput: true });
          worktreeCreated = true;
          createdHead = run('git', ['-C', worktree, 'rev-parse', '--verify', 'HEAD'], { noInput: true });

          return `Worktree ready at ${worktree}`;
        }
      },
      {
        title: 'Preparing tool state',
        task: () => {
          for (const { tool, dir } of effectiveResolvedTools) {
            fs.mkdirSync(dir, { recursive: true });
            for (const { hostSubdir } of tool.hostStateMounts ?? []) {
              fs.mkdirSync(path.join(dir, hostSubdir), { recursive: true });
            }

            for (const { hostPath, sandboxName } of tool.hostPreSeedFiles ?? []) {
              const destination = path.join(dir, sandboxName);
              if (fs.existsSync(hostPath) && !fs.existsSync(destination)) {
                fs.mkdirSync(path.dirname(destination), { recursive: true });
                fs.copyFileSync(hostPath, destination);
              }
            }

            for (const { hostDir, sandboxSubdir } of tool.hostPreSeedDirs ?? []) {
              const destination = path.join(dir, sandboxSubdir);
              if (fs.existsSync(hostDir) && !fs.existsSync(destination)) {
                fs.cpSync(hostDir, destination, { recursive: true });
              }
            }

            const rewriteToolPaths = (): void => {
              for (const relativePath of tool.pathRewriteFiles ?? []) {
                const filePath = path.join(dir, relativePath);
                if (!fs.existsSync(filePath)) {
                  continue;
                }
                let content = fs.readFileSync(filePath, 'utf8');
                const containerHome = path.posix.dirname(tool.containerMount);
                for (const hostPath of [effectiveConfig.repoRoot, effectiveConfig.home]) {
                  const replacement = hostPath === effectiveConfig.repoRoot ? '/workspace' : containerHome;
                  content = content.replaceAll(hostPath, replacement);
                  const posixHostPath = hostPath.replaceAll('\\', '/');
                  if (posixHostPath !== hostPath) {
                    content = content.replaceAll(posixHostPath, replacement);
                  }
                }
                fs.writeFileSync(filePath, content, 'utf8');
              }
            };
            rewriteToolPaths();
          }

          return `${effectiveResolvedTools.length} tool config directories ready`;
        }
      },
      {
        title: `Starting container '${container}'`,
        task: async (message: (text: string) => void) => {
          const hadControlRootBeforeAcquire = fs.existsSync(controlPaths.root);
          const replacementLease = acquireSandboxControlReplacement(controlPaths.root);
          let replacementLeaseHeld = true;
          let replacementCutover: ReturnType<typeof beginSandboxControlReplacement> | null = null;
          try {
            assertGitWorktreeBinding(effectiveConfig.repoRoot, worktree, branch);
            const recoveryResult = await recoverSandboxControlReplacement(controlPaths.root, replacementLease);
            const previousProjectInitCommandDigest = readProjectInitCommandDigest(controlPaths.root);
            const hadExistingControlRoot = hadControlRootBeforeAcquire || recoveryResult === 'restored';
            const previousManifest = fs.existsSync(controlPaths.manifestPath)
              ? readSandboxControlManifest(controlPaths.manifestPath)
              : null;
          const existing = runSafeEngine(engine, 'docker', ['ps', '-a', '--format', '{{.Names}}'], { stdio: ['ignore', 'pipe', 'pipe'] }).split('\n').filter(Boolean);
          const matchedContainers = containerNameCandidates(effectiveConfig, branch)
            .filter((name) => existing.includes(name));

          const oldContainer = previousManifest ? await inspectSandboxControlContainer(previousManifest) : null;
          const validatePreviousBinding = (): void => {
            if (oldContainer?.state === 'unknown') {
              throw new Error(`SANDBOX_CONTROL_CONTAINER_UNKNOWN: ${oldContainer.reason}`);
            }
            if (previousManifest && (previousManifest.branch !== branch
              || previousManifest.mode !== target.workspace.mode
              || previousManifest.taskId !== (target.workspace.mode === 'task-bound' ? target.workspace.taskId : null)
              || fs.realpathSync.native(previousManifest.worktreeRoot) !== fs.realpathSync.native(worktree))) {
              throw new Error('SANDBOX_WORKSPACE_IDENTITY_CONFLICT: recorded sandbox binding does not match the requested worktree');
            }
          };
          validatePreviousBinding();

          const removalIds: string[] = [];
          const validateMatchedContainers = (): void => {
            if (matchedContainers.length > 0) {
              for (const name of matchedContainers) {
                const id = runSafeEngine(engine, 'docker', ['inspect', '--format', '{{.Id}}', name], { stdio: ['ignore', 'pipe', 'pipe'] }).trim();
                if (!/^[a-f0-9]{64}$/u.test(id)
                  || (previousManifest && id !== previousManifest.containerIdentity.id)) {
                  throw new Error('SANDBOX_CONTROL_CONTAINER_IDENTITY_MISMATCH');
                }
                removalIds.push(id);
                const rawLabels = runSafeEngine(engine, 'docker', [
                  'inspect', '--format', '{{json .Config.Labels}}', name
                ], { stdio: ['ignore', 'pipe', 'pipe'] }).trim();
                let labels: Record<string, string>;
                try {
                  labels = JSON.parse(rawLabels) as Record<string, string>;
                } catch {
                  labels = {};
                }
                const existingIdentity = parseSandboxWorkspaceIdentity(labels, {
                  mode: sandboxWorkspaceModeLabel(effectiveConfig),
                  taskId: sandboxTaskIdLabel(effectiveConfig)
                });
                if (!sameSandboxWorkspaceIdentity(existingIdentity, target.workspace)) {
                  const existingDescription = existingIdentity.mode === 'task-bound'
                    ? `task-bound:${existingIdentity.taskId}`
                    : existingIdentity.mode;
                  const requestedDescription = target.workspace.mode === 'task-bound'
                    ? `task-bound:${target.workspace.taskId}`
                    : target.workspace.mode;
                  const recoveryTarget = target.workspace.mode === 'task-bound'
                    ? target.workspace.taskId
                    : branch;
                  throw new Error(
                    `SANDBOX_WORKSPACE_IDENTITY_CONFLICT: container '${name}' is ${existingDescription}, `
                    + `but this request is ${requestedDescription}. `
                    + `Run 'ai sandbox start --recreate ${recoveryTarget}' on the host, then retry.`
                  );
                }
              }
            }
          };
          validateMatchedContainers();

          const validateRemovalSet = (): void => {
            if (oldContainer?.state === 'found' && !removalIds.includes(oldContainer.id)) {
              throw new Error('SANDBOX_CONTROL_CONTAINER_IDENTITY_MISMATCH');
            }
          };
          validateRemovalSet();

          const prepareDiscovery = (): void => {
            const aliasesFile = ensureSandboxAliasesFile(
              effectiveConfig.home,
              capabilityPlan.aliases
            );
            if (aliasesFile.created) {
              message(`Created default sandbox aliases at ${aliasesFile.path}`);
            }

            const readmeResults = ensureSandboxDiscoveryReadmes(effectiveConfig, branch);
            for (const { created, path: readmePath } of readmeResults) {
              if (created) {
                message(`Created discovery README at ${readmePath}`);
              }
            }
          };
          prepareDiscovery();

          const { signing, needsGpg, gpgProgram, cachedGpg, signingEntries } = prepareHostSigning(
            effectiveConfig, worktree, effectiveResolvedTools, message
          );
          const signingKey = signing.signingKey;
          const proxyEntries = values['inherit-proxy'] ? collectHostProxyEntries(process.env) : [];
          const envFile = buildContainerEnvFile(effectiveResolvedTools, engine, undefined, {
            additionalEntries: [...proxyEntries, ...signingEntries]
          });
          let hostShellConfig: HostShellConfig;
          let tmpfsSeedPlan: TmpfsSeedPlanEntry[] = [];
          try {
            const beforeCreateResults = await runSandboxHooks({
              hooks: capabilityPlan.hooksByPhase['before-container-create'],
              phase: 'before-container-create',
              context: {
                config: effectiveConfig,
                plan: capabilityPlan,
                create: {
                  hostHome: effectiveConfig.home,
                  hostEnv: { ...process.env },
                  project: effectiveConfig.project,
                  resolvedTools: effectiveResolvedTools
                }
              },
              runCommand: runBoundedSandboxHookCommand
            });
            const assertBeforeCreateHook = (results = beforeCreateResults): void => {
              const beforeCreateFailure = results.find(
                (result) => result.status === 'fatal'
              );
              if (beforeCreateFailure) {
                throw new Error(
                  beforeCreateFailure.message
                  ?? `Sandbox hook '${beforeCreateFailure.hookId}' failed.`
                );
              }
            };
            assertBeforeCreateHook();

            const toolVolumes = effectiveResolvedTools.flatMap(({ tool, dir }) =>
              tool.tmpfs ? [] : ['-v', volumeArg(engine, dir, tool.containerMount)]
            );
            const tmpfsArgs = effectiveResolvedTools.flatMap(({ tool }) =>
              tool.tmpfs ? buildTmpfsRunArgs(tool.containerMount, tool.tmpfs) : []
            );
            const workspaceView = materializeSandboxWorkspaceView({
              base: effectiveConfig.workspaceViewBase,
              project: effectiveConfig.project,
              container,
              identity: target.workspace
            });
            const prepareTaskSources = () => {
              const taskSource = target.workspace.mode === 'task-bound'
                ? assertSandboxTaskSource(effectiveConfig.repoRoot, target.workspace.taskId)
                : null;
              const completedTaskSource = target.workspace.mode === 'task-bound'
                ? prepareSandboxCompletedTaskMountSource(effectiveConfig.repoRoot, target.workspace.taskId)
                : null;
              return { taskSource, completedTaskSource };
            };
            const { taskSource, completedTaskSource } = prepareTaskSources();
            prepareSandboxWorkspaceMountTargets(effectiveConfig.repoRoot);
            if (hadExistingControlRoot) await quiesceSandboxControlRoot(controlPaths.root);
            const snapshotCutover = () => {
              const previousCutoverSnapshot = hadExistingControlRoot
                ? captureSandboxControlCutoverSnapshot(controlPaths.root)
                : null;
              if (previousCutoverSnapshot) assertSandboxControlCutoverSnapshot(previousCutoverSnapshot);
              return previousCutoverSnapshot;
            };
            const previousCutoverSnapshot = snapshotCutover();
            const removePreviousContainers = (): void => {
              if (removalIds.length > 0) message('Removing old container instance...');
              for (const id of removalIds) {
                runEngineTaskCommand(engine, 'docker', ['stop', id], { noInput: true });
                runEngineTaskCommand(engine, 'docker', ['rm', id], { noInput: true });
              }
            };
            removePreviousContainers();

            if (previousCutoverSnapshot) {
              if (previousManifest) {
                const finalOldContainer = await inspectSandboxControlContainer(previousManifest);
                const validateOldContainerAbsent = (): void => {
                  if (finalOldContainer.state !== 'absent') {
                    throw new Error(finalOldContainer.state === 'unknown'
                      ? `SANDBOX_CONTROL_CONTAINER_UNKNOWN: ${finalOldContainer.reason}`
                      : 'SANDBOX_CONTROL_CONTAINER_REAPPEARED');
                  }
                };
                validateOldContainerAbsent();
              }
              replacementCutover = beginSandboxControlReplacement(controlPaths.root, replacementLease);
            }

            const seedHooks = await runSandboxHooks({
              hooks: capabilityPlan.hooksByPhase['before-seed-staging'],
              phase: 'before-seed-staging',
              context: {
                config: effectiveConfig,
                plan: capabilityPlan,
                create: { hostHome: effectiveConfig.home, project: effectiveConfig.project,
                  workspace: target.workspace, resolvedTools: effectiveResolvedTools }
              },
              runCommand: runBoundedSandboxHookCommand
            });
            assertBeforeCreateHook(seedHooks);

            const control = materializeSandboxControl({
              base: effectiveConfig.controlBase,
              repoRoot: effectiveConfig.repoRoot,
              worktreeRoot: worktree,
              project: effectiveConfig.project,
              container,
              branch,
              identity: target.workspace,
              engine,
              replacementLease,
            });
            const gitMetadata = materializeSandboxGitMetadata(worktree, control.channelDir);
            hostShellConfig = prepareHostShellConfig({
              home: effectiveConfig.home,
              project: effectiveConfig.project,
              branch,
              repoRoot: effectiveConfig.repoRoot,
              stripIncludes: signingEntries.length > 0
            });
            const buildCoreVolumes = (): string[] => {
              return sandboxCoreBindMounts(effectiveConfig, branch, {
                gitCommonDir: gitMetadata.commonDir,
                worktreeGitFile: gitMetadata.worktreeGitFile,
                worktree,
                shellConfigHostDir: hostShellConfig.hostDir,
                workspaceViewRoot: workspaceView.root,
                controlDir: control.channelDir,
                ...(target.workspace.mode === 'task-bound' ? { controlRootDir: control.root } : {}),
                controlStatusDir: control.statusDir,
                ...(target.workspace.mode === 'task-bound' ? { runtimeDir: control.runtimeDir } : {}),
                ...(target.workspace.mode === 'task-bound'
                  ? {
                    taskSources: [taskSource!],
                    completedTaskSource: completedTaskSource!,
                    taskId: target.workspace.taskId
                  }
                  : {})
              }).flatMap(({ hostPaths, containerPath, readOnly }) => [
                '-v',
                volumeArg(engine, hostPaths[0]!, containerPath, readOnly ? ':ro' : '')
              ]);
            };
            const coreVolumes = buildCoreVolumes();
            // Mount each declared seed read-only at an isolated staging path.
            // After docker run mounts the empty tmpfs, the container's default
            // user copies these entries into it so the runtime targets are normal,
            // writable files rather than nested mount points. The allowlist keeps
            // stale runtime files (logs_2.sqlite, sessions, etc.) on the host from
            // being exposed or written through.
            tmpfsSeedPlan = effectiveResolvedTools.flatMap(({ tool, dir }) =>
              (tool.tmpfs?.seed ?? []).flatMap((entry, index) => {
                const targetPath = tmpfsSeedTargetPath(tool.containerMount, entry);
                const hostPath = path.join(dir, entry);
                if (!fs.existsSync(hostPath)) {
                  return [];
                }
                const stagingPath = tmpfsSeedStagingPath(tool.id, index);
                return [{
                  toolId: tool.id,
                  containerMount: tool.containerMount,
                  stagingPath,
                  targetPath,
                  volumeArgs: ['-v', volumeArg(engine, hostPath, stagingPath, ':ro')]
                }];
              })
            );
            const liveMountVolumes = effectiveResolvedTools.flatMap(({ tool }) =>
              (tool.hostLiveMounts ?? [])
                .filter(({ hostPath }) => fs.existsSync(hostPath))
                .flatMap(({ hostPath, containerSubpath }) => [
                  '-v',
                  volumeArg(engine, hostPath, path.posix.join(tool.containerMount, containerSubpath))
                ])
            );
            const hostStateMountVolumes = effectiveResolvedTools.flatMap(({ tool, dir }) =>
              (tool.hostStateMounts ?? []).flatMap(({ hostSubdir, containerSubpath }) => [
                '-v',
                volumeArg(engine, path.join(dir, hostSubdir), path.posix.join(tool.containerMount, containerSubpath))
              ])
            );

            fs.mkdirSync(shareCommon, { recursive: true });
            fs.mkdirSync(shareBranch, { recursive: true });
            fs.mkdirSync(clipboardHostDir(effectiveConfig.home), { recursive: true, mode: 0o700 });

            const prepareOptionalMounts = () => {
              const dotfilesSnapshot = materializeDotfiles(
                effectiveConfig.dotfilesDir,
                dotfilesCacheDir(effectiveConfig.home, effectiveConfig.project)
              );
              const dotfilesMount = dotfilesSnapshot
                ? buildDotfilesVolumeArgs(engine, dotfilesSnapshot.cacheDir)
                : [];
              const hostTz = detectHostTimezone();
              const tzFlags = hostTz ? ['-e', `TZ=${hostTz}`] : [];

              return { dotfilesMount, tzFlags };
            };
            const { dotfilesMount, tzFlags } = prepareOptionalMounts();
            let createdContainerRef: string | null = null;
            try {
              const runContainer = (): string => {
                return runEngineTaskCommand(engine, 'docker', [
                  'run',
                  '-d',
                  '--init',
                  '--name',
                  container,
                  '--hostname',
                  `${effectiveConfig.project}-sandbox`,
                  '--label',
                  sandboxLabel(effectiveConfig),
                  '--label',
                  `${sandboxBranchLabel(effectiveConfig)}=${branch}`,
                  '--label',
                  `${sandboxWorkspaceModeLabel(effectiveConfig)}=${target.workspace.mode}`,
                  '-e',
                  'AGENT_INFRA_SANDBOX=1',
                  ...(target.workspace.mode === 'task-bound'
                    ? [
                      '--label',
                      `${sandboxTaskIdLabel(effectiveConfig)}=${target.workspace.taskId}`,
                      '-e',
                      `AGENT_INFRA_TASK_ID=${target.workspace.taskId}`
                    ]
                    : []),
                  '-e',
                  `AGENT_INFRA_CONTROL_GENERATION=${control.generation}`,
                  '-e',
                  'AGENT_INFRA_CONTROL_DIR=/run/agent-infra/control',
                  '-e',
                  'AGENT_INFRA_CONTROL_STATUS_DIR=/run/agent-infra/control-status',
                  '-e',
                  `AGENT_INFRA_CONTROL_ROOT_ID=${control.controlRootId}`,
                  ...(target.workspace.mode === 'task-bound'
                    ? [
                      '-e', 'AGENT_INFRA_CONTROL_ROOT_DIR=/run/agent-infra/control-root',
                      '-e', 'AGENT_INFRA_RUNTIME_DIR=/run/agent-infra/runtime'
                    ]
                    : []),
                  '--label',
                  `${sandboxRuntimeCapabilityLabel(effectiveConfig)}=${capabilityPlan.runtimeSignature}`,
                  // Every task sandbox runs without seccomp and AppArmor filtering;
                  // capabilities and namespace isolation remain unchanged.
                  '--security-opt', 'seccomp=unconfined',
                  '--security-opt', 'apparmor=unconfined',
                  ...coreVolumes,
                  ...buildClipboardVolumeArgs(engine, effectiveConfig.home),
                  ...dotfilesMount,
                  ...toolVolumes,
                  ...tmpfsArgs,
                  ...tmpfsSeedPlan.flatMap(({ volumeArgs }) => volumeArgs),
                  ...liveMountVolumes,
                  ...hostStateMountVolumes,
                  ...envFile.dockerArgs,
                  ...tzFlags,
                  '-w',
                  '/workspace',
                  effectiveConfig.imageName
                  ], { noInput: true });
              };
              const dockerRunId = runContainer();
              createdContainerRef = dockerRunId.trim();
              failedContainerId = createdContainerRef;
              const validateContainer = (): { engine: string; id: string; labels: Record<string, string> } => {
                const containerId = runEngineTaskCommand(engine, 'docker', [
                  'inspect', '--format', '{{.Id}}', dockerRunId.trim()
                ], { noInput: true }).trim();
                if (!/^[a-f0-9]{64}$/u.test(containerId)) throw new Error('SANDBOX_CONTROL_CONTAINER_ID_INVALID');
                const rawContainerLabels = runEngineTaskCommand(engine, 'docker', [
                  'inspect', '--format', '{{json .Config.Labels}}', containerId
                ], { noInput: true }).trim();
                let inspectedLabels: unknown;
                try {
                  inspectedLabels = JSON.parse(rawContainerLabels);
                } catch {
                  throw new Error('SANDBOX_CONTROL_CONTAINER_LABELS_INVALID');
                }
                if (!inspectedLabels || typeof inspectedLabels !== 'object' || Array.isArray(inspectedLabels)) {
                  throw new Error('SANDBOX_CONTROL_CONTAINER_LABELS_INVALID');
                }
                const expectedLabels: Record<string, string> = {
                  [sandboxLabel(effectiveConfig)]: '',
                  [sandboxBranchLabel(effectiveConfig)]: branch,
                  [sandboxWorkspaceModeLabel(effectiveConfig)]: target.workspace.mode,
                  [sandboxRuntimeCapabilityLabel(effectiveConfig)]: capabilityPlan.runtimeSignature,
                  ...(target.workspace.mode === 'task-bound'
                    ? { [sandboxTaskIdLabel(effectiveConfig)]: target.workspace.taskId }
                    : {})
                };
                const labels = inspectedLabels as Record<string, unknown>;
                for (const [key, expected] of Object.entries(expectedLabels)) {
                  if (labels[key] !== expected) throw new Error('SANDBOX_CONTROL_CONTAINER_IDENTITY_MISMATCH');
                }
                return {
                  engine,
                  id: containerId,
                  labels: expectedLabels
                };
              };
              const containerIdentity = validateContainer();
              prepareTmpfsMounts({
                engine,
                container,
                mountPaths: effectiveResolvedTools
                  .filter(({ tool }) => tool.tmpfs)
                  .map(({ tool }) => tool.containerMount)
              });
              hydrateTmpfsSeedEntries({
                engine,
                container,
                entries: tmpfsSeedPlan,
                replace: true
              });

              // Belt-and-suspenders: re-create the four shell-config symlinks at
              // runtime so users with a custom `sandbox.dockerfile` (which won't
              // include the ai-tools.dockerfile symlink fragment) still get
              // ~/.gitconfig and friends pointing into the host bind-mount.
              // `ln -sf` is idempotent for the default image.
              ensureShellConfigSymlinks(engine, container);

              const prepareSigning = (): void => {
                if (needsGpg) {
                  message(
                    cachedGpg
                      ? 'Syncing GPG keys from cache...'
                      : 'Syncing GPG keys (you may be prompted for your passphrase)...'
                  );
                  try {
                    if (syncGpgKeys(
                      container,
                      effectiveConfig.home,
                      effectiveConfig.project,
                      undefined,
                      undefined,
                      {
                        cachedOverride: cachedGpg,
                        repoPath: worktree,
                        signingKey,
                        gpgProgram,
                        dockerExecFn: (cmd: string, args: string[], opts?: ExecSyncOptions) => execEngine(engine, cmd, args, opts),
                        dockerRunSafeFn: (cmd: string, args: string[], opts?: { cwd?: string }) => runSafeEngine(engine, cmd, args, opts)
                      }
                    )) {
                      writeSanitizedGitconfig({
                        home: effectiveConfig.home,
                        hostConfigDir: hostShellConfig.hostDir,
                        stripGpg: false,
                        stripIncludes: true,
                        repoRoot: effectiveConfig.repoRoot
                      });
                    } else {
                      throw new Error('GPG key sync failed');
                    }
                  } catch (error) {
                    throw new Error('Unable to synchronize the selected signing key', { cause: error });
                  }
                }
              };
              prepareSigning();

              verifyContainerSigning(engine, container, signing, needsGpg, signingEntries);

              finalizeSandboxControlManifest(control, containerIdentity);
              replacementLease.clearQuiescing();
              await startSandboxControlBroker(effectiveConfig.repoRoot, control.manifestPath);
              containerPublished = true;
              if (replacementCutover) {
                commitSandboxControlReplacement(control.root, replacementLease);
                replacementCutover = null;
              }

              createdTmpfsSeedPlan = tmpfsSeedPlan;
            } catch (error) {
              removeFailedContainer(createdContainerRef);
              failureControlRootOwned = !hadExistingControlRoot;
              failureWorkspaceViewRoot = workspaceView.root;

              try {
                void (replacementCutover && await recoverSandboxControlReplacement(control.root, replacementLease));
                replacementCutover = null;
              } catch {
                // Preserve the cutover state for the next explicit recreate to recover.
              }
              throw error;
            }
          } finally {
            envFile.cleanup();
          }

          const runPostSetupCommands = (): void => {
            for (const { tool } of effectiveResolvedTools) {
              for (const command of tool.postSetupCmds ?? []) {
                runSafeEngine(engine, 'docker', ['exec', container, 'bash', '-lc', command]);
              }
            }
          };
          runPostSetupCommands();

          const afterStartResults = await runSandboxHooks({
            hooks: capabilityPlan.hooksByPhase['after-container-start'],
            phase: 'after-container-start',
            context: { config: effectiveConfig, plan: capabilityPlan },
            runCommand: runBoundedSandboxHookCommand
          });
          const assertAfterStartHook = (): void => {
            const afterStartFailure = afterStartResults.find(
              (result) => result.status === 'fatal'
            );
            if (afterStartFailure) {
              throw new Error(
                afterStartFailure.message
                ?? `Sandbox hook '${afterStartFailure.hookId}' failed.`
              );
            }
          };
          assertAfterStartHook();

          const initializeProject = (): void => {
            const initCommand = effectiveConfig.initCommand;
            const initCommandDigest = initCommand === null ? null : createHash('sha256').update(initCommand).digest('hex');
            const shouldRunProjectInitCommand = runProjectInitCommand
              && initCommand !== null
              && initCommandDigest !== null
              && (worktreeCreated || previousProjectInitCommandDigest !== initCommandDigest);
            let projectInitCompleted = !worktreeCreated
              && initCommandDigest !== null
              && previousProjectInitCommandDigest === initCommandDigest;

            if (shouldRunProjectInitCommand && initCommand !== null) {
              try {
                runVerboseEngine(engine, 'docker', [
                  'exec', '--workdir', '/workspace', container, 'bash', '-lc', initCommand
                ]);
                projectInitCompleted = true;
              } catch (error) {
                throw new Error(
                  `Project initialization failed for '${branch}': ${error instanceof Error ? error.message : String(error)}`
                );
              }
            }
            if (projectInitCompleted && initCommandDigest !== null) {
              writeProjectInitCommandDigest(controlPaths.root, initCommandDigest);
            }
          };
          initializeProject();

          replacementLease.release();
          replacementLeaseHeld = false;
          return 'Container started';
          } catch (error) {
            if (replacementLeaseHeld) retainOrReleaseFailedLease(replacementLease);
            throw error;
          }
        }
      }
    ]);
  } catch (error) {
    reportCreateFailure(error);
  } finally {
    preparedDockerfile.cleanup();
  }

  p.log.step('Verifying setup...');
  assertFreshSandboxReady({
    config: effectiveConfig,
    engine,
    branch,
    workspace: target.workspace,
    container,
    copiedEntries: createdTmpfsSeedPlan
  });
  const runningContainers = runSafeEngine(engine, 'docker', ['ps', '--format', '{{.Names}}'], { stdio: ['ignore', 'pipe', 'pipe'] }).split('\n');
  const checks = [
    { name: 'Container running', ok: runningContainers.includes(container) },
    ...runtimeChecks(effectiveConfig.runtimes).map((check) => ({
      name: check.name,
      ok: runOkEngine(engine, 'docker', ['exec', container, ...check.cmd], { stdio: ['ignore', 'pipe', 'pipe'] })
    })),
    { name: 'GitHub CLI', ok: runOkEngine(engine, 'docker', ['exec', container, 'gh', '--version'], { stdio: ['ignore', 'pipe', 'pipe'] }) }
  ];
  const toolChecks = tools.map((tool) => ({
    name: tool.name,
    ok: runOkEngine(engine, 'docker', ['exec', container, 'bash', '-lc', tool.versionCmd]),
    hint: tool.setupHint
  }));

  reportRuntimeChecks(checks, toolChecks);

  p.outro(pc.green('Sandbox ready'));

  const toolHints = effectiveResolvedTools.map(({ tool, dir }) => {
    const hasLiveMount = (tool.hostLiveMounts ?? []).some(({ hostPath }) => fs.existsSync(hostPath));
    const hint = hasLiveMount
      ? 'Live-mounted auth/config files stay in sync with the host.'
      : tool.setupHint;
    return `${tool.name}: ${hint} Config dir: ${dir}`;
  }).join('\n');

  process.stdout.write(`
Container: ${container}
Image: ${effectiveConfig.imageName}
Worktree: ${worktree}
Host aliases: ${sandboxAliasesPath(effectiveConfig.home)}
Share (common): ${shareCommon} -> /share/common
Share (branch): ${shareBranch} -> /share/branch

Management:
  ai sandbox ls
  ai sandbox exec ${branch}
  ai sandbox rm ${branch}

Sandbox aliases:
  Edit the host aliases file to customize shortcuts exposed at ${CONTAINER_HOME}/.bash_aliases inside the sandbox container.

Tool notes:
${toolHints}
`);
}
