export function exportCatalogSqliteSnapshot({ onProgress = null, signal = null } = {}) {
  if (typeof Worker === 'undefined') {
    return Promise.reject(new Error('A böngésző nem támogatja a háttérben futó SQLite-exportot.'));
  }
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Az export megszakítva.', 'AbortError'));
  }

  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL('./catalog-sqlite-export.worker.js', import.meta.url),
      { type: 'module', name: 'catalog-sqlite-export' }
    );
    let settled = false;

    const cleanup = () => {
      worker.terminate();
      signal?.removeEventListener('abort', abort);
    };
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback(value);
    };
    const abort = () => finish(
      reject,
      new DOMException('A SQLite-export megszakítva. A helyi adatbázis nem változott.', 'AbortError')
    );

    signal?.addEventListener('abort', abort, { once: true });
    worker.onmessage = (event) => {
      const message = event.data;
      if (message?.type === 'progress') {
        try { onProgress?.(message); } catch {}
      } else if (message?.type === 'result') {
        finish(resolve, message.result);
      } else if (message?.type === 'error') {
        finish(reject, new Error(message.message || 'A SQLite-export sikertelen.'));
      }
    };
    worker.onerror = (event) => {
      event.preventDefault?.();
      finish(reject, new Error(event.message || 'A SQLite-export háttérfolyamata hibát jelzett.'));
    };
    worker.onmessageerror = () => finish(reject, new Error('A SQLite-export eredménye nem olvasható.'));
    worker.postMessage({ type: 'export' });
  });
}
