'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { dayKey, rangeBounds } = require('./range');

// Only timestamps and roles leave the local Windows process. Never return chat text or errors containing it.
const readCache = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
try {
  Add-Type -AssemblyName System.Security
  $raw=[IO.File]::ReadAllBytes($env:MUSE_TRANSCRIPT)
  $bytes=[Security.Cryptography.ProtectedData]::Unprotect($raw,$null,'CurrentUser')
  $text=[Text.Encoding]::UTF8.GetString($bytes)
  $start=$text.IndexOf('{')
  $data=$text.Substring($start,$text.LastIndexOf('}')-$start+1) | ConvertFrom-Json
  if (!$data.messagesById) { exit 2 }
  foreach ($entry in $data.messagesById.PSObject.Properties) {
    $m=$entry.Value
    if ($m.role -in 'assistant','user' -and !$m.isTextStreaming) {
      $ts=[DateTimeOffset]::Parse($m.createdAt).ToUnixTimeMilliseconds()
      [Console]::WriteLine(('{0} {1}' -f $ts,$m.role))
    }
  }
} catch { exit 1 }
`;

let cached;
async function desktopMessages() {
  const file = path.join(process.env.LOCALAPPDATA || '', 'Packages', 'Facebook.Muse_8xx8rvfyw5nnt',
    'LocalState', 'HatchEmbedDurableCache', 'chat-main-transcript.bin');
  const stat = await fs.promises.stat(file);
  if (cached?.mtime === stat.mtimeMs) return cached.messages;
  const { stdout } = await promisify(execFile)('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(readCache, 'utf16le').toString('base64'),
  ], { env: { ...process.env, MUSE_TRANSCRIPT: file }, windowsHide: true, timeout: 8000 });
  const messages = Array.from(stdout.matchAll(/^(\d{13}) (user|assistant)\r?$/gm),
    ([, time, role]) => ({ at: Number(time), role }));
  cached = { mtime: stat.mtimeMs, messages };
  return messages;
}

function readHistory(profile) {
  try {
    const history = JSON.parse(fs.readFileSync(path.join(profile, 'quota-days.json'), 'utf8'));
    if (!Array.isArray(history)) throw new Error('Invalid Muse history');
    return history.filter((row) => Number.isFinite(row?.at) && Number.isFinite(row.used)
      && row.used >= 0 && row.used <= 100 && (row.extra == null || Number.isFinite(row.extra)));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function recordMuseQuota(profile, quota) {
  const day = dayKey(new Date(quota.updatedAt));
  const history = readHistory(profile);
  const last = history.at(-1);
  const extra = quota.extra?.usedPercentage ?? null;
  if (last && dayKey(new Date(last.at)) === day) {
    if (last.used === quota.usedPercentage && last.extra === extra) return;
    history.pop();
  }
  history.push({ at: quota.updatedAt, used: quota.usedPercentage, extra });
  const file = path.join(profile, 'quota-days.json');
  fs.writeFileSync(file + '.tmp', JSON.stringify(history.slice(-90)));
  fs.renameSync(file + '.tmp', file);
}

async function museHistory(profile, days, now = new Date()) {
  const { rangeStart, rangeEnd } = rangeBounds(now, days);
  const daily = new Map();
  function row(at) {
    const date = dayKey(new Date(at));
    if (!daily.has(date)) daily.set(date, { date });
    return daily.get(date);
  }
  const errors = [];
  try {
    for (const item of readHistory(profile)) {
      if (item.at >= rangeStart && item.at <= rangeEnd) Object.assign(row(item.at), item);
    }
  } catch { errors.push('额度历史不可读'); }
  try {
    for (const { at, role } of await desktopMessages()) {
      if (at < rangeStart || at > rangeEnd) continue;
      const day = row(at);
      day[role] = (day[role] || 0) + 1;
      day.lastAt = Math.max(day.lastAt || 0, at);
    }
  } catch { errors.push('主聊天缓存不可用'); }
  return { days: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)), errors };
}

module.exports = { recordMuseQuota, museHistory };
