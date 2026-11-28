function toMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  const parsed = Date.parse(ts);
  if (Number.isNaN(parsed)) throw new Error(`invalid timestamp: ${ts}`);
  return parsed;
}

function severityFor(ratio) {
  if (ratio >= 10) return 'critical';
  if (ratio >= 3) return 'major';
  return 'minor';
}

// Compares per-tier customer impact against notification thresholds and the
// notifications that were actually sent, producing recommendations for
// missing or late customer communication.
export function recommendNotifications(report) {
  const actual = (report.notifications ?? []).map((n) => ({
    ts: toMs(n.ts),
    tiers: n.tiers ?? null,
    services: n.services ?? null,
    channel: n.channel ?? 'status-page',
  }));

  const impactedServices = report.services
    .filter((s) => s.failedLogical > 0)
    .map((s) => s.service)
    .sort();
  const exhaustedServices = report.services
    .filter((s) => s.exhausted)
    .map((s) => s.service)
    .sort();

  const recommendations = [];
  for (const [tier, stats] of Object.entries(report.global.byTier)) {
    if (stats.impactFraction < stats.notifyThreshold) continue;
    const ratio = stats.impactFraction / stats.notifyThreshold;
    const covering = actual
      .filter((n) => !n.tiers || n.tiers.includes(tier))
      .sort((a, b) => a.ts - b.ts);
    const recommendAt = stats.thresholdCrossedAt ?? report.window.start;
    let status;
    let sentAt = null;
    let delayMs = null;
    if (covering.length === 0) {
      status = 'missing';
    } else if (covering[0].ts > recommendAt) {
      status = 'late';
      sentAt = covering[0].ts;
      delayMs = covering[0].ts - recommendAt;
    } else {
      status = 'sent';
      sentAt = covering[0].ts;
    }
    if (status === 'sent') continue;
    recommendations.push({
      tier,
      severity: severityFor(ratio),
      status,
      recommendAt,
      sentAt,
      delayMs,
      impactFraction: stats.impactFraction,
      notifyThreshold: stats.notifyThreshold,
      services: impactedServices,
      message:
        status === 'missing'
          ? `notify ${tier} customers: impact ${(stats.impactFraction * 100).toFixed(2)}% ` +
            `exceeds threshold ${(stats.notifyThreshold * 100).toFixed(2)}%`
          : `notification for ${tier} customers was ${Math.round(delayMs / 60000)}m late`,
    });
  }

  recommendations.sort((a, b) => a.recommendAt - b.recommendAt);
  return {
    recommendations,
    impactedServices,
    exhaustedServices,
    summary: {
      missing: recommendations.filter((r) => r.status === 'missing').length,
      late: recommendations.filter((r) => r.status === 'late').length,
    },
  };
}
