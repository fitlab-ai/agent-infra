#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const distLib = path.join(rootDir, "dist", "lib");

function copyFile(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  process.stdout.write(`Copied ${path.relative(rootDir, dst)}\n`);
}

copyFile(
  path.join(rootDir, "lib", "defaults.json"),
  path.join(distLib, "defaults.json")
);

const runtimesSrc = path.join(rootDir, "lib", "sandbox", "runtimes");
const runtimesDst = path.join(distLib, "sandbox", "runtimes");
for (const file of fs.readdirSync(runtimesSrc)) {
  if (file.endsWith(".dockerfile") || file === "codex-task-entry.sh" || file === "codex-task-authorize.cjs") {
    copyFile(path.join(runtimesSrc, file), path.join(runtimesDst, file));
  }
}

const agentClientRuntimesSrc = path.join(rootDir, "lib", "agent-clients", "adapters", "runtimes");
const agentClientRuntimesDst = path.join(distLib, "agent-clients", "adapters", "runtimes");
for (const file of fs.readdirSync(agentClientRuntimesSrc)) {
  if (file.endsWith(".dockerfile")) {
    copyFile(path.join(agentClientRuntimesSrc, file), path.join(agentClientRuntimesDst, file));
  }
}

for (const file of ["cli.js", "internal-cli.js"]) {
  try {
    fs.chmodSync(path.join(rootDir, "dist", "bin", file), 0o755);
    process.stdout.write(`Chmod 0755 dist/bin/${file}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`chmod skipped for dist/bin/${file}: ${message}\n`);
  }
}
