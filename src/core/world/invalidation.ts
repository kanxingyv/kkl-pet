const HOST_ID = "kkl-pet-host";
/** 最后一次 scroll/resize 之后多久视为「停下」，再统一重探。 */
const SETTLE_MS = 120;

export interface InvalidationHandlers {
  /** DOM 结构变化 → 需要全量重探 */
  onStructural(): void;
  /** 滚动 / resize 停下 → 全量重探并重锚宠物 */
  onGeometry(): void;
}

/**
 * 世界失效监听。
 * 三类事件分开处理：结构变化（300ms 防抖）与滚动/缩放停下（120ms settle）都交给 Pet 重探；
 * 页面隐藏时整体停掉。
 */
export class Invalidation {
  #handlers: InvalidationHandlers;
  #root: Element;
  #mo: MutationObserver | null = null;
  #structTimer = 0;
  #scrollTimer = 0;
  #active = false;

  constructor(handlers: InvalidationHandlers, root: Element = document.documentElement) {
    this.#handlers = handlers;
    this.#root = root;
  }

  get active(): boolean {
    return this.#active;
  }

  start(): void {
    if (this.#active) return;
    this.#active = true;

    this.#mo = new MutationObserver((records) => {
      for (const r of records) {
        const t = r.target as Element | null;
        if (!t) continue;
        if (t.id === HOST_ID || (t.closest && t.closest(`#${HOST_ID}`))) continue;
        this.#scheduleStructural();
        return;
      }
    });

    this.#mo.observe(this.#root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "open", "aria-hidden"],
    });

    addEventListener("scroll", this.#onScroll, { passive: true, capture: true });
    addEventListener("resize", this.#onScroll, { passive: true });
  }

  stop(): void {
    if (!this.#active) return;
    this.#active = false;
    this.#mo?.disconnect();
    this.#mo = null;
    removeEventListener("scroll", this.#onScroll, { capture: true });
    removeEventListener("resize", this.#onScroll);
    clearTimeout(this.#structTimer);
    this.#structTimer = 0;
    clearTimeout(this.#scrollTimer);
    this.#scrollTimer = 0;
  }

  #scheduleStructural(): void {
    clearTimeout(this.#structTimer);
    this.#structTimer = setTimeout(() => {
      this.#structTimer = 0;
      if (this.#active) this.#handlers.onStructural();
    }, 300) as unknown as number;
  }

  /**
   * 滚动 / resize 是「滚动停下后再处理」：滚动期间宠物不乱跑，
   * 停下 SETTLE_MS 后统一重探几何，宠物一次性落到支撑面的新位置。
   * 用 settle 而不是节流：节流会在滚动过程中每 100ms 把宠物拽一下，视觉上是抖动。
   */
  #onScroll = (): void => {
    if (!this.#active) return;
    clearTimeout(this.#scrollTimer);
    this.#scrollTimer = setTimeout(() => {
      this.#scrollTimer = 0;
      if (this.#active) this.#handlers.onGeometry();
    }, SETTLE_MS) as unknown as number;
  };
}
