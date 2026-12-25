import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { resolvePlatformProviderContext } from './context.ts';
import type { PlatformClient } from './context.ts';
import { providerError, providerOperationContext, providerStatus, unsupportedProviderOperation } from './provider-bridge.ts';
import { resourceIdentityNumber } from './resource-identity.ts';
import type { ReleaseNoteAuthor, ReleaseNotesFacts } from './provider-contract.ts';
import type { ResourceIdentity } from './resource-identity.ts';

type ReleaseNoteOptions = {
  cwd?: string;
  platformType?: string;
  client?: PlatformClient;
};

type ReleaseNoteCommit = { oid: string; title: string; url: string | null; pullRequestNumbers: number[]; authors: ReleaseNoteAuthor[] };
type ReleaseNoteIssue = { number: number; identity?: ResourceIdentity; title: string; url: string; author: ReleaseNoteAuthor | null };
type ReleaseNotePullRequest = { number: number; identity?: ResourceIdentity; title: string; body: string; url: string; mergedAt: string; labels: string[]; author: ReleaseNoteAuthor | null; closingIssues: ReleaseNoteIssue[] };

const unsupportedError = {
  code: 'PLATFORM_RELEASE_NOTES_UNSUPPORTED',
  message: 'Release notes are not supported for the configured platform',
  retryable: false
};

const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;

function releaseNoteFailure(code: string, message: string) {
  return {
    status: 'failed' as const,
    changed: false,
    operation: null,
    url: null,
    error: { code, message, retryable: false }
  };
}

function normalizeReleaseNoteBytes(input: Uint8Array): Buffer {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(input);
  const normalized = text.replace(/\r\n?/g, '\n').replace(/\n*$/, '') + '\n';
  return Buffer.from(normalized, 'utf8');
}

function releaseNoteSha256(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function stageReleaseNotes(
  input: { notesFile: string },
  options: Pick<ReleaseNoteOptions, 'cwd'> = {}
) {
  if (!input.notesFile || input.notesFile === '-') {
    return { status: 'failed' as const, changed: false, notesFile: null, sha256: null, byteLength: null, error: { code: 'RELEASE_NOTES_INPUT_INVALID', message: 'notes-file must identify an existing external file', retryable: false } };
  }
  const requestedPath = path.resolve(input.notesFile);
  let notesFile: string;
  let sourceStat: fs.Stats;
  try {
    if (fs.lstatSync(requestedPath).isSymbolicLink()) throw new Error('symbolic links are not allowed');
    notesFile = fs.realpathSync(requestedPath);
    sourceStat = fs.statSync(notesFile);
    const worktree = fs.realpathSync(path.resolve(options.cwd || process.cwd()));
    if (!sourceStat.isFile() || isWithin(worktree, notesFile)) throw new Error('path is not an external regular file');
  } catch {
    return { status: 'failed' as const, changed: false, notesFile: null, sha256: null, byteLength: null, error: { code: 'RELEASE_NOTES_PATH_INVALID', message: 'notes-file must be a regular file outside the current worktree and must not be a symbolic link', retryable: false } };
  }

  let original: Buffer;
  let normalized: Buffer;
  try {
    original = fs.readFileSync(notesFile);
    normalized = normalizeReleaseNoteBytes(original);
  } catch {
    return { status: 'failed' as const, changed: false, notesFile, sha256: null, byteLength: null, error: { code: 'RELEASE_NOTES_CONTENT_INVALID', message: 'notes-file must contain valid UTF-8', retryable: false } };
  }

  const changed = !original.equals(normalized);
  if (changed) {
    const temporary = path.join(
      path.dirname(notesFile),
      `.${path.basename(notesFile)}.${process.pid}.${Date.now()}.tmp`
    );
    try {
      fs.writeFileSync(temporary, normalized, { flag: 'wx', mode: sourceStat.mode });
      fs.renameSync(temporary, notesFile);
    } catch {
      fs.rmSync(temporary, { force: true });
      return { status: 'failed' as const, changed: false, notesFile, sha256: null, byteLength: null, error: { code: 'RELEASE_NOTES_STAGE_FAILED', message: 'notes-file could not be staged atomically', retryable: false } };
    }
  }
  return {
    status: changed ? 'applied' as const : 'no-op' as const,
    changed,
    notesFile,
    sha256: releaseNoteSha256(normalized),
    byteLength: normalized.byteLength,
    error: null
  };
}

function baseResult(status: 'no-op' | 'failed' | 'blocked') {
  return {
    status,
    changed: false,
    range: null,
    history: [],
    pullRequests: [],
    commits: [] as ReleaseNoteCommit[],
    error: status === 'no-op' ? unsupportedError : null
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function configuredPlatform(cwd: string): string | null {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(cwd, '.agents', '.airc.json'), 'utf8'));
    const platform = value && typeof value === 'object' && 'platform' in value ? value.platform : undefined;
    return platform && typeof platform === 'object' && 'type' in platform && typeof platform.type === 'string' ? platform.type : null;
  } catch {
    return null;
  }
}

type ReleaseNoteRange = {
  fromOid: string;
  toOid: string;
  fromTime: string;
  toTime: string;
  commitFacts: Array<{ oid: string; title: string }>;
};

type LoadedReleaseNotesProvider = Extract<Awaited<ReturnType<typeof resolvePlatformProviderContext>>, { ok: true }>['value'];

function readReleaseNoteRange(cwd: string, fromTag: string, toTag: string): ReleaseNoteRange | null {
  try {
    const fromOid = git(cwd, ['rev-parse', '--verify', `${fromTag}^{commit}`]);
    const toOid = git(cwd, ['rev-parse', '--verify', `${toTag}^{commit}`]);
    git(cwd, ['merge-base', '--is-ancestor', fromOid, toOid]);
    const fromTime = git(cwd, ['show', '-s', '--format=%cI', fromOid]);
    const toTime = git(cwd, ['show', '-s', '--format=%cI', toOid]);
    const raw = git(cwd, ['log', '--reverse', '--no-merges', '--format=%H%x00%s', `${fromOid}..${toOid}`]);
    const commitFacts = raw ? raw.split('\n').map((line) => {
      const [oid = '', title = ''] = line.split('\0');
      return { oid, title };
    }) : [];
    return { fromOid, toOid, fromTime, toTime, commitFacts };
  } catch {
    return null;
  }
}

function mapReleaseNoteCommits(
  commitFacts: Array<{ oid: string; title: string }>,
  providerFacts: ReleaseNotesFacts
): ReleaseNoteCommit[] {
  return commitFacts.map((commit) => {
    const seen = new Set<string>();
    const facts = providerFacts.commits.find((item) => item.sha === commit.oid);
    const authors = (facts?.authors || []).filter((actor) => {
      const key = actor.login || actor.name;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { ...commit, url: facts?.url || null, pullRequestNumbers: facts?.pullRequestNumbers || [], authors };
  });
}

function mapReleaseNotePullRequests(providerFacts: ReleaseNotesFacts): ReleaseNotePullRequest[] {
  return providerFacts.mergedPullRequests
    .map((item) => ({
      number: item.number || resourceIdentityNumber(item.identity) || 0,
      ...(item.identity ? { identity: item.identity } : {}),
      title: item.title,
      body: item.body,
      url: item.displayUrl || '',
      mergedAt: item.mergedAt || '',
      labels: item.labels || [],
      author: item.author,
      closingIssues: item.closingIssues.map((issue) => ({
        number: issue.number || resourceIdentityNumber(issue.identity) || 0,
        ...(issue.identity ? { identity: issue.identity } : {}),
        title: issue.title,
        url: issue.displayUrl || '',
        author: issue.author
      }))
    }))
    .sort((left, right) => left.number - right.number);
}

async function collectReleaseNotes(
  loaded: LoadedReleaseNotesProvider,
  range: ReleaseNoteRange,
  branch: string,
  historyLimit: number
) {
  return loaded.provider.releases?.collectNotes
    ? loaded.provider.releases.collectNotes({
      context: providerOperationContext(loaded),
      commitOids: range.commitFacts.map((item) => item.oid),
      branch,
      historyLimit,
      fromTime: range.fromTime,
      toTime: range.toTime
    })
    : unsupportedProviderOperation(loaded.provider, 'releases.collectNotes');
}

type PublishReleaseNotesInput = {
  tag: string;
  title: string;
  notesFile: string;
  expectedSha256: string;
  dryRun?: boolean;
};

type PublishReleaseNotesValidation =
  | { ok: true; actualSha256: string }
  | { ok: false; result: ReturnType<typeof releaseNoteFailure> };

function validateReleaseNotesPublishInput(input: PublishReleaseNotesInput): PublishReleaseNotesValidation {
  if (!input.tag || !input.title || !input.notesFile || !SHA256_PATTERN.test(input.expectedSha256)) {
    return { ok: false, result: releaseNoteFailure('RELEASE_NOTES_INPUT_INVALID', 'tag, title, notes-file, and expected-sha256 are required') };
  }
  let actualSha256: string;
  try {
    actualSha256 = releaseNoteSha256(fs.readFileSync(input.notesFile));
  } catch {
    return { ok: false, result: releaseNoteFailure('RELEASE_NOTES_FILE_UNREADABLE', 'notes-file could not be read') };
  }
  if (actualSha256 !== input.expectedSha256) {
    return { ok: false, result: releaseNoteFailure('RELEASE_NOTES_DIGEST_MISMATCH', 'notes-file does not match the confirmed SHA-256 digest') };
  }
  return { ok: true, actualSha256 };
}

async function publishValidatedReleaseNotes(
  input: PublishReleaseNotesInput,
  actualSha256: string,
  options: ReleaseNoteOptions
) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const platformType = options.platformType ?? configuredPlatform(cwd);
  const loaded = await resolvePlatformProviderContext({ cwd, platformType: platformType || undefined, client: options.client });
  if (!loaded.ok) {
    const status = loaded.context.status === 'blocked'
      ? 'blocked'
      : loaded.context.status === 'no-op' ? 'no-op' : 'failed';
    return {
      ...baseResult(status),
      error: loaded.context.error || { code: 'PLATFORM_PROVIDER_LOAD_FAILED', message: 'Selected provider failed to load', retryable: false }
    };
  }
  const context = loaded.value.context;
  if (!context.platform.repository) return { status: context.status === 'blocked' ? 'blocked' as const : 'failed' as const, changed: false, operation: null, url: null, error: context.error };
  const published = loaded.value.provider.releases?.publishNotes
    ? await loaded.value.provider.releases.publishNotes({
      context: providerOperationContext(loaded.value),
      release: { kind: 'key', value: input.tag },
      title: input.title,
      notes: {
        text: fs.readFileSync(input.notesFile, 'utf8'),
        sha256: actualSha256,
        byteLength: fs.statSync(input.notesFile).size
      },
      mutation: { idempotencyKey: `release-notes:publish:${input.tag}` }
    })
    : unsupportedProviderOperation(loaded.value.provider, 'releases.publishNotes');
  if (!published.ok) return { status: providerStatus(published.error), changed: false, operation: null, url: null, error: providerError(published.error, 'PLATFORM_PROVIDER_OPERATION_FAILED') };
  return { status: 'applied' as const, changed: published.value.changed, operation: 'publish-notes', url: null, error: null };
}

function isValidReleaseNoteContextInput(
  input: { fromTag: string; toTag: string; branch: string },
  historyLimit: number
): boolean {
  return Boolean(input.fromTag && input.toTag && input.branch && Number.isInteger(historyLimit) && historyLimit >= 1 && historyLimit <= 100);
}

async function releaseNoteContext(
  input: { fromTag: string; toTag: string; branch: string; historyLimit?: number },
  options: ReleaseNoteOptions = {}
) {
  const historyLimit = input.historyLimit ?? 3;
  if (!isValidReleaseNoteContextInput(input, historyLimit)) {
    return { ...baseResult('failed'), error: { code: 'RELEASE_NOTES_INPUT_INVALID', message: 'from-tag, to-tag, branch, and a history limit from 1 to 100 are required', retryable: false } };
  }
  const cwd = path.resolve(options.cwd || process.cwd());
  const platformType = options.platformType ?? configuredPlatform(cwd);
  const loaded = await resolvePlatformProviderContext({ cwd, platformType: platformType || undefined, client: options.client });
  if (!loaded.ok) {
    if (loaded.context.status === 'no-op') return baseResult('no-op');
    const status = loaded.context.status === 'blocked' ? 'blocked' : 'failed';
    return { ...baseResult(status), error: loaded.context.error };
  }
  if (!loaded.value.context.platform.repository) return baseResult('no-op');
  const range = readReleaseNoteRange(cwd, input.fromTag, input.toTag);
  if (!range) {
    return { ...baseResult('failed'), error: { code: 'RELEASE_NOTES_RANGE_INVALID', message: 'The release tag range is missing or is not ancestral', retryable: false } };
  }
  const platform = await collectReleaseNotes(loaded.value, range, input.branch, historyLimit);
  if (!platform.ok) return { ...baseResult(platform.error.retryable ? 'blocked' : 'failed'), error: providerError(platform.error, 'PLATFORM_PROVIDER_OPERATION_FAILED') };
  const commits = mapReleaseNoteCommits(range.commitFacts, platform.value);
  const pullRequests = mapReleaseNotePullRequests(platform.value);
  return {
    status: 'no-op' as const,
    changed: false,
    range: { fromTag: input.fromTag, toTag: input.toTag, fromOid: range.fromOid, toOid: range.toOid },
    history: platform.value.history,
    pullRequests,
    commits,
    error: null
  };
}

async function publishReleaseNotes(
  input: PublishReleaseNotesInput,
  options: ReleaseNoteOptions = {}
) {
  const validation = validateReleaseNotesPublishInput(input);
  if (!validation.ok) return validation.result;
  return publishValidatedReleaseNotes(input, validation.actualSha256, options);
}

export {
  normalizeReleaseNoteBytes,
  publishReleaseNotes,
  releaseNoteContext,
  releaseNoteSha256,
  stageReleaseNotes
};
