import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import semver from 'semver';

import { commitExplicitPaths, inspectGitWorkflow, pushGitRefs } from '../git/workflow.ts';
import { inspectPlatformRelease, reconcileReleaseMilestones } from '../platform/releases.ts';
import { inspectHomebrewChannel, inspectNpmChannel } from '../release/channels.ts';
import { releaseSnapshot } from '../release/workflow.ts';
import type { PostReleaseFacts, ReleaseFacts } from '../release/workflow.ts';
import { collectDemoTranscript } from './demo-transcript.ts';
import { createDemoPromotion, promoteDemoAssets, recoverDemoPromotion } from './demo-promotion.ts';
import { ensureInternalHandlerRoute, internalHandlerRoute } from './cli-route-inventory.ts';

type CommandOptions = { env?: NodeJS.ProcessEnv };

function command(cwd: string, executable: string, args: string[], options: CommandOptions = {}) {
  return spawnSync(executable, args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...options.env }
  });
}

type CommandResult = ReturnType<typeof command>;
type CommandRunner = (cwd: string, executable: string, args: string[], options?: CommandOptions) => CommandResult;
type DemoResult = {
  status: 'recorded' | 'skipped' | 'failed';
  reasonCode: 'DEMO_TRANSCRIPT_UNCHANGED' | 'DEMO_TRANSCRIPT_UNAVAILABLE' | 'DEMO_TRANSCRIPT_FAILED'
    | 'DEMO_PROMOTION_FAILED' | 'DEMO_PROMOTION_RECOVERY_REQUIRED' | 'DEMO_PROMOTION_CLEANUP_FAILED'
    | 'GIT_LFS_MISSING' | 'VHS_MISSING' | 'FFMPEG_MISSING'
    | 'DEMO_COMMAND_FAILED' | 'DEMO_OUTPUT_MISSING' | 'DEMO_OUTPUT_INVALID'
    | 'DEMO_OUTPUT_TOO_LARGE' | null;
  message: string | null;
  outputPath: string | null;
};

const DEMO_DIGEST_PATH = 'assets/demo-init.transcript.sha256';
const DEMO_OUTPUT_PATH = 'assets/demo-init.gif';
const DEMO_MAX_BYTES = 4 * 1024 * 1024;

function validGif(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const header = fs.readFileSync(filePath).subarray(0, 6).toString('ascii');
  return header === 'GIF87a' || header === 'GIF89a';
}

function checkDemoTools(cwd: string, run: CommandRunner, discardPromotion: () => void): DemoResult | null {
  const lfs = run(cwd, 'git', ['lfs', 'version']);
  if (lfs.status !== 0) {
    discardPromotion();
    return { status: 'failed', reasonCode: 'GIT_LFS_MISSING', message: String(lfs.stderr || lfs.stdout), outputPath: null };
  }
  const lfsAttribute = run(cwd, 'git', ['check-attr', 'filter', '--', DEMO_OUTPUT_PATH]);
  if (lfsAttribute.status !== 0 || !String(lfsAttribute.stdout).trim().endsWith(': lfs')) {
    discardPromotion();
    return { status: 'failed', reasonCode: 'GIT_LFS_MISSING', message: `${DEMO_OUTPUT_PATH} is not tracked by Git LFS`, outputPath: null };
  }
  const vhs = run(cwd, 'vhs', ['--version']);
  if (vhs.status !== 0) {
    discardPromotion();
    return {
      status: 'failed',
      reasonCode: 'VHS_MISSING',
      message: String(vhs.stderr || vhs.stdout) || 'VHS is required to record the changed demo transcript',
      outputPath: null
    };
  }
  const ffmpeg = run(cwd, 'ffmpeg', ['-version']);
  if (ffmpeg.status !== 0) {
    discardPromotion();
    return {
      status: 'failed',
      reasonCode: 'FFMPEG_MISSING',
      message: String(ffmpeg.stderr || ffmpeg.stdout) || 'ffmpeg is required to record the changed demo transcript',
      outputPath: null
    };
  }
  return null;
}

function checkDemoOutput(cwd: string, run: CommandRunner, stagedGif: string, stagedOutputPath: string, discardPromotion: () => void): DemoResult | null {
  const outputPath = DEMO_OUTPUT_PATH;
  if (!fs.existsSync(stagedGif)) {
    discardPromotion();
    return {
      status: 'failed',
      reasonCode: 'DEMO_OUTPUT_MISSING',
      message: `${outputPath} was not generated`,
      outputPath: null
    };
  }
  const absoluteOutput = stagedGif;
  if (!validGif(absoluteOutput)) {
    discardPromotion();
    return { status: 'failed', reasonCode: 'DEMO_OUTPUT_INVALID', message: `${outputPath} is not a GIF`, outputPath: null };
  }
  if (fs.statSync(absoluteOutput).size > DEMO_MAX_BYTES) {
    discardPromotion();
    return { status: 'failed', reasonCode: 'DEMO_OUTPUT_TOO_LARGE', message: `${outputPath} exceeds 4 MiB`, outputPath: null };
  }
  const pointer = run(cwd, 'git', ['lfs', 'pointer', `--file=${stagedOutputPath}`]);
  if (pointer.status !== 0 || !String(pointer.stdout).includes(`size ${fs.statSync(absoluteOutput).size}`)) {
    discardPromotion();
    return { status: 'failed', reasonCode: 'DEMO_OUTPUT_INVALID', message: 'Git LFS could not produce a matching pointer', outputPath: null };
  }
  return null;
}

function demoTranscriptUnchanged(cwd: string, sha256: string): boolean {
  const digestPath = path.join(cwd, DEMO_DIGEST_PATH);
  const priorDigest = fs.existsSync(digestPath) ? fs.readFileSync(digestPath, 'utf8').trim() : '';
  return /^[0-9a-f]{64}$/.test(priorDigest) && priorDigest === sha256;
}

async function runOptionalDemo(
  cwd: string,
  run: CommandRunner = command,
  collect = collectDemoTranscript
): Promise<DemoResult> {
  const recovery = recoverDemoPromotion(cwd);
  if (recovery?.status === 'failed') {
    return { status: 'failed', reasonCode: recovery.code === 'DEMO_PROMOTION_CLEANUP_FAILED' ? recovery.code : 'DEMO_PROMOTION_RECOVERY_REQUIRED', message: recovery.message, outputPath: null };
  }
  const transcript = await collect(cwd);
  if (transcript.status === 'failed') {
    return { status: 'failed', reasonCode: transcript.reasonCode, message: transcript.message, outputPath: null };
  }
  if (demoTranscriptUnchanged(cwd, transcript.sha256)) {
    return { status: 'skipped', reasonCode: 'DEMO_TRANSCRIPT_UNCHANGED', message: null, outputPath: null };
  }
  const promotion = createDemoPromotion(cwd, transcript.transcript);
  const discardPromotion = () => fs.rmSync(promotion.directory, { recursive: true, force: true });
  const toolFailure = checkDemoTools(cwd, run, discardPromotion);
  if (toolFailure) return toolFailure;
  const stagedOutputPath = path.relative(cwd, promotion.staging.gif).replaceAll(path.sep, '/');
  const demo = run(cwd, 'npm', ['run', 'demo:regen'], { env: { DEMO_OUTPUT_PATH: stagedOutputPath } });
  if (demo.status !== 0) {
    discardPromotion();
    return {
      status: 'failed',
      reasonCode: 'DEMO_COMMAND_FAILED',
      message: String(demo.stderr || demo.stdout),
      outputPath: null
    };
  }
  const outputFailure = checkDemoOutput(cwd, run, promotion.staging.gif, stagedOutputPath, discardPromotion);
  if (outputFailure) return outputFailure;
  const outputPath = DEMO_OUTPUT_PATH;
  const promoted = promoteDemoAssets(cwd, promotion.staging, `${process.pid}-${Date.now()}`);
  if (promoted.status === 'failed') {
    return { status: 'failed', reasonCode: promoted.code ?? 'DEMO_PROMOTION_FAILED', message: promoted.message, outputPath: null };
  }
  return { status: 'recorded', reasonCode: null, message: null, outputPath };
}

function git(cwd: string, args: string[], run: CommandRunner = command, trim = true): string | null {
  const result = run(cwd, 'git', args);
  const stdout = String(result.stdout);
  return result.status === 0 ? (trim ? stdout.trim() : stdout) : null;
}

function inspectLocalReleaseFacts(cwd: string, version: string, run: CommandRunner = command) {
  const tag = `v${version}`;
  const head = git(cwd, ['rev-parse', 'HEAD'], run);
  const tagCommit = git(cwd, ['rev-parse', '--verify', `${tag}^{commit}`], run);
  const localTag = Boolean(tagCommit && tagCommit === head);
  const localTagAncestor = Boolean(
    tagCommit && head && !localTag
    && run(cwd, 'git', ['merge-base', '--is-ancestor', tagCommit, head]).status === 0
  );
  const localTagConflict = Boolean(tagCommit && !localTag && !localTagAncestor);
  const postSubject = `chore: prepare next dev iteration after v${version}`;
  const postLog = localTag || localTagAncestor
    ? git(cwd, ['log', '--format=%H%x00%s', `${tag}..HEAD`], run) ?? ''
    : '';
  const postCommit = postLog.split('\n').map((line) => line.split('\0'))
    .find(([, subject]) => subject === postSubject)?.[0] ?? null;
  return { localTag, localTagAncestor, localTagConflict, postCommit };
}

function parsePostVersion(packageJson: string | null): string | null {
  let newVersion: string | null = null;
  if (packageJson) {
    try {
      const version = (JSON.parse(packageJson) as { version?: unknown }).version;
      newVersion = typeof version === 'string' ? version : null;
    } catch {
      newVersion = null;
    }
  }
  return newVersion;
}

function parsePostPaths(paths: string | null): string[] {
  return paths ? paths.split('\0').filter(Boolean)
    .sort((left, right) => Buffer.from(left).compare(Buffer.from(right))) : [];
}

function inspectPostCommit(cwd: string, commit: string | null, run: CommandRunner) {
  const packageJson = commit ? git(cwd, ['show', `${commit}:package.json`], run, false) : null;
  const newVersion = parsePostVersion(packageJson);
  const paths = commit ? git(cwd, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', commit], run, false) : null;
  const changedPaths = parsePostPaths(paths);
  const digest = commit ? git(cwd, ['show', `${commit}:${DEMO_DIGEST_PATH}`], run) : null;
  return { newVersion, changedPaths, digest };
}

function postFacts(commit: string | null, snapshot: ReturnType<typeof inspectGitWorkflow>['snapshot'], branch: string, remoteHead: string | null, newVersion: string | null, changedPaths: string[], digest: string | null): PostReleaseFacts {
  return {
    commit,
    isHead: Boolean(commit && snapshot?.head === commit),
    published: Boolean(commit && remoteHead === commit),
    branch,
    upstream: snapshot?.upstream ?? null,
    remoteHead,
    newVersion,
    changedPaths,
    demoTranscriptSha256: digest && /^[0-9a-f]{64}$/.test(digest) ? digest : null,
    worktree: snapshot?.worktree ?? [],
    staged: snapshot?.staged ?? []
  };
}

function inspectPostReleaseFacts(
  cwd: string,
  commit: string | null,
  run: CommandRunner = command
): PostReleaseFacts {
  const inspected = inspectGitWorkflow(cwd);
  const snapshot = inspected.snapshot;
  const branch = snapshot?.branch ?? '';
  const remoteLine = branch ? git(cwd, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], run) : null;
  const remoteHead = remoteLine?.split(/\s+/)[0] ?? null;
  const { newVersion, changedPaths, digest } = inspectPostCommit(cwd, commit, run);
  return postFacts(commit, snapshot, branch, remoteHead, newVersion, changedPaths, digest);
}

function releaseSmokeStatus(workflows: Array<Record<string, unknown>>, version: string, tagCommit: string | null): ReleaseFacts['smoke'] {
  const manualTitle = `Post-Release Smoke v${version}`;
  const targets = workflows.filter((run) => {
    if (String(run.workflowName || run.name) !== 'Post-Release Smoke') return false;
    if (String(run.event) === 'workflow_run') return Boolean(tagCommit && String(run.headSha) === tagCommit);
    return String(run.event) === 'workflow_dispatch' && String(run.displayTitle) === manualTitle;
  }).sort((left, right) => {
    const leftOrder = [Date.parse(typeof left.createdAt === 'string' ? left.createdAt : '') || 0, Number(left.databaseId) || 0, Number(left.attempt) || 0];
    const rightOrder = [Date.parse(typeof right.createdAt === 'string' ? right.createdAt : '') || 0, Number(right.databaseId) || 0, Number(right.attempt) || 0];
    for (let index = 0; index < leftOrder.length; index += 1) {
      if (leftOrder[index] !== rightOrder[index]) return rightOrder[index]! - leftOrder[index]!;
    }
    return 0;
  });
  const latest = targets[0];
  if (!latest) return null;
  if (String(latest.status) !== 'completed') return 'pending';
  return String(latest.conclusion) === 'success' ? 'success' : 'failed';
}

function inspectPostWorktree(cwd: string) {
  const inspected = inspectGitWorkflow(cwd);
  if (!inspected.snapshot) return inspected.error ?? { code: 'GIT_INSPECT_FAILED', message: 'Unable to inspect Git repository' };
  if (inspected.snapshot.worktree.length || inspected.snapshot.staged.length) {
    return { code: 'WORKTREE_DIRTY', message: 'Release post requires a clean worktree' };
  }
  return null;
}

async function inspectFacts(cwd: string, version: string): Promise<ReleaseFacts> {
  const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { name: string };
  const config = JSON.parse(fs.readFileSync(path.join(cwd, '.agents', '.airc.json'), 'utf8')) as { project: string; org: string };
  const tag = `v${version}`;
  const branch = git(cwd, ['branch', '--show-current']) || '';
  const head = git(cwd, ['rev-parse', 'HEAD']);
  const localTagTarget = git(cwd, ['rev-parse', '--verify', `${tag}^{commit}`]);
  const local = inspectLocalReleaseFacts(cwd, version);
  const remoteBranch = branch ? git(cwd, ['ls-remote', '--heads', 'origin', branch]) : null;
  const remoteTag = git(cwd, ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`]);
  const platform = await inspectPlatformRelease(tag, { cwd });
  const npm = await inspectNpmChannel(pkg.name, version);
  const formulaUrl = `https://raw.githubusercontent.com/${config.org}/homebrew-tap/main/Formula/${config.project}.rb`;
  const homebrew = await inspectHomebrewChannel(formulaUrl, version);
  const workflows = platform.workflows as Array<Record<string, unknown>>;
  const smoke = releaseSmokeStatus(workflows, version, localTagTarget);
  return {
    localTag: local.localTag,
    localTagAncestor: local.localTagAncestor,
    localTagConflict: local.localTagConflict,
    remoteBranch: Boolean(remoteBranch && remoteBranch.split(/\s+/)[0] === head), remoteTag: Boolean(remoteTag),
    githubRelease: platform.error?.code === 'PLATFORM_CAPABILITY_UNSUPPORTED'
      ? true
      : platform.status === 'blocked' ? null : Boolean(platform.release?.published),
    npm: npm.published, homebrew: homebrew.published, smoke,
    post: inspectPostReleaseFacts(cwd, local.postCommit)
  };
}

function parsePorcelainPath(record: string): string {
  const match = /^.. (.+)$/.exec(record);
  if (!match) throw new Error('Invalid git status --porcelain=v1 record');
  return match[1]!;
}

function changedPaths(cwd: string, run: CommandRunner = command): string[] {
  const output = git(cwd, ['status', '--porcelain=v1'], run, false) || '';
  return output.split(/\r?\n/).filter(Boolean).map(parsePorcelainPath).filter((value, index, all) => all.indexOf(value) === index);
}

function updateReleaseMetadata(cwd: string, version: string): void {
  const [major = '0', minor = '0'] = version.split('.');
  const aircPath = path.join(cwd, '.agents', '.airc.json');
  const airc = JSON.parse(fs.readFileSync(aircPath, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(aircPath, `${JSON.stringify({ ...airc, templateVersion: `v${version}` }, null, 2)}\n`);
  for (const [fileName, supported, unsupported] of [
    ['SECURITY.md', `| v${major}.${minor}.x   | Supported             |`, `| < v${major}.${minor}.0 | Not Supported         |`],
    ['SECURITY.zh-CN.md', `| v${major}.${minor}.x   | 支持中                |`, `| < v${major}.${minor}.0 | 不再支持              |`]
  ] as const) {
    const filePath = path.join(cwd, fileName);
    if (!fs.existsSync(filePath)) continue;
    const content = fs.readFileSync(filePath, 'utf8')
      .replace(/^\| v\d+\.\d+\.x\s+\| (?:Supported|支持中)\s+\|$/m, supported)
      .replace(/^\| < v\d+\.\d+\.0\s+\| (?:Not Supported|不再支持)\s+\|$/m, unsupported);
    fs.writeFileSync(filePath, content);
  }
}

function optionValues(args: string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name) values.push(args[index + 1] ?? '');
  }
  return values;
}

type ReleaseSnapshot = ReturnType<typeof releaseSnapshot>;

function validateReleasePreparation(cwd: string, rest: string[], before: ReleaseSnapshot): boolean {
  const entropyIndex = rest.indexOf('--entropy-report');
  const entropy = entropyIndex >= 0 ? rest[entropyIndex + 1] : null;
  if (!entropy || !fs.existsSync(path.resolve(cwd, entropy))) { process.stdout.write(`${JSON.stringify({ status: 'failed', changed: false, snapshot: before, error: { code: 'ENTROPY_REPORT_REQUIRED', message: '--entropy-report must reference an existing report' } })}\n`); process.exitCode = 1; return false; }
  const entropyContent = fs.readFileSync(path.resolve(cwd, entropy), 'utf8');
  const blockingCount = Number(/^\|\s*release-blocking\s*\|\s*(\d+)\s*\|/m.exec(entropyContent)?.[1] ?? NaN);
  if (!Number.isFinite(blockingCount) || blockingCount > 0) { process.stdout.write(`${JSON.stringify({ status: 'failed', changed: false, snapshot: before, error: { code: 'ENTROPY_REPORT_BLOCKING', message: 'Entropy report is invalid or contains release-blocking findings' } })}\n`); process.exitCode = 1; return false; }
  const inspected = inspectGitWorkflow(cwd);
  if (!inspected.snapshot || inspected.snapshot.worktree.length || inspected.snapshot.staged.length) { process.stdout.write(`${JSON.stringify({ status: 'failed', changed: false, snapshot: before, error: { code: 'WORKTREE_DIRTY', message: 'Release prepare requires a clean worktree' } })}\n`); process.exitCode = 1; return false; }
  return true;
}

function runReleasePreparation(cwd: string, version: string, before: ReleaseSnapshot): boolean {
  for (const [exe, commandArgs] of [['npm', ['test']], ['npm', ['version', version, '--no-git-tag-version']], ['npm', ['install', '--package-lock-only']], [process.execPath, ['scripts/build-inline.js']]] as Array<[string, string[]]>) {
    if (exe === process.execPath) updateReleaseMetadata(cwd, version);
    const result = command(cwd, exe, commandArgs); if (result.status !== 0) { process.stdout.write(`${JSON.stringify({ status: 'failed', changed: true, snapshot: before, error: { code: 'RELEASE_PREPARE_COMMAND_FAILED', message: String(result.stderr || result.stdout) } })}\n`); process.exitCode = 1; return false; }
  }
  return true;
}

async function tagPreparedRelease(cwd: string, version: string): Promise<void> {
  const tagged = command(cwd, 'git', ['tag', '-a', `v${version}`, '-m', `Release v${version}`]);
  const milestones = tagged.status === 0 ? await reconcileReleaseMilestones(version, { cwd }) : null;
  const snapshot = releaseSnapshot(version, await inspectFacts(cwd, version));
  const failed = tagged.status !== 0 || milestones?.status === 'failed';
  const blocked = milestones?.status === 'blocked';
  const status = failed ? 'failed' : blocked ? 'blocked' : 'applied';
  process.stdout.write(`${JSON.stringify({ status, changed: true, snapshot, operations: milestones?.operations ?? [], error: tagged.status !== 0 ? { code: 'GIT_TAG_FAILED', message: String(tagged.stderr) } : milestones?.error ?? null })}\n`);
  process.exitCode = failed ? 1 : blocked ? 2 : 0; return;
}

async function prepareRelease(cwd: string, version: string, rest: string[], before: ReleaseSnapshot): Promise<void> {
  if (before.phase !== 'unprepared') {
    const milestones = await reconcileReleaseMilestones(version, { cwd });
    const snapshot = releaseSnapshot(version, await inspectFacts(cwd, version));
    process.stdout.write(`${JSON.stringify({ ...milestones, snapshot })}\n`);
    process.exitCode = milestones.status === 'failed' ? 1 : milestones.status === 'blocked' ? 2 : 0;
    return;
  }
  if (!validateReleasePreparation(cwd, rest, before)) return;
  if (!runReleasePreparation(cwd, version, before)) return;
  const committed = commitExplicitPaths({ cwd, paths: changedPaths(cwd), message: `chore: release v${version}` });
  if (committed.status === 'failed') { process.stdout.write(`${JSON.stringify(committed)}\n`); process.exitCode = 1; return; }
  return tagPreparedRelease(cwd, version);
}

async function publishRelease(cwd: string, version: string, before: ReleaseSnapshot): Promise<void> {
  if (!before.facts.localTag || !['prepared', 'partially-published'].includes(before.phase)) { process.stdout.write(`${JSON.stringify({ status: 'failed', changed: false, snapshot: before, error: { code: 'RELEASE_PHASE_INVALID', message: `Cannot publish from ${before.phase}` } })}\n`); process.exitCode = 1; return; }
  const branch = git(cwd, ['branch', '--show-current']) || '';
  const refs = [...(!before.facts.remoteBranch ? [branch] : []), ...(!before.facts.remoteTag ? [`refs/tags/v${version}`] : [])];
  const result = pushGitRefs({ cwd, remote: 'origin', refs });
  process.stdout.write(`${JSON.stringify({ ...result, snapshot: releaseSnapshot(version, await inspectFacts(cwd, version)) })}\n`); process.exitCode = result.status === 'failed' ? 1 : result.status === 'degraded' ? 2 : 0; return;
}

async function pushPostRelease(cwd: string, version: string, before: ReleaseSnapshot): Promise<void> {
  const pushed = pushGitRefs({ cwd, remote: 'origin', refs: [before.facts.post.branch] });
  const snapshot = releaseSnapshot(version, await inspectFacts(cwd, version));
  if (snapshot.phase === 'complete') {
    process.stdout.write(`${JSON.stringify({ ...pushed, status: 'applied', changed: true, snapshot, error: null })}\n`);
    return;
  }
  const blocked = pushed.status !== 'failed';
  process.stdout.write(`${JSON.stringify({ ...pushed, status: blocked ? 'blocked' : 'failed', snapshot, error: pushed.error ?? { code: 'RELEASE_PROGRESS_PENDING', message: 'Post-release push is not visible at the expected remote head' } })}\n`);
  process.exitCode = blocked ? 2 : 1; return;
}

async function publishPostRelease(cwd: string, version: string, rest: string[], before: ReleaseSnapshot): Promise<void> {
  const expectedValues = optionValues(rest, '--expected-sha256');
  if (expectedValues.length !== 1 || !/^sha256:[0-9a-f]{64}$/.test(expectedValues[0]!)) {
    process.stdout.write(`${JSON.stringify({ status: 'failed', changed: false, snapshot: before, error: { code: 'RELEASE_INPUT_INVALID', message: 'post-publish requires one --expected-sha256 sha256:<64 hex>' } })}\n`);
    process.exitCode = 1; return;
  }
  if (before.phase === 'complete') {
    process.stdout.write(`${JSON.stringify({ status: 'no-op', changed: false, snapshot: before, error: null })}\n`);
    return;
  }
  const confirmation = 'postConfirmation' in before ? before.postConfirmation : null;
  if (before.phase !== 'post-prepared' || !confirmation) {
    process.stdout.write(`${JSON.stringify({ status: 'failed', changed: false, snapshot: before, error: { code: confirmation ? 'RELEASE_PHASE_INVALID' : 'RELEASE_POST_CONFIRMATION_UNAVAILABLE', message: 'Post-release facts cannot authorize publish' } })}\n`);
    process.exitCode = 1; return;
  }
  if (confirmation.sha256 !== expectedValues[0]) {
    process.stdout.write(`${JSON.stringify({ status: 'failed', changed: false, snapshot: before, error: { code: 'RELEASE_POST_SNAPSHOT_MISMATCH', message: 'Post-release confirmation snapshot changed' } })}\n`);
    process.exitCode = 1; return;
  }
  const channelsComplete = before.facts.githubRelease === true && before.facts.npm === true && before.facts.homebrew === true;
  if (!channelsComplete || before.facts.smoke !== 'success') {
    process.stdout.write(`${JSON.stringify({ status: before.facts.smoke === 'failed' ? 'failed' : 'blocked', changed: false, snapshot: before, error: { code: 'RELEASE_CHANNELS_PENDING', message: 'Release channels or smoke workflow are not complete' } })}\n`);
    process.exitCode = before.facts.smoke === 'failed' ? 1 : 2; return;
  }
  return pushPostRelease(cwd, version, before);
}

async function preparePostRelease(cwd: string, version: string, before: ReleaseSnapshot): Promise<void> {
  if (before.phase === 'complete') {
    process.stdout.write(`${JSON.stringify({ status: 'no-op', changed: false, snapshot: before, error: null })}\n`);
    return;
  }
  if (before.phase === 'post-prepared') {
    const confirmation = 'postConfirmation' in before ? before.postConfirmation : null;
    const status = confirmation ? 'no-op' : 'blocked';
    process.stdout.write(`${JSON.stringify({ status, changed: false, snapshot: before, error: confirmation ? null : { code: 'RELEASE_POST_CONFIRMATION_UNAVAILABLE', message: 'Post commit is not the clean current HEAD' } })}\n`);
    process.exitCode = confirmation ? 0 : 2; return;
  }
  const channelsComplete = before.facts.githubRelease === true && before.facts.npm === true && before.facts.homebrew === true;
  if (!['published', 'post-pending'].includes(before.phase) || !channelsComplete || before.facts.smoke !== 'success') {
    process.stdout.write(`${JSON.stringify({ status: before.facts.smoke === 'failed' ? 'failed' : 'blocked', changed: false, snapshot: before, error: { code: 'RELEASE_CHANNELS_PENDING', message: 'Release channels or smoke workflow are not complete' } })}\n`); process.exitCode = before.facts.smoke === 'failed' ? 1 : 2; return;
  }
  await executePostPreparation(cwd, version, before);
}

async function executePostPreparation(cwd: string, version: string, before: ReleaseSnapshot): Promise<void> {
  const recovery = recoverDemoPromotion(cwd);
  if (recovery?.status === 'failed') {
    process.stdout.write(`${JSON.stringify({ status: 'failed', changed: true, snapshot: before, error: { code: recovery.code, message: recovery.message } })}\n`);
    process.exitCode = 1; return;
  }
  const worktreeError = inspectPostWorktree(cwd);
  if (worktreeError) {
    process.stdout.write(`${JSON.stringify({ status: 'failed', changed: false, snapshot: before, error: worktreeError })}\n`);
    process.exitCode = 1; return;
  }
  const built = command(cwd, 'npm', ['run', 'build']);
  if (built.status !== 0) {
    process.stdout.write(`${JSON.stringify({ status: 'failed', changed: true, snapshot: before, error: { code: 'RELEASE_POST_COMMAND_FAILED', message: String(built.stderr || built.stdout) } })}\n`);
    process.exitCode = 1; return;
  }
  const demo = await runOptionalDemo(cwd);
  if (demo.status === 'failed') {
    process.stdout.write(`${JSON.stringify({ status: 'failed', changed: true, snapshot: before, demo, error: { code: 'RELEASE_POST_DEMO_FAILED', message: demo.message } })}\n`);
    process.exitCode = 1; return;
  }
  for (const [exe, commandArgs] of [['npm', ['version', 'prerelease', '--preid=alpha', '--no-git-tag-version']], ['npm', ['install', '--package-lock-only']], [process.execPath, ['scripts/build-inline.js']]] as Array<[string, string[]]>) {
    const result = command(cwd, exe, commandArgs); if (result.status !== 0) { process.stdout.write(`${JSON.stringify({ status: 'failed', changed: true, snapshot: before, error: { code: 'RELEASE_POST_COMMAND_FAILED', message: String(result.stderr || result.stdout) } })}\n`); process.exitCode = 1; return; }
  }
  const committed = commitExplicitPaths({ cwd, paths: changedPaths(cwd), message: `chore: prepare next dev iteration after v${version}` });
  if (committed.status === 'failed') { process.stdout.write(`${JSON.stringify(committed)}\n`); process.exitCode = 1; return; }
  const snapshot = releaseSnapshot(version, await inspectFacts(cwd, version));
  const confirmation = 'postConfirmation' in snapshot ? snapshot.postConfirmation : null;
  if (snapshot.phase !== 'post-prepared' || !confirmation) {
    process.stdout.write(`${JSON.stringify({ status: 'failed', changed: true, demo, snapshot, error: { code: 'RELEASE_POST_CONFIRMATION_UNAVAILABLE', message: 'Prepared post commit did not produce a confirmation snapshot' } })}\n`);
    process.exitCode = 1; return;
  }
  process.stdout.write(`${JSON.stringify({ status: 'applied', changed: true, demo, snapshot, error: null })}\n`);
}

function validateReleaseInput(action: string | undefined, version: string): boolean {
  if (![
    internalHandlerRoute('release-workflow', 'inspect', action || ''),
    internalHandlerRoute('release-workflow', 'prepare', action || ''),
    internalHandlerRoute('release-workflow', 'publish', action || ''),
    internalHandlerRoute('release-workflow', 'post-prepare', action || ''),
    internalHandlerRoute('release-workflow', 'post-publish', action || '')
  ].some(Boolean) || !semver.valid(version)) {
    process.stdout.write(`${JSON.stringify({ status: 'failed', changed: false, error: { code: 'RELEASE_INPUT_INVALID', message: 'Usage: release-workflow inspect|prepare|publish|post-prepare|post-publish <version>' } })}\n`);
    process.exitCode = 1; return false;
  }
  return true;
}

async function dispatchReleaseAction(action: string | undefined, cwd: string, version: string, rest: string[], before: ReleaseSnapshot): Promise<void> {
  if (internalHandlerRoute('release-workflow', 'prepare', action || '')) return prepareRelease(cwd, version, rest, before);
  if (internalHandlerRoute('release-workflow', 'publish', action || '')) return publishRelease(cwd, version, before);
  if (internalHandlerRoute('release-workflow', 'post-publish', action || '')) return publishPostRelease(cwd, version, rest, before);

  if (!internalHandlerRoute('release-workflow', 'post-prepare', action || '')) {
    process.stdout.write(`${JSON.stringify({ status: 'failed', changed: false, snapshot: before, error: { code: 'RELEASE_INPUT_INVALID', message: 'release-workflow action is not registered' } })}\n`);
    process.exitCode = 1; return;
  }
  return preparePostRelease(cwd, version, before);
}

async function releaseWorkflow(args: string[] = []): Promise<void> {
  const [action, rawVersion, ...rest] = args;
  const version = String(rawVersion || '').replace(/^v/, '');
  const cwdIndex = rest.indexOf('--cwd');
  const cwd = path.resolve(cwdIndex >= 0 && rest[cwdIndex + 1] ? rest[cwdIndex + 1]! : process.cwd());
  if (!validateReleaseInput(action, version)) return;
  if (!ensureInternalHandlerRoute('release-workflow', args)) return;
  const before = releaseSnapshot(version, await inspectFacts(cwd, version));
  if (internalHandlerRoute('release-workflow', 'inspect', action || '')) { process.stdout.write(`${JSON.stringify({ status: 'no-op', changed: false, snapshot: before, error: null })}\n`); return; }
  if (before.facts.localTagConflict) {
    process.stdout.write(`${JSON.stringify({ status: 'failed', changed: false, snapshot: before, error: { code: 'GIT_TAG_CONFLICT', message: `Tag v${version} is not reachable from HEAD` } })}\n`);
    process.exitCode = 1; return;
  }
  return dispatchReleaseAction(action, cwd, version, rest, before);
}

export { changedPaths, inspectFacts, inspectLocalReleaseFacts, inspectPostReleaseFacts, inspectPostWorktree, releaseSmokeStatus, releaseWorkflow, runOptionalDemo };
export type { CommandRunner, DemoResult };
