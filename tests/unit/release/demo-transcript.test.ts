import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  DEMO_COLUMNS,
  DEMO_VISIBLE_COMMANDS,
  DEMO_ROWS,
  buildDemoPrepareCommand,
  normalizeVisibleTranscript,
  sha256Transcript
} from '../../../lib/internal/demo-transcript.ts';

void test('visible transcript normalization applies terminal editing semantics', () => {
  const raw = [
    '\u001b[2Jready',
    '\u001b[2K\rnew',
    '\u001b[3;1Hname: old\u001b[3;7Hnew',
    '\u001b[4;1Hdir\t✓',
    '\u001b]0;ignored title\u0007'
  ].join('\n');

  const normalized = normalizeVisibleTranscript(raw);

  assert.match(normalized, /ready/);
  assert.match(normalized, /name: new/);
  assert.match(normalized, /dir\s+✓/);
  assert.doesNotMatch(normalized, /ignored title/);
});

void test('CSI cursor defaults, bounds, and character editing preserve visible output', () => {
  assert.equal(normalizeVisibleTranscript('abcd\u001b[0D!'), 'abc!\n');
  assert.equal(normalizeVisibleTranscript('abcd\u001b[999D!'), '!bcd\n');
  assert.equal(normalizeVisibleTranscript('abcd\u001b[2D\u001b[P'), 'abd\n');
});

void test('CSI scrolling and alternate screen retain current display semantics', () => {
  assert.equal(normalizeVisibleTranscript('top\u001b[40;1Hbottom\u001b[S\u001b[H!'), 'top\n!\n' + '\n'.repeat(37) + 'bottom\n');
  assert.equal(normalizeVisibleTranscript('main\u001b[?1049halt\u001b[?1049l!'), 'main!\n');
});

void test('CSI rejects unknown commands and invalid terminal modes', () => {
  assert.throws(() => normalizeVisibleTranscript('\u001b[z'), { message: 'Unknown terminal CSI sequence: z' });
  assert.throws(() => normalizeVisibleTranscript('\u001b[25h'), { message: 'Unknown terminal mode sequence: h' });
  assert.throws(() => normalizeVisibleTranscript('\u001b[?25;999l'), { message: 'Unknown terminal mode sequence: l' });
});

void test('normalization is independent of control sequence chunk boundaries and temporary paths', () => {
  const one = normalizeVisibleTranscript('cd /tmp/agent-infra-demo-project-123\r\u001b[2Kdemo /tmp/agent-infra-demo-project-123');
  const two = normalizeVisibleTranscript(['cd /tmp/agent-', 'infra-demo-project-456', '\r\u001b[2', 'Kdemo /tmp/agent-infra-demo-project-456'].join(''));

  assert.equal(one, two);
});

void test('transcript hash is SHA-256 and terminal dimensions are fixed', () => {
  assert.equal(DEMO_COLUMNS, 128);
  assert.equal(DEMO_ROWS, 40);
  assert.match(sha256Transcript('visible\n'), /^[0-9a-f]{64}$/);
  assert.notEqual(sha256Transcript('visible\n'), sha256Transcript('changed\n'));
});

void test('normalization preserves visible prompt changes', () => {
  assert.notEqual(
    normalizeVisibleTranscript('release-host-one$ visible\n'),
    normalizeVisibleTranscript('release-host-two$ visible\n')
  );
});

void test('demo prepare command quotes a temporary project path', () => {
  const project = '/tmp/demo collector;safe';

  assert.equal(
    buildDemoPrepareCommand(project),
    "rm -rf '/tmp/demo collector;safe' && mkdir -p '/tmp/demo collector;safe' && cd '/tmp/demo collector;safe'"
  );
});

void test('normalization canonicalizes quoted temporary paths with shell metacharacters', () => {
  const project = '/tmp/demo collector;safe/agent-infra-demo-project-123';
  const command = `demo$ rm -rf '${project}' && mkdir -p '${project}' && cd '${project}'\n`;
  const wrappedProject = project.replace('demo collector', 'demo\ncollector');
  const wrappedCommand = `demo$ rm -rf '${wrappedProject}' && mkdir -p '${wrappedProject}' && cd '${wrappedProject}'\n`;
  const relativeProject = 'agent-infra-demo-project-123';
  const relativeCommand = `demo$ rm -rf '${relativeProject}' && mkdir -p '${relativeProject}' && cd '${relativeProject}'\n`;

  assert.equal(
    normalizeVisibleTranscript(command),
    "demo$ rm -rf /tmp/my-awesome-project && mkdir -p /tmp/my-awesome-project && cd /tmp/my-awesome-project\n"
  );
  assert.equal(normalizeVisibleTranscript(wrappedCommand), normalizeVisibleTranscript(command));
  assert.equal(normalizeVisibleTranscript(relativeCommand), normalizeVisibleTranscript(command));
});

void test('canonical tape and transcript collector share the visible command sequence', () => {
  const tape = fs.readFileSync(path.resolve('assets/demo-init.tape'), 'utf8');
  const visibleTape = tape.slice(tape.indexOf('\nShow\n'));
  const tapeCommands = [...visibleTape.matchAll(/^Type "([^"]+)"$/gmu)].map((match) => match[1]);

  assert.deepEqual(tapeCommands, [
    DEMO_VISIBLE_COMMANDS.prepare,
    DEMO_VISIBLE_COMMANDS.git,
    DEMO_VISIBLE_COMMANDS.init,
    DEMO_VISIBLE_COMMANDS.language,
    DEMO_VISIBLE_COMMANDS.clients,
    DEMO_VISIBLE_COMMANDS.tree
  ]);
});

void test('canonical demo platform context is explicit and visible platform text remains meaningful', () => {
  const tape = fs.readFileSync(path.resolve('assets/demo-init.tape'), 'utf8');
  assert.match(tape, /AGENT_INFRA_DEMO_PLATFORM=linux/);
  const transcript = fs.readFileSync('assets/demo-init.transcript', 'utf8');
  assert.match(transcript, /Sandbox engine \(linux\)/);
  assert.notEqual(
    normalizeVisibleTranscript('Sandbox engine (linux)\n'),
    normalizeVisibleTranscript('Sandbox engine (darwin)\n')
  );
});

void test('canonical transcript covers the fixed init prompts and generated tree', () => {
  const transcriptPath = path.resolve('assets/demo-init.transcript');
  const digestPath = path.resolve('assets/demo-init.transcript.sha256');
  const transcript = fs.readFileSync(transcriptPath, 'utf8');
  assert.equal(fs.readFileSync(digestPath, 'utf8').trim(), sha256Transcript(transcript));
  for (const visibleText of [
    `demo$ ${DEMO_VISIBLE_COMMANDS.prepare}`,
    'demo$ git init -q && git remote add origin git@github.com:acme-corp/my-awesome-project.git',
    'demo$ ai init',
    'Project name', 'Organization / owner', 'Language', 'Sandbox engine', 'Platform',
    'Agent Client project integrations', 'Template sources', 'Skill sources',
    'Project initialized successfully!',
    'demo$ tree .agents/ .claude/ .opencode/ -L 2 --dirsfirst',
    '.agents/', '.agents/scripts/package.json', '.claude/', '.opencode/', '9 directories, 3 files'
  ]) assert.match(transcript, new RegExp(visibleText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});
