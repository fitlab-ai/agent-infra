import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";

import { createTempDir, CLI_PATH, INTERNAL_CLI_PATH, cliArgs, envWithPrependedPath, escapeRegExp, exists, filePath, read, supportsPosixModeBits, writeNodeCommandShim } from "../../helpers.ts";
import { AGENT_CLIENT_IDS } from "../../../lib/agent-clients/types.ts";

type InitConfig = {
  project: string;
  org: string;
  platform: { type: string };
  templateVersion: string;
  skills: { sources: { type: string; path: string }[]; registrations: { name: string; type: "project" | "local"; path: string }[] };
  templates?: { sources: { type: string; path: string }[] };
  branchPrefix?: string;
  source?: string;
  sandbox: { engine: unknown };
  labels: unknown;
  files: { managed: string[]; merged: string[]; ejected: string[] };
};
type UpdatedConfig = { platform: { type: string }; sandbox: unknown; labels: unknown; files: { managed: string[]; merged: string[] } };
type SyncedConfig = { files: { managedBaselines: Record<string, string> } };
type SyncReport = { error?: undefined; templateRoot: string } | { error: string; templateRoot?: never };
type SyncModule = { syncTemplates: (projectRoot: string, templateRootOverride?: string) => unknown };

const PLATFORM_DEFAULT_ENGINES: Partial<Record<NodeJS.Platform, string>> = {
  linux: "native",
  darwin: "colima",
  win32: "wsl2"
};
const CURRENT_PLATFORM = os.platform();
const DEFAULT_SANDBOX_ENGINE = PLATFORM_DEFAULT_ENGINES[CURRENT_PLATFORM] ?? null;
const ENGINE_NL = DEFAULT_SANDBOX_ENGINE ? "\n" : "";

const CANONICAL_AGENT_CLIENTS = AGENT_CLIENT_IDS.map((id) => ({
  id,
  enabled: true,
  installInSandbox: true
}));

void test("bootstrap CLI files exist", () => {
  assert.ok(exists("install.sh"), "install.sh should exist");
  assert.ok(exists("bin/cli.ts"), "bin/cli.ts (node) should exist");
  assert.ok(exists("bin/internal-cli.ts"), "bin/internal-cli.ts should exist");

  const installSh = read("install.sh");
  assert.match(installSh, /npm install/);
  assert.match(installSh, /@fitlab-ai\/agent-infra/);

  const nodeCli = read("bin/cli.ts");
  assert.match(nodeCli, /agent-infra/);
  assert.match(nodeCli, /sandbox/);

  if (supportsPosixModeBits()) {
    const nodeStats = fs.statSync(CLI_PATH);
    const internalStats = fs.statSync(INTERNAL_CLI_PATH);
    assert.ok(nodeStats.mode & 0o111, "bin/cli.ts should be executable");
    assert.ok(internalStats.mode & 0o111, "bin/internal-cli.ts should be executable");
  } else {
    const output = execFileSync(process.execPath, cliArgs("version"), {
      encoding: "utf8"
    });
    assert.match(output, /^agent-infra v/);
  }
});

void test("cli version output stays in sync with package.json", () => {
  const pkg = JSON.parse(read("package.json")) as { version: string };
  const output = execFileSync(process.execPath, cliArgs("version"), {
    encoding: "utf8"
  });

  assert.equal(output.trim(), `agent-infra v${pkg.version}`);
});

void test("cli version raw output returns the bare version string", () => {
  const pkg = JSON.parse(read("package.json")) as { version: string };
  const output = execFileSync(process.execPath, cliArgs("version", "--raw"), {
    encoding: "utf8"
  });

  assert.equal(output.trim(), `v${pkg.version}`);
});

void test("cli usage header includes version (help and bare)", () => {
  const pkg = JSON.parse(read("package.json")) as { version: string };
  const expected = new RegExp(`^agent-infra v${escapeRegExp(pkg.version)} - bootstrap`);

  for (const args of [["help"], []]) {
    const output = execFileSync(process.execPath, cliArgs(...args), {
      encoding: "utf8"
    });

    assert.match(output.split("\n")[0] ?? "", expected);
  }
});

void test("cli usage lists top-level command aliases (help and bare)", () => {
  for (const args of [["help"], []]) {
    const output = execFileSync(process.execPath, cliArgs(...args), {
      encoding: "utf8"
    });

    assert.match(output, /^\s+sandbox, s\s+Manage Docker-based AI sandboxes/m);
    assert.match(output, /^\s+task, t\s+Read-only views/m);
  }
});

void test("cli usage keeps alias command descriptions aligned", () => {
  const output = execFileSync(process.execPath, cliArgs("help"), {
    encoding: "utf8"
  });
  const rows = [
    ["merge", "Merge tasks"],
    ["sandbox, s", "Manage Docker-based AI sandboxes"],
    ["task, t", "Read-only views"],
    ["sync", "Update seed files"]
  ] as const;
  const descriptionColumns = rows.map(([command, description]) => {
    const line = output.split("\n").find((candidate) => candidate.trimStart().startsWith(command));
    assert.ok(line, `Expected command row for ${command}`);
    return line.indexOf(description);
  });

  assert.equal(new Set(descriptionColumns).size, 1);
});

void test("cli unknown command prints versioned usage and exits 1", () => {
  const pkg = JSON.parse(read("package.json")) as { version: string };
  const result = spawnSync(process.execPath, cliArgs("definitely-not-a-real-command"), {
    encoding: "utf8"
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /^Unknown command: definitely-not-a-real-command/);
  assert.match(
    result.stdout.split("\n")[0] ?? "",
    new RegExp(`^agent-infra v${escapeRegExp(pkg.version)} - bootstrap`)
  );
});

void test("cli single-letter aliases dispatch to the full top-level commands", () => {
  const cases = [
    ["s", "sandbox", /Usage: ai sandbox <command> \[options\]/],
    ["t", "task", /Usage: ai task <command> \[options\]/]
  ] as const;

  for (const [alias, fullCommand, usage] of cases) {
    const aliasResult = spawnSync(process.execPath, cliArgs(alias, "--help"), {
      encoding: "utf8"
    });
    const fullResult = spawnSync(process.execPath, cliArgs(fullCommand, "--help"), {
      encoding: "utf8"
    });

    assert.equal(aliasResult.status, fullResult.status);
    assert.equal(aliasResult.stderr, fullResult.stderr);
    assert.match(aliasResult.stdout, usage);
  }
});

void test("cli aliases do not change unknown command reporting", () => {
  for (const command of ["x", "constructor"]) {
    const result = spawnSync(process.execPath, cliArgs(command), {
      encoding: "utf8"
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`^Unknown command: ${escapeRegExp(command)}`));
  }
});

void test("cli --version and -v match the default version command output", () => {
  const expected = execFileSync(process.execPath, cliArgs("version"), {
    encoding: "utf8"
  });

  for (const flag of ["--version", "-v"]) {
    const output = execFileSync(process.execPath, cliArgs(flag), {
      encoding: "utf8"
    });

    assert.equal(output, expected);
  }
});

void test("cli does not intercept --version after a subcommand", () => {
  const pkg = JSON.parse(read("package.json")) as { version: string };
  const result = spawnSync(process.execPath, cliArgs("sandbox", "--version"), {
    encoding: "utf8"
  });

  assert.notEqual(result.stdout.trim(), `agent-infra v${pkg.version}`);
});

void test("agent-infra init generates seed files in a temp directory", () => {
  const tmpDir = createTempDir("ai-collab-test-");

  try {
    const output = execFileSync(process.execPath, cliArgs("init"), {
      cwd: tmpDir,
      input: `testproj\ntestorg\n\n${ENGINE_NL}\n\n\n`,
      encoding: "utf8"
    });

    const config = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".agents", ".airc.json"), "utf8")
    ) as InitConfig;
    assert.equal(config.project, "testproj");
    assert.equal(config.org, "testorg");
    assert.deepEqual(config.platform, { type: "github" });
    assert.equal(config.templateVersion, `v${(JSON.parse(read("package.json")) as { version: string }).version}`);
    assert.ok(!("templateSource" in config), "init should not generate templateSource");
    assert.ok(!("templates" in config), "blank template sources should not generate templates config");
    assert.deepEqual(config.skills, { sources: [], registrations: [] });
    assert.ok(!config.branchPrefix, "branchPrefix should not exist");
    assert.ok(!config.source, "consumer projects should not have source: self");
    assert.match(output, /npm install -g @fitlab-ai\/agent-infra/);
    assert.ok(fs.existsSync(path.join(tmpDir, ".agents/scripts/lib/agent-infra-package.js")));
    assert.equal(
      (JSON.parse(fs.readFileSync(path.join(tmpDir, ".agents/scripts/package.json"), "utf8")) as { type: string }).type,
      "module",
      ".agents/scripts should be an ESM package boundary"
    );
    assert.deepEqual(config.sandbox, {
      engine: DEFAULT_SANDBOX_ENGINE ? { [CURRENT_PLATFORM]: DEFAULT_SANDBOX_ENGINE } : null,
      runtimes: ["node22"],
      tools: { ids: ["agent-infra"], definitions: {} },
      refreshIntervalDays: 7,
      dockerfile: null,
      vm: { cpu: null, memory: null, disk: null }
    }, "init should generate default sandbox config");
    assert.deepEqual(config.labels, { in: {} }, "init should generate empty labels.in defaults");
    assert.ok(
      config.files.managed.includes(".git-hooks/check-version-format.sh"),
      ".git-hooks/check-version-format.sh should be managed"
    );
    assert.ok(config.files.managed.includes(".agents/scripts/"), ".agents/scripts/ should be managed");
    assert.ok(config.files.managed.includes(".agents/hooks/"), ".agents/hooks/ should be managed");
    assert.ok(config.files.managed.includes(".codex/hooks.json"), ".codex/hooks.json should be managed");
    assert.ok(!config.files.managed.includes(".editorconfig"), ".editorconfig should not be managed");
    assert.ok(!config.files.merged.includes(".mailmap"), ".mailmap should not be merged");
    [
      "**/test.*",
      "**/test-integration.*",
      "**/release.*",
      "**/upgrade-dependency.*",
      ".agents/skills/test/SKILL.*",
      ".agents/skills/test-integration/SKILL.*",
      ".agents/skills/release/SKILL.*",
      ".agents/skills/upgrade-dependency/SKILL.*"
    ].forEach((pattern) => {
      assert.ok(
        config.files.merged.includes(pattern),
        `init should generate merged pattern ${pattern}`
      );
    });

    assert.ok(
      fs.existsSync(path.join(tmpDir, ".agents/skills/update-agent-infra/SKILL.md")),
      "skill should be installed"
    );
    assert.ok(
      fs.existsSync(path.join(tmpDir, ".agents/skills/update-agent-infra/scripts/package.json")),
      "skill scripts package.json should be installed"
    );
    assert.ok(
      fs.existsSync(path.join(tmpDir, ".agents/skills/update-agent-infra/scripts/sync-templates.js")),
      "skill sync script should be installed"
    );
    assert.ok(
      fs.existsSync(path.join(tmpDir, ".claude/commands/update-agent-infra.md")),
      "claude command should be installed"
    );
    assert.ok(
      !fs.existsSync(path.join(tmpDir, ".codex/commands/testproj-update-agent-infra.md")),
      "codex prompt adapter should not be installed"
    );
    assert.ok(
      !fs.existsSync(path.join(tmpDir, ".codex/scripts/install-prompts.sh")),
      "codex prompt sync script should not be installed"
    );
    assert.ok(
      !fs.existsSync(path.join(tmpDir, ".codex/prompts/testproj-update-agent-infra.md")),
      "codex prompt should not be synced to the global dir"
    );
    assert.ok(
      fs.existsSync(path.join(tmpDir, ".opencode/commands/update-agent-infra.md")),
      "opencode command should be installed"
    );

    const skill = fs.readFileSync(
      path.join(tmpDir, ".agents/skills/update-agent-infra/SKILL.md"), "utf8"
    );
    assert.doesNotMatch(skill, /\{\{project\}\}/, "skill should not contain unrendered {{project}}");
    assert.doesNotMatch(skill, /\{\{org\}\}/, "skill should not contain unrendered {{org}}");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("agent-infra init prompts with platform-specific sandbox engine choices", () => {
  const initSource = read("lib/init.js");

  assert.match(initSource, /const PLATFORM_DEFAULT_ENGINES = Object\.freeze\(\{/);
  assert.match(initSource, /linux:\s*'native'/);
  assert.match(initSource, /darwin:\s*'colima'/);
  assert.match(initSource, /win32:\s*'wsl2'/);
  assert.match(initSource, /enginesForPlatform\(currentPlatform\)/);
  assert.match(initSource, /left === defaultEngine/);
  assert.match(initSource, /`Sandbox engine \(\$\{currentPlatform\}\)`/);
});

void test("agent-infra init accepts the canonical demo platform context at the CLI boundary", () => {
  const tmpDir = createTempDir("ai-collab-demo-platform-");
  try {
    execFileSync(process.execPath, cliArgs("init"), {
      cwd: tmpDir,
      input: ["testproj", "testorg", "", "", "", "", "", ""].join("\n") + "\n",
      encoding: "utf8",
      env: { ...process.env, AGENT_INFRA_DEMO_PLATFORM: "linux" }
    });
    const config = JSON.parse(fs.readFileSync(path.join(tmpDir, ".agents", ".airc.json"), "utf8")) as InitConfig;
    assert.deepEqual(config.sandbox.engine, { linux: "native" });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("agent-infra init accepts a custom platform selected from the menu", () => {
  const tmpDir = createTempDir("ai-collab-test-");

  try {
    const output = execFileSync(process.execPath, cliArgs("init"), {
      cwd: tmpDir,
      input: `testproj\ntestorg\n\n${ENGINE_NL}3\nmy-platform\n\n\n`,
      stdio: "pipe",
      encoding: "utf8"
    });

    const config = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".agents", ".airc.json"), "utf8")
    ) as InitConfig;
    assert.deepEqual(config.platform, { type: "my-platform" });
    assert.match(
      output,
      /Custom platform 'my-platform' selected\. Built-in templates are only complete for github;/,
      "init should warn when built-in templates do not fully support the selected custom platform"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("agent-infra init supports a first-class platform-free strategy", () => {
  const tmpDir = createTempDir("ai-collab-none-platform-");

  try {
    execFileSync(process.execPath, cliArgs("init"), {
      cwd: tmpDir,
      input: `testproj\ntestorg\n\n${ENGINE_NL}none\n\n\n`,
      stdio: "pipe"
    });

    const config = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".agents", ".airc.json"), "utf8")
    ) as InitConfig;
    assert.deepEqual(config.platform, { type: "none" });
    assert.ok(!fs.existsSync(path.join(tmpDir, ".github")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("agent-infra init remains compatible with direct platform input", () => {
  const tmpDir = createTempDir("ai-collab-test-");

  try {
    execFileSync(process.execPath, cliArgs("init"), {
      cwd: tmpDir,
      input: `testproj\ntestorg\n\n${ENGINE_NL}github\n\n\n`,
      stdio: "pipe"
    });

    const config = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".agents", ".airc.json"), "utf8")
    ) as InitConfig;
    assert.deepEqual(config.platform, { type: "github" });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("agent-infra init warns when a custom platform is entered directly", () => {
  const tmpDir = createTempDir("ai-collab-test-");

  try {
    const output = execFileSync(process.execPath, cliArgs("init"), {
      cwd: tmpDir,
      input: `testproj\ntestorg\n\n${ENGINE_NL}gitea\n\n\n`,
      stdio: "pipe",
      encoding: "utf8"
    });

    const config = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".agents", ".airc.json"), "utf8")
    ) as InitConfig;
    assert.deepEqual(config.platform, { type: "gitea" });
    assert.match(
      output,
      /Custom platform 'gitea' selected\. Built-in templates are only complete for github;/,
      "init should warn when an unlisted platform is accepted through direct input"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("agent-infra init records an optional external template source for any platform", () => {
  const tmpDir = createTempDir("ai-collab-init-template-source-");

  try {
    execFileSync(process.execPath, cliArgs("init"), {
      cwd: tmpDir,
      input: `testproj\ntestorg\n\n${ENGINE_NL}github\n\n~/private-templates\n\n`,
      stdio: "pipe"
    });

    const config = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".agents", ".airc.json"), "utf8")
    ) as InitConfig;

    assert.deepEqual(config.platform, { type: "github" });
    assert.deepEqual(config.templates, {
      sources: [{ type: "local", path: "~/private-templates" }]
    });
    assert.ok(!("templateSource" in config), "init should not generate legacy templateSource");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("agent-infra init omits optional source config when source prompts are blank", () => {
  const tmpDir = createTempDir("ai-collab-init-template-source-blank-");

  try {
    execFileSync(process.execPath, cliArgs("init"), {
      cwd: tmpDir,
      input: `testproj\ntestorg\n\n${ENGINE_NL}gitea\n\n\n`,
      stdio: "pipe"
    });

    const config = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".agents", ".airc.json"), "utf8")
    ) as InitConfig;

    assert.deepEqual(config.platform, { type: "gitea" });
    assert.ok(!("templates" in config), "blank template source should not generate templates config");
    assert.deepEqual(config.skills, { sources: [], registrations: [] });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("agent-infra init records optional external skill sources", () => {
  const tmpDir = createTempDir("ai-collab-init-skill-source-");

  try {
    execFileSync(process.execPath, cliArgs("init"), {
      cwd: tmpDir,
      input: `testproj\ntestorg\n\n${ENGINE_NL}github\n\n\n~/private-skills, ~/team-skills\n`,
      stdio: "pipe"
    });

    const config = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".agents", ".airc.json"), "utf8")
    ) as InitConfig;

    assert.deepEqual(config.skills, {
      sources: [
        { type: "local", path: "~/private-skills" },
        { type: "local", path: "~/team-skills" }
      ],
      registrations: []
    });
    assert.ok(!("templates" in config), "blank template source should not generate templates config");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("installed sync-templates.js executes inside a type=module project", () => {
  const tmpDir = createTempDir("ai-collab-esm-");

  try {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "esm-project", type: "module" }, null, 2) + "\n",
      "utf8"
    );

    execFileSync(process.execPath, cliArgs("init"), {
      cwd: tmpDir,
      input: `esmproj\nesmorg\n\n${ENGINE_NL}\n\n\n`,
      stdio: "pipe"
    });
    assert.equal(
      (JSON.parse(fs.readFileSync(path.join(tmpDir, "package.json"), "utf8")) as { type: string }).type,
      "module",
      "package.json should remain an ESM package after init"
    );
    const pathBinDir = path.join(tmpDir, ".path-bin");
    const packageRoot = path.join(
      pathBinDir,
      "node_modules",
      "@fitlab-ai",
      "agent-infra"
    );
    const localTemplateRoot = path.join(packageRoot, "templates");
    fs.mkdirSync(localTemplateRoot, { recursive: true });
    fs.writeFileSync(
      path.join(packageRoot, "package.json"),
      JSON.stringify({ name: "@fitlab-ai/agent-infra", version: "0.0.0-test" }, null, 2) + "\n",
      "utf8"
    );
    fs.mkdirSync(path.join(packageRoot, "bin"), { recursive: true });
    fs.writeFileSync(path.join(packageRoot, "bin", "cli.js"), "console.log('ai');\n", {
      encoding: "utf8",
      mode: 0o755
    });
    fs.writeFileSync(path.join(localTemplateRoot, "README.md"), "Hello {{project}}\n", "utf8");
    fs.mkdirSync(pathBinDir, { recursive: true });
    if (process.platform === "win32") {
      writeNodeCommandShim(path.join(pathBinDir, "ai"), path.join(packageRoot, "bin", "cli.js"));
    } else {
      fs.symlinkSync(path.join(packageRoot, "bin", "cli.js"), path.join(pathBinDir, "ai"));
    }
    fs.writeFileSync(
      path.join(tmpDir, ".agents", ".airc.json"),
      JSON.stringify({
        ...(JSON.parse(fs.readFileSync(path.join(tmpDir, ".agents", ".airc.json"), "utf8")) as Record<string, unknown>),
        files: {
          managed: ["README.md"],
          merged: [],
          ejected: []
        }
      }, null, 2) + "\n",
      "utf8"
    );

    const output = execFileSync(
      process.execPath,
      [path.join(".agents", "skills", "update-agent-infra", "scripts", "sync-templates.js")],
      {
        cwd: tmpDir,
        encoding: "utf8",
        env: envWithPrependedPath(process.env, pathBinDir)
      }
    );
    const report = JSON.parse(output) as SyncReport;

    assert.ok(!report.error, "sync-templates.js should run without ESM loader errors");
    assert.equal(report.templateRoot!.replace(/\\/g, "/"), fs.realpathSync(localTemplateRoot).replace(/\\/g, "/"));
    assert.equal(fs.readFileSync(path.join(tmpDir, "README.md"), "utf8"), "Hello esmproj\n");
    assert.ok(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "update-agent-infra", "scripts", "sync-templates.js")
      ),
      "sync-templates.js should be installed into the ESM project"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("installed package helper executes inside a CommonJS project", () => {
  const tmpDir = createTempDir("ai-collab-cjs-helper-");

  try {
    execFileSync(process.execPath, cliArgs("init"), {
      cwd: tmpDir,
      input: `cjsproj\ncjsorg\n\n${ENGINE_NL}\n\n\n`,
      stdio: "pipe"
    });

    const helper = path.join(tmpDir, ".agents", "scripts", "lib", "agent-infra-package.js");
    const result = spawnSync(
      process.execPath,
      [
          "--input-type=module",
          "--eval",
        `import { formatAgentInfraPackageError } from ${JSON.stringify(pathToFileURL(helper).href)}; console.log(typeof formatAgentInfraPackageError);`
      ],
      { cwd: tmpDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "function");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("GitHub init full sync installs lifecycle workflows in the downstream project", async () => {
  const tmpDir = createTempDir("ai-collab-github-lifecycle-init-");

  try {
    execFileSync(process.execPath, cliArgs("init"), {
      cwd: tmpDir,
      input: `lifecycleproj\nlifecycleorg\n\n${ENGINE_NL}github\n\n\n`,
      stdio: "pipe"
    });

    const syncPath = path.join(tmpDir, ".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const syncModule = await import(`${pathToFileURL(syncPath).href}?v=${Date.now()}`) as SyncModule;
    syncModule.syncTemplates(tmpDir, filePath("templates"));

    const lifecycleWorkflows = ["metadata-sync.yml", "pr-label.yml", "status-label.yml"];
    for (const workflow of lifecycleWorkflows) {
      assert.equal(
        fs.readFileSync(path.join(tmpDir, ".github/workflows", workflow), "utf8"),
        read(path.join("templates/.github/workflows", workflow))
      );
    }
    assert.ok(fs.existsSync(path.join(tmpDir, ".github/scripts/sync-labels-to-set.sh")));

    const config = JSON.parse(fs.readFileSync(path.join(tmpDir, ".agents/.airc.json"), "utf8")) as SyncedConfig;
    const baselineTargets = Object.keys(config.files.managedBaselines);
    for (const workflow of lifecycleWorkflows) {
      assert.ok(baselineTargets.includes(`.github/workflows/${workflow}`));
    }
    assert.ok(baselineTargets.some((target) => target.startsWith(".claude/commands/")));
    assert.ok(baselineTargets.includes(".codex/hooks.json"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("non-GitHub init full sync excludes GitHub lifecycle workflows", async () => {
  const tmpDir = createTempDir("ai-collab-custom-lifecycle-init-");

  try {
    execFileSync(process.execPath, cliArgs("init"), {
      cwd: tmpDir,
      input: `lifecycleproj\nlifecycleorg\n\n${ENGINE_NL}gitea\n\n\n`,
      stdio: "pipe"
    });

    const syncPath = path.join(tmpDir, ".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const syncModule = await import(`${pathToFileURL(syncPath).href}?v=${Date.now()}`) as SyncModule;
    syncModule.syncTemplates(tmpDir, filePath("templates"));

    assert.ok(!fs.existsSync(path.join(tmpDir, ".github")));
    const config = JSON.parse(fs.readFileSync(path.join(tmpDir, ".agents/.airc.json"), "utf8")) as SyncedConfig;
    const baselineTargets = Object.keys(config.files.managedBaselines);
    assert.ok(baselineTargets.some((target) => target.startsWith(".claude/commands/")));
    assert.ok(baselineTargets.includes(".codex/hooks.json"));
    for (const baseline of Object.values(config.files.managedBaselines)) {
      assert.match(String(baseline), /^sha256:[a-f0-9]{64}$/);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("build output is up-to-date", () => {
  const artifact = filePath("dist/lib/sandbox/tool-types.js");
  const before = fs.statSync(artifact, { bigint: true });
  execFileSync(process.execPath, [filePath("scripts/build-inline.js"), "--check"], {
    encoding: "utf8"
  });
  assert.equal(fs.statSync(artifact, { bigint: true }).mtimeNs, before.mtimeNs);
});

void test("agent-infra init rejects invalid input", () => {
  const cases = [
    { input: 'demo"x\\ntestorg\\n\\n\\n', desc: "project name with quote" },
    { input: 'testproj\\ntestorg\\nbad-lang\\n\\n', desc: "unsupported language" },
    { input: `testproj\\ntestorg\\n\\n${ENGINE_NL}bad platform\\n`, desc: "invalid platform type" }
  ];

  cases.forEach(({ input, desc }) => {
    const tmpDir = createTempDir("ai-collab-test-");

    try {
      assert.throws(() => {
        execFileSync(process.execPath, cliArgs("init"), {
          cwd: tmpDir,
          input: input.replace(/\\n/g, "\n"),
          stdio: "pipe"
        });
      }, `should reject: ${desc}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

void test("agent-infra sync refreshes seed files and syncs file registry", async () => {
  const tmpDir = createTempDir("ai-collab-update-");
  const config = {
    version: "0.1.0",
    project: "seedproj",
    org: "seedorg",
    language: "zh-CN",
    agentClients: CANONICAL_AGENT_CLIENTS,
    templateVersion: "stale",
    files: {
      managed: [],
      merged: [],
      ejected: []
    }
  };

  try {
    fs.mkdirSync(path.join(tmpDir, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".agents", ".airc.json"),
      JSON.stringify(config, null, 2) + "\n",
      "utf8"
    );
    fs.mkdirSync(path.join(tmpDir, ".agents", "skills", "update-agent-infra"), {
      recursive: true
    });
    fs.writeFileSync(
      path.join(tmpDir, ".agents", "skills", "update-agent-infra", "SKILL.md"),
      "stale skill\n",
      "utf8"
    );
    fs.mkdirSync(path.join(tmpDir, ".agents", "skills", "update-agent-infra", "scripts"), {
      recursive: true
    });
    fs.writeFileSync(
      path.join(tmpDir, ".agents", "skills", "update-agent-infra", "scripts", "sync-templates.cjs"),
      "legacy script\n",
      "utf8"
    );

    const output = execFileSync(process.execPath, cliArgs("sync"), {
      cwd: tmpDir,
      stdio: "pipe",
      encoding: "utf8"
    });

    assert.match(output, /Seed files synced successfully!/);

    const updated = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".agents", ".airc.json"), "utf8")
    ) as UpdatedConfig;
    assert.deepEqual(updated.platform, { type: "github" }, "update should backfill default platform config");
    assert.deepEqual(updated.sandbox, {
      engine: null,
      runtimes: ["node22"],
      tools: { ids: ["agent-infra"], definitions: {} },
      refreshIntervalDays: 7,
      dockerfile: null,
      vm: { cpu: null, memory: null, disk: null }
    }, "update should backfill default sandbox config");
    assert.deepEqual(updated.labels, { in: {} }, "update should backfill empty labels.in defaults");
    assert.ok(updated.files.managed.includes(".git-hooks/check-version-format.sh"));
    assert.ok(updated.files.managed.includes(".agents/skills/"));
    assert.ok(updated.files.managed.includes(".codex/hooks.json"));
    assert.ok(updated.files.merged.includes("**/test.*"));

    const skill = fs.readFileSync(
      path.join(tmpDir, ".agents", "skills", "update-agent-infra", "SKILL.md"),
      "utf8"
    );
    assert.notEqual(skill, "stale skill\n");
    assert.match(skill, /ai sync/);
    assert.doesNotMatch(skill, /\{\{project\}\}/);
    assert.doesNotMatch(skill, /\{\{org\}\}/);
    assert.ok(
      fs.existsSync(path.join(tmpDir, ".agents", "skills", "update-agent-infra", "scripts", "sync-templates.js"))
    );
    assert.equal(
      (JSON.parse(fs.readFileSync(path.join(tmpDir, ".agents", "scripts", "package.json"), "utf8")) as { type: string }).type,
      "module",
      ".agents/scripts should be refreshed as an ESM package boundary"
    );
    assert.ok(
      fs.existsSync(path.join(tmpDir, ".agents", "skills", "update-agent-infra", "scripts", "sync-templates.cjs"))
    );

    assert.ok(
      fs.existsSync(path.join(tmpDir, ".claude", "commands", "update-agent-infra.md"))
    );
    assert.ok(
      fs.existsSync(path.join(tmpDir, ".opencode", "commands", "update-agent-infra.md"))
    );

    const syncPath = path.join(tmpDir, ".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const syncModule = await import(`${pathToFileURL(syncPath).href}?v=${Date.now()}`) as SyncModule;
    syncModule.syncTemplates(tmpDir, filePath("templates"));
    for (const workflow of ["metadata-sync.yml", "pr-label.yml", "status-label.yml"]) {
      assert.ok(fs.existsSync(path.join(tmpDir, ".github/workflows", workflow)));
    }
    const synced = JSON.parse(fs.readFileSync(path.join(tmpDir, ".agents/.airc.json"), "utf8")) as SyncedConfig;
    const baselineTargets = Object.keys(synced.files.managedBaselines);
    assert.ok(baselineTargets.includes(".github/workflows/metadata-sync.yml"));
    assert.ok(baselineTargets.includes(".codex/hooks.json"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("agent-infra sync rejects legacy sandbox client tools without rewriting config", () => {
  const tmpDir = createTempDir("ai-collab-update-sandbox-tools-");
  const config = {
    project: "seedproj",
    org: "seedorg",
    language: "en",
    templateVersion: "stale",
    agentClients: CANONICAL_AGENT_CLIENTS,
    files: {
      managed: [],
      merged: [],
      ejected: []
    },
    sandbox: {
      engine: null,
      runtimes: ["node22"],
      tools: { ids: ["agent-infra", "opencode"], definitions: {} },
      dockerfile: null,
      vm: { cpu: null, memory: null, disk: null }
    }
  };

  try {
    fs.mkdirSync(path.join(tmpDir, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".agents", ".airc.json"),
      JSON.stringify(config, null, 2) + "\n",
      "utf8"
    );

    const before = JSON.stringify(config, null, 2) + "\n";
    const result = spawnSync(process.execPath, cliArgs("sync"), {
      cwd: tmpDir,
      encoding: "utf8"
    });
    assert.notEqual(result.status, 0);
    assert.equal(result.stderr.includes("INVALID_AGENT_CLIENTS"), true);
    assert.equal(fs.readFileSync(path.join(tmpDir, ".agents", ".airc.json"), "utf8"), before);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("agent-infra sync requires .agents/.airc.json", () => {
  const tmpDir = createTempDir("ai-collab-update-");

  try {
    assert.throws(() => {
      execFileSync(process.execPath, cliArgs("sync"), {
        cwd: tmpDir,
        stdio: "pipe"
      });
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
