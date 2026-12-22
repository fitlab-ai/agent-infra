import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  cmdUpdate,
  detectUpdateSource
} from "../../../lib/self-update.ts";
import { needsShell, resolveCommand } from "../../../lib/command-resolution.ts";
import { createTempDir, onPlatforms } from "../../helpers.ts";

type CommandResult = {
  status: number | null;
  signal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
};

type SelfUpdateOptions = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  argv?: string[];
  run?: (command: readonly string[]) => CommandResult;
};

function writeFile(filePath: string, content = "fixture\n", mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  if (mode !== undefined) fs.chmodSync(filePath, mode);
}

function normalizeTestPath(filePath: string): string {
  return process.platform === "darwin" || process.platform === "win32"
    ? fs.realpathSync.native(filePath)
    : filePath;
}

function sameTestPath(left: string, right: string): boolean {
  return normalizeTestPath(left) === normalizeTestPath(right);
}

function makePackage(root: string): { packageRoot: string; entry: string } {
  const packageRoot = path.join(root, "@fitlab-ai", "agent-infra");
  const entry = path.join(packageRoot, "dist", "bin", "cli.js");
  writeFile(entry);
  writeFile(
    path.join(packageRoot, "package.json"),
    JSON.stringify({ name: "@fitlab-ai/agent-infra", version: "0.0.0-test" })
  );
  return { packageRoot, entry };
}

function npmRunner(prefix: string, root: string, status = 0, calls: string[][] = []) {
  return (command: readonly string[]): CommandResult => {
    calls.push([...command]);
    const args = command.slice(1);
    if (args.join(" ") === "prefix --global") return { status: 0, stdout: `${prefix}\n` };
    if (args.join(" ") === "root --global") return { status: 0, stdout: `${root}\n` };
    return { status, stderr: status === 0 ? "" : "npm failed\n" };
  };
}

void test("host command resolution honors Windows PATHEXT and batch shell rules", () => {
  const root = createTempDir("agent-infra-host-command-");
  try {
    const binDir = path.join(root, "node");
    const npmCmd = path.join(binDir, "npm.cmd");
    writeFile(npmCmd);
    const env = { Path: binDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" };

    assert.equal(resolveCommand("npm", "win32", env), npmCmd);
    assert.equal(needsShell(npmCmd, "win32"), true);
    assert.equal(needsShell(npmCmd, "linux"), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("POSIX command resolution skips a non-executable earlier PATH file", onPlatforms("linux", "darwin"), () => {
  const root = createTempDir("agent-infra-host-command-mode-");
  try {
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    writeFile(path.join(first, "probe"));
    writeFile(path.join(second, "probe"), "fixture\n", 0o755);

    assert.equal(
      resolveCommand("probe", "linux", { PATH: [first, second].join(path.delimiter) }),
      path.join(second, "probe")
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("POSIX command resolution uses PATH instead of a non-standard Path variable", onPlatforms("linux", "darwin"), () => {
  const root = createTempDir("agent-infra-host-command-path-case-");
  try {
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    writeFile(path.join(first, "probe"), "first\n", 0o755);
    writeFile(path.join(second, "probe"), "second\n", 0o755);

    assert.equal(
      resolveCommand("probe", "linux", { Path: first, PATH: second }),
      path.join(second, "probe")
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("POSIX command resolution preserves the current directory for an empty PATH entry", onPlatforms("linux", "darwin"), () => {
  const root = createTempDir("agent-infra-host-command-empty-path-");
  const previousCwd = process.cwd();
  try {
    process.chdir(root);
    const second = path.join(root, "second");
    const cwdProbe = path.join(root, "probe");
    writeFile(cwdProbe, "cwd\n", 0o755);
    writeFile(path.join(second, "probe"), "second\n", 0o755);

    assert.equal(
      resolveCommand("probe", "linux", { PATH: ["", second].join(path.delimiter) }),
      path.resolve("probe")
    );
  } finally {
    process.chdir(previousCwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("Windows command resolution tries uppercase PATHEXT candidates", onPlatforms("linux"), () => {
  const root = createTempDir("agent-infra-host-command-win-case-");
  try {
    const uppercase = path.join(root, "probe.CMD");
    writeFile(uppercase);

    assert.equal(
      resolveCommand("probe", "win32", { Path: root, PATHEXT: ".CMD" }),
      uppercase
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("unresolved command resolution preserves the original command name", () => {
  const root = createTempDir("agent-infra-host-command-unresolved-");
  try {
    const command = "missing-agent-infra-command";

    assert.equal(resolveCommand(command, "linux", { PATH: root }), command);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("self-update rejects a manager resolved from an empty POSIX PATH entry", onPlatforms("linux", "darwin"), () => {
  const root = createTempDir("agent-infra-self-update-empty-path-");
  const previousCwd = process.cwd();
  try {
    const prefix = path.join(root, "prefix");
    const globalRoot = path.join(prefix, "node_modules");
    const { entry } = makePackage(globalRoot);
    const manager = path.join(prefix, "npm");
    writeFile(manager, "fixture\n", 0o755);
    process.chdir(prefix);

    const detected = detectUpdateSource({
      platform: "linux",
      env: { PATH: ["", path.join(root, "empty")].join(path.delimiter) },
      argv: ["node", entry],
      run: npmRunner(prefix, globalRoot)
    });

    assert.equal(detected.source, null);
    assert.match(detected.error ?? "", /manager|PATH|source/i);
  } finally {
    process.chdir(previousCwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("Windows npm source accepts a Node manager directory separate from global packages", () => {
  const root = createTempDir("agent-infra-self-update-win-");
  try {
    const prefix = path.join(root, "AppData", "npm");
    const globalRoot = path.join(prefix, "node_modules");
    const nodeHome = path.join(root, "Program Files", "nodejs");
    const { packageRoot, entry } = makePackage(globalRoot);
    const manager = path.join(nodeHome, "npm.cmd");
    writeFile(manager);
    const env = {
      Path: nodeHome,
      PATHEXT: ".COM;.EXE;.BAT;.CMD"
    };
    const calls: string[][] = [];
    const options: SelfUpdateOptions = {
      platform: "win32",
      env,
      argv: ["node", entry],
      run: npmRunner(prefix, globalRoot, 0, calls)
    };

    const detected = detectUpdateSource(options);
    assert.equal(detected.source?.kind, "npm");
    assert.equal(detected.source?.managerPath, normalizeTestPath(manager));
    assert.equal(detected.source?.packageRoot, normalizeTestPath(packageRoot));

    const code = cmdUpdate(options);
    assert.equal(code, 0);
    assert.ok(calls.every((call) => call[0] && sameTestPath(call[0], manager)));
    assert.deepEqual(calls.at(-1)?.slice(1), ["update", "--global", "@fitlab-ai/agent-infra"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("POSIX npm source rejects a manager outside its global prefix", onPlatforms("linux", "darwin"), () => {
  const root = createTempDir("agent-infra-self-update-posix-");
  try {
    const prefix = path.join(root, "prefix");
    const globalRoot = path.join(prefix, "lib", "node_modules");
    const managerHome = path.join(root, "other");
    const { entry } = makePackage(globalRoot);
    const manager = path.join(managerHome, "npm");
    writeFile(manager, "fixture\n", 0o755);
    const detected = detectUpdateSource({
      platform: "linux",
      env: { PATH: managerHome },
      argv: ["node", entry],
      run: npmRunner(prefix, globalRoot)
    });

    assert.equal(detected.source, null);
    assert.match(detected.error ?? "", /source|prefix/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("POSIX npm source accepts a symlinked npm entry point", onPlatforms("linux", "darwin"), () => {
  const root = createTempDir("agent-infra-self-update-npm-link-");
  try {
    const prefix = path.join(root, "prefix");
    const globalRoot = path.join(prefix, "lib", "node_modules");
    const { entry } = makePackage(globalRoot);
    const managerHome = path.join(prefix, "bin");
    const managerTarget = path.join(prefix, "libexec", "npm-cli.js");
    const manager = path.join(managerHome, "npm");
    writeFile(managerTarget, "fixture\n", 0o755);
    fs.mkdirSync(managerHome, { recursive: true });
    fs.symlinkSync(managerTarget, manager);

    const detected = detectUpdateSource({
      platform: "linux",
      env: { PATH: managerHome },
      argv: ["node", entry],
      run: npmRunner(prefix, globalRoot)
    });

    assert.equal(detected.source?.kind, "npm");
    assert.equal(detected.source?.managerPath, normalizeTestPath(managerTarget));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("manager failure returns the manager exit code without success output contract", onPlatforms("linux", "darwin"), () => {
  const root = createTempDir("agent-infra-self-update-failure-");
  try {
    const prefix = path.join(root, "prefix");
    const globalRoot = path.join(prefix, "node_modules");
    const { entry } = makePackage(globalRoot);
    const manager = path.join(prefix, "bin", "npm");
    writeFile(manager, "fixture\n", 0o755);
    const calls: string[][] = [];
    const code = cmdUpdate({
      platform: "linux",
      env: { PATH: path.dirname(manager) },
      argv: ["node", entry],
      run: npmRunner(prefix, globalRoot, 17, calls)
    });

    assert.equal(code, 17);
    assert.equal(calls.at(-1)?.slice(1).join(" "), "update --global @fitlab-ai/agent-infra");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("Homebrew source uses the formula manager without probing npm", onPlatforms("linux", "darwin"), () => {
  const root = createTempDir("agent-infra-self-update-brew-");
  try {
    const homebrewRoot = path.join(root, "homebrew");
    const formulaRoot = path.join(homebrewRoot, "opt", "agent-infra");
    const { packageRoot, entry } = makePackage(formulaRoot);
    const manager = path.join(homebrewRoot, "bin", "brew");
    writeFile(manager, "fixture\n", 0o755);
    const calls: string[][] = [];
    const options: SelfUpdateOptions = {
      platform: "linux",
      env: { PATH: path.dirname(manager) },
      argv: ["node", entry],
      run: (command) => {
        calls.push([...command]);
        const args = command.slice(1).join(" ");
        if (args === "--prefix") return { status: 0, stdout: `${homebrewRoot}\n` };
        if (args === "--prefix agent-infra") return { status: 0, stdout: `${formulaRoot}\n` };
        return { status: 0, stderr: "" };
      }
    };

    const detected = detectUpdateSource(options);
    assert.equal(detected.source?.kind, "brew");
    assert.equal(detected.source?.packageRoot, normalizeTestPath(packageRoot));
    assert.equal(cmdUpdate(options), 0);
    assert.deepEqual(calls.at(-1)?.slice(1), ["upgrade", "agent-infra"]);
    assert.ok(calls.every((call) => call[0] && sameTestPath(call[0], manager)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("self-update rejects a package root that does not match npm global root", onPlatforms("linux", "darwin"), () => {
  const root = createTempDir("agent-infra-self-update-package-root-");
  try {
    const prefix = path.join(root, "prefix");
    const globalRoot = path.join(prefix, "node_modules");
    const { entry } = makePackage(path.join(root, "other"));
    fs.mkdirSync(globalRoot, { recursive: true });
    const manager = path.join(prefix, "bin", "npm");
    writeFile(manager, "fixture\n", 0o755);
    const detected = detectUpdateSource({
      platform: "linux",
      env: { PATH: path.dirname(manager) },
      argv: ["node", entry],
      run: npmRunner(prefix, globalRoot)
    });

    assert.equal(detected.source, null);
    assert.match(detected.error ?? "", /global root|source/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("self-update rejects a package name that is not agent-infra", onPlatforms("linux", "darwin"), () => {
  const root = createTempDir("agent-infra-self-update-package-name-");
  try {
    const prefix = path.join(root, "prefix");
    const globalRoot = path.join(prefix, "node_modules");
    const { packageRoot, entry } = makePackage(globalRoot);
    fs.writeFileSync(
      path.join(packageRoot, "package.json"),
      JSON.stringify({ name: "@example/not-agent-infra", version: "0.0.0-test" }),
      "utf8"
    );
    const manager = path.join(prefix, "bin", "npm");
    writeFile(manager, "fixture\n", 0o755);
    const detected = detectUpdateSource({
      platform: "linux",
      env: { PATH: path.dirname(manager) },
      argv: ["node", entry],
      run: npmRunner(prefix, globalRoot)
    });

    assert.equal(detected.source, null);
    assert.match(detected.error ?? "", /persistent|package/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("self-update rejects PATH shadowing from a different installed package", onPlatforms("linux", "darwin"), () => {
  const root = createTempDir("agent-infra-self-update-shadow-");
  try {
    const prefix = path.join(root, "prefix");
    const globalRoot = path.join(prefix, "node_modules");
    const { entry } = makePackage(globalRoot);
    const other = makePackage(path.join(root, "other"));
    fs.chmodSync(other.entry, 0o755);
    const managerHome = path.join(prefix, "bin");
    const manager = path.join(managerHome, "npm");
    writeFile(manager, "fixture\n", 0o755);
    const alias = path.join(managerHome, "ai");
    fs.symlinkSync(other.entry, alias);
    const detected = detectUpdateSource({
      platform: "linux",
      env: { PATH: managerHome },
      argv: ["node", entry],
      run: npmRunner(prefix, globalRoot)
    });

    assert.equal(detected.source, null);
    assert.match(detected.error ?? "", /shadowing|ai/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("self-update refuses when npm and Homebrew both claim the package", onPlatforms("linux", "darwin"), () => {
  const root = createTempDir("agent-infra-self-update-dual-");
  try {
    const prefix = path.join(root, "prefix");
    const globalRoot = path.join(prefix, "node_modules");
    const { entry } = makePackage(globalRoot);
    const managerHome = path.join(prefix, "bin");
    const npm = path.join(managerHome, "npm");
    const brew = path.join(managerHome, "brew");
    writeFile(npm, "fixture\n", 0o755);
    writeFile(brew, "fixture\n", 0o755);
    const calls: string[][] = [];
    const detected = detectUpdateSource({
      platform: "linux",
      env: { PATH: managerHome },
      argv: ["node", entry],
      run: (command) => {
        calls.push([...command]);
        const args = command.slice(1).join(" ");
        if (command[0] && sameTestPath(command[0], npm) && args === "prefix --global") return { status: 0, stdout: `${prefix}\n` };
        if (command[0] && sameTestPath(command[0], npm) && args === "root --global") return { status: 0, stdout: `${globalRoot}\n` };
        if (command[0] && sameTestPath(command[0], brew) && args === "--prefix") return { status: 0, stdout: `${prefix}\n` };
        if (command[0] && sameTestPath(command[0], brew) && args === "--prefix agent-infra") return { status: 0, stdout: `${prefix}\n` };
        return { status: 0, stderr: "" };
      }
    });

    assert.equal(detected.source, null);
    assert.match(detected.error ?? "", /Multiple package managers/i);
    assert.equal(calls.some((call) => call[1] === "update" || call[1] === "upgrade"), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("self-update fails closed when no package manager is on PATH", onPlatforms("linux", "darwin"), () => {
  const root = createTempDir("agent-infra-self-update-no-manager-");
  try {
    const { entry } = makePackage(path.join(root, "prefix", "node_modules"));
    const calls: string[][] = [];
    const detected = detectUpdateSource({
      platform: "linux",
      env: { PATH: path.join(root, "empty") },
      argv: ["node", entry],
      run: (command) => {
        calls.push([...command]);
        return { status: 0, stdout: "" };
      }
    });

    assert.equal(detected.source, null);
    assert.equal(calls.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("self-update refuses a manager that disappears after probing", onPlatforms("linux", "darwin"), () => {
  const root = createTempDir("agent-infra-self-update-drift-");
  try {
    const prefix = path.join(root, "prefix");
    const globalRoot = path.join(prefix, "node_modules");
    const { entry } = makePackage(globalRoot);
    const manager = path.join(prefix, "bin", "npm");
    writeFile(manager, "fixture\n", 0o755);
    const calls: string[][] = [];
    const code = cmdUpdate({
      platform: "linux",
      env: { PATH: path.dirname(manager) },
      argv: ["node", entry],
      run: (command) => {
        calls.push([...command]);
        const args = command.slice(1).join(" ");
        if (args === "prefix --global") {
          fs.unlinkSync(manager);
          return { status: 0, stdout: `${prefix}\n` };
        }
        if (args === "root --global") return { status: 0, stdout: `${globalRoot}\n` };
        return { status: 0, stderr: "" };
      }
    });

    assert.equal(code, 1);
    assert.equal(calls.some((call) => call[1] === "update"), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test("self-update returns 1 for manager signal and spawn failures", onPlatforms("linux", "darwin"), () => {
  for (const failure of [
    { signal: "SIGTERM" as NodeJS.Signals },
    { error: new Error("spawn failed") }
  ]) {
    const root = createTempDir("agent-infra-self-update-run-failure-");
    try {
      const prefix = path.join(root, "prefix");
      const globalRoot = path.join(prefix, "node_modules");
      const { entry } = makePackage(globalRoot);
      const manager = path.join(prefix, "bin", "npm");
      writeFile(manager, "fixture\n", 0o755);
      const code = cmdUpdate({
        platform: "linux",
        env: { PATH: path.dirname(manager) },
        argv: ["node", entry],
        run: (command) => {
          const args = command.slice(1).join(" ");
          if (args === "prefix --global") return { status: 0, stdout: `${prefix}\n` };
          if (args === "root --global") return { status: 0, stdout: `${globalRoot}\n` };
          return { status: null, ...failure };
        }
      });

      assert.equal(code, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});
