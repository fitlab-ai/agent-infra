import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createTempDir, taskWorkspaceProject, taskWorkspaceRoot } from "../../../helpers.ts";

const TEMPLATES_SKILLS = path.resolve(process.cwd(), "templates/.agents/skills");

void test("all direct alloc-class SKILLs invoke task-short-id.js alloc inside execution steps", () => {
  const skills = ["import-issue", "import-codescan", "import-dependabot"];
  for (const skill of skills) {
    for (const lang of ["en", "zh-CN"]) {
      const file = path.join(TEMPLATES_SKILLS, skill, `SKILL.${lang}.md`);
      const content = fs.readFileSync(file, "utf8");
      const matches = content.match(/node \.agents\/scripts\/task-short-id\.js alloc/g);
      assert.ok(
        matches && matches.length >= 1,
        `${skill}/${lang}: missing alloc call`
      );
    }
  }
});

void test("migrated lifecycle SKILL templates invoke their typed completion command", () => {
  const intents = {
    "complete-task": "complete",
    "cancel-task": "cancel",
    "block-task": "block",
    "close-codescan": "close-codescan",
    "close-dependabot": "close-dependabot",
    "restore-task": "restore"
  } as const;
  for (const [skill, intent] of Object.entries(intents)) {
    for (const lang of ["en", "zh-CN"]) {
      const file = path.join(TEMPLATES_SKILLS, skill, `SKILL.${lang}.md`);
      const content = fs.readFileSync(file, "utf8");
      const command = skill === "complete-task" ? "task-finalization" : "task-lifecycle";
      assert.match(content, new RegExp(`agent-infra-internal ${command} \\{task-id\\} ${intent}`));
    }
  }
});

void test("migrated runtime SKILLs invoke the same typed completion intents as templates", () => {
  const intents = {
    "complete-task": "complete", "cancel-task": "cancel", "block-task": "block",
    "close-codescan": "close-codescan", "close-dependabot": "close-dependabot", "restore-task": "restore"
  } as const;
  for (const [skill, intent] of Object.entries(intents)) {
    const content = fs.readFileSync(path.resolve(process.cwd(), ".agents", "skills", skill, "SKILL.md"), "utf8");
    const command = skill === "complete-task" ? "task-finalization" : "task-lifecycle";
    assert.match(content, new RegExp(`agent-infra-internal ${command} \\{task-id\\} ${intent}`));
  }
});

void test("restore-task templates declare restore through lifecycle", () => {
  for (const lang of ["en", "zh-CN"]) {
    const file = path.join(TEMPLATES_SKILLS, "restore-task", `SKILL.${lang}.md`);
    const content = fs.readFileSync(file, "utf8");
    assert.match(content, /agent-infra-internal task-lifecycle \{task-id\} restore/);
  }
});

const SCRIPT = path.resolve(
  process.cwd(),
  "templates/.agents/scripts/task-short-id.js"
);
const INTERNAL_CLI = path.resolve(process.cwd(), "bin/internal-cli.ts");

function mkTmp(): string {
  const root = createTempDir("tsid-");
  const git = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
  if (git.status !== 0) throw new Error(`git init failed: ${git.stderr}`);
  fs.mkdirSync(path.join(root, ".agents"), { recursive: true });
  fs.writeFileSync(path.join(root, ".agents", ".airc.json"), JSON.stringify({ project: taskWorkspaceProject(root) }));
  return root;
}

function mkTask(activeDir: string, taskId: string): string {
  const dir = path.join(activeDir, taskId);
  fs.mkdirSync(dir, { recursive: true });
  const taskMd = path.join(dir, "task.md");
  fs.writeFileSync(
    taskMd,
    `---\nid: ${taskId}\nbranch: x\n---\n# body\n`
  );
  return taskMd;
}

function run(
  args: string[],
  cwd: string = process.cwd()
): SpawnSyncReturns<string> {
  return spawnSync("node", [SCRIPT, ...args], { encoding: "utf8", cwd });
}

function runInternal(args: string[], cwd: string): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", INTERNAL_CLI, "task-short-id", ...args], {
    encoding: "utf8",
    cwd
  });
}

void test("internal task-short-id keeps option failure order and output channels", () => {
  const tmp = mkTmp();
  const active = path.join(tmp, "active");
  const result = runInternal([
    "list", "--verify", "--active-dir", active, "--active-dir", path.join(tmp, "other"), "--unknown"
  ], tmp);

  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), {
    status: "failed",
    changed: false,
    output: "",
    error: { code: "SHORT_ID_PAYLOAD_INVALID", message: "duplicate option '--active-dir'" }
  });
  assert.equal(result.stderr, "Usage: agent-infra-internal task-short-id <alloc|release|resolve|list> [argument] [--active-dir <path>] [--short-id-length <N>] [--verify]\n");
});

void test("internal list --verify uses the custom active directory", () => {
  const tmp = mkTmp();
  const active = path.join(tmp, "custom-active");
  fs.mkdirSync(active, { recursive: true });
  fs.writeFileSync(path.join(active, ".short-ids.json"), JSON.stringify({ version: 1, ids: {} }));

  const result = runInternal(["list", "--verify", "--active-dir", active, "--short-id-length", "1"], tmp);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { status: "no-op", changed: false, output: "", error: null });
  assert.equal(result.stderr, "");
});

// Tests that use the single-digit semantics (1, 2, …) explicitly request
// shortIdLength=1 to remain independent of the project default (now 2).
function runW1(args: string[]): SpawnSyncReturns<string> {
  return run([...args, "--short-id-length", "1"]);
}

// Tests that exercise the zero-padded default (01, 02, …) explicitly pin
// shortIdLength=2 to be robust against future default changes.
function runW2(args: string[]): SpawnSyncReturns<string> {
  return run([...args, "--short-id-length", "2"]);
}

void test("alloc and release reuse minimal free integer (shortIdLength=1)", () => {
  const tmp = mkTmp();
  const active = path.join(tmp, "active");
  fs.mkdirSync(active, { recursive: true });
  mkTask(active, "TASK-20250101-000001");
  mkTask(active, "TASK-20250101-000002");

  const r1 = runW1(["alloc", "TASK-20250101-000001", "--active-dir", active]);
  assert.equal(r1.status, 0);
  assert.equal(r1.stdout.trim(), "1");

  const r2 = runW1(["alloc", "TASK-20250101-000002", "--active-dir", active]);
  assert.equal(r2.status, 0);
  assert.equal(r2.stdout.trim(), "2");

  const r3 = runW1(["release", "TASK-20250101-000001", "--active-dir", active]);
  assert.equal(r3.status, 0);

  // Reallocating after release should reuse 1.
  const r4 = runW1(["alloc", "TASK-20250101-000001", "--active-dir", active]);
  assert.equal(r4.status, 0);
  assert.equal(r4.stdout.trim(), "1");
});

void test("alloc and release with default shortIdLength=2 emit zero-padded short ids", () => {
  const tmp = mkTmp();
  const active = path.join(tmp, "active");
  fs.mkdirSync(active, { recursive: true });
  const md1Path = mkTask(active, "TASK-20260101-000001");
  mkTask(active, "TASK-20260101-000002");
  const md1Before = fs.readFileSync(md1Path, "utf8");

  const r1 = runW2(["alloc", "TASK-20260101-000001", "--active-dir", active]);
  assert.equal(r1.status, 0);
  assert.equal(r1.stdout.trim(), "01");

  const r2 = runW2(["alloc", "TASK-20260101-000002", "--active-dir", active]);
  assert.equal(r2.status, 0);
  assert.equal(r2.stdout.trim(), "02");

  // The registry is the sole store of short ids; task.md never carries one.
  const registry = JSON.parse(fs.readFileSync(path.join(active, ".short-ids.json"), "utf8"));
  assert.deepEqual(registry.ids, {
    "01": "TASK-20260101-000001",
    "02": "TASK-20260101-000002"
  });
  // alloc must not touch task.md at all (AC-1): content is byte-identical.
  assert.equal(fs.readFileSync(md1Path, "utf8"), md1Before);

  // resolve accepts both zero-padded and non-padded bare forms.
  const hit = runW2(["resolve", "01", "--active-dir", active]);
  assert.equal(hit.status, 0);
  assert.equal(hit.stdout.trim(), "TASK-20260101-000001");

  const unpaddedHit = runW2(["resolve", "1", "--active-dir", active]);
  assert.equal(unpaddedHit.status, 0, `stderr=${unpaddedHit.stderr}`);
  assert.equal(unpaddedHit.stdout.trim(), "TASK-20260101-000001");

  const bareHit = runW2(["resolve", "1", "--active-dir", active]);
  assert.equal(bareHit.status, 0, `stderr=${bareHit.stderr}`);
  assert.equal(bareHit.stdout.trim(), "TASK-20260101-000001");
});

void test("release is idempotent (exit 0 when no entry; m-1)", () => {
  const tmp = mkTmp();
  const active = path.join(tmp, "active");
  fs.mkdirSync(active, { recursive: true });
  mkTask(active, "TASK-20250101-000003");

  const r = runW1(["release", "TASK-20250101-000003", "--active-dir", active]);
  assert.equal(r.status, 0, `stderr=${r.stderr}`);
});

void test("resolve returns task id on hit; error on miss (shortIdLength=1)", () => {
  const tmp = mkTmp();
  const active = path.join(tmp, "active");
  fs.mkdirSync(active, { recursive: true });
  mkTask(active, "TASK-20250101-000010");

  runW1(["alloc", "TASK-20250101-000010", "--active-dir", active]);
  const hit = runW1(["resolve", "1", "--active-dir", active]);
  assert.equal(hit.status, 0);
  assert.equal(hit.stdout.trim(), "TASK-20250101-000010");

  const miss = runW1(["resolve", "9", "--active-dir", active]);
  assert.equal(miss.status, 1);
  assert.match(miss.stderr, /not found/);
});

void test("resolve rejects reserved key, over capacity, malformed input", () => {
  const tmp = mkTmp();
  const active = path.join(tmp, "active");
  fs.mkdirSync(active, { recursive: true });

  // shortIdLength=1: bare 0 is reserved; hash-prefixed forms are malformed.
  const zero1 = runW1(["resolve", "#0", "--active-dir", active]);
  assert.equal(zero1.status, 1);
  assert.match(zero1.stderr, /invalid short id format/);

  const bareZero1 = runW1(["resolve", "0", "--active-dir", active]);
  assert.equal(bareZero1.status, 1);
  assert.match(bareZero1.stderr, /reserved/);

  // Hash-prefixed input is rejected before capacity validation.
  const overW1 = runW1(["resolve", "#10", "--active-dir", active]);
  assert.equal(overW1.status, 1);
  assert.match(overW1.stderr, /invalid short id format/);

  const bad = runW1(["resolve", "#abc", "--active-dir", active]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /invalid short id format/);

  // shortIdLength=2: hash-prefixed zero is malformed and bare 00 is reserved.
  const zero2 = runW2(["resolve", "#00", "--active-dir", active]);
  assert.equal(zero2.status, 1);
  assert.match(zero2.stderr, /invalid short id format/);

  // Hash-prefixed input is always malformed.
  const overW2 = runW2(["resolve", "#100", "--active-dir", active]);
  assert.equal(overW2.status, 1);
  assert.match(overW2.stderr, /invalid short id format/);

  // Removed hash-prefixed syntax is rejected consistently.
  const okFormat = runW2(["resolve", "#001", "--active-dir", active]);
  assert.equal(okFormat.status, 1);
  assert.match(okFormat.stderr, /invalid short id format/);
});

void test("explicit alloc rejects when width is exhausted (shortIdLength=1)", () => {
  const tmp = mkTmp();
  const active = path.join(tmp, "active");
  fs.mkdirSync(active, { recursive: true });
  // Fill all 9 slots (1..9) via explicit alloc.
  for (let i = 1; i <= 9; i += 1) {
    const taskId = `TASK-20250103-${String(i).padStart(6, "0")}`;
    mkTask(active, taskId);
    const r = runW1(["alloc", taskId, "--active-dir", active]);
    assert.equal(r.status, 0, `alloc ${i} failed: ${r.stderr}`);
  }
  // A 10th explicit alloc must fail on capacity, not silently extend.
  const overflowId = "TASK-20250103-000010";
  mkTask(active, overflowId);
  const r = runW1(["alloc", overflowId, "--active-dir", active]);
  assert.equal(r.status, 2, `expected capacity failure; stderr=${r.stderr}`);
  assert.match(r.stderr, /width exhausted/);
  // The registry still holds exactly the 9 originally allocated entries.
  const registry = JSON.parse(fs.readFileSync(path.join(active, ".short-ids.json"), "utf8"));
  assert.equal(Object.keys(registry.ids).length, 9);
});

void test("list --verify is strictly read-only (R3 B-1)", () => {
  const tmp = mkTmp();
  const active = path.join(tmp, "active");
  fs.mkdirSync(active, { recursive: true });
  const taskMd = mkTask(active, "TASK-20250104-000001");
  // Active dir has a task with no short_id; registry is empty → inconsistent.
  const beforeMtime = fs.statSync(taskMd).mtimeMs;
  const beforeContent = fs.readFileSync(taskMd, "utf8");

  const r = run(["list", "--verify", "--active-dir", active]);
  assert.equal(r.status, 1, `expected fail; stderr=${r.stderr}`);
  // Must not have written task.md or created the registry.
  assert.equal(fs.statSync(taskMd).mtimeMs, beforeMtime, "task.md mtime mutated");
  assert.equal(fs.readFileSync(taskMd, "utf8"), beforeContent, "task.md content mutated");
  assert.equal(fs.existsSync(path.join(active, ".short-ids.json")), false);
});

void test("list --verify exits 0 with empty stdout when active dir and registry agree", () => {
  const tmp = mkTmp();
  const active = path.join(tmp, "active");
  fs.mkdirSync(active, { recursive: true });
  // task.md carries NO short_id — the registry alone is authoritative.
  const taskId = "TASK-20250110-000001";
  mkTask(active, taskId);
  fs.writeFileSync(
    path.join(active, ".short-ids.json"),
    JSON.stringify({ version: 1, ids: { "1": taskId } })
  );

  const r = run(["list", "--verify", "--active-dir", active, "--short-id-length", "1"]);
  assert.equal(r.status, 0, `expected pass; stderr=${r.stderr}; stdout=${r.stdout}`);
  assert.equal(r.stdout, "", "consistent verify must emit empty stdout");
});

void test("list --verify reports missing_in_registry and orphans_in_registry diffs", () => {
  const tmp = mkTmp();
  const active = path.join(tmp, "active");
  fs.mkdirSync(active, { recursive: true });
  // One active task absent from the registry → missing_in_registry.
  const present = "TASK-20250111-000001";
  mkTask(active, present);
  // One registry entry whose task dir does not exist → orphans_in_registry.
  fs.writeFileSync(
    path.join(active, ".short-ids.json"),
    JSON.stringify({ version: 1, ids: { "2": "TASK-99999999-999999" } })
  );

  const r = run(["list", "--verify", "--active-dir", active, "--short-id-length", "1"]);
  assert.equal(r.status, 1, `expected fail; stderr=${r.stderr}`);
  // Pin the full diff shape: registry-only dimensions, no task.md dimension.
  assert.deepEqual(JSON.parse(r.stdout), {
    missing_in_registry: [{ taskId: present }],
    orphans_in_registry: [{ key: "2", taskId: "TASK-99999999-999999" }],
    duplicate_registry_keys: []
  });
});

void test("resolve returns the task id for a registry hit without touching task.md", () => {
  const tmp = mkTmp();
  const active = path.join(tmp, "active");
  fs.mkdirSync(active, { recursive: true });
  const taskId = "TASK-20250105-000001";
  const taskMd = mkTask(active, taskId);
  fs.writeFileSync(
    path.join(active, ".short-ids.json"),
    JSON.stringify({ version: 1, ids: { "1": taskId } })
  );
  const before = fs.readFileSync(taskMd, "utf8");

  const r = runW1(["resolve", "1", "--active-dir", active]);
  assert.equal(r.status, 0, `stderr=${r.stderr}`);
  assert.equal(r.stdout.trim(), taskId);
  // resolve never writes the short id back into task.md (registry is the source).
  assert.equal(fs.readFileSync(taskMd, "utf8"), before);
});

void test("cold-start case C (duplicate registry keys) → exit 2", () => {
  const tmp = mkTmp();
  const active = path.join(tmp, "active");
  fs.mkdirSync(active, { recursive: true });
  const taskId = "TASK-20250106-000001";
  mkTask(active, taskId);
  fs.writeFileSync(
    path.join(active, ".short-ids.json"),
    JSON.stringify({ version: 1, ids: { "1": taskId, "2": taskId } })
  );

  const r = runW1(["resolve", "1", "--active-dir", active]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /duplicate registry entries/);
});

void test("stale entries are cleaned automatically (B4)", () => {
  const tmp = mkTmp();
  const active = path.join(tmp, "active");
  fs.mkdirSync(active, { recursive: true });
  // Registry contains a taskId whose dir does not exist.
  fs.writeFileSync(
    path.join(active, ".short-ids.json"),
    JSON.stringify({ version: 1, ids: { "3": "TASK-99999999-999999" } })
  );
  // A real task is created.
  mkTask(active, "TASK-20250107-000001");

  const r = runW1(["alloc", "TASK-20250107-000001", "--active-dir", active]);
  assert.equal(r.status, 0, `stderr=${r.stderr}`);
  // Stale 3 cleaned, new task gets 1 (lowest free).
  assert.equal(r.stdout.trim(), "1");

  const list = JSON.parse(
    fs.readFileSync(path.join(active, ".short-ids.json"), "utf8")
  );
  assert.deepEqual(list.ids, { "1": "TASK-20250107-000001" });
});

void test("allocation and verification preserve a completed task short id until cleanup", () => {
  const tmp = mkTmp();
  const active = path.join(tmp, "active");
  const completed = path.join(tmp, "completed");
  fs.mkdirSync(active, { recursive: true });
  fs.mkdirSync(completed, { recursive: true });
  const completedId = "TASK-20250107-000010";
  const activeId = "TASK-20250107-000011";
  const completedTask = mkTask(active, completedId);
  fs.writeFileSync(completedTask, fs.readFileSync(completedTask, "utf8").replace(`id: ${completedId}\n`, `id: ${completedId}\nstatus: completed\n`));
  fs.renameSync(path.dirname(completedTask), path.join(completed, completedId));
  mkTask(active, activeId);
  fs.writeFileSync(path.join(active, ".short-ids.json"), JSON.stringify({ version: 1, ids: { "1": completedId } }));

  const allocated = runW1(["alloc", activeId, "--active-dir", active]);
  assert.equal(allocated.status, 0, `stderr=${allocated.stderr}`);
  assert.equal(allocated.stdout.trim(), "2");
  const resolved = runW1(["resolve", "1", "--active-dir", active]);
  assert.equal(resolved.status, 0, `stderr=${resolved.stderr}`);
  assert.equal(resolved.stdout.trim(), completedId);
  const verified = runW1(["list", "--verify", "--active-dir", active]);
  assert.equal(verified.status, 0, `stderr=${verified.stderr}`);
  assert.equal(verified.stdout.trim(), "");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(active, ".short-ids.json"), "utf8")).ids, {
    "1": completedId,
    "2": activeId
  });
});

void test("alloc rejects a task id not in active without touching state (R5 B-1)", () => {
  const tmp = mkTmp();
  const active = path.join(tmp, "active");
  fs.mkdirSync(active, { recursive: true });
  const md1 = mkTask(active, "TASK-20250108-000001");
  const md2 = mkTask(active, "TASK-20250108-000002");
  const before1 = fs.readFileSync(md1, "utf8");
  const before2 = fs.readFileSync(md2, "utf8");

  const r = runW1(["alloc", "TASK-99999999-000000", "--active-dir", active]);
  assert.equal(r.status, 1, `stderr=${r.stderr}`);
  assert.match(r.stderr, /not found in/);

  // No state mutated: existing task.md files unchanged, registry not created.
  assert.equal(fs.readFileSync(md1, "utf8"), before1);
  assert.equal(fs.readFileSync(md2, "utf8"), before2);
  assert.equal(fs.existsSync(path.join(active, ".short-ids.json")), false);
});

void test("default width is 2 even without --short-id-length flag and without task.shortIdLength in .airc.json (R4 B-1)", () => {
  // Simulate a project that upgraded but hasn't backfilled task.shortIdLength
  // into .agents/.airc.json yet. The script must still allocate / resolve with
  // the default 2-digit zero-padded form (matching lib/defaults.json).
  const tmp = mkTmp();
  const agentsDir = path.join(tmp, ".agents");
  fs.mkdirSync(agentsDir, { recursive: true });
  // Stub .airc.json without a `task` key.
  fs.writeFileSync(path.join(agentsDir, ".airc.json"), JSON.stringify({ project: taskWorkspaceProject(tmp) }));
  const active = path.join(taskWorkspaceRoot(tmp), "active");
  fs.mkdirSync(active, { recursive: true });
  const taskId = "TASK-20260601-000001";
  fs.mkdirSync(path.join(active, taskId), { recursive: true });
  fs.writeFileSync(
    path.join(active, taskId, "task.md"),
    `---\nid: ${taskId}\nbranch: x\n---\nbody\n`
  );

  // No --short-id-length: script must fall back to DEFAULT_SHORT_ID_LENGTH=2.
  const alloc = spawnSync("node", [SCRIPT, "alloc", taskId], { encoding: "utf8", cwd: tmp });
  assert.equal(alloc.status, 0, `alloc failed: ${alloc.stderr}`);
  assert.equal(alloc.stdout.trim(), "01", "default must emit zero-padded form");

  const hit = spawnSync("node", [SCRIPT, "resolve", "01"], { encoding: "utf8", cwd: tmp });
  assert.equal(hit.status, 0);
  assert.equal(hit.stdout.trim(), taskId);

  // Non-padded bare numeric input resolves to the same task under L=2.
  const bareHit = spawnSync("node", [SCRIPT, "resolve", "1"], { encoding: "utf8", cwd: tmp });
  assert.equal(bareHit.status, 0, `stderr=${bareHit.stderr}`);
  assert.equal(bareHit.stdout.trim(), taskId);

  const unpaddedHit = spawnSync("node", [SCRIPT, "resolve", "1"], { encoding: "utf8", cwd: tmp });
  assert.equal(unpaddedHit.status, 0, `stderr=${unpaddedHit.stderr}`);
  assert.equal(unpaddedHit.stdout.trim(), taskId);

  // Over-capacity is still rejected at the script level.
  const overWidth = spawnSync("node", [SCRIPT, "resolve", "100"], { encoding: "utf8", cwd: tmp });
  assert.equal(overWidth.status, 1, `stderr=${overWidth.stderr}`);
  assert.match(overWidth.stderr, /exceeds shortIdLength=2 capacity/);
});

void test("short-id-only lifecycle SKILLs reference the centralized task-short-id rule doc (U-2)", () => {
  const skills = [
    "create-task", "import-issue", "import-codescan", "import-dependabot",
    "close-codescan", "close-dependabot", "restore-task"
  ];
  const pointerRe = /rules\/task-short-id\.md/;
  for (const skill of skills) {
    for (const lang of ["en", "zh-CN"]) {
      const file = path.join(TEMPLATES_SKILLS, skill, `SKILL.${lang}.md`);
      const content = fs.readFileSync(file, "utf8");
      assert.match(content, pointerRe, `${skill}/${lang} missing rule pointer`);
    }
  }
});
