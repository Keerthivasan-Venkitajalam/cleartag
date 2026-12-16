// Spring motion for the extension's pages, after the model in Anomaly's Rune and SwiftUI:
// a spring is described by how long it takes to settle (`duration`, seconds) and how much it
// overshoots (`bounce`, 0 = none, 0.3 = lively). Two uses:
//
//  - springEasing() samples a spring into a CSS `linear()` easing, so plain CSS transitions
//    move like springs at no runtime cost;
//  - Spring animates a number from JavaScript and can be retargeted mid-flight while keeping
//    its velocity, so an interrupted motion (a progress bar, a panel reversed half-way) never
//    jumps or stalls.
//
// Both honour "reduce motion": springEasing() still returns a valid easing (CSS turns the
// transitions off), and Spring jumps straight to its target.

export interface SpringParams {
  /** Seconds until the motion has practically settled. */
  duration: number;
  /** 0 for no overshoot, up to about 0.5 for a playful bounce. */
  bounce: number;
}

/** Rune's motion tokens (crates/rune-motion/src/tokens.rs in github.com/anomalyco/rune). */
export const SPRINGS = {
  /** SNAP: controls that follow a choice, such as switches and chevrons. */
  snappy: { duration: 0.25, bounce: 0 },
  /** MORPH: a shape that moves to a new place, such as a selection thumb. */
  morph: { duration: 0.3, bounce: 0.16 },
  /** REFLOW: panels, progress, anything that changes size. */
  smooth: { duration: 0.4, bounce: 0 },
  /** POP: things that arrive, such as cards and confirmations. */
  bouncy: { duration: 0.25, bounce: 0.15 },
} satisfies Record<string, SpringParams>;

/** Angular frequency and damping ratio for SwiftUI-style parameters. */
function coefficients({ duration, bounce }: SpringParams): { omega: number; zeta: number } {
  const omega = (2 * Math.PI) / Math.max(0.01, duration);
  const zeta = 1 - Math.max(-0.9, Math.min(0.9, bounce));
  return { omega, zeta };
}

/**
 * Position and velocity of a spring that starts `x0` away from its target with velocity `v0`
 * (units per second), after `t` seconds. Position 0 is the target.
 */
export function springState(p: SpringParams, x0: number, v0: number, t: number): { x: number; v: number } {
  const { omega, zeta } = coefficients(p);
  if (zeta < 1) {
    // Under-damped: a decaying oscillation.
    const wd = omega * Math.sqrt(1 - zeta * zeta);
    const a = x0;
    const b = (v0 + zeta * omega * x0) / wd;
    const decay = Math.exp(-zeta * omega * t);
    const cos = Math.cos(wd * t);
    const sin = Math.sin(wd * t);
    const x = decay * (a * cos + b * sin);
    const v = decay * ((b * wd - zeta * omega * a) * cos - (a * wd + zeta * omega * b) * sin);
    return { x, v };
  }
  if (zeta === 1) {
    // Critically damped: the fastest approach without overshoot.
    const b = v0 + omega * x0;
    const decay = Math.exp(-omega * t);
    return { x: (x0 + b * t) * decay, v: (b - omega * (x0 + b * t)) * decay };
  }
  // Over-damped (negative bounce): two exponentials.
  const s = Math.sqrt(zeta * zeta - 1);
  const r1 = -omega * (zeta - s);
  const r2 = -omega * (zeta + s);
  const c2 = (v0 - r1 * x0) / (r2 - r1);
  const c1 = x0 - c2;
  return { x: c1 * Math.exp(r1 * t) + c2 * Math.exp(r2 * t), v: c1 * r1 * Math.exp(r1 * t) + c2 * r2 * Math.exp(r2 * t) };
}

/**
 * The spring as a CSS easing, sampled over its duration: `linear(0, 0.12, …, 1)`.
 * Use it with the same duration in the transition, e.g. `transform 0.35s var(--spring-snappy)`.
 */
export function springEasing(p: SpringParams, samples = 40): string {
  const points: string[] = [];
  for (let i = 0; i <= samples; i++) {
    const t = (i / samples) * p.duration;
    const progress = i === samples ? 1 : 1 - springState(p, 1, 0, t).x;
    points.push(String(Number(progress.toFixed(4))));
  }
  return `linear(${points.join(', ')})`;
}

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** A number that moves to its target like a spring, and can be given a new target at any time. */
export class Spring {
  private from = 0;
  private velocity = 0;
  private started = 0;
  private frame = 0;
  private settled: Array<() => void> = [];

  constructor(
    public value: number,
    private onUpdate: (value: number) => void,
    private params: SpringParams = SPRINGS.smooth,
    private target = value,
  ) {}

  /** Moves to `target`, starting from where and how fast the spring is moving now. */
  to(target: number, params: SpringParams = this.params): Promise<void> {
    const now = performance.now();
    if (this.frame) {
      // Retarget: carry over the current position and velocity.
      const { x, v } = springState(this.params, this.from - this.target, this.velocity, (now - this.started) / 1000);
      this.value = this.target + x;
      this.velocity = v;
    }
    this.params = params;
    this.target = target;
    this.from = this.value;
    this.started = now;
    if (reducedMotion() || this.from === target) return this.finish();
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(this.tick);
    return new Promise((resolve) => this.settled.push(resolve));
  }

  /** Jumps to `value` with no motion. */
  set(value: number) {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.velocity = 0;
    this.value = this.target = this.from = value;
    this.onUpdate(value);
  }

  private tick = (now: number) => {
    const t = (now - this.started) / 1000;
    const { x, v } = springState(this.params, this.from - this.target, this.velocity, t);
    const scale = Math.max(1, Math.abs(this.from - this.target));
    if (Math.abs(x) < 0.001 * scale && Math.abs(v) < 0.01 * scale) {
      this.finish();
      return;
    }
    this.value = this.target + x;
    this.onUpdate(this.value);
    this.frame = requestAnimationFrame(this.tick);
  };

  private finish(): Promise<void> {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.velocity = 0;
    this.value = this.target;
    this.onUpdate(this.value);
    for (const resolve of this.settled.splice(0)) resolve();
    return Promise.resolve();
  }
}

/** Publishes the springs as CSS custom properties (`--spring-snappy`, …) on `root`. */
export function installSpringEasings(root: HTMLElement = document.documentElement) {
  for (const [name, p] of Object.entries(SPRINGS)) {
    root.style.setProperty(`--spring-${name}`, springEasing(p));
    root.style.setProperty(`--spring-${name}-duration`, `${p.duration}s`);
  }
}

const panels = new WeakMap<HTMLElement, Spring>();

/**
 * Shows or hides `el` by springing its height, instead of popping it in. Reversing half-way
 * keeps the motion continuous. The element keeps using `hidden` when closed, so it stays out
 * of the tab order and the accessibility tree.
 */
export function revealPanel(el: HTMLElement, show: boolean): Promise<void> {
  let spring = panels.get(el);
  if (!spring) {
    spring = new Spring(el.hidden ? 0 : el.scrollHeight, (h) => {
      el.style.height = `${h}px`;
    });
    panels.set(el, spring);
  }
  if (show) {
    el.hidden = false;
    el.style.overflow = 'hidden';
    const target = el.scrollHeight;
    if (spring.value === 0) el.style.height = '0px';
    return spring.to(target).then(() => {
      if (spring.value === target) el.style.removeProperty('height');
      el.style.removeProperty('overflow');
    });
  }
  if (el.hidden) return Promise.resolve();
  if (!el.style.height) spring.set(el.scrollHeight);
  el.style.overflow = 'hidden';
  return spring.to(0).then(() => {
    if (spring.value === 0) el.hidden = true;
    el.style.removeProperty('height');
    el.style.removeProperty('overflow');
  });
}

/** Makes a `<details>` open and close with a spring on its content (everything after the summary). */
export function springDetails(details: HTMLDetailsElement) {
  const summary = details.querySelector('summary');
  if (!summary) return;
  const body = document.createElement('div');
  body.className = 'details-body';
  body.append(...[...details.childNodes].filter((n) => n !== summary));
  details.append(body);
  // Where the user wants it, which differs from `open` while it is closing.
  let wanted = details.open;
  summary.addEventListener('click', (e) => {
    if (reducedMotion()) {
      wanted = !details.open;
      return;
    }
    e.preventDefault();
    wanted = !wanted;
    if (wanted) {
      if (!details.open) {
        details.open = true;
        body.hidden = true;
      }
      revealPanel(body, true);
    } else {
      revealPanel(body, false).then(() => {
        if (!wanted && body.hidden) {
          details.open = false;
          body.hidden = false;
        }
      });
    }
  });
}
