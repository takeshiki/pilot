import { contextBridge, ipcRenderer, webUtils } from 'electron';

const copilotApi: CopilotApi = {
  startCall: () => ipcRenderer.invoke('start-call'),
  stopCall: () => ipcRenderer.invoke('stop-call'),
  ask: (customQuestion) => ipcRenderer.send('ask', customQuestion),
  cancelAnswer: () => ipcRenderer.send('cancel-answer'),
  setAutoHints: (isEnabled) => ipcRenderer.send('set-auto-hints', isEnabled),
  hideWindow: () => ipcRenderer.send('hide-window'),
  quitApp: () => ipcRenderer.send('quit-app'),
  setPointerOverPanel: (isOverPanel) => ipcRenderer.send('set-pointer-over-panel', isOverPanel),
  addDocuments: (paths) => ipcRenderer.invoke('add-documents', paths),
  removeDocument: (path) => ipcRenderer.send('remove-document', path),
  sendAudioFrames: (speaker, samples) => ipcRenderer.send('audio-frames', speaker, samples),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  onEvent: (listener) => {
    ipcRenderer.on('copilot-event', (_ipcEvent, event: CopilotEvent) => listener(event));
  },
};

contextBridge.exposeInMainWorld('copilot', copilotApi);
