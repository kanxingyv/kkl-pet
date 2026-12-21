import { Animator } from "./animator";
import { Brain, type BrainContext, type Intent } from "./brain";
import type { Host } from "./host/host";
import { DragController } from "./input/drag";
import { StateMachine, STATE_CLIP, type StateName } from "./machine";
import { dijkstra } from "./nav/dijkstra";
import { LegRunner } from "./nav/exec";
import { buildGraph } from "./nav/graph";
import { planLegs } from "./nav/plan";
import type { Leg, NavGraph } from "./nav/types";
import { DebugOverlay } from "./render/debug";
import { createLayers } from "./render/host-el";
import { Renderer } from "./render/renderer";
import type { SkinManifest } from "./skin/schema";
import { CLIP_IDS, type ClipId } from "./skin/schema";
import { Invalidation } from "./world/invalidation";
import type { Surface, SurfaceKind } from "./world/types";
import { World } from "./world/world";

export interface PetOptions {
  skin?: string;
  scale?: number;
  zIndex?: number;
  target?: Element | null;
  reducedMotion?: "auto" | "force" | "off";
  interactive?: boolean;
  debug?: boolean;
}

const DEBUG_QUERY = "pet-debug";
const TELEPORT_TOLERANCE = 1.6;
/**
 * 滚动停下后先等页面稳一稳再「自己找新位置」。
 * 滚动常触发元素揭示/过渡动画（kkl.ltd 作品卡 translateY 16px / 700ms）：
 * 停稳瞬间量到的表面位置还在动，立刻按它规划路径会让宠物落到旧高度的半空里。
 */
const RELOCATE_DELAY_MS = 700;

function randRange(min: number, max: number): number {
  return min + Math.random() * Math.max(1, max - min);
}

/**
 * Pet 编排器。全库只有这里跑 requestAnimationFrame。
 * 每帧顺序：dt → 拖拽 / LegRunner → Brain 决策 → Animator → Renderer。
 */
export class Pet {
  #host: Host;
  #manifest: SkinManifest;
  #renderer: Renderer;
  #animator = new Animator();
  #machine = new StateMachine();
  #brain = new Brain();
  #drag: DragController;
  #world = new World();
  #runner = new LegRunner();
  #invalid: Invalidation;
  #debug: DebugOverlay;

  #graph: NavGraph | null = null;
  #surfaceId = "floor";
  #x = 0;
  #y = 0;
  #activeClip: ClipId | null = null;
  #clipUrls = new Map<ClipId, string>();
  #stateUntil = 0;
  #dragging = false;
  /** pointermove 只写这里，真正的 DOM 写入放到 rAF，避免高频事件把合成器拖住 */
  #dragTarget: { x: number; y: number } | null = null;
  #interactive: boolean;
  /** 滚动开始前脚下的表面：滚动后的「自己找新位置」避开它，避免又回到原处/原来那张卡 */
  #scrollOrigin: string | null = null;
  /** 递增以作废过期的异步「找新位置」流程（再次滚动、拖拽、缩放、外部 walkTo、卸载都会取消） */
  #relocationId = 0;
  /** 滚动后没站稳、正在下落：落地完成后继续「自己找新位置」 */
  #relocateOnLand = false;
  /** 延迟「找新位置」的定时器与最早开始时刻（等页面过渡动画稳定） */
  #relocationTimer = 0;
  #relocateAfter = 0;

  #raf = 0;
  #last = 0;
  #running = false;
  #destroyed = false;
  #reduced: boolean;
  #displayHeight: number;

  #walkResolve: ((ok: boolean) => void) | null = null;
  #offRoute: (() => void) | null = null;

  #onResize = () => {
    if (this.#destroyed) return;
    this.#clampToViewport();
    this.#renderer.setPosition(this.#x, this.#y);
  };

  /**
   * 用户开始滚动：立刻停掉正在走的路径、保持安静，位置不动（滚动期间原地待命）。
   * 滚动停下后由 #onWorldGeometry("scroll") 接手：
   * - 还站在表面上 → 自己挑个新位置，用 walk/climb/fall 走过去（不是对齐到原表面新位置）
   * - 表面被滚走/移开 → 先从当前位置连续 fall 到落点，落地后再挑新位置走过去
   */
  #onUserScroll = (e: Event) => {
    // 只响应页面滚动；内部可滚动容器（表格、代码块等）滚动时宠物不受影响、也不换位置
    const target = e.target;
    if (target !== document && target !== document.documentElement) return;
    this.#brain.noteUserInput();
    this.#relocationId++;
    this.#relocateOnLand = false;
    clearTimeout(this.#relocationTimer);
    this.#relocationTimer = 0;
    this.#relocateAfter = 0;
    if (this.#dragging) return;
    if (this.#scrollOrigin === null) this.#scrollOrigin = this.#surfaceId;
    if (this.#runner.done) return;
    const clip = this.#runner.snapshot.clip;
    this.#runner.stop();
    this.#resolveWalk(false);
    if (clip === "walk") {
      // 走得正稳时被滚动打断：原地站住（不要继续播走路动画原地踏步）
      this.#machine.set("idle");
      this.#stateUntil = 0;
    }
  };

  constructor(host: Host, manifest: SkinManifest, opts: PetOptions = {}) {
    this.#host = host;
    this.#manifest = manifest;
    this.#interactive = opts.interactive !== false;

    const base = manifest.display.height;
    const scale = opts.scale ?? 1;
    // 窄屏上 162px 会占掉四分之一屏幕并压住正文，按视口宽度设一个硬上限
    const viewportCap = Math.min(220, Math.round(window.innerWidth * 0.24));
    this.#displayHeight = Math.round(
      Math.min(
        manifest.display.maxScale * base,
        Math.max(manifest.display.minScale * base, base * scale),
        viewportCap
      )
    );

    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    this.#reduced = opts.reducedMotion === "force" || (opts.reducedMotion !== "off" && mq.matches);

    const { layers } = createLayers({
      zIndex: opts.zIndex,
      target: opts.target,
      cssHref: host.assetUrl("pet.css"),
    });
    this.#renderer = new Renderer(layers, manifest, this.#displayHeight);
    this.#animator.setFrameHandler((frame) => this.#renderer.setFrame(frame));

    const debugOn = opts.debug ?? new URLSearchParams(location.search).has(DEBUG_QUERY);
    this.#debug = new DebugOverlay(layers.debug, debugOn);

    this.#invalid = new Invalidation({
      onStructural: () => this.#refreshWorld(),
      onGeometry: (kind) => this.#onWorldGeometry(kind),
    });

    this.#machine.onChange((next) => {
      const clip = STATE_CLIP[next];
      if (clip) this.#wantClip(clip, true);
    });

    this.#drag = new DragController(
      {
        onStart: () => this.#beginDrag(),
        onMove: (x, y) => {
          this.#dragTarget = { x, y };
        },
        onEnd: (x, y, vx, vy) => this.#endDrag(x, y, vx, vy),
      },
      () => ({ x: this.#x, y: this.#y })
    );

    if (this.#interactive) this.#drag.attach(layers.sprite);

    this.#runner.onFinished(() => {
      const snap = this.#runner.snapshot;
      this.#x = snap.x;
      this.#y = snap.y;
      // 用最后一条腿的落点表面，而不是拿坐标去 supportAt 重新猜：
      // 行走途中滚动过一次的话，旧坐标可能已经对应到另一个表面甚至地面，
      // 之后的站位判断 / 找新位置就会用错表面。
      this.#surfaceId = snap.surfaceId;
      this.#renderer.setPosition(this.#x, this.#y);
      this.#renderer.landSquash();
      this.#renderer.dust();
      this.#renderer.setShadow(0);
      this.#brain.noteMoveEnd();
      this.#machine.set("land");
      this.#stateUntil = performance.now() + 300;

      const resolve = this.#walkResolve;
      this.#walkResolve = null;
      resolve?.(true);

      // 滚动后先落地的情况：站稳了，按页面稳定时刻接着找新位置
      if (this.#relocateOnLand) {
        this.#relocateOnLand = false;
        this.#scheduleRelocation();
      }
    });
  }

  get state(): {
    clip: string;
    frame: number;
    state: string;
    x: number;
    y: number;
    surface: string;
    reduced: boolean;
    surfaces: number;
  } {
    return {
      clip: this.#animator.clipId,
      frame: this.#animator.frame,
      state: this.#machine.state,
      x: this.#x,
      y: this.#y,
      surface: this.#surfaceId,
      reduced: this.#reduced,
      surfaces: this.#world.surfaces.length,
    };
  }

  get diag(): Record<string, unknown> {
    return {
      probe: this.#world.stats,
      surfaces: this.#world.surfaces.length,
      ledges: this.#world.ledges.length,
      nodes: this.#graph?.nodes.length ?? 0,
      edges: this.#graph ? this.#graph.edges.reduce((n, e) => n + e.length, 0) : 0,
      state: this.#machine.state,
    };
  }

  async init(): Promise<void> {
    const idle = this.#manifest.clips.idle;
    if (!idle) throw new Error("manifest.clips.idle is required");

    const url = this.#host.assetUrl(`skins/${this.#manifest.id}/${idle.sheet}`);
    this.#clipUrls.set("idle", url);
    await this.#renderer.preload(url);
    this.#renderer.applyClip(idle, url);
    this.#activeClip = "idle";
    this.#animator.play("idle", idle, { force: true });

    this.#placeOnFloor();
    this.#renderer.setPosition(this.#x, this.#y);
    this.#renderer.show(true);

    this.#refreshWorld();
    this.#preloadAllClips();

    addEventListener("resize", this.#onResize, { passive: true });
    addEventListener("scroll", this.#onUserScroll, { passive: true, capture: true });
    this.#invalid.start();
    this.#offRoute = this.#host.onRouteChange(() => this.#refreshWorld());

    this.#machine.force("idle");
    this.#brain.noteIdleSince(performance.now());

    if (!this.#reduced) this.#start();
  }

  // ── 世界 ──

  #refreshWorld(): void {
    if (this.#destroyed) return;
    this.#world.refresh();
    this.#rebuildGraph();
    this.#debug.renderSurfaces(this.#world.surfaces);
    // 结构 / 路由变化：不瞬移、也不强制换位置。位置没变就什么都不做；
    // 只有支撑面被移除/移走（已经不在任何表面顶上了）才从当前位置连续落到最近落点。
    if (this.#dragging || !this.#runner.done) return;
    if (this.#standingSupport()) return;
    this.#relocateOnLand = false;
    this.#dropToSupport();
  }

  #rebuildGraph(): void {
    this.#graph = buildGraph(this.#world, {
      bodyW: this.#manifest.body.width,
      walkSpeed: this.#manifest.behaviors.walkSpeed,
      climbSpeed: this.#manifest.behaviors.climbSpeed,
    });
  }

  /**
   * 滚动/缩放停下后：完整重探（新滚进来的表面可以站、滚走的不再能站），重建图。
   * 随后都不瞬移：
   * - 滚动：先确认宠物还站不站在表面上（不在就从当前位置连续 fall 到落点），
   *   然后让它自己挑一个新位置，用正常 walk / climb / fall 走过去。
   * - 缩放：只处理站位（不在表面上就落到落点），不强制换位置。
   */
  #onWorldGeometry(kind: "scroll" | "resize"): void {
    if (this.#destroyed) return;
    this.#world.refresh();
    this.#rebuildGraph();
    this.#debug.renderSurfaces(this.#world.surfaces);

    if (this.#dragging) {
      this.#scrollOrigin = null;
      return;
    }

    // 旧路径的坐标是按旧世界算的；几何真的变了就停掉（滚动时 onUserScroll 已经停过）
    if (!this.#runner.done) {
      this.#runner.stop();
      this.#resolveWalk(false);
    }
    this.#relocationId++;
    this.#relocateOnLand = false;
    clearTimeout(this.#relocationTimer);
    this.#relocationTimer = 0;
    this.#relocateAfter = 0;

    const standing = this.#settleStanding();
    if (standing && this.#isMoving(this.#machine.state)) {
      this.#machine.set("idle");
      this.#stateUntil = 0;
    }

    if (kind === "resize") {
      this.#scrollOrigin = null;
      return;
    }

    if (this.#reduced) {
      this.#scrollOrigin = null;
      return;
    }

    // 滚动停下：不立刻出发——揭示/过渡动画还要几百毫秒才稳。先定下最早出发时刻；
    // 站稳了就等它到点（#runRelocation），没站住先 fall，落地后 onFinished 接着等/走。
    this.#relocateAfter = performance.now() + RELOCATE_DELAY_MS;
    if (standing) {
      this.#scheduleRelocation();
    } else {
      this.#relocateOnLand = true;
    }
  }

  #isMoving(st: StateName): boolean {
    return st === "walk" || st === "climb" || st === "fall";
  }

  /** 当前是否正站在脚下表面的顶边上（surface id 还在、元素还在、顶边就是自己的 y）。 */
  #standingSupport(): Surface | null {
    const s = this.#world.surfaceById(this.#surfaceId);
    if (!s) return null;
    if (s.kind === "wall") return null;
    if (s.el && !s.el.isConnected) return null;
    // 容差极小：表面只要被滚动/布局移开一点，就该走 fall，而不是粘在旧坐标上或瞬移过去
    return Math.abs(s.rect.y - this.#y) <= 0.75 ? s : null;
  }

  /**
   * 确认宠物正站在某个表面上；不在（脚下表面被滚走/移开、或空中被打断）就从当前位置
   * 连续落到下方最近落点。返回 true 表示现在已站稳（含本来就贴着落点 ≤1px 的情况），
   * false 表示刚开始下落，落地后由 onFinished 接续。
   */
  #settleStanding(): boolean {
    if (this.#standingSupport()) return true;
    return !this.#dropToSupport();
  }

  /**
   * 从当前位置落到下方最近落点。返回 true 表示已开始 fall 腿；false 表示当前位置
   * 已经贴着落点（≤1px，例如本来就在地板上），此时直接更新到落点表面。
   */
  #dropToSupport(): boolean {
    const landing = this.#world.findLanding(this.#x, this.#y);
    this.#surfaceId = landing.surface.id;
    this.#stateUntil = 0;
    if (landing.y <= this.#y + 1) {
      this.#y = landing.y;
      this.#renderer.setPosition(this.#x, this.#y);
      this.#renderer.setShadow(0);
      return false;
    }
    if (!this.#machine.set("fall")) this.#machine.force("fall");
    this.#runner.start(
      [
        {
          type: "fall",
          surfaceId: landing.surface.id,
          fromX: this.#x,
          fromY: this.#y,
          toX: this.#x,
          toY: landing.y,
        },
      ],
      this.#x,
      this.#y,
      landing.surface.id
    );
    return true;
  }

  /** 安排「自己找新位置」；不早于本轮滚动后的 #relocateAfter（等过渡动画稳定）。 */
  #scheduleRelocation(): void {
    if (this.#destroyed || this.#dragging || this.#reduced) return;
    const now = performance.now();
    const at = Math.max(this.#relocateAfter, now);
    clearTimeout(this.#relocationTimer);
    const wait = Math.max(0, at - now);
    this.#relocationTimer = setTimeout(() => {
      this.#relocationTimer = 0;
      this.#runRelocation();
    }, wait) as unknown as number;
  }

  /**
   * 到点后先重新量一次世界（揭示/过渡动画已稳定），确认宠物还站在表面上；
   * 不在就先落回落点，落地后再来。站稳后挑目标、用正常路径走过去。
   */
  #runRelocation(): void {
    if (this.#destroyed || this.#dragging || this.#reduced) return;
    if (!this.#runner.done) {
      this.#relocateOnLand = true;
      return;
    }
    this.#world.refresh();
    this.#rebuildGraph();
    this.#debug.renderSurfaces(this.#world.surfaces);
    if (!this.#standingSupport()) {
      this.#relocateOnLand = true;
      if (this.#dropToSupport()) return; // 先落回落点；落地后 onFinished 再安排
      this.#relocateOnLand = false;
    }
    if (this.#isMoving(this.#machine.state)) {
      this.#machine.set("idle");
      this.#stateUntil = 0;
    }
    this.#relocateAfterScroll();
  }

  /**
   * 滚动停下后「自己找个新位置」：挑一个目标，用正常路径走过去。
   * 不直接改坐标；异步循环里如果目标不可达就拉黑换一个。任何新的滚动 / 拖拽 /
   * 缩放 / 外部 walkTo 都会递增 #relocationId 使这一轮作废。
   */
  #relocateAfterScroll(): void {
    if (this.#destroyed || this.#dragging || this.#reduced) return;
    if (!this.#runner.done) return;
    const token = ++this.#relocationId;
    const origin = this.#scrollOrigin;
    this.#scrollOrigin = null;
    void this.#relocateLoop(token, origin);
  }

  async #relocateLoop(token: number, origin: string | null): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      if (this.#destroyed || this.#dragging || this.#reduced) return;
      if (token !== this.#relocationId || !this.#runner.done) return;
      const target = this.#brain.pickRelocationTarget(this.#context(performance.now()), origin);
      if (!target) return;
      const ok = await this.#walkToSurface(target.surfaceId, target.x);
      if (token !== this.#relocationId) return;
      if (ok) return;
      // 目标不可达 / 当前路径失败：拉黑再换一个，别在同一张表面上反复撞
      this.#brain.blacklistTarget(target.surfaceId, performance.now());
    }
  }

  /** 取消尚未完成的「找新位置」流程（外部指令、拖拽、缩放、新滚动、隐藏都会调）。 */
  #cancelRelocation(): void {
    this.#relocationId++;
    this.#relocateOnLand = false;
    clearTimeout(this.#relocationTimer);
    this.#relocationTimer = 0;
    this.#relocateAfter = 0;
    if (!this.#runner.done) {
      this.#runner.stop();
      this.#resolveWalk(false);
    }
  }

  // ── 导航 ──

  walkToSurface(surfaceId: string, preferX?: number): Promise<boolean> {
    // 外部指令（API / 行为决策）重新规划路径：取消可能在跑的滚动后自动重定位，避免两套路径打架
    this.#cancelRelocation();
    return this.#walkToSurface(surfaceId, preferX);
  }

  #walkToSurface(surfaceId: string, preferX?: number): Promise<boolean> {
    const graph = this.#graph;
    if (!graph) return Promise.resolve(false);
    if (this.#dragging) return Promise.resolve(false);

    const startIdx = this.#nearestNode(this.#surfaceId, this.#x);
    const goalIdx = this.#nearestNode(surfaceId, preferX ?? this.#x);
    if (startIdx < 0 || goalIdx < 0) return Promise.resolve(false);

    const path = dijkstra(graph, startIdx, goalIdx);
    if (!path) return Promise.resolve(false);

    const startNode = graph.nodes[startIdx];
    const legs: Leg[] = [];

    if (Math.abs(startNode.x - this.#x) > 0.5) {
      legs.push({
        type: "walk",
        surfaceId: this.#surfaceId,
        y: startNode.y,
        fromX: this.#x,
        toX: startNode.x,
      });
    }
    legs.push(...planLegs(path));

    this.#debug.renderSurfaces(this.#world.surfaces);
    this.#debug.renderPath(path.nodeIds.map((i) => graph.nodes[i]));

    return this.#run(legs);
  }

  walkToPoint(x: number, y: number): Promise<boolean> {
    const landing = this.#world.findLanding(x, y);
    return this.walkToSurface(landing.surface.id, x);
  }

  walkToNearestInput(): Promise<boolean> {
    const inputs = this.#world.inputSurfaces();
    if (inputs.length === 0) return Promise.resolve(false);

    let best = inputs[0];
    let bestD = Infinity;
    for (const s of inputs) {
      const dx = s.rect.x + s.rect.w / 2 - this.#x;
      const dy = s.rect.y - this.#y;
      const d = dx * dx + dy * dy * 2;
      if (d < bestD) {
        bestD = d;
        best = s;
      }
    }
    return this.walkToSurface(best.id, best.rect.x + best.rect.w / 2);
  }

  surfaceForElement(el: Element): string | null {
    let node: Element | null = el;
    while (node) {
      const hit = this.#world.ledges.find((s) => s.el === node);
      if (hit) return hit.id;
      node = node.parentElement;
    }
    // 去重会把「包含同顶边子元素」的父容器丢掉（例如作品卡本身）。
    // 这时取它内部与它同顶边的代表表面；否则会一路往上匹配到 main / section
    // 这类整页容器，把宠物指到屏幕顶边甚至视口外。
    const top = el.getBoundingClientRect().top;
    let best: { id: string; area: number } | null = null;
    for (const s of this.#world.ledges) {
      if (!s.el || s.el === el || !el.contains(s.el)) continue;
      if (Math.abs(s.rect.y - top) > 3) continue;
      if (!best || s.area > best.area) best = { id: s.id, area: s.area };
    }
    return best?.id ?? null;
  }

  #nearestNode(surfaceId: string, x: number): number {
    const graph = this.#graph;
    if (!graph) return -1;

    const ids = graph.bySurface.get(surfaceId);
    if (!ids || ids.length === 0) return -1;

    let best = ids[0];
    let bestD = Infinity;
    for (const i of ids) {
      const d = Math.abs(graph.nodes[i].x - x);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  #run(legs: Leg[]): Promise<boolean> {
    if (legs.length === 0) return Promise.resolve(true);
    if (this.#reduced) return Promise.resolve(false);

    this.#stateUntil = 0;
    this.#brain.resetIdle();

    return new Promise<boolean>((resolve) => {
      this.#walkResolve = resolve;
      // 从坐/睡/挥手等状态被叫起来也是合法路径；万一表里没覆盖到，强制对齐避免状态与腿脱节
      if (!this.#machine.set("walk")) this.#machine.force("walk");
      this.#runner.start(legs, this.#x, this.#y, this.#surfaceId);
    });
  }

  // ── 拖拽 ──

  #beginDrag(): void {
    this.#dragging = true;
    this.#dragTarget = null;
    this.#scrollOrigin = null;
    this.#cancelRelocation();
    this.#stateUntil = 0;
    this.#renderer.setDragging(true);
    this.#renderer.setShadow(0);
    this.#machine.force("drag");
    this.#brain.noteUserInput();
  }

  #endDrag(x: number, y: number, vx: number, vy: number): void {
    this.#dragging = false;
    this.#renderer.setDragging(false);

    const viewW = window.innerWidth;
    const viewH = window.innerHeight;
    const halfW = this.#displayHeight / 2;

    const cx = Math.min(Math.max(x, halfW), Math.max(halfW, viewW - halfW));
    const cy = Math.min(Math.max(y, this.#displayHeight), viewH - 2);

    // 用拖拽速度估算落点横向偏移，但不超过 180px——否则会横飞
    const gravity = this.#manifest.behaviors.gravity;
    const fallDist = Math.max(20, viewH - cy);
    const estSec = Math.sqrt((2 * fallDist) / gravity);
    const drift = Math.min(180, Math.max(-180, vx * estSec * 1000));
    const tx = Math.min(Math.max(cx + drift, halfW), Math.max(halfW, viewW - halfW));

    const landing = this.#world.findLanding(tx, cy);
    this.#x = cx;
    this.#y = cy;
    this.#renderer.setPosition(cx, cy);
    this.#surfaceId = this.#world.supportAt(cx, cy).id;

    this.#machine.force("fall");
    this.#runner.start(
      [
        {
          type: "fall",
          surfaceId: landing.surface.id,
          fromX: cx,
          fromY: cy,
          toX: tx,
          toY: landing.y,
        },
      ],
      cx,
      cy,
      landing.surface.id
    );
    void vy;
  }

  // ── 决策 ──

  #think(now: number): void {
    const intent = this.#brain.decide(this.#context(now));
    if (!intent) {
      this.#brain.noteIdleSince(now);
      return;
    }
    this.#execute(intent);
  }

  #context(now: number): BrainContext {
    return {
      now,
      state: this.#machine.state,
      x: this.#x,
      y: this.#y,
      surfaceId: this.#surfaceId,
      surfaceKind: this.#currentSurfaceKind(),
      world: this.#world,
      behaviors: this.#manifest.behaviors,
    };
  }

  #execute(intent: Intent): void {
    switch (intent.kind) {
      case "wander": {
        const target = intent.surfaceId;
        void this.walkToSurface(target, intent.x).then((ok) => {
          if (!ok) this.#brain.blacklistTarget(target, performance.now());
        });
        break;
      }
      case "idle":
        this.#setState("idle");
        break;
      case "sit":
        this.#setState("sit", randRange(8000, 20_000));
        break;
      case "sleep":
        this.#setState("sleep", randRange(6000, 12_000));
        break;
      case "wave":
        this.#setState("wave", 1250);
        break;
      case "jump":
        this.#setState("jump", 750);
        break;
      case "peek":
        void this.walkToNearestInput().then((ok) => {
          if (ok) this.#setState("peek", randRange(4000, 6000));
        });
        break;
    }
  }

  #setState(next: StateName, duration = 0): void {
    if (!this.#machine.set(next)) return;
    this.#stateUntil = duration > 0 ? performance.now() + duration : 0;
    if (next === "idle") this.#brain.noteIdleSince(performance.now());
  }

  #currentSurfaceKind(): SurfaceKind {
    return this.#world.surfaceById(this.#surfaceId)?.kind ?? "floor";
  }

  // ── 动画 ──

  #preloadAllClips(): void {
    for (const id of CLIP_IDS) {
      const spec = this.#manifest.clips[id];
      if (!spec) continue;
      const url = this.#host.assetUrl(`skins/${this.#manifest.id}/${spec.sheet}`);
      this.#clipUrls.set(id, url);
      void this.#renderer.preload(url).catch(() => {
        /* 素材缺失不阻塞其他动作 */
      });
    }
  }

  #wantClip(id: ClipId, force = false): void {
    const spec = this.#manifest.clips[id];
    if (!spec) {
      if (this.#activeClip !== "idle") this.#wantClip("idle", force);
      return;
    }
    if (this.#activeClip === id && !force) return;

    const url = this.#clipUrls.get(id);
    if (!url) return;

    this.#activeClip = id;
    this.#renderer.applyClip(spec, url);
    this.#animator.play(id, spec, { force });
  }

  // ── 位置 ──

  #placeOnFloor(): void {
    // 位于底部中偏右：桌面端与首屏右上角的海报在垂直方向错开，
    // 窄屏上又避开了左下角的主按钮。
    const halfW = this.#displayHeight / 2;
    const viewW = window.innerWidth;
    const wanted = viewW * 0.72;
    this.#x = Math.max(halfW + 12, Math.min(viewW - halfW - 12, wanted));
    // 与地板表面 / 所有 walk 腿的 y 口径一致：脚底锚点就是视口底边（画布下方 12px 是透明留白）。
    this.#y = this.#world.floor.rect.y;
    this.#surfaceId = "floor";
  }

  #clampToViewport(): void {
    const halfW = this.#displayHeight / 2;
    const w = window.innerWidth;
    this.#x = Math.min(Math.max(this.#x, halfW), Math.max(halfW, w - halfW));
    // y 不在这里改：resize 停下后 #onWorldGeometry("resize") 会检查是否还站在表面上，
    // 不在了就从当前位置连续 fall / 贴到新地板，而不是瞬移。
  }

  #resolveWalk(ok: boolean): void {
    const r = this.#walkResolve;
    this.#walkResolve = null;
    r?.(ok);
  }

  // ── 主循环 ──

  #start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#last = 0;
    this.#raf = requestAnimationFrame(this.#tick);
  }

  #stop(): void {
    this.#running = false;
    if (this.#raf) cancelAnimationFrame(this.#raf);
    this.#raf = 0;
  }

  #tick = (now: number): void => {
    if (this.#destroyed) return;
    this.#raf = requestAnimationFrame(this.#tick);

    if (!this.#last) {
      this.#last = now;
      return;
    }
    const dt = Math.min(50, now - this.#last);
    this.#last = now;

    if (this.#dragging) {
      // 每帧只消费一次最新坐标：中间那些 pointermove 直接丢弃，
      // 视觉上完全跟手，但不会因为写入频率超过刷新率而抖
      const target = this.#dragTarget;
      if (target) {
        this.#dragTarget = null;
        this.#x = target.x;
        this.#y = target.y;
        this.#renderer.setPosition(target.x, target.y);
      }
      this.#animator.update(dt);
      return;
    }

    const b = this.#manifest.behaviors;

    if (!this.#runner.done) {
      const px = this.#x;
      const py = this.#y;

      this.#runner.step(dt, b.walkSpeed, b.climbSpeed, b.gravity, b.terminalVelocity);

      const snap = this.#runner.snapshot;
      this.#x = snap.x;
      this.#y = snap.y;
      if (!this.#runner.done && snap.surfaceId) this.#surfaceId = snap.surfaceId;

      const maxStep =
        Math.max(b.walkSpeed, b.terminalVelocity) * (dt / 1000) * TELEPORT_TOLERANCE + 4;
      const moved = Math.hypot(this.#x - px, this.#y - py);
      if (moved > maxStep) {
        console.error(
          `[kkl-pet] PET_E_TELEPORT moved ${moved.toFixed(1)}px in ${dt.toFixed(1)}ms leg=${this.#runner.currentLegType}`
        );
      }

      this.#renderer.setPosition(this.#x, this.#y);
      this.#renderer.setFlip(snap.dx < -0.5);

      const clip = snap.clip;
      if (clip === "walk" && this.#machine.state !== "walk") this.#machine.set("walk");
      else if (clip === "climb" && this.#machine.state !== "climb") this.#machine.set("climb");
      else if (clip === "fall" && this.#machine.state !== "fall") this.#machine.set("fall");
    } else {
      if (this.#stateUntil && now >= this.#stateUntil) {
        this.#stateUntil = 0;
        this.#setState("idle");
      }

      const st = this.#machine.state;
      if (st === "idle" || st === "sit") this.#think(now);
      else if (st === "sleep") this.#brain.resetIdle();
    }

    this.#animator.update(dt);
  };

  hide(): void {
    this.#relocationId++;
    this.#relocateOnLand = false;
    clearTimeout(this.#relocationTimer);
    this.#relocationTimer = 0;
    this.#relocateAfter = 0;
    this.#renderer.show(false);
    this.#stop();
    this.#invalid.stop();
    removeEventListener("scroll", this.#onUserScroll, { capture: true });
  }

  show(): void {
    if (this.#destroyed) return;
    this.#renderer.show(true);
    this.#invalid.start();
    addEventListener("scroll", this.#onUserScroll, { passive: true, capture: true });
    if (!this.#reduced) this.#start();
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#relocationId++;
    this.#relocateOnLand = false;
    clearTimeout(this.#relocationTimer);
    this.#relocationTimer = 0;
    this.#relocateAfter = 0;
    this.#stop();
    this.#runner.stop();
    this.#invalid.stop();
    this.#offRoute?.();
    this.#drag.detach();
    removeEventListener("resize", this.#onResize);
    removeEventListener("scroll", this.#onUserScroll, { capture: true });
    this.#renderer.destroy();
  }
}
