import { analyzeIncident } from './analyze.js';
import { recommendNotifications } from './notify.js';

export { analyzeIncident, recommendNotifications };

// Full offline pipeline: impact analysis plus notification recommendations.
export function evaluateIncident(input) {
  const report = analyzeIncident(input);
  return {
    ...report,
    notificationAdvice: recommendNotifications(report),
  };
}
