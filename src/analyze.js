const DEFAULT_BUCKET_MINUTES = 5;
const DEFAULT_SLO_TARGET = 0.999;
const DEFAULT_NOTIFY_THRESHOLD = 0.01;
const MAX_BUCKETS = 100000;

function toMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  const parsed = Date.parse(ts);
  if (Number.isNaN(parsed)) {
    throw new Error(`invalid timestamp: ${ts}`);
  }
  return parsed;
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

function normalizeInput(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('input must be an object');
  }
  const events = {
    traffic: input.traffic ?? [],
    failures: input.failures ?? [],
    retries: input.retries ?? [],
    recovery: input.recovery ?? [],
    notifications: input.notifications ?? [],
  };
  for (const [name, list] of Object.entries(events)) {
    if (!Array.isArray(list)) {
      throw new Error(`${name} must be an array`);
    }
  }

  const timestamps = [];
  for (const e of events.traffic) timestamps.push(toMs(e.ts));
  for (const e of events.failures) timestamps.push(toMs(e.ts));
  for (const e of events.retries) timestamps.push(toMs(e.ts));
  for (const e of events.recovery) timestamps.push(toMs(e.ts));

  let start;
  let end;
  if (input.window) {
    start = toMs(input.window.start);
    end = toMs(input.window.end);
  } else {
    if (timestamps.length === 0) {
      throw new Error('cannot derive analysis window: no events and no window given');
    }
    start = Math.min(...timestamps);
    end = Math.max(...timestamps) + 1;
  }
  const bucketMinutes = input.window?.bucketMinutes ?? DEFAULT_BUCKET_MINUTES;
  if (!(bucketMinutes > 0)) {
    throw new Error('bucketMinutes must be positive');
  }
  const bucketMs = bucketMinutes * 60 * 1000;
  const bucketCount = Math.max(1, Math.ceil((end - start) / bucketMs));
  if (bucketCount > MAX_BUCKETS) {
    throw new Error(`window too large: ${bucketCount} buckets exceeds limit`);
  }
  end = start + bucketCount * bucketMs;

  const services = new Map();
  for (const svc of input.services ?? []) {
    if (!svc.id) throw new Error('service entry requires an id');
    services.set(svc.id, {
      id: svc.id,
      dependsOn: svc.dependsOn ?? [],
      sloTarget: svc.slo?.target ?? DEFAULT_SLO_TARGET,
    });
  }
  const ensureService = (id) => {
    if (!services.has(id)) {
      services.set(id, { id, dependsOn: [], sloTarget: DEFAULT_SLO_TARGET });
    }
    return services.get(id);
  };
  for (const e of events.traffic) ensureService(e.service);
  for (const e of events.failures) ensureService(e.service);
  for (const e of events.retries) {
    ensureService(e.from);
    ensureService(e.to);
  }

  const tiers = new Map();
  for (const [name, cfg] of Object.entries(input.customerTiers ?? {})) {
    tiers.set(name, {
      weight: cfg.weight ?? 1,
      notifyThreshold: cfg.notifyThreshold ?? DEFAULT_NOTIFY_THRESHOLD,
    });
  }
  if (!tiers.has('default')) {
    tiers.set('default', { weight: 1, notifyThreshold: DEFAULT_NOTIFY_THRESHOLD });
  }

  const history = new Map();
  for (const h of input.history ?? []) {
    history.set(h.service, (history.get(h.service) ?? 0) + (h.consumedFraction ?? 0));
  }

  return {
    window: { start, end, bucketMs, bucketCount },
    services,
    tiers,
    history,
    traffic: events.traffic,
    failures: events.failures,
    retries: events.retries,
    recovery: events.recovery.map((e) => ({
      ts: toMs(e.ts),
      rootCause: e.rootCause ?? null,
      service: e.service ?? null,
      fraction: clamp01(e.fraction ?? 0),
    })),
    notifications: events.notifications,
  };
}

function bucketIndex(window, ts) {
  const idx = Math.floor((ts - window.start) / window.bucketMs);
  return Math.min(window.bucketCount - 1, Math.max(0, idx));
}

function buildRecoveryTimeline(recovery) {
  const byRootCause = new Map();
  const byService = new Map();
  for (const e of recovery) {
    if (e.rootCause) {
      if (!byRootCause.has(e.rootCause)) byRootCause.set(e.rootCause, []);
      byRootCause.get(e.rootCause).push(e);
    }
    if (e.service) {
      if (!byService.has(e.service)) byService.set(e.service, []);
      byService.get(e.service).push(e);
    }
  }
  for (const list of [...byRootCause.values(), ...byService.values()]) {
    list.sort((a, b) => a.ts - b.ts);
  }
  return { byRootCause, byService };
}

// Effective remaining failure fraction at time ts: staged recovery events
// multiply, e.g. 50% recovery then 50% again leaves 25% of failures active.
function recoveryFactor(timeline, failure, ts) {
  let factor = 1;
  const apply = (list) => {
    if (!list) return;
    for (const e of list) {
      if (e.ts <= ts) factor *= 1 - e.fraction;
      else break;
    }
  };
  if (failure.rootCause) apply(timeline.byRootCause.get(failure.rootCause));
  apply(timeline.byService.get(failure.service));
  return Math.max(0, factor);
}

function emptyBucket() {
  return {
    requests: 0,
    failedLogical: 0,
    retryAttempts: 0,
    retryLogical: 0,
    retryAttributedFailed: 0,
    tiers: new Map(),
  };
}

function tierBucket(bucket, tier) {
  if (!bucket.tiers.has(tier)) {
    bucket.tiers.set(tier, { requests: 0, failed: 0 });
  }
  return bucket.tiers.get(tier);
}

function computeOverBudgetIntervals(window, buckets, totalRequests, allowedErrorRate, historicalConsumed) {
  if (totalRequests <= 0 || allowedErrorRate <= 0) return [];
  const intervals = [];
  let cumulative = historicalConsumed;
  let open = null;
  let lastFailureIdx = -1;
  for (let i = 0; i < buckets.length; i += 1) {
    const b = buckets[i];
    const burn = (b.failedLogical / totalRequests) / allowedErrorRate;
    cumulative += burn;
    if (b.failedLogical > 0) lastFailureIdx = i;
    if (cumulative >= 1 && !open && b.failedLogical > 0) {
      open = { startIdx: i, peakBurnMultiple: 0 };
    }
    if (open) {
      const rate = b.requests > 0 ? b.failedLogical / b.requests : 0;
      open.peakBurnMultiple = Math.max(open.peakBurnMultiple, rate / allowedErrorRate);
      if (lastFailureIdx >= open.startIdx && b.failedLogical === 0 && i > lastFailureIdx) {
        intervals.push({
          start: window.start + open.startIdx * window.bucketMs,
          end: window.start + (lastFailureIdx + 1) * window.bucketMs,
          peakBurnMultiple: open.peakBurnMultiple,
        });
        open = null;
      }
    }
  }
  if (open) {
    intervals.push({
      start: window.start + open.startIdx * window.bucketMs,
      end: window.start + (Math.max(lastFailureIdx, open.startIdx) + 1) * window.bucketMs,
      peakBurnMultiple: open.peakBurnMultiple,
    });
  }
  return intervals;
}

export function analyzeIncident(input) {
  const model = normalizeInput(input);
  const { window } = model;
  const timeline = buildRecoveryTimeline(model.recovery);

  const svcBuckets = new Map();
  for (const id of model.services.keys()) {
    svcBuckets.set(id, Array.from({ length: window.bucketCount }, emptyBucket));
  }

  for (const e of model.traffic) {
    const idx = bucketIndex(window, toMs(e.ts));
    const bucket = svcBuckets.get(e.service)[idx];
    const tier = e.tier ?? 'default';
    bucket.requests += e.requests;
    tierBucket(bucket, tier).requests += e.requests;
  }

  const rootCauses = new Map();
  const recordRootCause = (id, service, ts, failedLogical) => {
    if (!rootCauses.has(id)) {
      rootCauses.set(id, {
        id,
        services: new Set(),
        failedLogical: 0,
        firstSeen: ts,
        lastSeen: ts,
      });
    }
    const rc = rootCauses.get(id);
    rc.services.add(service);
    rc.failedLogical += failedLogical;
    rc.firstSeen = Math.min(rc.firstSeen, ts);
    rc.lastSeen = Math.max(rc.lastSeen, ts);
  };

  for (const e of model.failures) {
    const ts = toMs(e.ts);
    const idx = bucketIndex(window, ts);
    const bucket = svcBuckets.get(e.service)[idx];
    const tier = e.tier ?? 'default';
    const factor = recoveryFactor(timeline, e, ts);
    const effective = e.requests * factor;
    bucket.failedLogical += effective;
    const attempts = e.retryAttempts ?? e.requests;
    bucket.retryAttempts += attempts;
    bucket.retryLogical += e.requests;
    tierBucket(bucket, tier).failed += effective;
    recordRootCause(e.rootCause ?? `unattributed:${e.service}`, e.service, ts, effective);
  }

  // Retry storms against a dependency: extra attempts add load to the target,
  // but the logical failure was already counted at the source service, so the
  // downstream failures are tracked separately and de-duplicated globally.
  for (const e of model.retries) {
    const ts = toMs(e.ts);
    const idx = bucketIndex(window, toMs(e.ts));
    const target = svcBuckets.get(e.to)[idx];
    target.requests += e.attempts;
    target.retryAttributedFailed += e.failures;
    target.failedLogical += e.failures;
    const source = svcBuckets.get(e.from)[idx];
    source.retryAttempts += e.attempts;
    source.retryLogical += e.failures > 0 ? e.failures : 1;
  }

  const services = [];
  for (const [id, svc] of model.services) {
    const buckets = svcBuckets.get(id);
    let totalRequests = 0;
    let failedLogical = 0;
    let retryAttempts = 0;
    let retryLogical = 0;
    let retryAttributedFailed = 0;
    for (const b of buckets) {
      totalRequests += b.requests;
      failedLogical += b.failedLogical;
      retryAttempts += b.retryAttempts;
      retryLogical += b.retryLogical;
      retryAttributedFailed += b.retryAttributedFailed;
    }
    const allowedErrorRate = 1 - svc.sloTarget;
    const errorRate = totalRequests > 0 ? failedLogical / totalRequests : 0;
    const budgetConsumed = allowedErrorRate > 0 ? errorRate / allowedErrorRate : 0;
    const historicalConsumed = model.history.get(id) ?? 0;
    const totalConsumed = historicalConsumed + budgetConsumed;
    services.push({
      service: id,
      dependsOn: svc.dependsOn,
      sloTarget: svc.sloTarget,
      totalRequests,
      failedLogical,
      retryAttributedFailed,
      errorRate,
      allowedErrorRate,
      retryAmplification: retryLogical > 0 ? retryAttempts / retryLogical : 1,
      historicalConsumed,
      budgetConsumed,
      totalConsumed,
      exhausted: totalConsumed >= 1,
      overBudgetIntervals: computeOverBudgetIntervals(
        window, buckets, totalRequests, allowedErrorRate, historicalConsumed,
      ),
    });
  }

  // Global aggregation: shared root causes are counted once per logical
  // request, and retry-attributed downstream failures are de-duplicated so
  // the global figure is neither inflated by amplification nor deflated when
  // a single service exhausts its budget.
  const tierTotals = new Map();
  for (const [name] of model.tiers) {
    tierTotals.set(name, {
      requests: 0,
      failed: 0,
      failedByBucket: new Array(window.bucketCount).fill(0),
    });
  }
  let totalRequests = 0;
  let totalFailedLogical = 0;
  let totalRetryAttempts = 0;
  let totalRetryLogical = 0;
  for (let i = 0; i < window.bucketCount; i += 1) {
    for (const [id] of model.services) {
      const b = svcBuckets.get(id)[i];
      totalRequests += b.requests;
      totalFailedLogical += b.failedLogical - b.retryAttributedFailed;
      totalRetryAttempts += b.retryAttempts;
      totalRetryLogical += b.retryLogical;
      for (const [tier, agg] of b.tiers) {
        const t = tierTotals.get(tier) ?? tierTotals.get('default');
        t.requests += agg.requests;
        t.failed += agg.failed;
        t.failedByBucket[i] += agg.failed;
      }
    }
  }
  totalFailedLogical = Math.max(0, totalFailedLogical);

  const byTier = {};
  let weightedImpactScore = 0;
  for (const [name, totals] of tierTotals) {
    if (totals.requests === 0 && totals.failed === 0) continue;
    const cfg = model.tiers.get(name);
    const impactFraction = totals.requests > 0 ? totals.failed / totals.requests : 0;
    const weightedImpact = impactFraction * cfg.weight;
    weightedImpactScore += weightedImpact;
    let thresholdCrossedAt = null;
    if (totals.requests > 0 && impactFraction >= cfg.notifyThreshold) {
      let cumulative = 0;
      for (let i = 0; i < window.bucketCount; i += 1) {
        cumulative += totals.failedByBucket[i];
        if (cumulative / totals.requests >= cfg.notifyThreshold) {
          thresholdCrossedAt = window.start + i * window.bucketMs;
          break;
        }
      }
    }
    byTier[name] = {
      requests: totals.requests,
      failed: totals.failed,
      impactFraction,
      weight: cfg.weight,
      notifyThreshold: cfg.notifyThreshold,
      thresholdCrossedAt,
      weightedImpact,
    };
  }

  const dependedOnCount = new Map();
  for (const [, svc] of model.services) {
    for (const dep of svc.dependsOn) {
      dependedOnCount.set(dep, (dependedOnCount.get(dep) ?? 0) + 1);
    }
  }
  const rootCauseReport = [...rootCauses.values()].map((rc) => ({
    id: rc.id,
    services: [...rc.services].sort(),
    failedLogical: rc.failedLogical,
    firstSeen: rc.firstSeen,
    lastSeen: rc.lastSeen,
    shared: rc.services.size > 1,
    involvesSharedDependency: [...rc.services].some((s) => (dependedOnCount.get(s) ?? 0) > 1),
  })).sort((a, b) => b.failedLogical - a.failedLogical);

  return {
    window: {
      start: window.start,
      end: window.end,
      bucketMinutes: window.bucketMs / 60000,
    },
    services,
    notifications: model.notifications,
    global: {
      totalRequests,
      totalFailedLogical,
      errorRate: totalRequests > 0 ? totalFailedLogical / totalRequests : 0,
      byTier,
      weightedImpactScore,
      retryAmplification: {
        attempts: totalRetryAttempts,
        logical: totalRetryLogical,
        factor: totalRetryLogical > 0 ? totalRetryAttempts / totalRetryLogical : 1,
        extraRequests: Math.max(0, totalRetryAttempts - totalRetryLogical),
      },
      rootCauses: rootCauseReport,
    },
  };
}
