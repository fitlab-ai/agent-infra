import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const toolDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const branches = (count) => `export function probe(x: number) { ${Array.from({ length: count }, (_, i) => `if (x === ${i}) return ${i};`).join(' ')} return -1; }\n`;
const depth = (count) => `export function probe(x: number) { ${'if (x) { '.repeat(count)}return; ${'} '.repeat(count)} }\n`;

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'lint-contract-'));
  const tool = path.join(root, 'tools/eslint');
  mkdirSync(tool, { recursive: true });
  for (const file of ['package.json', 'eslint.config.mjs', 'run-lint.mjs']) copyFileSync(path.join(toolDir, file), path.join(tool, file));
  symlinkSync(path.join(toolDir, 'node_modules'), path.join(tool, 'node_modules'), 'junction');
  for (const dir of ['bin/nested', 'lib', 'tests', 'tests/fixtures', 'lib/node_modules', 'other']) mkdirSync(path.join(root, dir), { recursive: true });
  for (const file of ['bin/nested/probe.ts', 'lib/ok.ts', 'tests/ok.ts']) writeFileSync(path.join(root, file), 'export const ok = 1;\n');
  for (const file of ['tests/fixtures/ignored.ts', 'lib/node_modules/ignored.ts', 'other/ignored.ts']) writeFileSync(path.join(root, file), 'export const = ;\n');
  const run = (cmd, args) => {
    const result = spawnSync(cmd, args, { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' && cmd === npm });
    if (result.error) throw result.error;
    return result;
  };
  return { root, write: (source) => writeFileSync(path.join(root, 'bin/nested/probe.ts'), source), lint: () => run(npm, ['run', 'lint', '--prefix', 'tools/eslint']), run };
}

test('npm lint enforces rules, parse failures and source scope', () => {
  const f = fixture();
  try {
    for (const source of ['export const ok = 1;\n', branches(14), depth(4)]) {
      f.write(source);
      const result = f.lint();
      assert.equal(result.status, 0, result.stdout + result.stderr);
    }
    for (const [source, diagnostic] of [[branches(16), /complexity/], [depth(5), /max-depth/], [`/* eslint-disable */\n${branches(16)}`, /complexity/], [`/* eslint-disable */\n${depth(5)}`, /max-depth/], ['export const = ;\n', /Parsing error/]]) {
      f.write(source);
      const result = f.lint();
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout + result.stderr, diagnostic);
    }
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('npm lint reports a violation even when a matching bulk suppression exists', () => {
  const f = fixture();
  try {
    f.write(branches(16));
    let result = f.lint();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /complexity/);
    const cli = path.join(toolDir, 'node_modules/eslint/bin/eslint.js');
    const args = [cli, '--config', 'tools/eslint/eslint.config.mjs', 'bin/**/*.ts', 'lib/**/*.ts', 'tests/**/*.ts'];
    result = f.run(process.execPath, [...args, '--suppress-rule', 'complexity']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const before = readFileSync(path.join(f.root, 'eslint-suppressions.json'), 'utf8');
    result = f.run(process.execPath, [...args, '--format', 'json']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const reports = JSON.parse(result.stdout);
    const probe = reports.find((entry) => entry.filePath.endsWith(path.join('bin', 'nested', 'probe.ts')));
    assert.equal(probe.errorCount, 0);
    assert.ok(probe.suppressedMessages.some((message) => message.ruleId === 'complexity'));
    result = f.lint();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /complexity/);
    assert.equal(readFileSync(path.join(f.root, 'eslint-suppressions.json'), 'utf8'), before);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
