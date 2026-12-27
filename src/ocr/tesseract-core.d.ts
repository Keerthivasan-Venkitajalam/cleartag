declare module 'tesseract.js-core/tesseract-core-simd-lstm.js' {
  import type { TessModule } from './engine';
  export default function TesseractCore(options: {
    wasmBinary: ArrayBuffer | Uint8Array;
    print?: (s: string) => void;
    printErr?: (s: string) => void;
  }): Promise<TessModule>;
}
