import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createImplementationInput,
  consumeImplementationInput,
  declareImplementationInput,
  finalizeImplementationInput,
  parseImplementationInputs,
  renderImplementationInputs,
  selectDeclaredImplementationInput,
  selectPendingImplementationInput
} from '../../../lib/task/implementation-inputs.ts';

const HEADING = '## 实现输入';

function taskWithRows(rows: string[]): string {
  return `${HEADING}\n\n| id | ledger_id | decision_evidence | stage | needs_implementation | decided_at | status | consumed_by |\n|----|-----------|-------------------|-------|----------------------|------------|--------|-------------|\n${rows.join('\n')}\n\n## 活动日志\n`;
}

void test('implementation inputs allocate monotonic ids and encode explicit intent', () => {
  const first = createImplementationInput([], {
    ledgerId: 'CD-1', decisionEvidence: 'task.md#HDR-1', needsImplementation: true,
    decidedAt: '2026-07-18 09:00:00+08:00'
  });
  const second = createImplementationInput([first], {
    ledgerId: 'HD-2', decisionEvidence: 'task.md#HDR-2', needsImplementation: false,
    decidedAt: '2026-07-18 09:01:00+08:00'
  });
  assert.deepEqual(first, {
    id: 'II-1', ledgerId: 'CD-1', decisionEvidence: 'task.md#HDR-1', stage: 'code',
    needsImplementation: true, decidedAt: '2026-07-18 09:00:00+08:00',
    status: 'pending', consumedBy: ''
  });
  assert.equal(second.id, 'II-2');
  assert.equal(second.status, 'not-required');
});

void test('declared inputs replay by identity and finalize in place', () => {
  const declared = declareImplementationInput([], {
    ledgerId: 'CD-1', decisionEvidence: 'review-code.md#CD-1', needsImplementation: true
  });
  assert.deepEqual(declared, {
    id: 'II-1', ledgerId: 'CD-1', decisionEvidence: 'review-code.md#CD-1', stage: 'code',
    needsImplementation: true, decidedAt: '', status: 'declared', consumedBy: ''
  });
  assert.equal(declareImplementationInput([declared], {
    ledgerId: 'CD-1', decisionEvidence: 'review-code.md#CD-1', needsImplementation: true
  }), declared);
  assert.throws(() => declareImplementationInput([declared], {
    ledgerId: 'CD-1', decisionEvidence: 'review-code.md#CD-1', needsImplementation: false
  }), /conflict/i);
  assert.equal(selectDeclaredImplementationInput([declared], 'CD-1', 'review-code.md#CD-1')?.id, 'II-1');
  assert.equal(selectPendingImplementationInput([declared]), null);
  const finalized = finalizeImplementationInput(
    [declared], 'II-1', 'task.md#HDR-1', '2026-07-18 10:01:00+08:00'
  );
  assert.equal(finalized[0]?.id, 'II-1');
  assert.equal(finalized[0]?.status, 'pending');
  assert.equal(finalized[0]?.decisionEvidence, 'task.md#HDR-1');
});

void test('parser validates schema, ids, stage, and state combinations', () => {
  const valid = parseImplementationInputs(taskWithRows([
    '| II-4 | CD-4 | review-code.md#CD-4 | code | false | | declared | |',
    '| II-1 | CD-1 | task.md#HDR-1 | code | true | 2026-07-18 09:00:00+08:00 | pending | |',
    '| II-2 | HD-2 | task.md#HDR-2 | code | false | 2026-07-18 09:01:00+08:00 | not-required | |',
    '| II-3 | CD-3 | task.md#HDR-3 | code | true | 2026-07-18 09:02:00+08:00 | consumed | code-r2.md |'
  ]));
  assert.equal(valid.sectionFound, true);
  assert.equal(valid.rows.length, 4);
  assert.equal(valid.rows[3]?.consumedBy, 'code-r2.md');

  const invalidRows = [
    '| II-1 | CD-1 | task.md#HDR-1 | plan | true | 2026-07-18 09:00:00+08:00 | pending | |',
    '| II-1 | CD-1 | task.md#HDR-1 | code | false | 2026-07-18 09:00:00+08:00 | pending | |',
    '| II-1 | CD-1 | task.md#HDR-1 | code | true | 2026-07-18 09:00:00+08:00 | consumed | |',
    '| II-1 | CD-1 | review-code.md#CD-1 | code | true | 2026-07-18 09:00:00+08:00 | declared | |',
    '| II-1 | CD-1 | review-code.md#CD-1 | code | true | | declared | code.md |'
  ];
  for (const row of invalidRows) {
    assert.throws(() => parseImplementationInputs(taskWithRows([row])), /implementation input/i);
  }
  assert.throws(() => parseImplementationInputs(taskWithRows([
    invalidRows[0]!.replace('plan', 'code'),
    invalidRows[0]!.replace('plan', 'code')
  ])), /duplicate/i);
});

void test('implementation input consumption requires a canonical code identity', () => {
  const rows = parseImplementationInputs(taskWithRows([
    '| II-1 | CD-1 | task.md#HDR-1 | code | true | 2026-07-18 09:00:00+08:00 | pending | |'
  ])).rows;
  for (const artifact of ['code-r9007199254740992.md', 'code-r01.md', 'plan.md']) {
    assert.throws(() => consumeImplementationInput(rows, 'II-1', artifact));
    assert.throws(() => parseImplementationInputs(taskWithRows([
      `| II-1 | CD-1 | task.md#HDR-1 | code | true | 2026-07-18 09:00:00+08:00 | consumed | ${artifact} |`
    ])));
  }
  assert.equal(consumeImplementationInput(rows, 'II-1', 'code-r2.md')[0]?.consumedBy, 'code-r2.md');
  assert.equal(rows[0]?.status, 'pending');
});

void test('pending selection is stable regardless of the latest review time', () => {
  const rows = parseImplementationInputs(taskWithRows([
    '| II-2 | CD-2 | task.md#HDR-2 | code | true | 2026-07-18 10:02:00+08:00 | pending | |',
    '| II-1 | CD-1 | task.md#HDR-1 | code | true | 2026-07-18 10:02:00+08:00 | pending | |',
    '| II-3 | CD-3 | task.md#HDR-3 | code | false | 2026-07-18 10:03:00+08:00 | not-required | |'
  ])).rows;
  assert.equal(selectPendingImplementationInput(rows)?.id, 'II-1');
  const afterFirst = consumeImplementationInput(rows, 'II-1', 'code-r2.md');
  assert.equal(selectPendingImplementationInput(afterFirst)?.id, 'II-2');
});

void test('consumption returns a validated immutable replacement and renderer round-trips', () => {
  const pending = createImplementationInput([], {
    ledgerId: 'CD-1', decisionEvidence: 'task.md#HDR-1', needsImplementation: true,
    decidedAt: '2026-07-18 09:00:00+08:00'
  });
  const consumed = consumeImplementationInput([pending], 'II-1', 'code-r2.md');
  assert.equal(pending.status, 'pending');
  assert.equal(consumed[0]?.status, 'consumed');
  assert.equal(consumed[0]?.consumedBy, 'code-r2.md');
  assert.throws(() => consumeImplementationInput(consumed, 'II-1', 'code-r3.md'), /not pending/i);

  const content = `${HEADING}\n\n${renderImplementationInputs(consumed)}\n\n## 活动日志\n`;
  assert.deepEqual(parseImplementationInputs(content).rows, consumed);
});

void test('implementation input renderer round-trips escaped identity cells', () => {
  const rows = parseImplementationInputs(`## Implementation Inputs\n\n${renderImplementationInputs([{
    id: 'II-1', ledgerId: String.raw`CD\\1|x`, decisionEvidence: String.raw`task.md#HDR\\1|x`,
    stage: 'code', needsImplementation: true, decidedAt: '2026-07-01 09:30:00+08:00',
    status: 'pending', consumedBy: ''
  }])}`).rows;
  assert.equal(rows[0]!.ledgerId, String.raw`CD\\1|x`);
  assert.equal(rows[0]!.decisionEvidence, String.raw`task.md#HDR\\1|x`);
});
