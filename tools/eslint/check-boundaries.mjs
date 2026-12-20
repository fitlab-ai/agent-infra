import path from 'node:path';
import { collectSources, dependencies, parseSource, resolveRelative } from './dependency-scan.mjs';

const loader = 'lib/platform/provider-loader.ts';
const index = 'lib/process-data/index.ts';
const sources = 'lib/process-data/sources.ts';
const providerRoot = 'lib/platform/providers/';
const allowedLoaderExports = new Set(['canonicalJson', 'clearProviderSessions', 'configFingerprint', 'findRepositoryRoot', 'loadPlatformProvider', 'LoadedPlatformProvider', 'ProviderLoadResult', 'ProviderLoaderOptions']);

export function checkBoundaries(root) {
  const errors = [];
  const display = file => path.relative(root, file).split(path.sep).join('/');
  for (const file of collectSources(root)) {
    const source = display(file);
    let ast;
    try { ast = parseSource(file); } catch { continue; }
    const importedImplementation = new Set();
    for (const { node, specifier } of dependencies(ast)) {
      const destination = display(resolveRelative(file, specifier) ?? path.resolve(path.dirname(file), specifier));
      const provider = destination.startsWith(providerRoot);
      const protectedConsumer = destination === index || destination === sources || destination === index.slice(0, -3) || destination === sources.slice(0, -3);
      const sourceProvider = source.startsWith(providerRoot);
      const allowedProvider = sourceProvider || source === loader || source === index || source === sources;
      const allowedConsumer = source === index && (destination === sources || destination === sources.slice(0, -3));
      let boundary = null;
      if (source.startsWith('lib/') && (destination === 'bin' || destination.startsWith('bin/'))) boundary = 'lib-to-bin';
      else if (source.startsWith('lib/') && ((provider && !allowedProvider) || (protectedConsumer && !allowedConsumer))) boundary = 'lib-to-platform-implementation';
      else if (((provider && (source === loader || source === sources || source === index)) || (source === index && allowedConsumer)) && node.type.startsWith('Export')) boundary = 'platform-implementation-export';
      if (boundary) errors.push(`${source}:${node.loc.start.line}: ${boundary}: ${specifier}`);
      if ((provider || (source === index && allowedConsumer)) && node.type === 'ImportDeclaration') for (const item of node.specifiers) importedImplementation.add(item.local.name);
    }
    if (source === loader || source === sources || source === index) {
      for (const node of ast.body) {
        const variables = node.type === 'ExportNamedDeclaration' ? node.declaration : node;
        if (variables?.type !== 'VariableDeclaration') continue;
        for (const declaration of variables.declarations) {
          if (declaration.id.type === 'Identifier' && declaration.init?.type === 'Identifier' && importedImplementation.has(declaration.init.name)) importedImplementation.add(declaration.id.name);
        }
      }
      for (const node of ast.body) {
        if (node.type === 'ExportDefaultDeclaration' && (source === loader || (source === sources && node.declaration.type === 'Identifier' && importedImplementation.has(node.declaration.name)))) errors.push(`${source}:${node.loc.start.line}: platform-implementation-export: default export`);
        if (node.type === 'ExportAllDeclaration') {
          if (source === loader) errors.push(`${source}:${node.loc.start.line}: platform-implementation-export: wildcard export`);
          continue;
        }
        if (node.type !== 'ExportNamedDeclaration') continue;
        const names = node.specifiers.map(specifier => ({ local: specifier.local?.name, exported: specifier.exported?.name ?? specifier.exported?.value }));
        if (node.declaration?.id?.name) names.push({ local: node.declaration.id.name, exported: node.declaration.id.name });
        for (const declaration of node.declaration?.declarations ?? []) if (declaration.id.type === 'Identifier') names.push({ local: declaration.id.name, exported: declaration.id.name });
        for (const name of names) {
          if ((source === loader && !allowedLoaderExports.has(name.exported)) || importedImplementation.has(name.local)) errors.push(`${source}:${node.loc.start.line}: platform-implementation-export: ${name.exported}`);
        }
      }
    }
  }
  return errors;
}
