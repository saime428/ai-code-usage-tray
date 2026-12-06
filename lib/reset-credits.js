'use strict';
// Provider-agnostic normalization for quota reset passes / reset coupons.
// Any provider that exposes reset cards populates `rateLimits.resetCredits` via
// `normalizeResetCredits`, so the panel, floating bar and diagnostics render it uniformly.

function parseTimestampSec(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value / 1000 : value;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed / 1000 : null;
}

function cleanLabel(value, max = 80) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
}

function normalizeClears(clears) {
  const list = Array.isArray(clears)
    ? clears
    : clears && typeof clears === 'object'
      ? Object.keys(clears).filter((key) => clears[key])
      : [];
  const rawSet = new Set(list.map((item) => String(item || '').trim().toLowerCase()).filter(Boolean));
  const hasWeekly = rawSet.has('seven_day') || rawSet.has('7d');
  const out = [];
  for (const item of list) {
    const key = String(item || '').trim();
    const lower = key.toLowerCase();
    let label = null;
    if (lower === 'five_hour' || lower === '5h') label = '5h';
    else if (lower === 'seven_day' || lower === '7d') label = '7d';
    else if (lower === 'seven_day_overage_included') label = hasWeekly ? '7d' : 'Fable 7d';
    else label = cleanLabel(key, 32);
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

function normalizeGrant(grant) {
  if (!grant || typeof grant !== 'object') return null;
  const resetsLeft = Math.floor(Number(grant.resetsLeft));
  if (!Number.isFinite(resetsLeft) || resetsLeft <= 0) return null;
  const endsAt = grant.endsAt === null || grant.endsAt === undefined ? null : parseTimestampSec(grant.endsAt);
  const rawTotal = grant.resetsTotal === null || grant.resetsTotal === undefined ? null : Math.floor(Number(grant.resetsTotal));
  return {
    id: cleanLabel(grant.id, 120),
    label: cleanLabel(grant.label, 80),
    resetsLeft,
    resetsTotal: Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : null,
    endsAt,
    clears: normalizeClears(grant.clears),
    usableNow: typeof grant.usableNow === 'boolean' ? grant.usableNow : null,
    useRequiresLimit: typeof grant.useRequiresLimit === 'boolean' ? grant.useRequiresLimit : null,
    paused: typeof grant.paused === 'boolean' ? grant.paused : null,
  };
}

function normalizeResetCredits(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const t = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (Array.isArray(raw.grants)) {
    const active = raw.grants
      .map(normalizeGrant)
      .filter((grant) => grant && (grant.endsAt === null || grant.endsAt * 1000 > t))
      .sort((a, b) => {
        if (a.endsAt === null && b.endsAt === null) return 0;
        if (a.endsAt === null) return 1;
        if (b.endsAt === null) return -1;
        return a.endsAt - b.endsAt;
      });
    if (!active.length) return null;
    const expirations = active
      .map((grant) => grant.endsAt)
      .filter((sec) => Number.isFinite(sec))
      .sort((a, b) => a - b);
    return {
      availableCount: active.reduce((sum, grant) => sum + grant.resetsLeft, 0),
      nextExpiresAt: expirations.length ? expirations[0] : null,
      grants: active,
    };
  }
  const availableCount = Math.floor(Number(raw.availableCount));
  if (!Number.isFinite(availableCount) || availableCount <= 0) return null;
  const rawExp = Array.isArray(raw.expirations) ? raw.expirations : null;
  const validExp = (rawExp || [])
    .map(parseTimestampSec)
    .filter((sec) => sec !== null && sec * 1000 > t)
    .sort((a, b) => a - b);
  if (rawExp && rawExp.length >= availableCount && !validExp.length) return null;
  const effectiveCount = rawExp && rawExp.length >= availableCount ? Math.min(availableCount, validExp.length) : availableCount;
  let nextExpiresAt = validExp.length ? validExp[0] : parseTimestampSec(raw.nextExpiresAt);
  if (nextExpiresAt !== null && nextExpiresAt * 1000 <= t) nextExpiresAt = null;
  return { availableCount: effectiveCount, nextExpiresAt, grants: [] };
}

// Claude OAuth / Web (`cedar_ember` block): each grant is a named coupon with
// remaining resets, cleared windows and an expiration timestamp.
function parseClaudeResetCredits(payload, nowMs = Date.now()) {
  const block = payload && payload.cedar_ember;
  if (!block || typeof block !== 'object' || !Array.isArray(block.grants)) return null;
  const grants = block.grants.map((grant) =>
    grant && typeof grant === 'object'
      ? {
          id: grant.id,
          label: grant.label,
          resetsLeft: grant.resets_left,
          resetsTotal: grant.resets_total,
          endsAt: grant.ends_at,
          clears: grant.clears,
          usableNow: grant.usable_now,
          useRequiresLimit: grant.use_requires_limit,
          paused: grant.paused,
        }
      : null,
  );
  return normalizeResetCredits({ grants }, nowMs);
}

// Codex (`rate_limit_reset_credits` / `rateLimitResetCredits`): supports either
// an explicit `credits` array or `{ available_count, next_expires_at }`.
function parseCodexResetCredits(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  if (Array.isArray(raw.credits) && raw.credits.length) {
    const grants = raw.credits
      .filter((credit) => credit && String(credit.status || 'available').toLowerCase() === 'available')
      .map((credit) => ({
        id: credit.id,
        label: credit.label,
        resetsLeft: 1,
        resetsTotal: 1,
        endsAt: credit.expires_at ?? credit.expiresAt ?? null,
        clears: credit.clears,
      }));
    return normalizeResetCredits({ grants }, nowMs);
  }
  return normalizeResetCredits(
    {
      availableCount: raw.available_count ?? raw.availableCount,
      nextExpiresAt: raw.next_expires_at ?? raw.nextExpiresAt ?? raw.expires_at ?? raw.expiresAt,
      expirations: raw.expirations ?? raw.expirationTimes,
    },
    nowMs,
  );
}

module.exports = {
  parseTimestampSec,
  cleanLabel,
  normalizeClears,
  normalizeResetCredits,
  parseClaudeResetCredits,
  parseCodexResetCredits,
};
