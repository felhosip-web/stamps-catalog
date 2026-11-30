import { parentPort, workerData } from 'node:worker_threads';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js') {
      return { url: workerData.localFflateUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }
});

/** @type {Set<(ev: { data: any }) => void>} */
const messageListeners = new Set();
/** @type {any[]} */
const queuedMessages = [];
let moduleReady = false;

/** @type {any} */
const workerSelf = {
  postMessage(data, transfer) {
    if (!parentPort) return;
    if (transfer && transfer.length > 0) {
      parentPort.postMessage(data, transfer);
    } else {
      parentPort.postMessage(data);
    }
  },
  addEventListener(type, fn) {
    if (type === 'message' && typeof fn === 'function') {
      messageListeners.add(fn);
    }
  },
  removeEventListener(type, fn) {
    if (type === 'message') {
      messageListeners.delete(fn);
    }
  },
  onmessage: null,
  close() {
    if (parentPort) parentPort.close();
  }
};

globalThis.self = workerSelf;

function dispatchToWorker(data) {
  const event = { data };
  if (typeof workerSelf.onmessage === 'function') {
    workerSelf.onmessage(event);
  }
  for (const fn of messageListeners) {
    fn(event);
  }
}

if (parentPort) {
  parentPort.on('message', (data) => {
    if (!moduleReady) {
      queuedMessages.push(data);
      return;
    }
    dispatchToWorker(data);
  });
}

await import(workerData.targetUrl);
moduleReady = true;

while (queuedMessages.length > 0) {
  dispatchToWorker(queuedMessages.shift());
}
