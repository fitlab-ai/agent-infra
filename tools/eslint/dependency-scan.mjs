import fs from 'node:fs';
import path from 'node:path';
import tseslint from 'typescript-eslint';

export function collectSources(root) {
  const files = [];
  function collect(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) collect(file);
      else if (entry.isFile() && file.endsWith('.ts')) files.push(file);
    }
  }
  for (const dir of ['bin', 'lib']) collect(path.join(root, dir));
  return files.sort();
}

export function parseSource(file) {
  return tseslint.parser.parseForESLint(fs.readFileSync(file, 'utf8'), { sourceType: 'module', loc: true }).ast;
}

export function resolveRelative(file, specifier) {
  const base = path.resolve(path.dirname(file), specifier);
  const candidates = base.endsWith('.js') ? [base.slice(0, -3) + '.ts', base] : [base, `${base}.ts`, path.join(base, 'index.ts')];
  return candidates.find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
}

export function literalValue(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

export function dependencies(ast) {
  const result = [];
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression', 'TSImportType'].includes(node.type) && node.source) {
      const specifier = literalValue(node.source);
      if (specifier?.startsWith('.')) result.push({ node, specifier });
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') walk(value);
    }
  }
  walk(ast);
  return result;
}
