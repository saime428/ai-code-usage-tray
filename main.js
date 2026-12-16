'use strict';
const {
  app,
  Tray,
  Menu,
  BrowserWindow,
  ipcMain,
  nativeImage,
  Notification,
  clipboard,
  dialog,
  screen,
  shell,
  safeStorage,
  session,
  net,
} = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { Worker } = require('worker_threads');
const { DEFAULT_ROOT, DEFAULT_STATUS_DIR, discoverDesktopData } = require('./lib/usage');
const { DEFAULT_CODEX_ROOT } = require('./lib/codex-usage');
const { DEFAULT_GROK_ROOT } = require('./lib/grok-usage');
const { DEFAULT_ANTIGRAVITY_HOME } = require('./lib/antigravity-usage');
const { defaultDbPath: openCodeDbPath } = require('./lib/opencode-usage');
const { PROVIDERS, PROVIDER_IDS } = require('./lib/report');
const { FLOATING_IDS, savedPick, shownProviders, toggledPick } = require('./lib/floating-providers');
const { trayCells, trayBitmap, trayToolTip } = require('./lib/tray-icon');
const { createAntigravityQuota } = require('./lib/antigravity-quota');
const { fetchMuseQuota } = require('./lib/muse-quota');
const { museHistory, recordMuseQuota } = require('./lib/muse-history');
const { quotaWindows } = require('./lib/quota-estimates');
const { dayKey, normalizeRangeDays, rangeBounds } = require('./lib/range');
const { detectIdentities } = require('./lib/account-identity');
const {
  createLedger,
  validateLedger,
  observeProvider,
  summarizeAccounts,
} = require('./lib/account-ledger');
const { sessionTarget } = require('./lib/open-session');
const { startFullscreenWatch } = require('./lib/fullscreen-watch');
const { startActivityWatch, IDLE: IDLE_ACTIVITY } = require('./lib/activity');
const { appendHangLog, parseTasklistPids, startHangWatch } = require('./lib/hang-guard');
const { formatDiagnostics } = require('./lib/diagnostics');
const { runValuePath, portableShouldYield } = require('./lib/auto-launch');
const { BUNDLED: BUNDLED_PRICES, PRICES_URLS, acceptPrices } = require('./lib/prices');
const {
  createAuthorization,
  parseAuthorizationCode,
  exchangeAuthorizationCode,
  refreshAccessToken,
  fetchUsage: fetchClaudeOAuthUsage,
  nextUsageAttemptAt,
  usageThrottled,
} = require('./lib/claude-oauth');
const {
  DEFAULT_INDEXED_DB_ROOT,
  cacheSignature,
  createSnapshot,
  removeSnapshot,
  desktopConversationSession,
  runProbe: runClaudeDesktopCacheProbe,
} = require('./lib/claude-desktop-cache');

const probeProfile = process.env.CLAUDE_USAGE_CACHE_PROBE;
if (probeProfile) {
  runClaudeDesktopCacheProbe(probeProfile)
    .then((conversation) => process.stdout.write(JSON.stringify(conversation)))
    .then(() => app.quit())
    .catch((error) => {
      process.stderr.write(String(error.stack || error) + '\n');
      app.exit(1);
    });
  return;
}

if (process.env.AI_CODE_USAGE_WORKER_SMOKE === '1') {
  const workerPath = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'lib', 'usage-worker.js')
    : path.join(__dirname, 'lib', 'usage-worker.js');
  const worker = new Worker(workerPath);
  const timer = setTimeout(() => {
    process.stderr.write('WORKER_TIMEOUT\n');
    worker.terminate().finally(() => app.exit(1));
  }, 120_000);
  worker.once('message', (message) => {
    clearTimeout(timer);
    process.stdout.write(message.ok ? 'WORKER_OK\n' : `WORKER_ERROR ${message.error}\n`);
    worker.terminate().finally(() => app.exit(message.ok ? 0 : 1));
  });
  worker.once('error', (error) => {
    clearTimeout(timer);
    process.stderr.write(`WORKER_ERROR ${String(error.stack || error)}\n`);
    app.exit(1);
  });
  worker.postMessage({ id: 1, kind: 'report', days: 7, now: Date.now() });
  return;
}

const systemFetch = (...args) => net.fetch(...args);

const PANEL = { width: 380, height: 544 };
// Until the bar measures itself (floating-size): the original three tools.
const FLOATING_SIZE = {
  top: { collapsed: [444, 42], expanded: [652, 224] },
  right: { collapsed: [58, 324], expanded: [326, 480] },
};
const FLOATING_COLLAPSE_MS = 300;
const DEFAULT_SETTINGS = {
  floatingEnabled: true,
  floatingPosition: 'top',
  floatingHideFullscreen: true,
  floatingRingStyle: 'brand',
  // null = the tools detected on this machine; an array = the user's pick
  floatingProviders: null,
  autoUpdatePrices: true,
  ...Object.fromEntries(PROVIDER_IDS.map((id) => [`${id}RangeDays`, 1])),
};
const REPORT_SIZE = { width: 1120, height: 780, minWidth: 760, minHeight: 540 };
const LOGIN_ITEM_PATH = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
let tray = null;
let trayImageKey = '';
let trayDoneTimer = null;
let traySeenAt = Date.now();
let panelWin = null;
let floatingWin = null;
let reportWin = null;
let quitting = false;
let panelAnchor = 'tray';
let floatingExpanded = false;
let floatingCollapseTimer = null;
let fullscreenActive = false;
let fullscreenWatch = null;
let activityWatch = null;
let activity = { ...IDLE_ACTIVITY };
let settings = { ...DEFAULT_SETTINGS };
let usageSnapshot = null;
// ponytail: only grows. A tool whose read fails for a refresh keeps its spot instead of
// vanishing; one deleted while running stays until restart.
const detectedProviders = new Set();
const antigravityQuota = createAntigravityQuota();
let museSession, museWindow, museQuota, museRequest;
let museNextCheck = 0;
const floatingSizes = {};
let refreshPromise = null;
let attentionSessions = new Set();
let pendingClaudeAuthorization = null;
let claudeLoginPromise = null;
let claudeOAuthPromise = null;
let claudeOAuthCache = null;
let claudeOAuthNextAttemptAt = null; // null:还没从磁盘读上次的等待期
let claudeAuthError = null;
let claudeDesktopCache = { signature: null, conversation: null };
let usageWorker = null;
let usageWorkerRequestId = 0;
const usageWorkerRequests = new Map();
let accountLedger = null;
let accountLedgerError = null;
let accountLedgerDirty = false;
let accountLedgerWriteTimer = null;
let prices = BUNDLED_PRICES;
let pricesUpdate = null;
let pricesCheckedAt = 0; // 上次有地址回了一份合格的表(不管用没用上)

// 挂起记录:接管卡死实例的那次启动和看门狗都往这里写。
const HANG_LOG = path.join(app.getPath('userData'), 'hang-log.jsonl');

// 卡死的主实例会一直占着单实例锁;Electron 把新实例转交给它那个无响应的窗口,
// 新实例随即静默退出——双击多少次都救不回来。所以抢锁之前,先结束 Windows 判定为
// "未响应"的同名进程。只在打包版做:开发模式下镜像名是 electron.exe,会误伤别的应用。
// 不加 /T:实测主进程一没,渲染进程、GPU 进程和 fullscreen-watch 的 PowerShell 五秒内全部
// 自行退出;而 shell.openExternal 打开的浏览器、Claude Desktop 也挂在这棵进程树上,连坐会把
// 用户正开着的窗口一起关掉。
// ponytail: 恰好在重新打开那一刻忙了 5 秒以上的健康实例(以及它的 Desktop 缓存探测子进程)
// 也会被当成卡死结束掉;顶替它的新实例照常启动,也正是用户重新打开时想要的结果。
function endHungInstances() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  let output = '';
  try {
    output = execFileSync(
      'tasklist.exe',
      ['/FI', 'IMAGENAME eq ' + path.basename(process.execPath), '/FI', 'STATUS eq NOT RESPONDING', '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', timeout: 5000, windowsHide: true },
    );
  } catch {
    return;
  }
  let ended = false;
  for (const pid of parseTasklistPids(output)) {
    if (pid === process.pid) continue;
    try {
      execFileSync('taskkill.exe', ['/F', '/PID', String(pid)], { timeout: 5000, windowsHide: true });
      ended = true;
      // 留个凭据:用户报"怎么点都打不开"时,这一条能证明确实接管过一个卡死的实例。
      appendHangLog(HANG_LOG, { event: 'ended-hung-instance', at: new Date().toISOString(), pid });
    } catch {
      // 已经退出,或者不归当前用户管。
    }
  }
  // taskkill 返回时被杀的进程可能还没放开单实例锁,等一下再抢,否则这次启动又会静默退出。
  if (ended) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
}

endHungInstances();
// 抢不到锁就到此为止:再往下会起看门狗 worker,而它开头的日志轮转会把正在运行的那个实例的
// hang-log.jsonl 改名,记录就这么没了。
if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

function isClaudeDesktopRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const output = execFileSync(
      'tasklist.exe',
      ['/FI', 'IMAGENAME eq claude.exe', '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', timeout: 2000, windowsHide: true },
    );
    return /\"claude\.exe\"/i.test(output);
  } catch {
    return false;
  }
}

function runDesktopCacheProbe(snapshotRoot) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, CLAUDE_USAGE_CACHE_PROBE: snapshotRoot };
    delete env.ELECTRON_RUN_AS_NODE;
    execFile(
      process.execPath,
      app.isPackaged ? [] : [app.getAppPath()],
      { env, encoding: 'utf8', timeout: 15_000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else {
          try {
            resolve(JSON.parse(stdout.trim() || 'null'));
          } catch (parseError) {
            reject(parseError);
          }
        }
      },
    );
  });
}

function cleanupDesktopSnapshot(snapshotRoot, tempRoot, retries = 15) {
  if (removeSnapshot(snapshotRoot, tempRoot) || retries <= 0) return;
  const timer = setTimeout(() => cleanupDesktopSnapshot(snapshotRoot, tempRoot, retries - 1), 1000);
  timer.unref();
}

async function readClaudeDesktopConversation() {
  const discoveredIndexedDb = path.join(path.dirname(discoverDesktopData().usagePath), 'IndexedDB');
  let indexedDbRoot = discoveredIndexedDb;
  let signature = cacheSignature(indexedDbRoot);
  if (!signature && indexedDbRoot !== DEFAULT_INDEXED_DB_ROOT) {
    indexedDbRoot = DEFAULT_INDEXED_DB_ROOT;
    signature = cacheSignature(indexedDbRoot);
  }
  if (!signature) return null;
  if (signature === claudeDesktopCache.signature) return claudeDesktopCache.conversation;
  const tempRoot = app.getPath('temp');
  let snapshotRoot;
  try {
    snapshotRoot = createSnapshot(indexedDbRoot, tempRoot);
    const conversation = await runDesktopCacheProbe(snapshotRoot);
    claudeDesktopCache = { signature, conversation };
    return conversation;
  } catch {
    return claudeDesktopCache.conversation;
  } finally {
    cleanupDesktopSnapshot(snapshotRoot, tempRoot);
  }
}

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function accountLedgerPath() {
  return path.join(app.getPath('userData'), 'usage-ledger-v1.bin');
}

function loadSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    settings.floatingEnabled = saved.floatingEnabled !== false;
    settings.floatingPosition = saved.floatingPosition === 'right' ? 'right' : 'top';
    settings.floatingHideFullscreen = saved.floatingHideFullscreen !== false;
    settings.floatingRingStyle = ['rainbow', 'off'].includes(saved.floatingRingStyle)
      ? saved.floatingRingStyle
      : 'brand';
    settings.floatingProviders = savedPick(saved.floatingProviders);
    settings.autoUpdatePrices = saved.autoUpdatePrices !== false;
    if (typeof saved.museProfile === 'string' && path.isAbsolute(saved.museProfile)
        && saved.museProfile.endsWith(path.join('AI-Code-Usage-Tray', 'Muse'))) settings.museProfile = saved.museProfile;
    const legacyRangeDays = normalizeRangeDays(saved.rangeDays);
    settings.claudeRangeDays = normalizeRangeDays(saved.claudeRangeDays, legacyRangeDays);
    settings.codexRangeDays = normalizeRangeDays(saved.codexRangeDays, legacyRangeDays);
    // Added after the shared legacy `rangeDays` was split per provider: default to today.
    for (const id of ['grok', 'antigravity', 'opencode']) {
      settings[`${id}RangeDays`] = normalizeRangeDays(saved[`${id}RangeDays`], 1);
    }
  } catch {
    settings = { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    fs.writeFileSync(settingsPath(), JSON.stringify(settings, null, 2));
  } catch {
    // A read-only profile should not stop the monitor from running.
  }
}

function loadAccountLedger() {
  const file = accountLedgerPath();
  accountLedgerError = null;
  try {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows 加密存储不可用');
    accountLedger = fs.existsSync(file)
      ? validateLedger(JSON.parse(safeStorage.decryptString(fs.readFileSync(file))))
      : createLedger();
  } catch (error) {
    accountLedger = null;
    accountLedgerError = `账号统计账本无法读取：${String(error.message || error)} (${file})`;
  }
}

function flushAccountLedger() {
  if (!accountLedgerDirty || !accountLedger) return;
  const file = accountLedgerPath();
  const temp = `${file}.${process.pid}.tmp`;
  try {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows 加密存储不可用');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, safeStorage.encryptString(JSON.stringify(accountLedger)), { mode: 0o600 });
    fs.renameSync(temp, file);
    accountLedgerDirty = false;
    accountLedgerError = null;
  } catch (error) {
    accountLedgerError = `账号统计账本无法保存：${String(error.message || error)} (${file})`;
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {
      // A successful rename already removed the temporary file.
    }
  }
}

function scheduleAccountLedgerWrite() {
  accountLedgerDirty = true;
  clearTimeout(accountLedgerWriteTimer);
  accountLedgerWriteTimer = setTimeout(() => {
    accountLedgerWriteTimer = null;
    flushAccountLedger();
  }, 1000);
}

function clearAccountLedger() {
  clearTimeout(accountLedgerWriteTimer);
  accountLedgerWriteTimer = null;
  const file = accountLedgerPath();
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  accountLedger = createLedger();
  accountLedgerError = null;
  accountLedgerDirty = false;
}

function rejectWorkerRequests(error) {
  for (const { reject } of usageWorkerRequests.values()) reject(error);
  usageWorkerRequests.clear();
}

function ensureUsageWorker() {
  if (usageWorker) return usageWorker;
  const workerPath = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'lib', 'usage-worker.js')
    : path.join(__dirname, 'lib', 'usage-worker.js');
  const worker = new Worker(workerPath);
  usageWorker = worker;
  worker.on('message', (message) => {
    const pending = usageWorkerRequests.get(message.id);
    if (!pending) return;
    usageWorkerRequests.delete(message.id);
    if (message.ok) pending.resolve(message.value);
    else pending.reject(new Error(message.error || '本地用量 Worker 失败'));
  });
  worker.on('error', (error) => rejectWorkerRequests(error));
  worker.on('exit', (code) => {
    if (usageWorker === worker) usageWorker = null;
    if (!quitting) rejectWorkerRequests(new Error(`本地用量 Worker 已退出 (${code})`));
  });
  return worker;
}

function collectLocalUsage(ranges, now) {
  const id = ++usageWorkerRequestId;
  return new Promise((resolve, reject) => {
    usageWorkerRequests.set(id, { resolve, reject });
    ensureUsageWorker().postMessage({ id, ranges, now, prices });
  });
}

// Same worker and caches as the snapshot: what the panel already read is resumed.
function collectReport(days) {
  const id = ++usageWorkerRequestId;
  return new Promise((resolve, reject) => {
    usageWorkerRequests.set(id, { resolve, reject });
    ensureUsageWorker().postMessage({ id, kind: 'report', days, now: Date.now(), prices, windows: quotaWindows(usageSnapshot) });
  });
}

function collectExport(days, providers, museDays) {
  const id = ++usageWorkerRequestId;
  return new Promise((resolve, reject) => {
    usageWorkerRequests.set(id, { resolve, reject });
    ensureUsageWorker().postMessage({ id, kind: 'export', days, providers, now: Date.now(), prices, museDays });
  });
}

function claudeAuthPath() {
  return path.join(app.getPath('userData'), 'claude-oauth.bin');
}

function readClaudeCredentials() {
  const file = claudeAuthPath();
  if (!fs.existsSync(file)) return null;
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密存储不可用');
  const credentials = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
  if (
    typeof credentials.accessToken !== 'string' ||
    typeof credentials.refreshToken !== 'string' ||
    !credentials.accessToken ||
    !credentials.refreshToken
  ) {
    throw new Error('Claude 登录状态已损坏');
  }
  return credentials;
}

function writeClaudeCredentials(credentials) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密存储不可用');
  const file = claudeAuthPath();
  const temp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(temp, safeStorage.encryptString(JSON.stringify(credentials)), { mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {
      // The successful rename already removed the temporary path.
    }
  }
}

function claudeAuthStatus() {
  if (pendingClaudeAuthorization && pendingClaudeAuthorization.expiresAt <= Date.now()) {
    pendingClaudeAuthorization = null;
    claudeAuthError ||= 'Claude 授权已过期，请重新连接';
  }
  try {
    return {
      connected: Boolean(readClaudeCredentials()),
      connecting: Boolean(claudeLoginPromise),
      awaitingCode: Boolean(pendingClaudeAuthorization),
      error: claudeAuthError,
    };
  } catch {
    return {
      connected: false,
      connecting: Boolean(claudeLoginPromise),
      awaitingCode: Boolean(pendingClaudeAuthorization),
      error: '已保存的 Claude 登录状态无法读取，请重新连接',
    };
  }
}

function claudeAuthErrorMessage(error) {
  if (error && error.loginExpired) return 'Claude 登录已过期，请断开后重新连接';
  if (error && error.status === 400) return 'Claude 授权码无效或已过期，请重新连接';
  if (error && error.status === 401) return 'Claude 登录已过期，请断开后重新连接';
  if (error && error.status === 403) return 'Claude 授权范围不足，请断开后重新连接';
  if (error && error.status === 429) return 'Claude 暂时限制了额度查询，稍后会自动重试';
  if (error && error.name === 'TimeoutError') return 'Claude 额度查询超时，请检查网络';
  return error && error.message ? error.message : 'Claude 额度读取失败';
}

async function beginClaudeAccountConnection() {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Windows 加密存储不可用，无法安全保存 Claude 登录');
  }
  const authorization = createAuthorization();
  pendingClaudeAuthorization = {
    ...authorization,
    expiresAt: Date.now() + 10 * 60 * 1000,
  };
  claudeAuthError = null;
  try {
    await shell.openExternal(authorization.url);
  } catch {
    pendingClaudeAuthorization = null;
    throw new Error('无法打开 Claude 登录页面');
  }
  return claudeAuthStatus();
}

function completeClaudeAccountConnection(value) {
  if (claudeLoginPromise) return claudeLoginPromise;
  const authorization = pendingClaudeAuthorization;
  if (!authorization || authorization.expiresAt <= Date.now()) {
    pendingClaudeAuthorization = null;
    return Promise.reject(new Error('Claude 授权已过期，请重新连接'));
  }
  if (authorization.retryAt > Date.now()) {
    const seconds = Math.ceil((authorization.retryAt - Date.now()) / 1000);
    return Promise.reject(new Error(`Claude 登录请求受限，请 ${seconds} 秒后再次点“验证”`));
  }
  let code;
  try {
    code = parseAuthorizationCode(value, authorization.state);
  } catch (error) {
    return Promise.reject(error);
  }
  claudeLoginPromise = exchangeAuthorizationCode(
    code,
    authorization.verifier,
    authorization.state,
    systemFetch,
  )
    .then(async (credentials) => {
      writeClaudeCredentials(credentials);
      pendingClaudeAuthorization = null;
      claudeOAuthCache = null;
      await getClaudeOAuthRateLimits(true);
    })
    .catch((error) => {
      const retryAfterMs = error.status === 429 && Number.isFinite(error.retryAfterMs)
        ? error.retryAfterMs
        : null;
      const retryable = !error.status || error.status >= 500 || retryAfterMs !== null;
      if (retryable) {
        const waitMs = retryAfterMs ?? 5_000;
        authorization.retryAt = Date.now() + waitMs;
        claudeAuthError = error.status === 429
          ? `Claude 登录请求受限，请 ${Math.ceil(waitMs / 1000)} 秒后再次点“验证”`
          : claudeAuthErrorMessage(error);
      } else {
        pendingClaudeAuthorization = null;
        claudeAuthError = error.status === 429
          ? 'Claude 令牌接口限制了当前网络出口，请切换网络或代理节点后重新连接'
          : claudeAuthErrorMessage(error);
      }
      throw new Error(claudeAuthError);
    })
    .finally(() => {
      claudeLoginPromise = null;
    });
  return claudeLoginPromise;
}

function cancelClaudeAccountConnection() {
  if (claudeLoginPromise) return;
  pendingClaudeAuthorization = null;
  claudeAuthError = null;
}

function disconnectClaudeAccount() {
  try {
    fs.unlinkSync(claudeAuthPath());
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  claudeOAuthCache = null;
  try {
    fs.rmSync(claudeOAuthThrottlePath(), { force: true });
  } catch {
    // 留着也只是过期的诊断信息。
  }
  claudeOAuthNextAttemptAt = null;
  pendingClaudeAuthorization = null;
  claudeAuthError = null;
}

// 上次账户额度请求的结果和下次允许时间,写到磁盘。两个用处:冷启动也遵守服务端的
// Retry-After——否则用户"重启试试"就会再撞一次限流,把等待越续越长(2026-09-16 就是这样
// 从 22 分钟续到 1 小时以上的);以及不用抓包就能看到上次请求为什么失败。不含令牌。
function claudeOAuthThrottlePath() {
  return path.join(app.getPath('userData'), 'claude-oauth-throttle.json');
}

function readClaudeOAuthThrottle() {
  try {
    return Date.parse(JSON.parse(fs.readFileSync(claudeOAuthThrottlePath(), 'utf8')).nextAttemptAt) || 0;
  } catch {
    return 0;
  }
}

function writeClaudeOAuthThrottle(record) {
  try {
    fs.writeFileSync(claudeOAuthThrottlePath(), JSON.stringify(record, null, 2));
  } catch {
    // 只是节流状态和诊断信息,写不进去也不影响运行。
  }
}

// 写文件走「临时文件 + rename」,正常路径在 finally 里删掉临时文件。但 v1.3.0 起接管卡死
// 实例是 taskkill /F,finally 不会执行,临时文件就留在 userData 里了。启动时清掉上一次的:
// 只认自己写的前缀和 .tmp 后缀,当前进程的不动(单实例锁保证没有第二个实例在写)。
function cleanStaleTempFiles(file) {
  const prefix = `${path.basename(file)}.`;
  const mine = `${prefix}${process.pid}.tmp`;
  try {
    for (const name of fs.readdirSync(path.dirname(file))) {
      if (name.startsWith(prefix) && name.endsWith('.tmp') && name !== mine) {
        fs.rmSync(path.join(path.dirname(file), name), { force: true });
      }
    }
  } catch {
    // 清不掉只是留几个残file,不值得打断启动。
  }
}

// 价格表跟着 GitHub main 上的 lib/prices.json 走:改价只要推这个文件,已安装的应用启动
// 10 秒后和之后每天各拉一次就能用上,不用发版。拉到的表先过 acceptPrices,校验不过、
// 或者比手上的旧(镜像可能落后几小时)都不用;拉不到就继续用上次下载的
// (userData/prices.json)或内置的那份——价格只影响金额显示,不值得打扰用户。
function pricesPath() {
  return path.join(app.getPath('userData'), 'prices.json');
}

function loadCachedPrices() {
  try {
    prices = acceptPrices(fs.readFileSync(pricesPath(), 'utf8'), BUNDLED_PRICES) || BUNDLED_PRICES;
  } catch {
    prices = BUNDLED_PRICES; // 还没下载过,或者下载的那份比这个版本内置的旧、缺行
  }
}

function writePricesCache(text) {
  const file = pricesPath();
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, text);
    fs.renameSync(temp, file);
  } catch {
    // 只影响下次冷启动:内存里已经换成新表了。
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {
      // rename 成功后临时文件已经不在了。
    }
  }
}

function updatePrices() {
  if (!settings.autoUpdatePrices || pricesUpdate) return pricesUpdate;
  pricesUpdate = (async () => {
    for (const url of PRICES_URLS) {
      try {
        const response = await systemFetch(url, { cache: 'no-store', signal: AbortSignal.timeout(20_000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const text = await response.text();
        if (!settings.autoUpdatePrices) return; // 下载途中被关掉了
        const next = acceptPrices(text, prices);
        pricesCheckedAt = Date.now();
        if (!next) continue;
        const changed = JSON.stringify(next) !== JSON.stringify(prices);
        prices = next;
        writePricesCache(text);
        if (changed) {
          updateTrayMenu();
          if (refreshPromise) await refreshPromise.catch(() => {});
          refreshUsage();
        }
        return;
      } catch (error) {
        // 连不上、超时或校验不过:换下一个地址,都不行就继续用手上的表。表收到了但这个
        // 版本不认(比如以后 schema 升级)就等一天再查;只有网络问题才每小时重试。
        if (error.rejected) pricesCheckedAt = Date.now();
      }
    }
  })().finally(() => {
    pricesUpdate = null;
  });
  return pricesUpdate;
}

function setAutoUpdatePrices(enabled) {
  settings.autoUpdatePrices = Boolean(enabled);
  saveSettings();
  updateTrayMenu();
  updatePrices();
}

function cachedClaudeOAuthLimits() {
  return claudeOAuthCache
    ? { ...claudeOAuthCache, stale: Date.now() - claudeOAuthCache.updatedAt > 15 * 60 * 1000 }
    : null;
}

async function getClaudeOAuthRateLimits(force = false) {
  let credentials;
  try {
    credentials = readClaudeCredentials();
  } catch (error) {
    claudeAuthError = claudeAuthErrorMessage(error);
    return null;
  }
  if (!credentials) return null;
  if (claudeOAuthPromise) return claudeOAuthPromise;
  if (claudeOAuthNextAttemptAt === null) claudeOAuthNextAttemptAt = readClaudeOAuthThrottle();
  // 成功和失败后都要等到下次允许尝试的时间。以前只在成功后缓存,失败后每 30 秒
  // 刷新都会重试;被 Anthropic 限流(429)时这样会一直续上限流,Fable 额度再也回不来。
  if (!force && usageThrottled(Date.now(), claudeOAuthNextAttemptAt)) return cachedClaudeOAuthLimits();
  claudeOAuthNextAttemptAt = nextUsageAttemptAt(Date.now());
  claudeOAuthPromise = (async () => {
    try {
      let limits;
      try {
        limits = await fetchClaudeOAuthUsage(credentials.accessToken, systemFetch);
      } catch (error) {
        if (error.status !== 401) throw error;
        credentials = await refreshAccessToken(credentials.refreshToken, systemFetch);
        writeClaudeCredentials(credentials);
        limits = await fetchClaudeOAuthUsage(credentials.accessToken, systemFetch);
      }
      claudeOAuthCache = limits;
      claudeAuthError = null;
      // 成功不带 nextAttemptAt:5 分钟的间隔只管运行中的实例,冷启动不用等。
      writeClaudeOAuthThrottle({ lastAttemptAt: new Date().toISOString(), lastStatus: 200 });
      return limits;
    } catch (error) {
      // 响应带 Retry-After 时,下次尝试可能要比 5 分钟更晚
      claudeOAuthNextAttemptAt = nextUsageAttemptAt(Date.now(), error);
      claudeAuthError = claudeAuthErrorMessage(error);
      writeClaudeOAuthThrottle({
        lastAttemptAt: new Date().toISOString(),
        lastStatus: error.status || error.name || 'error',
        // 服务端的错误说明,只有文字没有令牌;状态码分不清"令牌过期"和"请求有问题"。
        lastError: error.message,
        lastRetryAfterMs: Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : null,
        nextAttemptAt: new Date(claudeOAuthNextAttemptAt).toISOString(),
      });
      return cachedClaudeOAuthLimits();
    } finally {
      claudeOAuthPromise = null;
    }
  })();
  return claudeOAuthPromise;
}

function emptyUsage(error, collectedAt, rangeDays = 1) {
  const range = rangeBounds(new Date(collectedAt), rangeDays);
  return {
    date: range.date,
    rangeDays: range.rangeDays,
    rangeStart: range.rangeStart,
    rangeEnd: range.rangeEnd,
    byModel: {},
    totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 0 },
    costUSD: 0,
    costCoverage: 'unavailable',
    unknownModels: [],
    sessions: [],
    rateLimits: null,
    dataStatus: { state: 'error', updatedAt: collectedAt, message: error },
  };
}

function collectedProvider(name, value, error, collectedAt, rangeDays) {
  if (value) return { ...value, dataStatus: { state: 'ok', updatedAt: collectedAt } };
  const message = error && error.code === 'EACCES' ? '本地数据无读取权限' : '本地数据读取失败';
  const previous = usageSnapshot && usageSnapshot[name];
  if (previous && previous.rangeDays === rangeDays) {
    return {
      ...previous,
      dataStatus: {
        state: 'stale',
        updatedAt: previous.dataStatus?.updatedAt || collectedAt,
        message,
      },
    };
  }
  const fallback = emptyUsage(message, collectedAt, rangeDays);
  if (previous) {
    fallback.rateLimits = previous.rateLimits || null;
    fallback.sessions = previous.sessions || [];
  }
  return fallback;
}

async function collectAllUsage() {
  const collectedAt = Date.now();
  const ranges = Object.fromEntries(PROVIDER_IDS.map((id) => [id, settings[`${id}RangeDays`]]));
  const identitiesBefore = detectIdentities();
  const appRunning = isClaudeDesktopRunning();
  const oauthPromise = getClaudeOAuthRateLimits();
  const desktopPromise = appRunning ? readClaudeDesktopConversation() : Promise.resolve(null);
  let local = null;
  let localError = null;
  try {
    local = await collectLocalUsage(ranges, collectedAt);
  } catch (error) {
    localError = error;
  }
  const identitiesAfter = detectIdentities();
  const [oauthRateLimits, desktopConversation] = await Promise.all([oauthPromise, desktopPromise]);
  const snapshot = { collectedAt, ranges, appVersion: app.getVersion() };
  for (const id of PROVIDER_IDS) {
    snapshot[id] = collectedProvider(id, local && local[id], localError, collectedAt, ranges[id]);
  }
  snapshot.codex.authMode = identitiesAfter.codex?.authMode || identitiesBefore.codex?.authMode || '';
  if (local && accountLedger) {
    const today = dayKey(new Date(collectedAt));
    let changed = false;
    for (const provider of ['claude', 'codex']) {
      const before = identitiesBefore[provider];
      const after = identitiesAfter[provider];
      const account = before && after && before.id === after.id ? after : null;
      changed = observeProvider(
        accountLedger,
        provider,
        account,
        local[provider].daily[today]?.byModel || {},
        collectedAt,
      ) || changed;
    }
    if (changed) scheduleAccountLedgerWrite();
  }
  // ponytail: 分账号账本只接 Claude/Codex(其他家缺身份识别),其余给空账本,面板自动隐藏该区
  for (const provider of PROVIDER_IDS) {
    delete snapshot[provider].daily;
    snapshot[provider].accounts = !['claude', 'codex'].includes(provider)
      ? { trackingStartedAt: null, items: [], error: null }
      : accountLedger
        ? { ...summarizeAccounts(accountLedger, provider, ranges[provider], new Date(collectedAt)), error: accountLedgerError }
        : { trackingStartedAt: null, items: [], error: accountLedgerError };
  }
  if (local) snapshot.diagnostics = local.diagnostics;
  if (oauthRateLimits) snapshot.claude.rateLimits = oauthRateLimits;
  // Antigravity's quota only exists in its running language server (lib/antigravity-quota.js);
  // new usage in this refresh is the cue to ask it for fresh numbers.
  if (process.platform === 'win32' && snapshot.antigravity.detected) {
    const { totals } = snapshot.antigravity;
    try {
      snapshot.antigravity.rateLimits = await antigravityQuota.read({
        usageMark: `${snapshot.antigravity.date}:${totals.requests}:${totals.input}:${totals.output}`,
      });
    } catch {
      // A failed local call leaves the quota out of this refresh; the next one retries.
    }
  }
  const desktopSession = desktopConversationSession(desktopConversation, collectedAt);
  if (desktopSession && !snapshot.claude.sessions.some((session) => session.sessionId === desktopSession.sessionId)) {
    snapshot.claude.sessions.push(desktopSession);
    snapshot.claude.sessions.sort((a, b) => b.mtime - a.mtime);
  }
  snapshot.claude.appRunning = appRunning;
  snapshot.claude.desktopConversation = desktopConversation;
  snapshot.claude.auth = claudeAuthStatus();
  snapshot.muse = museQuota || (settings.museProfile ? { error: '正在同步…' } : null);
  return snapshot;
}

// Drawn as raw BGRA (lib/tray-icon.js) — no binary icon asset needed.
const trayImage = (cells) => nativeImage.createFromBitmap(trayBitmap(cells), { width: 16, height: 16 });

// One cell per floating-bar tool, from the activity watch rather than the 30 s snapshot: the icon
// used to follow the snapshot and a 2-minute write window, trailing the ring by up to two and a
// half minutes. A turn that ended before launch, or before the panel last opened or closed, is not news.
function updateTrayIcon() {
  if (!tray) return;
  const providers = floatingProviders();
  const turns = activityWatch ? activityWatch.turns() : {};
  const { cells, expiresAt } = trayCells({ providers, activity, ...turns, seenAt: traySeenAt, now: Date.now() });
  const key = `${providers}|${cells}`;
  if (key !== trayImageKey) {
    tray.setImage(trayImage(cells));
    trayImageKey = key;
  }
  tray.setToolTip(trayToolTip(providers, cells, usageSnapshot));
  clearTimeout(trayDoneTimer);
  // a green cell turns gray by itself after DONE_MS, with no event to wake us
  trayDoneTimer = Number.isFinite(expiresAt) ? setTimeout(() => updateTrayIcon(), expiresAt - Date.now() + 100) : null;
}

function createPanelWindow() {
  panelWin = new BrowserWindow({
    width: PANEL.width,
    height: PANEL.height,
    show: false,
    frame: false,
    resizable: false,
    type: 'toolbar',
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: '#16161a',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      sandbox: true,
      spellcheck: false,
    },
  });
  panelWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  panelWin.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      panelWin.hide();
    }
  });
  // Showing the panel counts as having looked, and so does hiding it: a turn can end while it is
  // open. On the window's own events because five paths hide it — mostly the renderer closing it
  // 300 ms after the mouse leaves, but also opening a session or the report (Fable review).
  // Electron 43 fires 'show'/'hide' on every call, even when nothing changes (measured): the
  // auto-close follows a tray click that already hid the panel, and opening a session hides it
  // after the app launches. Only a real change counts, or a turn ending in between goes unseen.
  let shown = false;
  const seen = (visible) => () => {
    if (visible === shown) return;
    shown = visible;
    traySeenAt = Date.now();
    updateTrayIcon();
  };
  panelWin.on('show', seen(true));
  panelWin.on('hide', seen(false));
  // Win+D can minimize the panel: that fires only 'minimize', and bringing it back fires 'restore'
  // (then 'show' when a tray click does it). Without these, `shown` stays true and the reopen is missed.
  panelWin.on('minimize', seen(false));
  panelWin.on('restore', seen(true));
}

function floatingProviders() {
  return shownProviders(settings.floatingProviders, detectedProviders);
}

function floatingState(expanded) {
  return {
    position: settings.floatingPosition,
    expanded,
    ringStyle: settings.floatingRingStyle,
    providers: floatingProviders(),
  };
}

function sendFloatingState() {
  if (floatingWin && !floatingWin.isDestroyed()) {
    floatingWin.webContents.send('floating-state', floatingState(floatingExpanded));
  }
}

function floatingBounds(expanded = floatingExpanded) {
  const { workArea } = screen.getPrimaryDisplay();
  const sizes = floatingSizes[settings.floatingPosition] || FLOATING_SIZE[settings.floatingPosition];
  const [width, height] = sizes[expanded ? 'expanded' : 'collapsed'];
  return settings.floatingPosition === 'top'
    ? {
        x: Math.round(workArea.x + (workArea.width - width) / 2),
        y: workArea.y + 8,
        width,
        height,
      }
    : {
        x: workArea.x + workArea.width - width - 8,
        y: Math.round(workArea.y + (workArea.height - height) / 2),
        width,
        height,
      };
}

function keepWindowOnTop(win) {
  win.setAlwaysOnTop(false);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.moveTop();
}

function updateFloatingVisibility() {
  if (!floatingWin || floatingWin.isDestroyed()) return;
  const hiddenByFullscreen = settings.floatingHideFullscreen && fullscreenActive;
  if (settings.floatingEnabled && !hiddenByFullscreen) {
    floatingWin.showInactive();
    keepWindowOnTop(floatingWin);
  } else floatingWin.hide();
}

function syncFullscreenWatch() {
  const wanted =
    process.platform === 'win32' && settings.floatingEnabled && settings.floatingHideFullscreen;
  if (wanted && !fullscreenWatch) {
    fullscreenWatch = startFullscreenWatch((active) => {
      if (fullscreenActive === active) return;
      fullscreenActive = active;
      updateFloatingVisibility();
    });
  } else if (!wanted && fullscreenWatch) {
    fullscreenWatch.stop();
    fullscreenWatch = null;
    fullscreenActive = false;
  }
}

function setFloatingExpanded(expanded, reduceMotion = false) {
  if (!floatingWin || floatingExpanded === expanded) return;
  clearTimeout(floatingCollapseTimer);
  floatingCollapseTimer = null;
  floatingExpanded = expanded;
  if (expanded || reduceMotion) floatingWin.setBounds(floatingBounds(expanded), false);
  floatingWin.webContents.send('floating-state', floatingState(expanded));
  keepWindowOnTop(floatingWin);
  if (!expanded && !reduceMotion) {
    floatingCollapseTimer = setTimeout(() => {
      floatingCollapseTimer = null;
      if (floatingWin && !floatingWin.isDestroyed() && !floatingExpanded) {
        floatingWin.setBounds(floatingBounds(false), false);
        keepWindowOnTop(floatingWin);
      }
    }, FLOATING_COLLAPSE_MS);
  }
}

function createFloatingWindow() {
  const bounds = floatingBounds(false);
  floatingWin = new BrowserWindow({
    ...bounds,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    focusable: false,
    // ponytail: type toolbar = WS_EX_TOOLWINDOW，系统级不给任务栏按钮;
    // 单靠 skipTaskbar 会被反复 showInactive/setAlwaysOnTop 弄失效(Electron 已知问题)
    type: 'toolbar',
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      sandbox: true,
      spellcheck: false,
    },
  });
  floatingWin.loadFile(path.join(__dirname, 'renderer', 'floating.html'));
  floatingWin.webContents.once('did-finish-load', () => {
    floatingWin.webContents.send('floating-state', floatingState(false));
    floatingWin.webContents.send('floating-activity', activity);
    if (usageSnapshot) floatingWin.webContents.send('usage-updated', usageSnapshot);
    updateFloatingVisibility();
  });
  floatingWin.webContents.on('context-menu', () => {
    Menu.buildFromTemplate(quickMenuTemplate(false)).popup({ window: floatingWin });
  });
  floatingWin.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      floatingWin.hide();
    }
  });
}

function positionPanel(anchor) {
  const { workArea } = screen.getPrimaryDisplay();
  let x = workArea.x + workArea.width - PANEL.width - 12;
  let y = workArea.y + workArea.height - PANEL.height - 12;
  if (anchor === 'top') {
    const bar = floatingBounds(false);
    x = bar.x + Math.round((bar.width - PANEL.width) / 2);
    y = bar.y + bar.height + 8;
  } else if (anchor === 'right') {
    const bar = floatingBounds(false);
    x = bar.x - PANEL.width - 8;
    y = bar.y + Math.round((bar.height - PANEL.height) / 2);
  }
  x = Math.max(workArea.x + 8, Math.min(x, workArea.x + workArea.width - PANEL.width - 8));
  y = Math.max(workArea.y + 8, Math.min(y, workArea.y + workArea.height - PANEL.height - 8));
  panelWin.setPosition(Math.round(x), Math.round(y));
}

function togglePanel(anchor = 'tray') {
  if (panelWin.isVisible()) {
    panelWin.hide();
    return;
  }
  panelAnchor = anchor;
  setFloatingExpanded(false);
  positionPanel(anchor);
  panelWin.show();
  keepWindowOnTop(panelWin);
  panelWin.focus();
}

// The 30 s snapshot's part of the tray: permission-prompt notifications and the tooltip's quota numbers.
function updateTray(snapshot) {
  if (!tray) return;
  const attention = snapshot.claude.sessions.filter((session) => session.state === 'attention');
  const nextAttention = new Set(attention.map((session) => session.sessionId));
  if (Notification.isSupported()) {
    for (const session of attention) {
      if (!attentionSessions.has(session.sessionId)) {
        new Notification({
          title: 'Claude Code 需要处理',
          body: session.message || `${session.project} 正在等待你的操作`,
        }).show();
      }
    }
  }
  attentionSessions = nextAttention;
  updateTrayIcon();
}

function publishUsage(snapshot) {
  usageSnapshot = snapshot;
  const known = detectedProviders.size;
  const shown = floatingProviders().join();
  for (const id of PROVIDER_IDS) if (snapshot[id].detected) detectedProviders.add(id);
  if (floatingProviders().join() !== shown) sendFloatingState();
  if (detectedProviders.size !== known) updateTrayMenu();
  updateTray(snapshot);
  // The report window takes the event as its cue to ask for a fresh report.
  for (const window of [panelWin, floatingWin, reportWin]) {
    if (window && !window.isDestroyed()) window.webContents.send('usage-updated', snapshot);
  }
}

// A normal window, unlike the panel: it is read at length, resized and alt-tabbed to.
// Destroyed on close so the report's data doesn't sit in memory between uses.
function openReportWindow() {
  if (reportWin && !reportWin.isDestroyed()) {
    if (reportWin.isMinimized()) reportWin.restore();
    reportWin.show();
    reportWin.focus();
    return;
  }
  reportWin = new BrowserWindow({
    ...REPORT_SIZE,
    show: false,
    title: 'AI Code Usage 用量报表',
    autoHideMenuBar: true,
    backgroundColor: '#16161a',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      sandbox: true,
      spellcheck: false,
    },
  });
  reportWin.removeMenu();
  reportWin.loadFile(path.join(__dirname, 'renderer', 'report.html'));
  reportWin.once('ready-to-show', () => reportWin && reportWin.show());
  reportWin.on('closed', () => {
    reportWin = null;
  });
  if (panelWin && panelWin.isVisible()) panelWin.hide();
}

function publishMuseQuota() {
  if (quitting) return;
  if (museQuota && !museQuota.error) detectedProviders.add('muse');
  else detectedProviders.delete('muse');
  updateTrayMenu();
  sendFloatingState();
  if (!usageSnapshot) return;
  usageSnapshot.muse = museQuota;
  updateTrayIcon();
  for (const win of [panelWin, floatingWin, reportWin]) {
    if (win && !win.isDestroyed()) win.webContents.send('usage-updated', usageSnapshot);
  }
}

function checkMuseQuota(force = false) {
  if (!settings.museProfile || museRequest || (!force && Date.now() < museNextCheck)) return museRequest;
  museNextCheck = Date.now() + 5 * 60_000;
  museRequest = Promise.resolve().then(() => {
    museSession ??= session.fromPath(settings.museProfile);
    return fetchMuseQuota(museSession);
  }).then((result) => {
    museQuota = { ...result, updatedAt: Date.now() };
    if (!result.error) {
      try { recordMuseQuota(settings.museProfile, museQuota); }
      catch { museQuota.historyError = '无法保存额度历史'; }
    }
  }).catch(() => {
    museQuota = museQuota && !museQuota.error ? { ...museQuota, stale: true } : { error: '同步失败，稍后自动重试' };
  }).finally(() => {
    museRequest = null;
    publishMuseQuota();
  });
  return museRequest;
}

async function openMuseLogin() {
  if (museWindow) return museWindow.show();
  if (!settings.museProfile) {
    const pick = await dialog.showOpenDialog({ title: '选择 Muse 登录资料的存放目录', properties: ['openDirectory'] });
    if (pick.canceled) return;
    settings.museProfile = path.join(pick.filePaths[0], 'AI-Code-Usage-Tray', 'Muse');
    saveSettings();
  }
  try {
    museSession ??= session.fromPath(settings.museProfile);
    museSession.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
    museWindow = new BrowserWindow({
      width: 1040, height: 780, autoHideMenuBar: true,
      webPreferences: { session: museSession, sandbox: true, nodeIntegration: false, contextIsolation: true },
    });
    museWindow.on('closed', () => {
      museWindow = null;
      if (!quitting) checkMuseQuota(true);
    });
    await museWindow.loadURL('https://muse.ai/');
  } catch {
    if (museWindow) museWindow.close();
    dialog.showErrorBox('Muse', '无法打开登录页，请检查网络和登录资料目录。');
  }
}

function refreshUsage() {
  checkMuseQuota();
  if (refreshPromise) return refreshPromise;
  refreshPromise = Promise.resolve()
    .then(collectAllUsage)
    .then((snapshot) => {
      publishUsage(snapshot);
      return snapshot;
    })
    .finally(() => {
      refreshPromise = null;
    });
  return refreshPromise;
}

async function setUsageRange(provider, value) {
  if (!PROVIDER_IDS.includes(provider)) throw new RangeError('未知的用量来源');
  const rangeDays = normalizeRangeDays(value, null);
  if (!rangeDays) throw new RangeError('统计天数必须是 1 到 90 的整数');
  settings[`${provider}RangeDays`] = rangeDays;
  saveSettings();
  if (refreshPromise) await refreshPromise.catch(() => {});
  return refreshUsage();
}

function setFloatingEnabled(enabled) {
  settings.floatingEnabled = Boolean(enabled);
  saveSettings();
  syncFullscreenWatch();
  updateFloatingVisibility();
  updateTrayMenu();
}

function setFloatingHideFullscreen(enabled) {
  settings.floatingHideFullscreen = Boolean(enabled);
  saveSettings();
  syncFullscreenWatch();
  updateFloatingVisibility();
  updateTrayMenu();
}

function setFloatingRingStyle(style) {
  if (!['brand', 'rainbow', 'off'].includes(style)) return;
  settings.floatingRingStyle = style;
  saveSettings();
  if (floatingWin) floatingWin.webContents.send('floating-state', floatingState(floatingExpanded));
  updateTrayMenu();
}

function setFloatingProviders(list) {
  settings.floatingProviders = list;
  saveSettings();
  sendFloatingState();
  updateTrayMenu();
  updateTrayIcon(); // the icon has one cell per tool the bar shows
}

function toggleFloatingProvider(id, shown) {
  const next = toggledPick(floatingProviders(), id, shown);
  if (next.length) setFloatingProviders(next);
  else updateTrayMenu(); // the last one stays: put its tick back
}

function setFloatingPosition(position) {
  if (!['top', 'right'].includes(position)) return;
  clearTimeout(floatingCollapseTimer);
  floatingCollapseTimer = null;
  settings.floatingPosition = position;
  floatingExpanded = false;
  saveSettings();
  if (floatingWin) {
    floatingWin.setBounds(floatingBounds(false), false);
    floatingWin.webContents.send('floating-state', floatingState(false));
  }
  updateTrayMenu();
}

// 开机自启直接管理 HKCU Run 键:Electron 的登录项 API 在便携版上读写状态
// 不可靠,而且便携版 exe 文件名带版本号,发新版后旧路径会失效。
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE = 'AI Code Usage Tray';
const LEGACY_RUN_VALUE = 'electron.app.AI Code Usage Tray';

function regRunQuery(name) {
  try {
    return execFileSync('reg.exe', ['query', RUN_KEY, '/v', name], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    });
  } catch {
    return null;
  }
}

function autoLaunchEnabled() {
  return Boolean(regRunQuery(RUN_VALUE));
}

function setAutoLaunch(enabled) {
  try {
    if (enabled) {
      execFileSync(
        'reg.exe',
        ['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', `"${LOGIN_ITEM_PATH}"`, '/f'],
        { windowsHide: true, timeout: 3000 },
      );
    } else {
      execFileSync('reg.exe', ['delete', RUN_KEY, '/v', RUN_VALUE, '/f'], {
        windowsHide: true,
        timeout: 3000,
      });
    }
  } catch {
    // 注册表被组策略锁住时静默失败,菜单会如实显示真实状态
  }
}

function syncAutoLaunch() {
  if (!app.isPackaged) return;
  const legacy = regRunQuery(LEGACY_RUN_VALUE);
  if (legacy) {
    try {
      execFileSync('reg.exe', ['delete', RUN_KEY, '/v', LEGACY_RUN_VALUE, '/f'], {
        windowsHide: true,
        timeout: 3000,
      });
    } catch {
      // 删不掉就留着,不影响新条目
    }
  }
  // 自愈:老 API 条目或版本号变化的旧路径,统一刷成当前 exe
  if (!legacy && !autoLaunchEnabled()) return;
  const current = runValuePath(regRunQuery(RUN_VALUE));
  if (
    portableShouldYield({
      current,
      own: LOGIN_ITEM_PATH,
      isPortable: Boolean(process.env.PORTABLE_EXECUTABLE_FILE),
      currentExists: Boolean(current) && fs.existsSync(current),
    })
  ) {
    return;
  }
  setAutoLaunch(true);
}

// 托盘菜单「复制诊断信息」:版本、设置、每家的数据状态和额度、最近的挂起记录,整理成一段
// 文字(lib/diagnostics.js)放进剪贴板,用户贴进 issue。不含会话标题、项目名、账号和令牌,
// 主目录写成 ~。
function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readHangLog() {
  let text;
  try {
    text = fs.readFileSync(HANG_LOG, 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').flatMap((line) => {
    try {
      return line ? [JSON.parse(line)] : [];
    } catch {
      return []; // 看门狗正写到一半的最后一行
    }
  });
}

function copyDiagnostics() {
  const source = (target) => ({ path: target, exists: fs.existsSync(target) });
  const { size, scaleFactor } = screen.getPrimaryDisplay();
  const text = formatDiagnostics({
    now: Date.now(),
    // 两个都要:各家的数据目录是用 os.homedir()(读 USERPROFILE)拼的,而 Electron 的 home 不跟
    // USERPROFILE 走。实测把 USERPROFILE 指到别处:前者跟过去,后者还是 C:\Users\<名字>
    home: [os.homedir(), app.getPath('home')],
    app: {
      version: app.getVersion(),
      kind: !app.isPackaged ? 'dev' : process.env.PORTABLE_EXECUTABLE_FILE ? 'portable' : 'installed',
      exe: LOGIN_ITEM_PATH,
      userData: app.getPath('userData'),
      electron: process.versions.electron,
      node: process.versions.node,
      os: process.getSystemVersion(),
      arch: process.arch,
      locale: app.getLocale(),
      uptimeSeconds: process.uptime(),
      // 悬浮条的尺寸问题多半和缩放有关
      display: `${size.width}x${size.height} scale ${scaleFactor}`,
    },
    settings,
    floatingProviders: floatingProviders(),
    autoLaunch: app.isPackaged ? autoLaunchEnabled() : null,
    prices: {
      snapshot: prices.snapshot,
      source: prices === BUNDLED_PRICES ? 'bundled' : 'downloaded',
      checkedAt: pricesCheckedAt,
    },
    workerRunning: Boolean(usageWorker),
    snapshot: usageSnapshot,
    sources: {
      claude: [source(DEFAULT_ROOT), source(DEFAULT_STATUS_DIR)],
      codex: [source(DEFAULT_CODEX_ROOT)],
      grok: [source(path.join(DEFAULT_GROK_ROOT, 'sessions'))],
      antigravity: [source(DEFAULT_ANTIGRAVITY_HOME)],
      opencode: [source(openCodeDbPath())],
    },
    claudeAccount: { ...claudeAuthStatus(), throttle: readJsonFile(claudeOAuthThrottlePath()) },
    activity,
    hangLog: readHangLog(),
  });
  clipboard.writeText(text);
  if (Notification.isSupported()) {
    new Notification({
      title: '诊断信息已复制',
      body: '可以直接粘贴到 issue。不含会话标题、项目名和令牌，主目录写成 ~。',
    }).show();
  }
}

function quickMenuTemplate(includePaths) {
  const items = [
    { label: `AI Code Usage Tray v${app.getVersion()}`, enabled: false },
    { type: 'separator' },
    { label: '打开完整面板', click: () => togglePanel(includePaths ? 'tray' : settings.floatingPosition) },
    { label: '打开用量报表', click: openReportWindow },
    { label: '刷新', click: () => { checkMuseQuota(true); refreshUsage(); updatePrices(); } },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: app.isPackaged && autoLaunchEnabled(),
      enabled: app.isPackaged,
      click: (item) => {
        setAutoLaunch(item.checked);
        updateTrayMenu();
      },
    },
    {
      label: `自动更新价格表（${prices.snapshot}）`,
      type: 'checkbox',
      checked: settings.autoUpdatePrices,
      click: (item) => setAutoUpdatePrices(item.checked),
    },
    {
      label: '显示悬浮条',
      type: 'checkbox',
      checked: settings.floatingEnabled,
      click: (item) => setFloatingEnabled(item.checked),
    },
    {
      label: '全屏应用时隐藏悬浮条',
      type: 'checkbox',
      checked: settings.floatingHideFullscreen,
      enabled: settings.floatingEnabled,
      click: (item) => setFloatingHideFullscreen(item.checked),
    },
    {
      label: '悬浮条显示',
      submenu: [
        {
          label: '自动（本机检测到的工具）',
          type: 'checkbox',
          checked: !settings.floatingProviders,
          click: () => setFloatingProviders(null),
        },
        { type: 'separator' },
        ...FLOATING_IDS.map((id) => ({
          label: (id === 'muse' ? 'Muse' : PROVIDERS[id].name) + (detectedProviders.has(id) ? '' : '（未检测到）'),
          enabled: id !== 'muse' || Boolean(settings.museProfile),
          type: 'checkbox',
          checked: floatingProviders().includes(id),
          click: (item) => toggleFloatingProvider(id, item.checked),
        })),
      ],
    },
    {
      label: '流光环样式',
      submenu: [
        { label: '品牌色', style: 'brand' },
        { label: '彩虹', style: 'rainbow' },
        { label: '关闭', style: 'off' },
      ].map(({ label, style }) => ({
        label,
        type: 'radio',
        checked: settings.floatingRingStyle === style,
        click: () => setFloatingRingStyle(style),
      })),
    },
    {
      label: '悬浮条位置',
      submenu: [
        {
          label: '顶部',
          type: 'radio',
          checked: settings.floatingPosition === 'top',
          click: () => setFloatingPosition('top'),
        },
        {
          label: '右侧',
          type: 'radio',
          checked: settings.floatingPosition === 'right',
          click: () => setFloatingPosition('right'),
        },
      ],
    },
  ];
  if (includePaths) {
    items.push(
      { type: 'separator' },
      { label: '打开 Claude 会话目录', click: () => shell.openPath(DEFAULT_ROOT) },
      { label: '打开 Codex 会话目录', click: () => shell.openPath(DEFAULT_CODEX_ROOT) },
      { label: '打开 Grok 会话目录', click: () => shell.openPath(path.join(DEFAULT_GROK_ROOT, 'sessions')) },
      { label: '打开 Antigravity 数据目录', click: () => shell.openPath(DEFAULT_ANTIGRAVITY_HOME) },
      { label: '打开 OpenCode 数据目录', click: () => shell.openPath(path.dirname(openCodeDbPath())) },
      { type: 'separator' },
      { label: '复制诊断信息', click: copyDiagnostics },
    );
  }
  items.push(
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  );
  return items;
}

function updateTrayMenu() {
  if (tray) tray.setContextMenu(Menu.buildFromTemplate(quickMenuTemplate(true)));
}

// 挂起记录:主线程停跳超过 15 秒时,记下停跳时刻和当时正在执行的同步跨进程调用,
// 写到 userData/hang-log.jsonl。step 为 idle 表示卡在消息循环里,也就是外部注入的代码
// (比如输入法的 TIP)。下面这些函数都会在主线程上同步等待别的进程。
const guard = startHangWatch(HANG_LOG);
isClaudeDesktopRunning = guard('tasklist', isClaudeDesktopRunning);
regRunQuery = guard('registry', regRunQuery);
setAutoLaunch = guard('registry', setAutoLaunch);
updateTray = guard('tray', updateTray);
updateTrayIcon = guard('tray', updateTrayIcon);
updateTrayMenu = guard('tray', updateTrayMenu);
keepWindowOnTop = guard('window', keepWindowOnTop);
updateFloatingVisibility = guard('window', updateFloatingVisibility);
setFloatingExpanded = guard('window', setFloatingExpanded);
togglePanel = guard('window', togglePanel);
loadAccountLedger = guard('safe-storage', loadAccountLedger);
flushAccountLedger = guard('safe-storage', flushAccountLedger);
readClaudeCredentials = guard('safe-storage', readClaudeCredentials);
writeClaudeCredentials = guard('safe-storage', writeClaudeCredentials);

app.whenReady().then(() => {
  loadSettings();
  [accountLedgerPath(), claudeAuthPath(), pricesPath()].forEach(cleanStaleTempFiles);
  loadAccountLedger();
  loadCachedPrices();
  createPanelWindow();
  createFloatingWindow();
  syncFullscreenWatch();
  syncAutoLaunch();
  tray = new Tray(trayImage(floatingProviders().map(() => 'idle')));
  updateTrayMenu();
  tray.on('click', () => togglePanel('tray'));
  screen.on('display-metrics-changed', () => {
    if (floatingWin) {
      floatingWin.setBounds(floatingBounds(), false);
      keepWindowOnTop(floatingWin);
      sendFloatingState(); // the bar re-measures against the new work area
    }
    if (panelWin && panelWin.isVisible()) positionPanel(panelAnchor);
  });
  activityWatch = startActivityWatch({
    onChange: (next) => {
      activity = next;
      if (floatingWin && !floatingWin.isDestroyed()) {
        floatingWin.webContents.send('floating-activity', activity);
      }
      updateTrayIcon();
    },
  });
  activity = activityWatch.current();
  updateTrayIcon();
  refreshUsage();
  setInterval(refreshUsage, 30_000);
  // 每小时看一眼、一天只成功拉一次:开机自启时 10 秒后网络常常还没连上,失败了不该等一整天。
  setTimeout(updatePrices, 10_000);
  setInterval(() => {
    if (Date.now() - pricesCheckedAt > 24 * 3600 * 1000) updatePrices();
  }, 3600 * 1000);
});

app.on('second-instance', () => {
  if (panelWin) togglePanel('tray');
});

ipcMain.handle('usage', () => usageSnapshot || refreshUsage());
ipcMain.handle('muse-account', async (event, action) => {
  if (!panelWin || event.sender !== panelWin.webContents) throw new Error('无效的 Muse 请求');
  if (action === 'connect') return openMuseLogin();
  if (action === 'refresh') return checkMuseQuota(true);
  if (action !== 'disconnect' || !museSession || museWindow) throw new Error('请先关闭 Muse 登录窗口');
  await museRequest;
  await museSession.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers'] });
  delete settings.museProfile;
  museSession = null;
  museQuota = null;
  settings.floatingProviders = savedPick(settings.floatingProviders?.filter((id) => id !== 'muse'));
  saveSettings();
  publishMuseQuota();
});
ipcMain.handle('usage-range', (event, provider, rangeDays) => {
  if (!panelWin || event.sender !== panelWin.webContents) throw new Error('无效的统计范围请求');
  return setUsageRange(provider, rangeDays);
});
ipcMain.handle('account-ledger-clear', async (event) => {
  if (!panelWin || event.sender !== panelWin.webContents) throw new Error('无效的账号统计请求');
  if (refreshPromise) await refreshPromise.catch(() => {});
  clearAccountLedger();
  return refreshUsage();
});
ipcMain.handle('report', async (event, days) => {
  if (!reportWin || event.sender !== reportWin.webContents) throw new Error('无效的报表请求');
  const rangeDays = normalizeRangeDays(days, null);
  if (!rangeDays) throw new RangeError('报表天数必须是 1 到 90 的整数');
  const profile = settings.museProfile;
  const [report, history] = await Promise.all([collectReport(rangeDays), profile && museHistory(profile, rangeDays)]);
  if (history && profile === settings.museProfile) report.muse = { ...museQuota, history };
  return report;
});
// The report's range and the tools it is showing, as a CSV the user picks a place for.
ipcMain.handle('report-export', async (event, days, providers) => {
  if (!reportWin || event.sender !== reportWin.webContents) throw new Error('无效的导出请求');
  const rangeDays = normalizeRangeDays(days, null);
  if (!rangeDays) throw new RangeError('报表天数必须是 1 到 90 的整数');
  const ids = FLOATING_IDS.filter((id) => Array.isArray(providers) && providers.includes(id));
  if (!ids.length) throw new RangeError('没有可导出的工具');
  // The window that asked, not whatever `reportWin` is once the worker answers: closed and
  // reopened in between, the dialog for the old request used to open on the new window.
  const win = reportWin;
  const museDays = ids.includes('muse') && settings.museProfile
    ? (await museHistory(settings.museProfile, rangeDays)).days : [];
  const { startDay, endDay, lines, csv } = await collectExport(rangeDays, ids, museDays);
  if (win.isDestroyed()) return { saved: false };
  if (!lines) return { saved: false, empty: true };
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: '导出用量 CSV',
    defaultPath: path.join(
      app.getPath('documents'),
      `ai-code-usage-${startDay}${endDay === startDay ? '' : `_${endDay}`}.csv`,
    ),
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  if (canceled || !filePath) return { saved: false };
  try {
    // The BOM is what makes Excel read the file as UTF-8.
    await fs.promises.writeFile(filePath, String.fromCharCode(0xfeff) + csv);
  } catch (error) {
    // A locked file is nearly always the previous export still open in Excel.
    const locked = ['EBUSY', 'EPERM', 'EACCES'].includes(error.code);
    throw new Error(`文件写不进去（${error.code || error.message}）${locked ? '；如果它正在 Excel 里打开，请先关掉再导出' : ''}`);
  }
  return { saved: true, lines };
});
ipcMain.on('open-report', (event) => {
  if (panelWin && event.sender === panelWin.webContents) openReportWindow();
});
ipcMain.handle('floating-state', () => floatingState(floatingExpanded));
ipcMain.on('floating-expanded', (event, state) => {
  if (floatingWin && event.sender === floatingWin.webContents) {
    setFloatingExpanded(Boolean(state && state.expanded), Boolean(state && state.reduceMotion));
  }
});
// The bar sizes itself to the tools it shows and reports its window sizes here.
ipcMain.on('floating-size', (event, size) => {
  if (!floatingWin || event.sender !== floatingWin.webContents || !size || !['top', 'right'].includes(size.position)) return;
  const pair = (value) =>
    Array.isArray(value) && value.length === 2 && value.every((n) => Number.isFinite(n) && n >= 20 && n <= 8000);
  if (!pair(size.collapsed) || !pair(size.expanded)) return;
  floatingSizes[size.position] = {
    collapsed: size.collapsed.map(Math.round),
    expanded: size.expanded.map(Math.round),
  };
  // Mid-collapse the timer applies the new size when the animation ends.
  if (size.position === settings.floatingPosition && !floatingCollapseTimer) {
    floatingWin.setBounds(floatingBounds(), false);
  }
});
ipcMain.on('open-panel', (event) => {
  if (floatingWin && event.sender === floatingWin.webContents) togglePanel(settings.floatingPosition);
});
ipcMain.on('close-panel', (event) => {
  if (panelWin && event.sender === panelWin.webContents) panelWin.hide();
});
ipcMain.handle('claude-auth-status', (event) => {
  if (!panelWin || event.sender !== panelWin.webContents) throw new Error('无效的账户请求');
  return claudeAuthStatus();
});
ipcMain.handle('claude-auth-connect', (event) => {
  if (!panelWin || event.sender !== panelWin.webContents) throw new Error('无效的账户请求');
  return beginClaudeAccountConnection();
});
ipcMain.handle('claude-auth-complete', async (event, code) => {
  if (!panelWin || event.sender !== panelWin.webContents) throw new Error('无效的账户请求');
  await completeClaudeAccountConnection(code);
  if (refreshPromise) await refreshPromise.catch(() => {});
  await refreshUsage();
  return claudeAuthStatus();
});
ipcMain.handle('claude-auth-cancel', (event) => {
  if (!panelWin || event.sender !== panelWin.webContents) throw new Error('无效的账户请求');
  cancelClaudeAccountConnection();
  return claudeAuthStatus();
});
ipcMain.handle('claude-auth-disconnect', async (event) => {
  if (!panelWin || event.sender !== panelWin.webContents) throw new Error('无效的账户请求');
  if (refreshPromise) await refreshPromise.catch(() => {});
  disconnectClaudeAccount();
  await refreshUsage();
  return claudeAuthStatus();
});
ipcMain.handle('open-session', async (event, session) => {
  if (!panelWin || event.sender !== panelWin.webContents) throw new Error('无效的会话请求');
  const target = sessionTarget(session);
  try {
    await shell.openExternal(target.uri);
  } catch {
    throw new Error('无法打开桌面客户端');
  }
  panelWin.hide();
  return { exact: Boolean(target.exact) };
});

app.on('before-quit', () => {
  quitting = true;
  if (fullscreenWatch) {
    fullscreenWatch.stop();
    fullscreenWatch = null;
  }
  if (activityWatch) {
    activityWatch.stop();
    activityWatch = null;
  }
  clearTimeout(accountLedgerWriteTimer);
  accountLedgerWriteTimer = null;
  flushAccountLedger();
  if (usageWorker) usageWorker.terminate();
  usageWorker = null;
});

// tray app: closing the panel must not quit
app.on('window-all-closed', () => {});
