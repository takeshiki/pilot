import { contextBridge, ipcRenderer, webUtils } from 'electron';

const copilotApi: CopilotApi = {
  startCall: () => ipcRenderer.invoke('start-call'),
  stopCall: () => ipcRenderer.invoke('stop-call'),
  ask: (customQuestion) => ipcRenderer.send('ask', customQuestion),
  cancelAnswer: () => ipcRenderer.send('cancel-answer'),
  setAutoHints: (isEnabled) => ipcRenderer.send('set-auto-hints', isEnabled),
  hideWindow: () => ipcRenderer.send('hide-window'),
  quitApp: () => ipcRenderer.send('quit-app'),
  setPanelRects: (rects) => ipcRenderer.send('set-panel-rects', rects),
  addDocuments: (paths) => ipcRenderer.invoke('add-documents', paths),
  addDocumentText: (text) => ipcRenderer.invoke('add-document-text', text),
  removeDocument: (path) => ipcRenderer.send('remove-document', path),
  sendAudioFrames: (speaker, samples) => ipcRenderer.send('audio-frames', speaker, samples),
  log: (message) => ipcRenderer.send('log', message),
  hasSpeechmaticsKey: () => ipcRenderer.invoke('has-speechmatics-key'),
  saveSpeechmaticsKey: (apiKey) => ipcRenderer.invoke('save-speechmatics-key', apiKey),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  onEvent: (listener) => {
    ipcRenderer.on('copilot-event', (_ipcEvent, event: CopilotEvent) => listener(event));
  },
};

contextBridge.exposeInMainWorld('copilot', copilotApi);
