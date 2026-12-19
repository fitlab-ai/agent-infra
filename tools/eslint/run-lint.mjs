import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { lintContract } from './eslint.config.mjs';
import { checkBoundaries } from './check-boundaries.mjs';

const toolDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(toolDir, '../..');
const eslint = new ESLint({
  cwd: rootDir,
  overrideConfigFile: path.join(toolDir, 'eslint.config.mjs'),
  applySuppressions: false
});
const results = await eslint.lintFiles(lintContract.scanFiles);
const formatter = await eslint.loadFormatter('stylish');
process.stdout.write(await formatter.format(results));
const boundaryErrors = checkBoundaries(rootDir);
if (boundaryErrors.length) process.stderr.write(`${boundaryErrors.join('\n')}\n`);
if (boundaryErrors.length || results.some((result) => result.errorCount > 0 || result.fatalErrorCount > 0)) {
  process.exitCode = 1;
}
