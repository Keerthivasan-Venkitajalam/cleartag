import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import type { Box } from '../core/text';

// Draws one page and, over it, numbered boxes in reading order (and red outlines on text that
// is not tagged), so a sighted author can see what a screen reader will follow.

export interface OverlayBox {
  box: Box;
  order: number;
  kind: string;
  label: string;
  /** Announcement index, for selecting from the page. */
  ref: number;
}

export interface PageLayers {
  boxes: OverlayBox[];
  untagged: Box[];
  /** Text below the contrast minimum, with its measured ratio. */
  contrast: Array<{ box: Box; label: string; soft: boolean }>;
  /** Areas drawn to be tagged, waiting to be applied. */
  areas?: Array<{ box: Box; label: string }>;
}

export class PageView {
  private canvas = document.createElement('canvas');
  private overlay = document.createElement('div');
  private frame = document.createElement('div');
  private task?: RenderTask;
  private token = 0;
  onSelect?: (ref: number) => void;
  /** Called with a rectangle in PDF user space when an area is drawn in drawing mode. */
  onDraw?: (rect: Box, at: { x: number; y: number }) => void;
  /** Drawing mode: dragging on the page draws an area instead of selecting. */
  drawing = false;
  private viewport?: { convertToPdfPoint(x: number, y: number): number[] };

  constructor(private host: HTMLElement) {
    this.frame.className = 'page-frame';
    this.overlay.className = 'overlay';
    this.canvas.setAttribute('aria-hidden', 'true');
    this.frame.append(this.canvas, this.overlay);
    host.replaceChildren(this.frame);
    this.overlay.addEventListener('click', (e) => {
      if (this.drawing) return;
      const el = (e.target as HTMLElement).closest<HTMLElement>('[data-ref]');
      if (el) this.onSelect?.(Number(el.dataset.ref));
    });
    // Drawing an area: drag a rectangle over the page.
    let start: { x: number; y: number } | undefined;
    let ghost: HTMLElement | undefined;
    const point = (e: PointerEvent) => {
      const r = this.overlay.getBoundingClientRect();
      return { x: Math.max(0, Math.min(r.width, e.clientX - r.left)), y: Math.max(0, Math.min(r.height, e.clientY - r.top)) };
    };
    this.overlay.addEventListener('pointerdown', (e) => {
      if (!this.drawing || e.button !== 0) return;
      e.preventDefault();
      start = point(e);
      this.overlay.setPointerCapture(e.pointerId);
      ghost = document.createElement('div');
      ghost.className = 'box drawing';
      this.overlay.append(ghost);
    });
    this.overlay.addEventListener('pointermove', (e) => {
      if (!start || !ghost) return;
      const p = point(e);
      Object.assign(
        ghost.style,
        px({ left: Math.min(start.x, p.x), top: Math.min(start.y, p.y), width: Math.abs(p.x - start.x), height: Math.abs(p.y - start.y) }),
      );
    });
    this.overlay.addEventListener('pointerup', (e) => {
      if (!start) return;
      const p = point(e);
      const s0 = start;
      start = undefined;
      ghost?.remove();
      if (Math.abs(p.x - s0.x) < 6 || Math.abs(p.y - s0.y) < 6 || !this.viewport) return;
      const [ax, ay] = this.viewport.convertToPdfPoint(s0.x, s0.y);
      const [bx, by] = this.viewport.convertToPdfPoint(p.x, p.y);
      const r = this.overlay.getBoundingClientRect();
      this.onDraw?.(
        { x0: Math.min(ax, bx), y0: Math.min(ay, by), x1: Math.max(ax, bx), y1: Math.max(ay, by) },
        { x: r.left + Math.max(s0.x, p.x), y: r.top + Math.max(s0.y, p.y) },
      );
    });
  }

  /** Shows a message instead of a page. */
  message(text: string) {
    this.token++;
    this.task?.cancel();
    const p = document.createElement('p');
    p.className = 'viewer-message';
    p.textContent = text;
    this.host.replaceChildren(p);
  }

  async show(pdf: PDFDocumentProxy, index: number, layers: PageLayers, options: { order: boolean; untagged: boolean; contrast?: boolean; highlight?: number }) {
    const token = ++this.token;
    if (!this.frame.isConnected) this.host.replaceChildren(this.frame);
    const page = await pdf.getPage(index + 1);
    if (token !== this.token) return;
    const base = page.getViewport({ scale: 1 });
    const style = getComputedStyle(this.host);
    const width = Math.max(280, this.host.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight) - 2);
    const scale = width / base.width;
    const viewport = page.getViewport({ scale });
    this.viewport = viewport;
    this.overlay.classList.toggle('drawing-mode', this.drawing);
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.floor(viewport.width * ratio);
    this.canvas.height = Math.floor(viewport.height * ratio);
    this.canvas.style.width = `${viewport.width}px`;
    this.canvas.style.height = `${viewport.height}px`;
    this.frame.style.width = `${viewport.width}px`;
    this.frame.style.height = `${viewport.height}px`;
    this.task?.cancel();
    const ctx = this.canvas.getContext('2d')!;
    this.task = page.render({ canvasContext: ctx, canvas: this.canvas, viewport, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined } as never);
    try {
      await this.task.promise;
    } catch {
      return; // cancelled by a newer render
    }
    if (token !== this.token) return;
    const rect = (b: Box) => {
      const [x0, y0, x1, y1] = viewport.convertToViewportRectangle([b.x0, b.y0, b.x1, b.y1]);
      return { left: Math.min(x0, x1), top: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) };
    };
    const nodes: HTMLElement[] = [];
    if (options.untagged)
      for (const b of layers.untagged) {
        const el = document.createElement('div');
        el.className = 'box untagged';
        Object.assign(el.style, px(rect(b)));
        el.title = 'Not tagged: a screen reader may skip this';
        nodes.push(el);
      }
    if (options.contrast)
      for (const c of layers.contrast) {
        const el = document.createElement('div');
        el.className = `box low-contrast${c.soft ? ' soft' : ''}`;
        Object.assign(el.style, px(rect(c.box)));
        el.title = `Low contrast: ${c.label}`;
        nodes.push(el);
      }
    if (options.order)
      for (const o of layers.boxes) {
        const el = document.createElement('div');
        el.className = `box kind-${o.kind}${options.highlight === o.ref ? ' active' : ''}`;
        el.dataset.ref = String(o.ref);
        Object.assign(el.style, px(rect(o.box)));
        el.title = `${o.order}. ${o.label}`;
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = String(o.order);
        el.append(badge);
        nodes.push(el);
      }
    for (const a of layers.areas ?? []) {
      const el = document.createElement('div');
      el.className = 'box area';
      Object.assign(el.style, px(rect(a.box)));
      el.title = a.label;
      const tag = document.createElement('span');
      tag.className = 'area-label';
      tag.textContent = a.label;
      el.append(tag);
      nodes.push(el);
    }
    this.overlay.replaceChildren(...nodes);
    this.overlay.querySelector('.active')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    page.cleanup();
  }
}

function px(r: { left: number; top: number; width: number; height: number }) {
  return { left: `${r.left}px`, top: `${r.top}px`, width: `${Math.max(4, r.width)}px`, height: `${Math.max(4, r.height)}px` };
}
