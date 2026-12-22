import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createManualValidationReceipt,
  manualValidationFinalSummaryDigest,
  manualValidationFinalSummaryProjectionMatches,
  manualValidationReceiptDigest,
  validateManualValidationReceipt
} from '../../../lib/task/manual-validation-receipt.ts';

const input = {
  transactionId: 'mv-transaction-1',
  taskId: 'TASK-20260910-000001',
  prNumber: 42,
  prHeadSha: 'a'.repeat(40),
  evidenceDigest: 'b'.repeat(64),
  artifact: 'manual-validation.md',
  artifactSha256: 'c'.repeat(64),
  pendingSummaryDigest: 'd'.repeat(64),
  finalSummaryDigest: 'e'.repeat(64),
  committedAt: '2026-09-10T00:00:00.000Z'
};

void test('manual-validation receipt has a canonical digest and validates its identity', () => {
  const receipt = createManualValidationReceipt(input);
  assert.match(receipt.receiptDigest, /^[a-f0-9]{64}$/);
  assert.equal(manualValidationReceiptDigest(receipt), receipt.receiptDigest);
  assert.deepEqual(validateManualValidationReceipt(receipt), { ok: true, value: receipt });
  const mismatch = validateManualValidationReceipt(receipt, { transactionId: 'mv-other' });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.error.code, 'MANUAL_VALIDATION_RECEIPT_IDENTITY_MISMATCH');
});

void test('manual-validation receipt rejects tampered digest', () => {
  const receipt = createManualValidationReceipt(input);
  const tampered = { ...receipt, finalSummaryDigest: 'f'.repeat(64) };
  const result = validateManualValidationReceipt(tampered);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'MANUAL_VALIDATION_RECEIPT_INVALID');
});

void test('manual-validation final summary digest binds the canonical identity projection', () => {
  const placeholder = `### ✅ Manual Validation Passed\n\n<!-- manual-validation-receipt: transaction=${input.transactionId}; receipt=<receipt>; evidence=${input.evidenceDigest}; head=${input.prHeadSha} -->\n\nManual validation passed.\n`;
  const receipt = createManualValidationReceipt({
    ...input,
    finalSummaryDigest: manualValidationFinalSummaryDigest(placeholder)
  });
  const body = `<!-- sync-pr:TASK-20260910-000001:summary -->\n\n### PR 代码增减\n\nreport\n\n${placeholder.replace('<receipt>', receipt.receiptDigest)}`;
  assert.equal(manualValidationFinalSummaryProjectionMatches(body, receipt), true);
  assert.equal(manualValidationFinalSummaryProjectionMatches(body.replace(input.prHeadSha, 'f'.repeat(40)), receipt), false);
});

void test('receipt validation preserves field ordering and exact first errors', () => {
  const receipt = createManualValidationReceipt(input);
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ schema: 'other', version: 2, transactionId: null }, 'receipt schema or version is unsupported'],
    [{ version: 2, transactionId: null }, 'receipt schema or version is unsupported'],
    [{ transactionId: null, taskId: null }, 'transactionId is invalid'],
    [{ taskId: 1, prNumber: 0 }, 'taskId is invalid'],
    [{ prNumber: 0, prHeadSha: null }, 'prNumber is invalid'],
  ];
  for (const [changes, message] of cases) {
    assert.deepEqual(validateManualValidationReceipt({ ...receipt, ...changes }, { taskId: 'other' }), {
      ok: false, error: { code: 'MANUAL_VALIDATION_RECEIPT_INVALID', message }
    });
  }
});
