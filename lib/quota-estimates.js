'use strict';

// The quota period is independent of the report's calendar-day filter.
function quotaWindows(snapshot, now = Date.now()) {
  const windows = [];
  for (const id of ['antigravity', 'codex', 'claude', 'grok']) {
    const source = snapshot?.[id];
    const limits = source?.rateLimits;
    if (!limits || (id === 'codex' && ['api', 'apikey'].includes(source.authMode))) continue;
    const rows = id === 'claude'
      ? [[limits.fiveHour, 300], [limits.sevenDay, 10080], [limits.sevenDayFable, 10080, 'Fable']]
          .filter(([item]) => item).map(([item, windowMinutes, group]) => ({ ...item, windowMinutes, group }))
      : limits.windows || [];
    for (const { group, windowMinutes, usedPercentage, resetsAt } of rows) {
      if (!(windowMinutes > 0 && windowMinutes <= 10080) || !Number.isFinite(usedPercentage)
          || usedPercentage < 0 || usedPercentage > 100 || (resetsAt && resetsAt * 1000 <= now)) continue;
      windows.push({ id, group, windowMinutes, usedPercentage, resetsAt,
        updatedAt: Math.min(limits.updatedAt || now, now), stale: Boolean(limits.stale) });
    }
  }
  return windows;
}

function matches(window, model) {
  if (window.id === 'claude') return !window.group || /fable/i.test(model);
  if (window.id !== 'antigravity') return true;
  if (/gemini/i.test(window.group)) return /^(?:(?:models|google)\/)?gemini-/i.test(model);
  return /claude|gpt/i.test(window.group) && /^(?:claude|gpt)-/i.test(model);
}

function observe(window, at, model, values) {
  const start = window.resetsAt * 1000 - window.windowMinutes * 60000;
  if (!window.resetsAt || at < start || at > window.updatedAt || !matches(window, model)) return;
  const separateCache = window.id === 'claude' || window.id === 'antigravity';
  const total = (values.input || 0) + (values.output || 0)
    + (separateCache ? (values.cacheRead || 0) + (values.cacheWrite || 0) : 0);
  if (!total) return;
  window.tokens = (window.tokens || 0) + total;
  window.requests = (window.requests || 0) + (values.requests || 0);
  window.cost = (window.cost || 0) + (values.costUSD || 0);
  if (values.priced === false) window.unpriced = true;
}

function estimate(window) {
  const fraction = window.usedPercentage / 100;
  if (window.stale || fraction < 0.01 || !(window.requests >= 3 && window.tokens > 0)) return window;
  const total = window.tokens / fraction;
  const usd = window.unpriced || !window.cost ? null : window.cost / fraction;
  return { ...window, total, remaining: total * (1 - fraction), usd, remainingUsd: usd == null ? null : usd * (1 - fraction) };
}

module.exports = { quotaWindows, observe, estimate };
