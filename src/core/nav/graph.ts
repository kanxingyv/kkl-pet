import type { Surface } from "../world/types";
import { clamp, overlapX, rectRight } from "../world/types";
import type { World } from "../world/world";
import type { Leg, NavEdge, NavGraph, NavNode } from "./types";

const MIN_DY = 8;
const MAX_CLIMB_DY = 700;
const STEP = 88;
const MAX_X_GAP = 46;

export interface BuildOptions {
  bodyW: number;
  walkSpeed: number;
  climbSpeed: number;
}

interface SurfaceGroup {
  surface: Surface;
  idx: number[];
  xs: number[];
}

/**
 * 从世界模型建导航图。
 *
 * 节点是「表面上的采样点」，不是表面本身——这是正确性的关键：
 * 只有落在同一 x 上的两点才能靠 walk/climb 连起来。
 *
 * 爬升（climb）必须在源表面与目标表面都能落脚的 x 上竖直爬：
 * 旧实现让任意源节点斜着爬到目标边缘，水平位移可达几百像素、时长却只按 dy 算，
 * 看起来像「斜着滑行」。现在会在两侧表面各插一个同 x 的端口节点，先沿源表面走到端口，再竖直上去；
 * 所以 climb 腿 fromX === toX（可用区间几乎不重叠时最多相差 ~18px，仍接近竖直）。
 */
export function buildGraph(world: World, opts: BuildOptions): NavGraph {
  const nodes: NavNode[] = [];
  const edges: NavEdge[][] = [];
  const bySurface = new Map<string, number[]>();

  const addNode = (surfaceId: string, x: number, y: number): number => {
    const id = nodes.length;
    nodes.push({ id, surfaceId, x, y });
    edges.push([]);
    return id;
  };

  const link = (from: number, to: number, cost: number, leg: Leg): void => {
    edges[from].push({ to, cost, leg });
  };

  const walkMs = (dx: number) => (Math.abs(dx) / Math.max(1, opts.walkSpeed)) * 1000;
  const climbMs = (dy: number) => (Math.abs(dy) / Math.max(1, opts.climbSpeed)) * 1000;

  const linkWalkPair = (surface: Surface, aId: number, aX: number, bId: number, bX: number): void => {
    const y = surface.rect.y;
    const cost = walkMs(bX - aX);
    link(aId, bId, cost, {
      type: "walk",
      surfaceId: surface.id,
      y,
      fromX: aX,
      toX: bX,
    });
    link(bId, aId, cost, {
      type: "walk",
      surfaceId: surface.id,
      y,
      fromX: bX,
      toX: aX,
    });
  };

  // ── 1. 每个表面按固定间距采样，得到一组可落脚点 ──
  const groups: SurfaceGroup[] = [];
  for (const s of world.surfaces) {
    if (s.kind === "wall") continue;
    const xs = sampleXs(s, opts.bodyW);
    const idx = xs.map((x) => addNode(s.id, x, s.rect.y));
    groups.push({ surface: s, idx, xs });
    bySurface.set(s.id, idx);
  }

  /**
   * 在某个表面上确保存在一个 x 处的节点（爬升的起爬端口）。
   * 插入后按 x 排序接进该表面的 walk 链，并同步 bySurface 的节点索引表。
   */
  const ensureNode = (g: SurfaceGroup, rawX: number): number => {
    const r = opts.bodyW / 2;
    const lo = g.surface.rect.x + r;
    const hi = rectRight(g.surface.rect) - r;
    const mid = (g.surface.rect.x + rectRight(g.surface.rect)) / 2;
    const x = Math.round((lo > hi ? mid : clamp(rawX, lo, hi)) * 100) / 100;

    const { xs, idx } = g;
    let loI = 0;
    let hiI = xs.length;
    while (loI < hiI) {
      const m = (loI + hiI) >> 1;
      if (xs[m] < x) loI = m + 1;
      else hiI = m;
    }
    const near =
      loI > 0 && (loI >= xs.length || Math.abs(xs[loI - 1] - x) <= Math.abs(xs[loI] - x)) ? loI - 1 : loI;
    if (near < xs.length && Math.abs(xs[near] - x) <= 0.75) return idx[near];

    const id = addNode(g.surface.id, x, g.surface.rect.y);
    xs.splice(loI, 0, x);
    idx.splice(loI, 0, id);
    if (loI > 0) linkWalkPair(g.surface, idx[loI - 1], xs[loI - 1], id, x);
    if (loI + 1 < xs.length) linkWalkPair(g.surface, id, x, idx[loI + 1], xs[loI + 1]);
    bySurface.set(g.surface.id, idx);
    return id;
  };

  // ── 2. 同表面内部用线性链连接（相邻点相连，累计代价等价于直线） ──
  for (const g of groups) {
    for (let i = 0; i < g.idx.length - 1; i++) {
      linkWalkPair(g.surface, g.idx[i], g.xs[i], g.idx[i + 1], g.xs[i + 1]);
    }
  }

  // ── 3. 跨表面：上方 → 下方为 fall，下方 → 上方为竖直 climb ──
  for (const from of groups) {
    for (const to of groups) {
      if (from === to) continue;
      if (overlapX(from.surface.rect, to.surface.rect) < opts.bodyW * 0.8) continue;

      const dy = to.surface.rect.y - from.surface.rect.y;
      if (Math.abs(dy) < MIN_DY) continue;

      const goingDown = dy > 0;
      if (!goingDown && dy < -MAX_CLIMB_DY) continue;

      if (goingDown) {
        // 下落：从源表面每个采样点落到目标表面最近的节点（水平漂移有 MAX_X_GAP 上限）
        for (const si of from.idx) {
          const sx = nodes[si].x;
          const ti = nearestIndex(to, sx);
          if (ti < 0) continue;
          const tx = nodes[ti].x;
          if (Math.abs(tx - sx) > MAX_X_GAP) continue;

          link(si, ti, 6 * dy + 350, {
            type: "fall",
            surfaceId: to.surface.id,
            fromX: sx,
            fromY: from.surface.rect.y,
            toX: tx,
            toY: to.surface.rect.y,
          });
        }
        continue;
      }

      // 向上爬：候选 x = 两个表面各自可用区间的端点里落在对方区间内的那些。
      // 这样目标边缘（左/右）和源表面能站人的边缘都会成为竖直起爬点。
      const r = opts.bodyW / 2;
      const f = from.surface.rect;
      const t = to.surface.rect;
      const sLo = f.x + r;
      const sHi = rectRight(f) - r;
      const tLo = t.x + r;
      const tHi = rectRight(t) - r;

      const xs: number[] = [];
      for (const x of [tLo, tHi]) if (x >= sLo - 0.5 && x <= sHi + 0.5) xs.push(x);
      for (const x of [sLo, sHi]) if (x >= tLo - 0.5 && x <= tHi + 0.5) xs.push(x);
      if (xs.length === 0) {
        // 可用区间几乎不重叠（矩形重叠够但站人区间还差几像素）：取重叠段中点，
        // 两侧端口各自 clamp 到自己的边缘，横向最多差 ~18px，仍接近竖直。
        xs.push((Math.max(sLo, tLo) + Math.min(sHi, tHi)) / 2);
      }

      const linked = new Set<string>();
      for (const x of xs) {
        const fromId = ensureNode(from, x);
        const toId = ensureNode(to, x);
        const key = `${fromId}:${toId}`;
        if (linked.has(key)) continue;
        linked.add(key);

        const fromX = nodes[fromId].x;
        const toX = nodes[toId].x;
        link(fromId, toId, 20 * -dy + 180 + walkMs(toX - fromX), {
          type: "climb",
          surfaceId: to.surface.id,
          fromX,
          toX,
          fromY: from.surface.rect.y,
          toY: to.surface.rect.y,
          dir: "up",
        });
      }
    }
  }

  // ── 4. 左右墙：竖直条带，为每个「有用的高度」建一个节点 ──
  for (const wall of [world.wallLeft, world.wallRight]) {
    const isLeft = wall === world.wallLeft;
    const wallX = wall.rect.x + wall.rect.w / 2;

    const ys = new Set<number>();
    ys.add(world.floor.rect.y);
    for (const g of groups) {
      const adjacent = isLeft
        ? g.surface.rect.x <= wall.rect.x + wall.rect.w
        : rectRight(g.surface.rect) >= wall.rect.x;
      if (adjacent) ys.add(Math.round(g.surface.rect.y));
    }

    const sorted = [...ys].sort((a, b) => a - b);
    const wallIdx = sorted.map((y) => addNode(wall.id, wallX, y));
    bySurface.set(wall.id, wallIdx);

    for (let i = 0; i < wallIdx.length - 1; i++) {
      const a = nodes[wallIdx[i]];
      const b = nodes[wallIdx[i + 1]];
      const cost = climbMs(b.y - a.y);
      link(a.id, b.id, cost, {
        type: "climb",
        surfaceId: wall.id,
        fromX: wallX,
        toX: wallX,
        fromY: a.y,
        toY: b.y,
        dir: "up",
      });
      link(b.id, a.id, cost, {
        type: "climb",
        surfaceId: wall.id,
        fromX: wallX,
        toX: wallX,
        fromY: b.y,
        toY: a.y,
        dir: "down",
      });
    }

    // 墙面与贴边表面之间用短 walk 连接
    for (const g of groups) {
      const adjacent = isLeft
        ? g.surface.rect.x <= wall.rect.x + wall.rect.w
        : rectRight(g.surface.rect) >= wall.rect.x;
      if (!adjacent) continue;

      const edgeNode = isLeft ? g.idx[0] : g.idx[g.idx.length - 1];
      const node = nodes[edgeNode];
      const wi = wallIdx[sorted.indexOf(Math.round(g.surface.rect.y))];
      if (wi === undefined) continue;

      const cost = walkMs(node.x - wallX);
      link(wi, edgeNode, cost, {
        type: "walk",
        surfaceId: g.surface.id,
        y: node.y,
        fromX: wallX,
        toX: node.x,
      });
      link(edgeNode, wi, cost, {
        type: "walk",
        surfaceId: wall.id,
        y: node.y,
        fromX: node.x,
        toX: wallX,
      });
    }
  }

  return { nodes, edges, bySurface };
}

/** 表面上的采样点。太窄的表面退化为中点一个点。 */
function sampleXs(s: Surface, bodyW: number): number[] {
  const r = bodyW / 2;
  const left = s.rect.x + r;
  const right = rectRight(s.rect) - r;

  if (right <= left) return [(s.rect.x + rectRight(s.rect)) / 2];

  const xs = [left];
  for (let x = left + STEP; x < right - 1; x += STEP) xs.push(x);
  if (right - xs[xs.length - 1] > 1) xs.push(right);
  return xs;
}

/** 二分找 x 最近的节点。表面节点的 xs 递增。 */
function nearestIndex(group: SurfaceGroup, x: number): number {
  const { xs, idx } = group;
  if (xs.length === 0) return -1;
  if (xs.length === 1) return idx[0];

  let lo = 0;
  let hi = xs.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  const best = Math.abs(xs[lo] - x) <= Math.abs(xs[hi] - x) ? lo : hi;
  return idx[best];
}
