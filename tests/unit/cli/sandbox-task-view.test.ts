import assert from 'node:assert/strict';
import test from 'node:test';

import {
  accessSandboxTaskView,
  mergeSandboxTaskView,
  parseSandboxTaskView,
  projectSandboxTaskView,
  taskViewFromStatus
} from '../../../lib/sandbox/control/task-view.ts';

const taskId = 'TASK-20260904-002344';
const requestId = '0123456789abcdef0123456789abcdef';
const generation = 'generation-1';
const receipt = {
  version: 4,
  taskId,
  intent: 'complete',
  receiptId: 'receipt-1',
  revision: 4,
  lifecycle: 'done',
  taskComment: 'done',
  verification: 'done',
  summary: 'pending',
  warningProjection: 'done',
  warnings: [],
  updatedAt: '2026-09-18T00:00:00.000Z',
  lastError: null,
  controlBinding: { generation, requestId }
};

void test('task-view projection distinguishes active current from completed current', () => {
  assert.deepEqual(projectSandboxTaskView({
    mode: 'task-bound', taskId, generation, source: 'active', sourceMatches: true
  }), {
    state: 'current', taskId, observedSource: 'active', receipt: null, reasonCode: null
  });
  const completed = projectSandboxTaskView({
    mode: 'task-bound', taskId, generation, source: 'completed', sourceMatches: true,
    receipt, requestId
  });
  assert.equal(completed.state, 'current');
  assert.equal(completed.observedSource, 'completed');
  assert.equal(completed.receipt?.requestId, requestId);
});

void test('active source with a valid completion receipt remains finalized-stale after broker restart', () => {
  const view = projectSandboxTaskView({
    mode: 'task-bound', taskId, generation, source: 'active', sourceMatches: false,
    receipt, requestId
  });
  assert.equal(view.state, 'finalized-stale');
  assert.equal(accessSandboxTaskView(view, 'progress').allowed, false);
});

void test('broker restart preserves stale or unknown evidence until a new re-entry projection', () => {
  const stale = projectSandboxTaskView({
    mode: 'task-bound', taskId, generation, source: 'active', sourceMatches: false,
    receipt, requestId
  });
  const active = projectSandboxTaskView({
    mode: 'task-bound', taskId, generation, source: 'active', sourceMatches: true
  });
  assert.equal(mergeSandboxTaskView(active, stale).state, 'finalized-stale');
  assert.equal(mergeSandboxTaskView(active, {
    state: 'unknown', taskId, observedSource: 'unknown', receipt: null,
    reasonCode: 'SANDBOX_TASK_VIEW_STATUS_INVALID'
  }).state, 'unknown');
  const completed = projectSandboxTaskView({
    mode: 'task-bound', taskId, generation, source: 'completed', sourceMatches: true,
    receipt, requestId
  });
  assert.equal(mergeSandboxTaskView(completed, stale).state, 'finalized-stale');
});

void test('receipt and source conflicts fail closed as unknown', () => {
  const view = projectSandboxTaskView({
    mode: 'task-bound', taskId, generation, source: 'unknown', sourceMatches: false,
    receipt: { ...receipt, controlBinding: { generation: 'other', requestId } }, requestId
  });
  assert.equal(view.state, 'unknown');
  assert.equal(accessSandboxTaskView(view, 'terminal-verdict').allowed, false);
});

void test('receipt identity rejects invalid receipt fields and request bindings', () => {
  const invalidReceipts = [
    { ...receipt, version: 3 },
    { ...receipt, revision: -1 },
    { ...receipt, lifecycle: 'running' },
    { ...receipt, summary: 'failed' },
    { ...receipt, controlBinding: { generation, requestId: 'invalid' } },
    { ...receipt, controlBinding: { generation, requestId: 'fedcba9876543210' } }
  ];

  for (const invalidReceipt of invalidReceipts) {
    assert.deepEqual(projectSandboxTaskView({
      mode: 'task-bound', taskId, generation, source: 'completed', sourceMatches: true,
      receipt: invalidReceipt, requestId
    }), {
      state: 'unknown', taskId, observedSource: 'completed', receipt: null,
      reasonCode: 'SANDBOX_TASK_VIEW_EVIDENCE_UNAVAILABLE'
    });
  }
});

void test('status schema is v3-only and keeps health separate from task view', () => {
  const view = parseSandboxTaskView({
    state: 'finalized-stale', taskId, observedSource: 'active', receipt: {
      receiptId: 'receipt-1', revision: 4, generation, requestId
    }, reasonCode: 'SANDBOX_TASK_VIEW_FINALIZED'
  });
  assert.equal(view.state, 'finalized-stale');
  assert.equal(taskViewFromStatus({ version: 3, generation, taskView: view }).state, 'finalized-stale');
  assert.throws(() => taskViewFromStatus({ version: 2, taskView: view }), /SANDBOX_TASK_VIEW_INVALID/);
  assert.throws(() => taskViewFromStatus({
    version: 3,
    generation: 'other-generation',
    taskView: view
  }), /SANDBOX_TASK_VIEW_INVALID/);
});

void test('task-view parsing preserves unknown fields and prioritizes schema errors', () => {
  const view = {
    state: 'current', taskId, observedSource: 'active', receipt: null,
    reasonCode: null, extension: { preserved: true }
  };
  assert.equal(parseSandboxTaskView(view), view);
  assert.throws(() => parseSandboxTaskView({
    state: 'not-applicable', taskId, observedSource: 'active', receipt: null, reasonCode: 17
  }), /taskView schema is invalid/);
});
