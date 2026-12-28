import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { ExecFileSyncOptions, StdioOptions } from 'node:child_process';

type ExecSyncOptions = ExecFileSyncOptions & { input?: Buffer | string; env?: NodeJS.ProcessEnv; stdio?: StdioOptions; encoding?: BufferEncoding };
type ExecSyncFn = (cmd: string, args: string[], options?: ExecSyncOptions) => Buffer | string;

export function readEffectiveGpgProgram(read: (args: string[]) => string | null): { program: string | null; configured: boolean } {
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

export function resolveHostGpgProgram(program: string | null, env: NodeJS.ProcessEnv, execFn: ExecSyncFn = execFileSync, repoPath = process.cwd(), options: { gitCommand?: string; accept?: (candidate: string) => boolean } = {}): string {
  const name = program ?? 'gpg';
  const executable = process.platform === 'win32' && !path.extname(name) ? `${name}.exe` : name;
  const gitExecPath = execFn(options.gitCommand ?? 'git', ['-C', repoPath, '--exec-path'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  if (!gitExecPath) throw new Error('Unable to determine the Git executable path');
  for (const candidate of hostGpgCandidates(name, executable, gitExecPath, env, repoPath)) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (!fs.statSync(candidate).isFile() || (options.accept && !options.accept(candidate))) continue;
      return candidate;
    } catch { /* Try the next location in Git's search path. */ }
  }
  throw new Error('Unable to find the Git OpenPGP signing program');
}
