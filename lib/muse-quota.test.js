'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMuseQuota, parseMuseResponse } = require('./muse-quota');
const { savedPick, toggledPick } = require('./floating-providers');
const { trayToolTip, LAYOUTS } = require('./tray-icon');

test('Muse can be selected without changing the report providers', () => {
  assert.deepEqual(savedPick(toggledPick(['codex'], 'muse', true)), ['codex', 'muse']);
  assert.equal(trayToolTip(['muse'], ['idle'], { muse: { usedPercentage: 6 } }), 'Muse 7d 6%');
  assert.equal(LAYOUTS[6].length, 6);
  assert.ok(!require('./report').PROVIDER_IDS.includes('muse'));
});

test('Muse separates subscription usage from additional tokens', () => {
  const usage = { state: 'METERED', percentUsed: 6, resetsAt: 1798000000 };
  const label = '已使用 0%（剩余 110 亿个词元）';
  const subscription = { usage, topupBalance: 440000000, topupTotal: 440000000, topupRowValueLabel: label };
  assert.deepEqual(parseMuseResponse('0:{}\n1:' + JSON.stringify({ success: true, subscription })), {
    usedPercentage: 6, resetsAt: usage.resetsAt, extra: { label, usedPercentage: 0 },
  });
  assert.equal(parseMuseQuota({ usage, topupBalance: 0, topupTotal: 500 }).extra.usedPercentage, 100);
  assert.equal(parseMuseQuota({ usage, topupTotal: 0 }).extra, null);
  assert.equal(parseMuseQuota({ usage: { ...usage, percentUsed: null } }), null);
  assert.equal(parseMuseQuota({ error: 'Authentication required' }), null);
});
