import test from 'node:test';
import assert from 'node:assert/strict';

import { eventCatalog, validateTaskEventRequest } from '../../../lib/task/events.ts';

void test('event catalog exposes the approved closed set', () => {
  assert.equal(eventCatalog.length, 18);
  assert.equal(new Set(eventCatalog).size, 18);
  assert.ok(eventCatalog.includes('review-code.superseded'));
  assert.ok(eventCatalog.includes('manual-validation.started'));
  assert.ok(eventCatalog.includes('manual-validation.completed'));
  assert.ok(eventCatalog.includes('validation-run.started'));
  assert.ok(eventCatalog.includes('validation-run.completed'));
});

void test('event payload validation rejects fields outside an event schema', () => {
  const result = validateTaskEventRequest({
    taskRef: '1', event: 'analyze.started', agent: 'codex', round: 1, artifact: 'analysis.md'
  });
  assert.equal(result?.code, 'EVENT_PAYLOAD_INVALID');
});

void test('executor completions require both artifact digests', () => {
  for (const [event, artifact] of [
    ['analyze.completed', 'analysis.md'],
    ['plan.completed', 'plan.md'],
    ['code.completed', 'code.md']
  ] as const) {
    const missing = validateTaskEventRequest({
      taskRef: '1', event, agent: 'codex', artifact
    });
    assert.equal(missing?.code, 'EVENT_PAYLOAD_INVALID');

    const malformed = validateTaskEventRequest({
      taskRef: '1', event, agent: 'codex', artifact,
      artifactSha256: '0', semanticDigest: '0'
    });
    assert.equal(malformed?.code, 'EVENT_PAYLOAD_INVALID');
  }
});

void test('code fix completion requires its review identity', () => {
  const result = validateTaskEventRequest({
    taskRef: '1', event: 'code.completed', agent: 'codex', round: 2,
    artifact: 'code-r2.md', blockers: 1, major: 0, minor: 0, manualValidation: 0
  });
  assert.equal(result?.code, 'EVENT_PAYLOAD_INVALID');
});

void test('decision implementation identity is canonical and mutually exclusive with fix identity', () => {
  assert.equal(validateTaskEventRequest({
    taskRef: '1', event: 'code.started', agent: 'codex', implementationInput: 'II-1',
    fixFor: 'review-code.md'
  })?.code, 'EVENT_PAYLOAD_INVALID');
  assert.equal(validateTaskEventRequest({
    taskRef: '1', event: 'code.started', agent: 'codex', implementationInput: 'II-0'
  })?.code, 'EVENT_PAYLOAD_INVALID');
});

void test('manual-validation started accepts only a canonical transaction identity', () => {
  assert.equal(validateTaskEventRequest({
    taskRef: '1', event: 'manual-validation.started', agent: 'codex',
    initiator: 'model', requestId: 'mv-1', reasonCode: 'user-request', transactionId: 'mv-generation-1'
  }), null);
  assert.equal(validateTaskEventRequest({
    taskRef: '1', event: 'manual-validation.started', agent: 'codex',
    initiator: 'model', requestId: 'mv-1', reasonCode: 'user-request', transactionId: 'bad id'
  })?.code, 'EVENT_PAYLOAD_INVALID');
});
