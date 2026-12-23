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
  for (const file of ['package.json', 'eslint.config.mjs', 'run-lint.mjs', 'dependency-scan.mjs', 'check-boundaries.mjs']) copyFileSync(path.join(toolDir, file), path.join(tool, file));
  symlinkSync(path.join(toolDir, 'node_modules'), path.join(tool, 'node_modules'), 'junction');
  for (const dir of ['bin/nested', 'lib', 'tests', 'tests/fixtures', 'lib/node_modules', 'other']) mkdirSync(path.join(root, dir), { recursive: true });
  writeFileSync(path.join(root, 'tsconfig.test.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ['bin/**/*.ts', 'lib/**/*.ts', 'tests/**/*.ts'], exclude: ['tests/fixtures', 'node_modules'] }));
  writeFileSync(path.join(root, 'tsconfig.eslint-declarations.json'), JSON.stringify({ files: ['lib/ambient.d.ts'], compilerOptions: { noEmit: true } }));
  writeFileSync(path.join(root, 'lib/ambient.d.ts'), 'declare module "ambient" {}\n');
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

test('npm lint enforces typed switch and asynchronous safety rules', () => {
  const f = fixture();
  try {
    const cases = [
      ["type Kind = 'a' | 'b'; export function probe(k: Kind) { switch (k) { case 'a': return 1; default: return 0; } }", 'switch-exhaustiveness-check'],
      ["enum Kind { A = 'a', B = 'b' } export function probe(k: Kind) { switch (k) { case Kind.A: return 1; default: return 0; } }", 'switch-exhaustiveness-check'],
      ['declare const work: Promise<boolean>; export function probe() { if (work) return 1; return 0; }', 'no-misused-promises'],
      ['export async function probe() { return await 1; }', 'await-thenable'],
      ['export async function probe() { return 1; }', 'require-await']
    ];
    for (const [source, rule] of cases) {
      f.write(source);
      const result = f.lint();
      assert.equal(result.status, 1, `${rule}: ${result.stdout}${result.stderr}`);
      assert.match(result.stdout + result.stderr, new RegExp(`@typescript-eslint/${rule}`));
    }
    f.write("type Kind = 'a' | 'b'; export function probe(k: Kind) { switch (k) { case 'a': return 1; case 'b': return 2; } }\n");
    let result = f.lint();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    f.write("enum Kind { A = 'a', B = 'b' } export function probe(k: Kind) { switch (k) { case Kind.A: return 1; case Kind.B: return 2; } }\n");
    result = f.lint();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    f.write('declare function work(): Promise<number>; export function transfer() { return work(); } export async function wait() { return await work(); } export function handle() { work().catch(() => {}); }\n');
    result = f.lint();
    assert.equal(result.status, 0, result.stdout + result.stderr);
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

test('npm lint enforces dependency boundaries while preserving permitted imports', () => {
  const f = fixture();
  const put = (name, source) => {
    const file = path.join(f.root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
  };
  try {
    put('bin/entry.ts', 'export const entry = 1;\n');
    put('lib/platform/providers/example.ts', 'export const provider = 1;\n');
    put('lib/platform/contract.ts', 'export const operation = 1;\n');
    put('lib/task/probe.ts', "import { operation } from '../platform/contract.ts';\nexport { operation };\n");
    put('bin/nested/probe.ts', "import { operation } from '../../lib/platform/contract.ts';\nexport { operation };\n");
    let result = f.lint();
    assert.equal(result.status, 0, result.stdout + result.stderr);

    const cases = [
      ['lib/probe.ts', "import { entry } from '../bin/entry.ts';\nexport { entry };\n", 'lib-to-bin'],
      ['lib/probe.ts', "export { entry } from '../bin/entry.ts';\n", 'lib-to-bin'],
      ['lib/probe.ts', "export const load = () => import('../bin/entry.ts');\n", 'lib-to-bin'],
      ['lib/task/probe.ts', "import { provider } from '../platform/providers/example.ts';\nexport { provider };\n", 'implementation'],
      ['lib/task/probe.ts', "import type { Provider } from '../platform/providers/example.ts';\nexport type { Provider };\n", 'implementation'],
      ['lib/task/probe.ts', "export type Probe = import('../platform/providers/example.ts').Provider;\n", 'implementation'],
      ['lib/task/probe.ts', "export const load = () => import('../platform/providers/example.ts');\n", 'implementation'],
      ['lib/shared/probe.ts', "export { provider } from '../platform/providers/example.ts';\n", 'implementation'],
      ['lib/shared/probe.ts', "export * from '../platform/providers/example.ts';\n", 'implementation'],
      ['lib/shared/probe.ts', "export * as example from '../platform/providers/example.ts';\n", 'implementation'],
      ['lib/platform/public.ts', "export { operation } from './contract.ts';\nexport { provider } from './providers/example.ts';\n", 'implementation']
    ];
    for (const [file, source, diagnostic] of cases) {
      put(file, source);
      result = f.lint();
      assert.equal(result.status, 1, `${file}: ${result.stdout}${result.stderr}`);
      assert.match(result.stdout + result.stderr, new RegExp(diagnostic));
      put(file, 'export const ok = 1;\n');
    }
    put('lib/shared/probe.ts', "export { provider } from '../platform/providers/example.ts';\n");
    put('lib/task/probe.ts', "import { provider } from '../shared/probe.ts';\nexport { provider };\n");
    result = f.lint();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /lib\/shared\/probe\.ts:1:.*implementation/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('npm lint permits assembly and CLI while guarding implementation entry points', () => {
  const f = fixture();
  const put = (name, source) => {
    const file = path.join(f.root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
  };
  try {
    put('lib/platform/providers/example.ts', 'export const provider = 1;\n');
    put('lib/platform/providers/second.ts', 'export const provider = 2;\n');
    put('lib/platform/provider-loader.ts', "import { provider } from './providers/example.ts';\nexport function loadPlatformProvider() { return provider; }\n");
    put('lib/process-data/sources.ts', "import { provider } from '../platform/providers/example.ts';\nexport const capture = () => provider;\n");
    put('lib/process-data/index.ts', "import { capture } from './sources.ts';\nimport { provider } from '../platform/providers/second.ts';\nexport const run = () => capture() + provider;\n");
    put('bin/nested/probe.ts', "import { run } from '../../lib/process-data/index.ts';\nexport { run };\n");
    let result = f.lint();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const cases = [
      ['lib/shared/probe.ts', "import { capture } from '../process-data/sources.ts';\nexport { capture };\n"],
      ['lib/platform/provider-loader.ts', "export { provider } from './providers/example.ts';\n"],
      ['lib/platform/provider-loader.ts', "import { provider } from './providers/example.ts';\nexport { provider as loadPlatformProvider };\n"],
      ['lib/process-data/index.ts', "export { capture } from './sources.ts';\n"],
      ['lib/process-data/index.ts', "export { provider } from '../platform/providers/example.ts';\n"],
      ['lib/task/probe.ts', "export const load = () => import('../platform/providers/second.ts');\n"]
    ];
    for (const [file, source] of cases) {
      const target = path.join(f.root, file);
      const before = file === 'lib/shared/probe.ts' || file === 'lib/task/probe.ts' ? null : readFileSync(target, 'utf8');
      put(file, source);
      result = f.lint();
      assert.equal(result.status, 1, `${file}: ${result.stdout}${result.stderr}`);
      assert.match(result.stdout + result.stderr, /implementation/);
      put(file, before ?? 'export const ok = 1;\n');
    }
    put('lib/task/probe.ts', "export type External = import('../missing.ts').External;\nexport const load = (name: string) => import(name);\n");
    result = f.lint();
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

for (const [name, file, source] of [
  ['exported loader variable', 'lib/platform/provider-loader.ts', "import { provider } from './providers/example.ts';\nexport const loadPlatformProvider = provider;\n"],
  ['sources default export', 'lib/process-data/sources.ts', "import { provider } from '../platform/providers/example.ts';\nexport default provider;\n"]
]) {
  test(`npm lint rejects ${name} of an implementation binding`, () => {
    const f = fixture();
    try {
      const provider = path.join(f.root, 'lib/platform/providers/example.ts');
      const target = path.join(f.root, file);
      mkdirSync(path.dirname(provider), { recursive: true });
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(provider, 'export const provider = 1;\n');
      writeFileSync(target, source);
      const result = f.lint();
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout + result.stderr, /platform-implementation-export/);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
}

test('npm lint enforces floating promise handling', () => {
  const f = fixture();
  try {
    f.write('declare function work(): Promise<number>; export function probe() { work(); }\n');
    let result = f.lint();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /@typescript-eslint\/no-floating-promises/);
    f.write('declare function work(): Promise<number>; export async function wait() { await work(); } export function transfer() { return work(); } export function handle() { work().catch(() => {}); }\n');
    result = f.lint();
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('explicitly discarded module registrations retain ordering and failure reporting', () => {
  const source = `
    import test from 'node:test';
    import assert from 'node:assert/strict';
    const seen = [];
    for (const n of [1, 2]) void test('registration ' + n, () => { seen.push(n); });
    void test('nested failure', async (t) => {
      await t.test('child', async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        console.log('child reached assertion');
        assert.fail('expected child failure');
      });
    });
    void test('ordering', () => { assert.deepEqual(seen, [1, 2]); });
  `;
  const result = spawnSync(process.execPath, ['--test-reporter=tap', '--input-type=module', '-e', source], {
    encoding: 'utf8',
    env: { ...process.env, NODE_TEST_CONTEXT: undefined }
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /ok 1 - registration 1/);
  assert.match(result.stdout, /ok 2 - registration 2/);
  assert.match(result.stdout, /not ok 3 - nested failure/);
  assert.match(result.stdout, /not ok 1 - child/);
  const childReached = result.stdout.indexOf('child reached assertion');
  assert.ok(childReached >= 0 && childReached < result.stdout.indexOf('not ok 1 - child'));
  assert.match(result.stdout, /error: 'expected child failure'/);
  assert.match(result.stdout, /code: 'ERR_ASSERTION'/);
  assert.match(result.stdout, /ok 4 - ordering/);
});
