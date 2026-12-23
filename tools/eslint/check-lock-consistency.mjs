import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function checkLock(directory, { npmCli = process.env.npm_execpath, cache = process.env.npm_config_cache } = {}) {
  let temporary;
  try {
    if (!npmCli) throw new Error('Run through npm (npm run lint:lock --prefix tools/eslint).');
    temporary = mkdtempSync(path.join(os.tmpdir(), 'npm-lock-check-'));
    for (const file of ['package.json', 'package-lock.json']) copyFileSync(path.join(directory, file), path.join(temporary, file));
    const lock = path.join(temporary, 'package-lock.json');
    const before = new Set(Object.keys(JSON.parse(readFileSync(lock, 'utf8')).packages));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toLowerCase().startsWith('npm_config_')));
    env.npm_config_userconfig = path.join(temporary, 'user.npmrc');
    env.npm_config_globalconfig = path.join(temporary, 'global.npmrc');
    const args = ['install', '--package-lock-only', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'];
    if (cache) args.push('--cache', cache);
    const result = spawnSync(process.execPath, [npmCli, ...args], { cwd: temporary, env, encoding: 'utf8' });
    if (result.error || result.status !== 0) {
      throw new Error(`npm could not resolve the lock offline. Ensure the npm cache contains required metadata.\n${result.error?.message || result.stderr || result.stdout}`);
    }
    const after = new Set(Object.keys(JSON.parse(readFileSync(lock, 'utf8')).packages));
    const differences = [...before].filter((key) => !after.has(key)).map((key) => `removed: ${key}`)
      .concat([...after].filter((key) => !before.has(key)).map((key) => `added: ${key}`));
    return { status: differences.length ? 'different' : 'consistent', differences };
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
      console.error(`${project}/package-lock.json package entries differ:\n${result.differences.join('\n')}`);
      if (exit !== 2) exit = 1;
    } else {
      console.log(`${project}/package-lock.json: no package entry differences found by npm (missing optional packages or a missing package and its parent's dependency declaration may go undetected)`);
    }
  }
  process.exitCode = exit;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
