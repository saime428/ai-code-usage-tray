'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getUsage: () => ipcRenderer.invoke('usage'),
  museAccount: (action) => ipcRenderer.invoke('muse-account', action),
  setUsageRange: (provider, rangeDays) => ipcRenderer.invoke('usage-range', provider, rangeDays),
  clearAccountLedger: () => ipcRenderer.invoke('account-ledger-clear'),
  onUsage: (callback) => {
    const listener = (_event, usage) => callback(usage);
    ipcRenderer.on('usage-updated', listener);
    return () => ipcRenderer.removeListener('usage-updated', listener);
  },
  openSession: (session) => ipcRenderer.invoke('open-session', session),
  getClaudeAuth: () => ipcRenderer.invoke('claude-auth-status'),
  connectClaude: () => ipcRenderer.invoke('claude-auth-connect'),
  completeClaude: (code) => ipcRenderer.invoke('claude-auth-complete', code),
  cancelClaude: () => ipcRenderer.invoke('claude-auth-cancel'),
  disconnectClaude: () => ipcRenderer.invoke('claude-auth-disconnect'),
  getFloatingState: () => ipcRenderer.invoke('floating-state'),
  onFloatingState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('floating-state', listener);
    return () => ipcRenderer.removeListener('floating-state', listener);
  },
  onFloatingActivity: (callback) => {
    const listener = (_event, activity) => callback(activity);
    ipcRenderer.on('floating-activity', listener);
    return () => ipcRenderer.removeListener('floating-activity', listener);
  },
  setFloatingExpanded: (expanded, reduceMotion = false) =>
    ipcRenderer.send('floating-expanded', { expanded, reduceMotion }),
  setFloatingSize: (size) => ipcRenderer.send('floating-size', size),
  openPanel: () => ipcRenderer.send('open-panel'),
  closePanel: () => ipcRenderer.send('close-panel'),
  openReport: () => ipcRenderer.send('open-report'),
  getReport: (days) => ipcRenderer.invoke('report', days),
  exportReport: (days, providers) => ipcRenderer.invoke('report-export', days, providers),
});
