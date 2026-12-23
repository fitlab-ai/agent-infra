import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const npmVersion = '11.21.3';

function differences(before, after, location = '$') {
  if (Object.is(before, after)) return [];
  if (before && after && typeof before === 'object' && typeof after === 'object'
      && Array.isArray(before) === Array.isArray(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys.flatMap((key) => differences(before[key], after[key], `${location}[${JSON.stringify(key)}]`));
  }
  return [`${location}: ${JSON.stringify(before) ?? '<missing>'} -> ${JSON.stringify(after) ?? '<missing>'}`];
}

export function checkLock(directory, { npmCli = process.env.npm_execpath, cache = process.env.npm_config_cache, registry = process.env.npm_config_registry } = {}) {
  let temporary;
  try {
    if (!npmCli) throw new Error(`Run through npm ${npmVersion} (npm run lint:lock --prefix tools/eslint).`);
    const version = spawnSync(process.execPath, [npmCli, '--version'], { encoding: 'utf8', timeout: 60000 });
    if (version.error || version.status !== 0 || version.stdout.trim() !== npmVersion) {
      throw new Error(`Lock check requires npm ${npmVersion}; received ${version.stdout?.trim() || version.error?.message || 'unknown'}.`);
    }
    temporary = mkdtempSync(path.join(os.tmpdir(), 'npm-lock-check-'));
    for (const file of ['package.json', 'package-lock.json']) copyFileSync(path.join(directory, file), path.join(temporary, file));
    const lock = path.join(temporary, 'package-lock.json');
    const before = JSON.parse(readFileSync(lock, 'utf8'));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toLowerCase().startsWith('npm_config_')));
    env.npm_config_userconfig = path.join(temporary, 'user.npmrc');
    env.npm_config_globalconfig = path.join(temporary, 'global.npmrc');
    const args = ['--offline', '--ignore-scripts', '--no-audit', '--no-fund'];
    if (cache) args.push('--cache', cache);
    if (registry) args.push('--registry', registry);
    const result = spawnSync(process.execPath, [npmCli, 'install', '--package-lock-only', ...args], { cwd: temporary, env, encoding: 'utf8', timeout: 60000 });
    if (result.error || result.status !== 0) {
      throw new Error(`npm could not resolve the lock offline. Ensure the npm cache contains required metadata.\n${result.error?.message || result.stderr || result.stdout}`);
    }
    const changes = differences(before, JSON.parse(readFileSync(lock, 'utf8')));
    if (changes.length) return { status: 'different', differences: changes };
    const verification = spawnSync(process.execPath, [npmCli, 'ci', '--dry-run', ...args], { cwd: temporary, env, encoding: 'utf8', timeout: 60000 });
    if (verification.error || verification.status !== 0) {
      throw new Error(`npm could not verify the lock.\n${verification.error?.message || verification.stderr || verification.stdout}`);
    }
    return { status: 'consistent', differences: [] };
  } catch (error) {
    return { status: 'error', message: error.message };
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}

function main() {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  let exit = 0;
  for (const project of ['.', 'tools/eslint']) {
    const result = checkLock(path.join(root, project));
    if (result.status === 'error') {
      console.error(`${project}: check incomplete: ${result.message}`);
      exit = 2;
    } else if (result.status === 'different') {
      console.error(`${project}/package-lock.json differs:\n${result.differences.join('\n')}`);
      if (exit !== 2) exit = 1;
    } else {
      console.log(`${project}/package-lock.json: no differences found by npm (a missing package and its parent's dependency declaration may go undetected)`);
    }
  }
  process.exitCode = exit;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
