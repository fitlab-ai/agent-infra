import fs from 'node:fs';
import path from 'node:path';

// This inventory contains only compiler outputs of the retired source modules.
const modules = [
  ...['index', 'host', 'skills', 'tui'].map((name) => `run/${name}`),
  ...['index', 'auth', 'config', 'daemon', 'display', 'logger', 'plugin-loader', 'process-control', 'process-state', 'protocol', 'redact', 'runner', 'streamer', 'adapters/_contract', 'adapters/feishu/index', 'adapters/feishu/renderer', 'adapters/feishu/transport'].map((name) => `server/${name}`),
  'sandbox/capture'
];
const suffixes = ['.js', '.js.map', '.d.ts', '.d.ts.map'];

export function cleanRetiredBuildOutput(projectRoot) {
  const dist = path.join(projectRoot, 'dist');
  const removals = [];
  for (const name of modules) {
    for (const suffix of suffixes) {
      const segments = ['lib', ...name.split('/')];
      segments[segments.length - 1] += suffix;
      let current = dist;
      for (const segment of ['', ...segments]) {
        if (segment) current = path.join(current, segment);
        let stat;
        try { stat = fs.lstatSync(current); }
        catch (error) {
          if (error.code === 'ENOENT') break;
          throw error;
        }
        if (stat.isSymbolicLink()) throw new Error(`Refusing symlink in retired build output path: ${current}`);
        if (current === path.join(dist, ...segments)) {
          if (!stat.isFile()) throw new Error(`Unexpected retired build output type: ${current}`);
          removals.push(current);
        } else if (!stat.isDirectory()) {
          throw new Error(`Expected build output directory: ${current}`);
        }
      }
    }
  }
  for (const target of removals) fs.unlinkSync(target);
}
