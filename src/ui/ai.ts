import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { Box } from '../core/text';

// Alt-text drafts from the browser's own on-device model (Chrome's built-in Prompt API with image
// input). The image never leaves the computer. Where the API is missing, the feature is simply
// not offered. A draft is only ever put in the text box for a person to read and edit.

interface PromptSession {
  prompt(input: unknown, options?: { signal?: AbortSignal }): Promise<string>;
  destroy?(): void;
}
interface LanguageModelApi {
  availability(options: unknown): Promise<'unavailable' | 'downloadable' | 'downloading' | 'available'>;
  create(options: unknown): Promise<PromptSession>;
}

const api = (): LanguageModelApi | undefined => (globalThis as { LanguageModel?: LanguageModelApi }).LanguageModel;

const OPTIONS = {
  expectedInputs: [{ type: 'text', languages: ['en'] }, { type: 'image' }],
  expectedOutputs: [{ type: 'text', languages: ['en'] }],
};

/** 'ready', 'download' (the model must be fetched once, by the browser), or undefined when not supported. */
export async function aiStatus(): Promise<'ready' | 'download' | undefined> {
  const lm = api();
  if (!lm) return undefined;
  try {
    const a = await lm.availability(OPTIONS);
    return a === 'available' ? 'ready' : a === 'downloadable' || a === 'downloading' ? 'download' : undefined;
  } catch {
    return undefined;
  }
}

let session: Promise<PromptSession> | undefined;

export async function draftAlt(
  image: Blob,
  context: { role: 'Figure' | 'Formula'; nearby: string; lang?: string },
  onProgress?: (f: number) => void,
): Promise<string> {
  const lm = api();
  if (!lm) throw new Error('On-device AI is not available in this browser.');
  session ??= lm.create({
    ...OPTIONS,
    initialPrompts: [
      {
        role: 'system',
        content:
          'You write alternative text for images in documents, for people who use screen readers. Reply with the alt text only: one or two plain sentences, no more than 250 characters, no "image of" or "picture of". Give the information the image conveys (for a chart: the type, what it compares and the main finding). For a formula, write it as it would be read aloud.',
      },
    ],
    monitor(m: EventTarget) {
      m.addEventListener('downloadprogress', (e) => onProgress?.((e as ProgressEvent).loaded));
    },
  });
  let s: PromptSession;
  try {
    s = await session;
  } catch (e) {
    session = undefined;
    throw e;
  }
  const out = await s.prompt([
    {
      role: 'user',
      content: [
        {
          type: 'text',
          value: `This ${context.role === 'Formula' ? 'formula' : 'image'} is from a document${context.lang ? ` in ${context.lang}` : ''}. Text near it: "${context.nearby.slice(0, 400)}". Write its alt text.`,
        },
        { type: 'image', value: image },
      ],
    },
  ]);
  return out
    .trim()
    .replace(/^["“]|["”]$/g, '')
    .replace(/^(alt text|alternative text)\s*:\s*/i, '')
    .slice(0, 400);
}

/** A picture of one region of a page, for the model to look at. */
export async function cropRegion(pdf: PDFDocumentProxy, pageIndex: number, box: Box): Promise<Blob> {
  const page = await pdf.getPage(pageIndex + 1);
  const w0 = Math.max(1, box.x1 - box.x0);
  const h0 = Math.max(1, box.y1 - box.y0);
  // Enough detail for the model, without huge images: about 768 px on the long side.
  const scale = Math.min(4, Math.max(1, 768 / Math.max(w0, h0)));
  const viewport = page.getViewport({ scale });
  const [x0, y0, x1, y1] = viewport.convertToViewportRectangle([box.x0, box.y0, box.x1, box.y1]);
  const left = Math.max(0, Math.floor(Math.min(x0, x1)) - 4);
  const top = Math.max(0, Math.floor(Math.min(y0, y1)) - 4);
  const width = Math.min(Math.ceil(viewport.width), Math.ceil(Math.max(x0, x1)) + 4) - left;
  const height = Math.min(Math.ceil(viewport.height), Math.ceil(Math.max(y0, y1)) + 4) - top;
  const canvas = new OffscreenCanvas(Math.max(1, width), Math.max(1, height));
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  // Draw the page shifted so the region lands at the origin.
  await page.render({ canvasContext: ctx, canvas, viewport, transform: [1, 0, 0, 1, -left, -top] } as never).promise;
  page.cleanup();
  return canvas.convertToBlob({ type: 'image/png' });
}
