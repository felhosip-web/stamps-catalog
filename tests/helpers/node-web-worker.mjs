import { Worker as NodeWorker } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const bootstrapPath = fileURLToPath(new URL('./node-worker-bootstrap.mjs', import.meta.url));
const localFflateUrl = pathToFileURL(
  path.resolve(process.cwd(), 'node_modules/fflate/esm/browser.js')
).href;

/** @type {NodeWebWorker[]} */
export const spawnedNodeWorkers = [];

export class NodeWebWorker {
  constructor(url, _options = {}) {
    const targetPath = url instanceof URL ? fileURLToPath(url) : String(url);
    this.scriptUrl = url instanceof URL ? url.href : String(url);
    this.onmessage = null;
    this.onerror = null;
    this.onmessageerror = null;
    this.terminated = false;
    this.terminateCallCount = 0;
    this.exitCode = null;
    this.postedMessages = [];
    this.receivedMessages = [];

    this._exitPromise = new Promise((resolve) => {
      this._resolveExit = resolve;
    });

    this._worker = new NodeWorker(bootstrapPath, {
      workerData: {
        targetUrl: pathToFileURL(targetPath).href,
        localFflateUrl
      }
    });

    this._worker.on('message', (data) => {
      this.receivedMessages.push(data);
      if (!this.terminated && typeof this.onmessage === 'function') {
        this.onmessage({ data });
      }
    });

    this._worker.on('error', (err) => {
      if (!this.terminated && typeof this.onerror === 'function') {
        this.onerror({ message: err && err.message ? err.message : String(err), error: err });
      }
    });

    this._worker.on('messageerror', (err) => {
      if (!this.terminated && typeof this.onmessageerror === 'function') {
        this.onmessageerror(err);
      }
    });

    this._worker.on('exit', (code) => {
      this.exitCode = code;
      this._resolveExit(code);
    });

    spawnedNodeWorkers.push(this);
  }

  postMessage(data, transfer) {
    if (this.terminated) return;
    this.postedMessages.push(data?.type || typeof data);
    if (transfer && transfer.length > 0) {
      this._worker.postMessage(data, transfer);
    } else {
      this._worker.postMessage(data);
    }
  }

  terminate() {
    this.terminateCallCount += 1;
    if (this.terminated) return this._exitPromise;
    this.terminated = true;
    return this._worker.terminate();
  }

  waitForExit() {
    return this._exitPromise;
  }
}

export function installNodeWebWorker() {
  /** @type {any} */ (globalThis).Worker = NodeWebWorker;
  return NodeWebWorker;
}
