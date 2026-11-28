import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeIncident, evaluateIncident } from '../src/index.js';

const HOUR = 3600000;
const MIN = 60000;

function closeTo(actual, expected, epsilon = 1e-9) {
  assert.ok(
    Math.abs(actual - expected) < epsilon,
    `expected ${actual} to be close to ${expected}`,
  );
}

test('shared root cause across a shared dependency is attributed once', () => {
  const report = analyzeIncident({
    window: { start: 0, end: HOUR, bucketMinutes: 60 },
    services: [
      { id: 'db', slo: { target: 0.999 } },
      { id: 'api', dependsOn: ['db'], slo: { target: 0.999 } },
      { id: 'web', dependsOn: ['db'], slo: { target: 0.999 } },
    ],
    traffic: [
      { ts: 0, service: 'db', requests: 20000 },
      { ts: 0, service: 'api', requests: 10000 },
      { ts: 0, service: 'web', requests: 10000 },
    ],
    failures: [
      { ts: 0, service: 'db', requests: 200, rootCause: 'rc-db' },
      { ts: 0, service: 'api', requests: 100, rootCause: 'rc-db' },
      { ts: 0, service: 'web', requests: 80, rootCause: 'rc-db' },
    ],
  });

  assert.equal(report.global.rootCauses.length, 1);
  const rc = report.global.rootCauses[0];
  assert.equal(rc.id, 'rc-db');
  assert.deepEqual(rc.services, ['api', 'db', 'web']);
  assert.equal(rc.shared, true);
  assert.equal(rc.involvesSharedDependency, true);
  closeTo(rc.failedLogical, 380);

  // Global impact counts every logical failure across services sharing the
  // root cause, so it is not limited by whichever service exhausts first.
  closeTo(report.global.totalFailedLogical, 380);

  const api = report.services.find((s) => s.service === 'api');
  closeTo(api.errorRate, 0.01);
  closeTo(api.budgetConsumed, 10);
  assert.equal(api.exhausted, true);
});

test('retry amplification is measured and downstream retries are de-duplicated', () => {
  const report = analyzeIncident({
    window: { start: 0, end: HOUR, bucketMinutes: 60 },
    services: [{ id: 'api' }, { id: 'db' }],
    traffic: [{ ts: 0, service: 'api', requests: 1000 }],
    failures: [
      { ts: 0, service: 'api', requests: 100, retryAttempts: 400, rootCause: 'rc-1' },
    ],
    retries: [{ ts: 0, from: 'api', to: 'db', attempts: 300, failures: 60 }],
  });

  const api = report.services.find((s) => s.service === 'api');
  // (400 inline + 300 downstream attempts) / (100 + 60 logical failures)
  closeTo(api.retryAmplification, 700 / 160);
  const db = report.services.find((s) => s.service === 'db');
  closeTo(db.totalRequests, 300);
  closeTo(db.failedLogical, 60);
  closeTo(db.retryAttributedFailed, 60);

  // The 60 downstream failures are the same logical requests already counted
  // at the source, so the global figure stays at 100 instead of 160.
  closeTo(report.global.totalFailedLogical, 100);
  closeTo(report.global.retryAmplification.attempts, 700);
  closeTo(report.global.retryAmplification.logical, 160);
  closeTo(report.global.retryAmplification.extraRequests, 540);
});

test('staged partial recovery scales failures down then to zero', () => {
  const traffic = [];
  const failures = [];
  for (let i = 0; i < 6; i += 1) {
    traffic.push({ ts: i * 10 * MIN, service: 'api', requests: 1000 });
    failures.push({ ts: i * 10 * MIN, service: 'api', requests: 100, rootCause: 'rc-x' });
  }
  const report = analyzeIncident({
    window: { start: 0, end: HOUR, bucketMinutes: 10 },
    services: [{ id: 'api', slo: { target: 0.99 } }],
    traffic,
    failures,
    recovery: [
      { ts: 20 * MIN, rootCause: 'rc-x', fraction: 0.5 },
      { ts: 40 * MIN, rootCause: 'rc-x', fraction: 1 },
    ],
  });

  const api = report.services.find((s) => s.service === 'api');
  // buckets 0-1 full (100 each), buckets 2-3 halved (50 each), buckets 4-5 zero
  closeTo(api.failedLogical, 300);
  closeTo(api.errorRate, 300 / 6000);
});

test('historical budget consumption pushes the service over budget', () => {
  const report = analyzeIncident({
    window: { start: 0, end: HOUR, bucketMinutes: 30 },
    services: [{ id: 'api', slo: { target: 0.999 } }, { id: 'worker' }],
    traffic: [
      { ts: 0, service: 'api', requests: 50000 },
      { ts: 30 * MIN, service: 'api', requests: 50000 },
      { ts: 0, service: 'worker', requests: 100000 },
    ],
    failures: [
      { ts: 0, service: 'api', requests: 25, rootCause: 'rc-1' },
      { ts: 30 * MIN, service: 'api', requests: 25, rootCause: 'rc-1' },
      { ts: 0, service: 'worker', requests: 10, rootCause: 'rc-2' },
    ],
    history: [{ service: 'api', consumedFraction: 0.7 }],
  });

  const api = report.services.find((s) => s.service === 'api');
  closeTo(api.budgetConsumed, 0.5);
  closeTo(api.totalConsumed, 1.2);
  assert.equal(api.exhausted, true);
  assert.equal(api.overBudgetIntervals.length, 1);
  // bucket 0 burns 0.25 (cumulative 0.95), bucket 1 crosses 100% of budget
  assert.equal(api.overBudgetIntervals[0].start, 30 * MIN);
  assert.equal(api.overBudgetIntervals[0].end, HOUR);

  const worker = report.services.find((s) => s.service === 'worker');
  assert.equal(worker.exhausted, false);
  assert.equal(worker.overBudgetIntervals.length, 0);
});

test('notification advice flags missing and late customer notifications', () => {
  const base = {
    window: { start: 0, end: HOUR, bucketMinutes: 60 },
    services: [{ id: 'api' }],
    customerTiers: {
      enterprise: { weight: 10, notifyThreshold: 0.005 },
      default: { weight: 1, notifyThreshold: 0.01 },
    },
    traffic: [
      { ts: 0, service: 'api', tier: 'enterprise', requests: 10000 },
      { ts: 0, service: 'api', tier: 'default', requests: 10000 },
    ],
    failures: [
      { ts: 0, service: 'api', tier: 'enterprise', requests: 200, rootCause: 'rc-1' },
      { ts: 0, service: 'api', tier: 'default', requests: 50, rootCause: 'rc-1' },
    ],
  };

  const missing = evaluateIncident({ ...base, notifications: [] });
  assert.equal(missing.notificationAdvice.recommendations.length, 1);
  const rec = missing.notificationAdvice.recommendations[0];
  assert.equal(rec.tier, 'enterprise');
  assert.equal(rec.status, 'missing');
  assert.equal(rec.severity, 'major'); // 2% impact vs 0.5% threshold
  assert.deepEqual(rec.services, ['api']);

  const late = evaluateIncident({
    ...base,
    notifications: [{ ts: 30 * MIN, tiers: ['enterprise'], channel: 'status-page' }],
  });
  assert.equal(late.notificationAdvice.recommendations.length, 1);
  assert.equal(late.notificationAdvice.recommendations[0].status, 'late');
  assert.equal(late.notificationAdvice.recommendations[0].delayMs, 30 * MIN);

  const sent = evaluateIncident({
    ...base,
    notifications: [{ ts: 0, tiers: ['enterprise'], channel: 'status-page' }],
  });
  assert.equal(sent.notificationAdvice.recommendations.length, 0);
  assert.equal(sent.notificationAdvice.summary.missing, 0);
});

test('tier weighting feeds the global weighted impact score', () => {
  const report = analyzeIncident({
    window: { start: 0, end: HOUR, bucketMinutes: 60 },
    services: [{ id: 'api' }],
    customerTiers: {
      enterprise: { weight: 10, notifyThreshold: 0.005 },
      default: { weight: 1, notifyThreshold: 0.01 },
    },
    traffic: [
      { ts: 0, service: 'api', tier: 'enterprise', requests: 1000 },
      { ts: 0, service: 'api', tier: 'default', requests: 1000 },
    ],
    failures: [
      { ts: 0, service: 'api', tier: 'enterprise', requests: 10, rootCause: 'rc-1' },
      { ts: 0, service: 'api', tier: 'default', requests: 10, rootCause: 'rc-1' },
    ],
  });

  closeTo(report.global.byTier.enterprise.impactFraction, 0.01);
  closeTo(report.global.weightedImpactScore, 0.01 * 10 + 0.01 * 1);
});
