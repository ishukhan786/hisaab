const { contextBridge, ipcRenderer } = require('electron');

let perfMode = { gpu: true };
try { perfMode = ipcRenderer.sendSync('perf-mode') || perfMode; } catch (_) {}

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  gpu: perfMode.gpu !== false,
  externalBackup: {
    status: () => ipcRenderer.invoke('external-backup-status'),
    detect: () => ipcRenderer.invoke('external-backup-detect'),
    selectPreset: (presetId) => ipcRenderer.invoke('external-backup-select-preset', presetId),
    openFolder: () => ipcRenderer.invoke('external-backup-open-folder'),
    select: () => ipcRenderer.invoke('external-backup-select'),
    disable: () => ipcRenderer.invoke('external-backup-disable'),
    save: data => ipcRenderer.invoke('external-backup-save', data)
  },
  storage: {
    load: () => ipcRenderer.sendSync('database-load'),
    initialize: (state, legacyRaw, revision) => ipcRenderer.sendSync('database-initialize', { state, legacyRaw, revision }),
    save: (state, revision) => ipcRenderer.sendSync('database-save', { state, revision }),
    patch: (delta, revision) => ipcRenderer.invoke('database-patch', { delta, revision }),
    patchSync: (delta, revision) => ipcRenderer.sendSync('database-patch-sync', { delta, revision }),
    restore: (state, revision, current) => ipcRenderer.sendSync('database-restore', { state, revision, current })
  },
  saveReceiptPNG: (values, name) => ipcRenderer.invoke('save-receipt-png', values, name),
  copyReceiptPNG: (values) => ipcRenderer.invoke('copy-receipt-png', values),
  openWhatsApp: (phone, text) => ipcRenderer.invoke('open-whatsapp', phone, text),
  previewPDF: (options) => ipcRenderer.invoke('preview-pdf', options),
  savePDF: (suggestedName, options) => ipcRenderer.invoke('save-pdf', suggestedName, options),
  sharePDFWhatsApp: (suggestedName, options) => ipcRenderer.invoke('share-pdf-whatsapp', suggestedName, options),
  sharePDFAnywhere: (suggestedName, options) => ipcRenderer.invoke('share-pdf-anywhere', suggestedName, options),
  openFile: (filePath) => ipcRenderer.invoke('open-file', filePath),
  showInFolder: (filePath) => ipcRenderer.invoke('show-in-folder', filePath),
  saveAutoBackup: (data, isSafety) => ipcRenderer.invoke('save-auto-backup', data, isSafety),
  getAutoBackups: () => ipcRenderer.invoke('get-auto-backups'),
  readAutoBackup: (filename) => ipcRenderer.invoke('read-auto-backup', filename),
  openBackupsFolder: () => ipcRenderer.invoke('open-backups-folder'),
  restoreWindowFocus: () => ipcRenderer.invoke('restore-window-focus'),
  onMenuAction: (callback) => {
    ipcRenderer.on('menu-action', (_event, action) => callback(action));
  }
});
