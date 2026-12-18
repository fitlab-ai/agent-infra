import fs from 'node:fs';
import path from 'node:path';

type CommandResolution = Readonly<{
  path: string;
  source: 'absolute' | 'path' | 'current-directory' | 'unresolved';
  pathEntry?: string;
}>;

function resolveCommandCandidate(
  dir: string,
  candidateName: string,
  platform: NodeJS.Platform
): CommandResolution | null {
  const candidate = path.resolve(dir || '.', candidateName);
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return null;
    if (platform !== 'win32' && (stat.mode & 0o111) === 0) return null;
    return {
      path: candidate,
      source: dir ? 'path' : 'current-directory',
      pathEntry: dir
    };
  } catch {
    return null;
  }
}

function findCommandInPath(
  file: string,
  pathValue: string,
  extensions: readonly string[],
  platform: NodeJS.Platform
): CommandResolution | null {
  for (const dir of pathValue.split(path.delimiter)) {
    for (const extension of extensions) {
      const candidates = extension
        ? [`${file}${extension.toLowerCase()}`, `${file}${extension.toUpperCase()}`]
        : [file];
      for (const candidateName of candidates) {
        const resolution = resolveCommandCandidate(dir, candidateName, platform);
        if (resolution) return resolution;
      }
    }
  }
  return null;
}

function resolveCommandDetails(
  file: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): CommandResolution {
  if (path.isAbsolute(file)) return { path: file, source: 'absolute' };

  const pathValue = platform === 'win32'
    ? env.Path || env.PATH || ''
    : env.PATH || '';
  const extensions = platform === 'win32'
    ? (path.extname(file)
      ? ['']
      : (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean))
    : [''];
  return findCommandInPath(file, pathValue, extensions, platform)
    ?? { path: file, source: 'unresolved' };
}

function resolveCommand(
  file: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string {
  return resolveCommandDetails(file, platform, env).path;
}

function resolveCommandFromAbsolutePath(
  file: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const resolution = resolveCommandDetails(file, platform, env);
  return resolution.source === 'path' && resolution.pathEntry && path.isAbsolute(resolution.pathEntry)
    ? resolution.path
    : null;
}

function needsShell(file: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && /\.(?:bat|cmd)$/i.test(file);
}

export { needsShell, resolveCommand, resolveCommandFromAbsolutePath };
