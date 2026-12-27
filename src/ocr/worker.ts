import TesseractCore from 'tesseract.js-core/tesseract-core-simd-lstm.js';
import { type Grey, OcrEngine, type OcrPage } from './engine';

// Reading a page takes seconds of solid work, so it happens here, off the page's own thread.

export type ToWorker =
  | { type: 'start'; wasm: ArrayBuffer; languages: Array<{ code: string; data: Uint8Array }> }
  | { type: 'read'; image: { data: Uint8Array<ArrayBuffer>; width: number; height: number } };
export type FromWorker = { type: 'ready' } | { type: 'page'; page: OcrPage } | { type: 'error'; message: string };

const scope = self as unknown as { postMessage(m: FromWorker): void; onmessage: ((e: MessageEvent<ToWorker>) => void) | null };
let engine: OcrEngine | undefined;

scope.onmessage = async ({ data }) => {
  try {
    if (data.type === 'start') {
      // The engine talks a lot on its console; none of it is for the reader.
      const module = await TesseractCore({ wasmBinary: data.wasm, print: () => {}, printErr: () => {} });
      engine = new OcrEngine(module, data.languages);
      scope.postMessage({ type: 'ready' });
    } else {
      if (!engine) throw new Error('The text recogniser has not started.');
      scope.postMessage({ type: 'page', page: engine.read(data.image as Grey) });
    }
  } catch (e) {
    scope.postMessage({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  }
};
