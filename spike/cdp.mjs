// Drives the app window over the Chrome DevTools Protocol for checks without OS screen-recording rights.
// node spike/cdp.mjs eval "<js expression>"   |   node spike/cdp.mjs screenshot <out.png>
import { writeFileSync } from 'node:fs';

const [command, argument] = process.argv.slice(2);
const targets = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const page = targets.find((target) => target.type === 'page');
if (!page) throw new Error('no page target');

const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve) => socket.addEventListener('open', resolve, { once: true }));
let nextId = 1;
function call(method, params = {}) {
  const id = nextId++;
  socket.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    socket.addEventListener('message', function onMessage(message) {
      const response = JSON.parse(message.data);
      if (response.id !== id) return;
      socket.removeEventListener('message', onMessage);
      response.error ? reject(new Error(response.error.message)) : resolve(response.result);
    });
  });
}

if (command === 'screenshot') {
  const { data } = await call('Page.captureScreenshot', { format: 'png' });
  writeFileSync(argument, Buffer.from(data, 'base64'));
  console.log(`saved ${argument}`);
} else {
  const { result, exceptionDetails } = await call('Runtime.evaluate', {
    expression: argument,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  console.log(typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 2));
}
socket.close();
