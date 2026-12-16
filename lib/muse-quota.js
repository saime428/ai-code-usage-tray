'use strict';

// Keep only the quota fields. The subscription can also contain billing details.
function parseMuseQuota(subscription) {
  const usage = subscription?.usage;
  const percent = usage?.percentUsed;
  if (usage?.state !== 'METERED' || !Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  const reset = usage.resetsAt;
  const balance = subscription.topupBalance;
  const total = subscription.topupTotal;
  // The billing units differ from displayed tokens. Muse supplies the localized amount.
  const label = subscription.topupRowValueLabel;
  return {
    usedPercentage: percent,
    resetsAt: Number.isFinite(reset) && reset > 0 ? reset : null,
    extra: Number.isFinite(balance) && Number.isFinite(total) && total > 0 && balance >= 0 && balance <= total
      ? { label: typeof label === 'string' ? label.slice(0, 100) : '', usedPercentage: Math.round(100 * (total - balance) / total) }
      : null,
  };
}

function parseMuseResponse(body) {
  for (const line of body.split('\n')) {
    if (!/^[\da-f]+:\{/.test(line)) continue;
    const record = JSON.parse(line.slice(line.indexOf(':') + 1));
    if (record.success) return parseMuseQuota(record.subscription);
  }
  return null;
}

async function fetchMuseQuota(session) {
  const response = await session.fetch('https://muse.ai/', {
    method: 'POST', credentials: 'include', redirect: 'manual', signal: AbortSignal.timeout(12000),
    headers: {
      // shortcut: Muse web's fetchSubscriptionAction ID can change with a site deployment.
      'Next-Action': '40b8543b16fd341fb0eabb78dda06647b09e0e8472',
      Accept: 'text/x-component', 'Content-Type': 'text/plain;charset=UTF-8', Origin: 'https://muse.ai',
    },
    body: '[]',
  });
  if ([401, 403].includes(response.status) || response.status === 0 || response.status === 302) {
    return { error: '请在 Muse 标签页重新登录' };
  }
  if (!response.ok || !response.headers.get('content-type')?.includes('text/x-component')) {
    throw new Error('Muse subscription request failed');
  }
  return parseMuseResponse(await response.text()) || { error: '未取得额度，请检查 Muse 登录' };
}

module.exports = { parseMuseQuota, parseMuseResponse, fetchMuseQuota };
