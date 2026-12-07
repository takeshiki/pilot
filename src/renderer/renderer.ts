/// <reference path="../shared/copilot-api.d.ts" />

// Runs in the audio thread: groups 128-sample render quanta into 100 ms frames for the main process.
const AUDIO_FRAMES_WORKLET_SOURCE = `
class AudioFramesProcessor extends AudioWorkletProcessor {
  frame = new Float32Array(1600);
  filled = 0;
  process(inputs) {
    const samples = inputs[0][0];
    if (samples) {
      for (const sample of samples) {
        this.frame[this.filled++] = sample;
        if (this.filled === this.frame.length) {
          this.port.postMessage(this.frame);
          this.frame = new Float32Array(1600);
          this.filled = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('audio-frames', AudioFramesProcessor);
`;

// a top-level `const copilot` would clash with the read-only window.copilot and stop the whole script
const bridge = window.copilot;
const isMac = navigator.userAgent.includes('Mac');
// a list scrolled this close to its end keeps following new content
const STICK_TO_BOTTOM_PX = 4;

function byId<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`element #${id} is missing`);
  return found as T;
}

const callToggleButton = byId<HTMLButtonElement>('call-toggle');
const callTimer = byId('call-timer');
const hintsView = byId('hints-view');
const hintsEmpty = byId('hints-empty');
const transcriptView = byId('transcript-view');
const documentsView = byId('documents-view');
const documentList = byId('document-list');
const dropZone = byId('drop-zone');
const questionForm = byId<HTMLFormElement>('question-form');
const questionInput = byId<HTMLInputElement>('question-input');
const autoHintsCheckbox = byId<HTMLInputElement>('auto-hints');
const statusLine = byId('status');
const scrollToBottomButton = byId<HTMLButtonElement>('scroll-to-bottom');
const documentTextInput = byId<HTMLTextAreaElement>('document-text-input');
const speechmaticsKeyForm = byId<HTMLFormElement>('speechmatics-key-form');
const speechmaticsKeyInput = byId<HTMLInputElement>('speechmatics-key-input');
const callOnlyElements = ['recording', 'auto-hints-toggle', 'ask-button'].map((id) => byId(id));
const tabs = [
  { tab: byId('tab-hints'), view: hintsView },
  { tab: byId('tab-transcript'), view: transcriptView },
  { tab: byId('tab-documents'), view: documentsView },
];

interface HintElements {
  readonly item: HTMLElement;
  readonly answer: HTMLElement;
  readonly note: HTMLElement;
}

let audioCapture: { audioContext: AudioContext; streams: MediaStream[] } | undefined;
let callTimerInterval: number | undefined;
let isCallActive = false;
const hintElements = new Map<number, HintElements>();

byId('ask-shortcut-key').textContent = isMac ? '⌘⇧↵' : 'Ctrl+Shift+↵';
byId('hide-shortcut-key').textContent = isMac ? '⌘\\' : 'Ctrl+\\';

function showStatus(message: string, isError = false): void {
  statusLine.textContent = message;
  statusLine.classList.toggle('is-error', isError);
}

function errorMessage(error: unknown): string {
  // ipcRenderer.invoke wraps main-process errors in "Error invoking remote method '…': Error: …"
  return String((error as Error).message ?? error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

function isScrolledToBottom(list: HTMLElement): boolean {
  return list.scrollHeight - list.scrollTop - list.clientHeight < STICK_TO_BOTTOM_PX;
}

// like a messenger: a view at its end follows new content, a view the user scrolled up stays where it is
const viewsFollowingBottom = new Set<HTMLElement>(tabs.map(({ view }) => view));

function followBottom(view: HTMLElement): void {
  if (viewsFollowingBottom.has(view)) view.scrollTop = view.scrollHeight;
  updateScrollToBottomButton();
}

function watchUserScrolling(view: HTMLElement): void {
  view.addEventListener('scroll', () => {
    if (isScrolledToBottom(view)) viewsFollowingBottom.add(view);
    else viewsFollowingBottom.delete(view);
    updateScrollToBottomButton();
  });
}

function updateScrollToBottomButton(): void {
  const visibleView = tabs.find(({ view }) => !view.hidden)?.view;
  scrollToBottomButton.hidden = !visibleView || visibleView === documentsView || isScrolledToBottom(visibleView);
}

function sendPanelRects(): void {
  const rects: PanelRect[] = [];
  for (const panel of document.querySelectorAll<HTMLElement>('.bar, .panel, #status')) {
    const { x, y, width, height } = panel.getBoundingClientRect();
    if (width > 0 && height > 0) rects.push({ x, y, width, height });
  }
  bridge.setPanelRects(rects);
}

async function startAudioCapture(): Promise<void> {
  const streams: MediaStream[] = [];
  try {
    const microphoneStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    streams.push(microphoneStream);
    const displayStream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
    streams.push(displayStream);
    for (const videoTrack of displayStream.getVideoTracks()) videoTrack.stop();
    if (displayStream.getAudioTracks().length === 0) {
      throw new Error('Системний звук недоступний: дай дозвіл на запис системного звуку в налаштуваннях ОС');
    }

    const audioContext = new AudioContext({ sampleRate: 16000 });
    audioCapture = { audioContext, streams };
    const workletUrl = URL.createObjectURL(new Blob([AUDIO_FRAMES_WORKLET_SOURCE], { type: 'text/javascript' }));
    await audioContext.audioWorklet.addModule(workletUrl);
    URL.revokeObjectURL(workletUrl);
    connectSpeaker(audioContext, microphoneStream, 'me');
    connectSpeaker(audioContext, displayStream, 'them');
    const describeTracks = (stream: MediaStream) =>
      stream
        .getAudioTracks()
        .map((track) => `"${track.label}" ${track.readyState}${track.muted ? ' muted' : ''}`)
        .join(', ');
    bridge.log(
      `audio capture: mic ${describeTracks(microphoneStream)}; system ${describeTracks(displayStream)}; context ${audioContext.sampleRate} Hz ${audioContext.state}`,
    );
  } catch (error) {
    for (const stream of streams) for (const track of stream.getTracks()) track.stop();
    audioCapture = undefined;
    throw error;
  }
}

function connectSpeaker(audioContext: AudioContext, stream: MediaStream, speaker: TranscriptSpeaker): void {
  const framesNode = new AudioWorkletNode(audioContext, 'audio-frames', {
    channelCount: 1,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
  });
  framesNode.port.onmessage = (message: MessageEvent<Float32Array>) => bridge.sendAudioFrames(speaker, message.data);
  audioContext.createMediaStreamSource(stream).connect(framesNode);
  // the node writes no output; connecting it keeps the graph pulling audio through it
  framesNode.connect(audioContext.destination);
}

function stopAudioCapture(): void {
  if (!audioCapture) return;
  for (const stream of audioCapture.streams) for (const track of stream.getTracks()) track.stop();
  void audioCapture.audioContext.close();
  audioCapture = undefined;
}

function selectTab(selectedView: HTMLElement): void {
  for (const { tab, view } of tabs) {
    const isSelected = view === selectedView;
    tab.setAttribute('aria-selected', String(isSelected));
    view.hidden = !isSelected;
  }
  followBottom(selectedView);
}

function showCallScreen(isActive: boolean): void {
  isCallActive = isActive;
  for (const element of callOnlyElements) element.hidden = !isActive;
  byId('brand').hidden = isActive;
  callToggleButton.textContent = isActive ? '■' : '▶';
  callToggleButton.classList.toggle('is-active', isActive);
  const toggleLabel = isActive ? 'Зупинити і зберегти запис' : 'Почати слухати';
  callToggleButton.title = toggleLabel;
  callToggleButton.setAttribute('aria-label', toggleLabel);
  window.clearInterval(callTimerInterval);
  hintsEmpty.textContent = isActive
    ? 'Слухаю. Підказки зʼявлятимуться самі в паузах розмови.'
    : 'Натисни ▶ — і підказки зʼявлятимуться самі в паузах розмови.';
  if (isActive) {
    for (const { view } of tabs) viewsFollowingBottom.add(view);
    hintElements.clear();
    hintsView.replaceChildren(hintsEmpty);
    transcriptView.replaceChildren();
    selectTab(hintsView);
    const startedAt = Date.now();
    const renderTimer = () => {
      const seconds = Math.floor((Date.now() - startedAt) / 1000);
      callTimer.textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
    };
    renderTimer();
    callTimerInterval = window.setInterval(renderTimer, 1000);
  } else {
    stopAudioCapture();
  }
}

function appendTranscriptLine(line: TranscriptLine): void {
  const item = document.createElement('li');
  const speakerLabel = document.createElement('span');
  speakerLabel.className = `speaker speaker-${line.speaker}`;
  speakerLabel.textContent = line.speaker === 'me' ? 'Я' : 'Вони';
  item.append(speakerLabel, line.text);
  transcriptView.append(item);
  followBottom(transcriptView);
}

function appendHint(answerId: number, question: string): void {
  hintsEmpty.remove();
  const item = document.createElement('li');
  item.className = 'hint';
  item.setAttribute('aria-busy', 'true');
  const questionLine = document.createElement('div');
  questionLine.className = 'hint-question';
  questionLine.textContent = question;
  const answer = document.createElement('div');
  answer.className = 'hint-answer';
  const note = document.createElement('div');
  note.className = 'hint-note';
  item.append(questionLine, answer, note);
  hintsView.append(item);
  hintElements.set(answerId, { item, answer, note });
  followBottom(hintsView);
}

function renderDocuments(documents: DocumentSummary[]): void {
  documentList.replaceChildren(
    ...documents.map((summary) => {
      const item = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'document-name';
      const size =
        summary.characterCount < 1000
          ? `${summary.characterCount} символів`
          : `${Math.round(summary.characterCount / 1000)} тис. символів`;
      name.textContent = `${summary.name} · ${size}`;
      name.title = summary.path;
      const removeButton = document.createElement('button');
      removeButton.type = 'button';
      removeButton.className = 'icon-button';
      removeButton.textContent = '✕';
      removeButton.setAttribute('aria-label', `Прибрати ${summary.name}`);
      removeButton.addEventListener('click', () => bridge.removeDocument(summary.path));
      item.append(name, removeButton);
      return item;
    }),
  );
}

async function showSpeechmaticsKeyState(): Promise<void> {
  const hasKey = await bridge.hasSpeechmaticsKey();
  byId('speechmatics-key-state').textContent = hasKey
    ? 'Ключ Speechmatics збережено: розпізнає Speechmatics. Порожнє поле + Зберегти — назад на whisper'
    : 'Ключ Speechmatics не задано: розпізнає локальний whisper';
}

async function addDocuments(paths?: string[]): Promise<void> {
  showStatus('Читаю документи…');
  try {
    await bridge.addDocuments(paths);
    showStatus('');
  } catch (error) {
    showStatus(errorMessage(error), true);
  }
}

bridge.onEvent((event) => {
  switch (event.type) {
    case 'call-state':
      showCallScreen(event.isActive);
      break;
    case 'status':
      showStatus(event.message, event.isError);
      break;
    case 'transcript-line':
      appendTranscriptLine(event.line);
      break;
    case 'answer-start':
      appendHint(event.answerId, event.question);
      break;
    case 'answer-delta': {
      const hint = hintElements.get(event.answerId);
      if (!hint) break;
      hint.answer.append(event.text);
      followBottom(hintsView);
      break;
    }
    case 'answer-done': {
      const hint = hintElements.get(event.answerId);
      if (!hint) break;
      hint.item.setAttribute('aria-busy', 'false');
      if (event.outcome === 'cancelled') {
        hint.item.classList.add('is-cancelled');
        hint.note.textContent = 'Скасовано';
      } else if (event.outcome === 'failed') {
        hint.item.classList.add('is-failed');
        hint.note.textContent = `Помилка Claude: ${event.errorText ?? 'невідома'}`;
      }
      break;
    }
    case 'documents':
      renderDocuments(event.documents);
      break;
  }
});

callToggleButton.addEventListener('click', async () => {
  if (isCallActive) {
    await bridge.stopCall();
    return;
  }
  callToggleButton.disabled = true;
  showStatus('Запускаю розпізнавання і Claude…');
  try {
    await bridge.startCall();
    await startAudioCapture();
    showStatus('');
  } catch (error) {
    bridge.log(`call start failed: ${errorMessage(error)}`);
    await bridge.stopCall();
    showStatus(errorMessage(error), true);
  } finally {
    callToggleButton.disabled = false;
  }
});

// hiding a card shrinks it to zero, so its neighbours' moves are caught too
const panelResizeObserver = new ResizeObserver(sendPanelRects);
for (const panel of document.querySelectorAll<HTMLElement>('.bar, .panel, #status')) panelResizeObserver.observe(panel);
window.addEventListener('resize', sendPanelRects);
for (const { view } of tabs) watchUserScrolling(view);
for (const { tab, view } of tabs) tab.addEventListener('click', () => selectTab(view));
byId('ask-button').addEventListener('click', () => bridge.ask());
byId('hide-window').addEventListener('click', () => bridge.hideWindow());
byId('quit-app').addEventListener('click', () => bridge.quitApp());
byId('add-documents').addEventListener('click', () => addDocuments());
byId<HTMLFormElement>('document-text-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    await bridge.addDocumentText(documentTextInput.value);
    documentTextInput.value = '';
    showStatus('');
  } catch (error) {
    showStatus(errorMessage(error), true);
  }
});
scrollToBottomButton.addEventListener('click', () => {
  const visibleView = tabs.find(({ view }) => !view.hidden)?.view;
  visibleView?.scrollTo({ top: visibleView.scrollHeight, behavior: 'smooth' });
});
byId('open-speechmatics-key').addEventListener('click', () => {
  selectTab(documentsView);
  speechmaticsKeyInput.focus();
});
speechmaticsKeyForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  showStatus('Перевіряю ключ…');
  try {
    await bridge.saveSpeechmaticsKey(speechmaticsKeyInput.value);
    speechmaticsKeyInput.value = '';
    showStatus('');
    await showSpeechmaticsKeyState();
  } catch (error) {
    showStatus(errorMessage(error), true);
  }
});
void showSpeechmaticsKeyState();
autoHintsCheckbox.addEventListener('change', () => bridge.setAutoHints(autoHintsCheckbox.checked));
byId('copy-answer').addEventListener('click', async () => {
  const lastHint = [...hintElements.values()].at(-1);
  if (!lastHint) return;
  await navigator.clipboard.writeText(lastHint.answer.textContent ?? '');
  showStatus('Підказку скопійовано');
});

questionForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const customQuestion = questionInput.value.trim();
  if (!customQuestion) return;
  bridge.ask(customQuestion);
  questionInput.value = '';
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') bridge.cancelAnswer();
});

// without this a file dropped anywhere replaces the page
for (const eventName of ['dragover', 'drop']) window.addEventListener(eventName, (event) => event.preventDefault());
dropZone.addEventListener('dragover', () => dropZone.classList.add('is-drag-over'));
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('is-drag-over'));
dropZone.addEventListener('drop', (event) => {
  dropZone.classList.remove('is-drag-over');
  const paths = [...(event.dataTransfer?.files ?? [])].map((file) => bridge.getPathForFile(file));
  if (paths.length) void addDocuments(paths);
});
