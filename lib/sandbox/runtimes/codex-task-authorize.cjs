'use strict';

const fs = require('node:fs');

function authorize(args, environment, value, now, filesystem = fs) {
  const safeFlags = new Set(['--no-daemon', '--no-alt-screen', '--search', '--oss', '--strict-config']);
  const seenConfig = new Set();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (safeFlags.has(arg)) continue;
    if (arg === '-m' || arg === '--model') {
      if (++i >= args.length || args[i].startsWith('-')) return [];
      continue;
    }
    if (arg.startsWith('--model=') && arg.length > '--model='.length) continue;
    if (arg === '-c') {
      const config = args[++i];
      const key = config === 'model_reasoning_effort=high' || config === 'model_reasoning_effort=medium'
        ? 'model_reasoning_effort' : config === 'service_tier=fast' || config === 'service_tier=standard'
          ? 'service_tier' : null;
      if (!key || seenConfig.has(key)) return [];
      seenConfig.add(key);
      continue;
    }
    // A single prompt containing whitespace cannot be a Codex subcommand.
    if (!arg.startsWith('-') && /\s/.test(arg) && i === args.length - 1) continue;
    return [];
  }
  if (!value || value.version !== 1 || !/^TASK-\d{8}-\d{6}$/.test(value.taskId)
    || value.taskId !== environment.AGENT_INFRA_TASK_ID
    || value.generation !== environment.AGENT_INFRA_CONTROL_GENERATION
    || typeof value.containerId !== 'string' || !value.containerId
    || !Number.isSafeInteger(value.updatedAt) || now - value.updatedAt > 1500 || value.updatedAt > now + 1000
    || !Array.isArray(value.directories) || value.directories.length !== 2) return [];
  const expected = [`/task-workspace/active/${value.taskId}`, `/task-workspace/completed/${value.taskId}`];
  if (!expected.every((directory, index) => value.directories[index] === directory)) return [];
  try {
    for (const directory of expected) {
      if (filesystem.realpathSync(directory) !== directory || !filesystem.statSync(directory).isDirectory()) return [];
    }
  } catch { return []; }
  return expected;
}

if (require.main === module) {
  try {
    const file = '/run/agent-infra/codex-task/status.json';
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) process.exit(0);
    const projection = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const directory of authorize(process.argv.slice(2), process.env, projection, Date.now())) console.log(directory);
  } catch { /* no verified projection: preserve the original invocation */ }
}

module.exports = { authorize };
