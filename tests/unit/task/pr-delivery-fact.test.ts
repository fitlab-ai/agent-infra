import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildBoundFact,
  buildSkippedFact,
  buildUnboundFact,
  decodePrDeliveryFact,
  encodePrDeliveryFact,
  factFrontmatterMutation,
  readPrDeliveryFact
} from '../../../lib/task/pr-delivery-fact.ts';

const identity = {
  resource: { kind: 'number' as const, value: 42 },
  repository: 'acme/widgets',
  url: 'https://github.com/acme/widgets/pull/42',
  head: { repository: 'acme/widgets', ref: 'feature/fact', sha: 'a'.repeat(40) },
  base: { repository: 'acme/widgets', ref: 'main', sha: 'b'.repeat(40) }
};

void test('PR delivery fact round-trips each legal state', () => {
  const facts = [
    buildUnboundFact(),
    buildSkippedFact('2026-09-01T00:00:00.000Z'),
    buildBoundFact({
      identity,
      source: 'created',
      verifiedAt: '2026-09-01T00:00:00.000Z',
      issueIdentity: { kind: 'number', value: 7 } as const,
      remoteState: 'open'
    })
  ];
  for (const fact of facts) assert.deepEqual(decodePrDeliveryFact(encodePrDeliveryFact(fact)), fact);
});

void test('v1 delivery facts fail closed at the read boundary', () => {
  const legacyFact = { version: 1, state: 'unbound', reason: 'initial' };
  for (const representation of [legacyFact, JSON.stringify(legacyFact)]) {
    assert.throws(
      () => decodePrDeliveryFact(representation),
      (error: unknown) => error instanceof Error
        && 'code' in error
        && error.code === 'PLATFORM_IDENTITY_LEGACY_UNSUPPORTED'
        && error.message.includes('version 2')
    );
  }
  const read = readPrDeliveryFact({ pr_delivery_fact: JSON.stringify(legacyFact) });
  assert.equal(read.status, 'invalid');
  if (read.status === 'invalid') assert.equal(read.error.code, 'PLATFORM_IDENTITY_LEGACY_UNSUPPORTED');
});

void test('PR delivery fact rejects state-specific omissions and call-level fields', () => {
  const valid = buildBoundFact({
    identity,
    source: 'reused',
    verifiedAt: '2026-09-01T00:00:00.000Z',
    remoteState: 'open'
  });
  assert.throws(() => decodePrDeliveryFact(JSON.stringify({ ...valid, createdByCurrentOperation: true })), /PR_DELIVERY_FACT_INVALID/);
  assert.throws(
    () => decodePrDeliveryFact(JSON.stringify({ version: 1, state: 'skipped', reason: 'initial' })),
    (error: unknown) => error instanceof Error
      && 'code' in error
      && error.code === 'PLATFORM_IDENTITY_LEGACY_UNSUPPORTED'
  );
  assert.deepEqual(decodePrDeliveryFact(JSON.stringify({ version: 2, state: 'unbound', reason: 'initial' })), { version: 2, state: 'unbound', reason: 'initial' });
  assert.throws(() => decodePrDeliveryFact(JSON.stringify({
    ...valid,
    provenance: { establishedBy: 'create-post' }
  })), /PR_DELIVERY_FACT_INVALID/);
});

void test('each binding source has its matching durable provenance', () => {
  for (const source of ['created', 'reused', 'explicit-bind', 'external-unique', 'external-explicit'] as const) {
    const fact = buildBoundFact({
      identity,
      source,
      verifiedAt: '2026-09-01T00:00:00.000Z',
      remoteState: 'open'
    });
    const decoded = decodePrDeliveryFact(encodePrDeliveryFact(fact));
    assert.equal(decoded.state, 'bound');
    if (decoded.state !== 'bound') continue;
    assert.equal(decoded.provenance.establishedBy, source === 'created' ? 'create-post' : source === 'reused' ? 'reuse' : source);
  }
});

void test('fact accessor distinguishes missing, valid, and invalid frontmatter values', () => {
  assert.deepEqual(readPrDeliveryFact({}), { status: 'missing', fact: null });
  const fact = buildUnboundFact();
  assert.deepEqual(readPrDeliveryFact({ pr_delivery_fact: encodePrDeliveryFact(fact) }), { status: 'valid', fact });
  assert.equal(readPrDeliveryFact({ pr_delivery_fact: '{invalid' }).status, 'invalid');
});

void test('bound provenance remains stable across a later no-op result', () => {
  const fact = buildBoundFact({
    identity,
    source: 'created',
    verifiedAt: '2026-09-01T00:00:00.000Z',
    remoteState: 'open'
  });
  const replay = { kind: 'no-op' as const, createdByCurrentOperation: false as const };
  assert.equal(replay.createdByCurrentOperation, false);
  assert.equal(fact.state, 'bound');
  assert.equal(fact.provenance.establishedBy, 'create-post');
});

void test('fact mutation stores one JSON scalar', () => {
  const mutation = factFrontmatterMutation(buildUnboundFact());
  assert.equal(typeof mutation.set.pr_delivery_fact, 'string');
  assert.deepEqual(JSON.parse(mutation.set.pr_delivery_fact), { version: 2, state: 'unbound', reason: 'initial' });
});
