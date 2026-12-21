import type { ClipId } from "./skin/schema";

export type StateName =
  | "boot"
  | "off"
  | "idle"
  | "walk"
  | "climb"
  | "fall"
  | "land"
  | "sit"
  | "sleep"
  | "peek"
  | "wave"
  | "jump"
  | "drag";

/** 每个状态播放的 clip。fall 与 land 分开，落地后有一段 260ms 的压扁。 */
export const STATE_CLIP: Record<StateName, ClipId | null> = {
  boot: null,
  off: null,
  idle: "idle",
  walk: "walk",
  climb: "climb",
  fall: "fall",
  land: "land",
  sit: "sit",
  sleep: "sleep",
  peek: "peek",
  wave: "wave",
  jump: "jump",
  // 被拎起来时角色是悬空的，用 fall 的四肢张开比 drag 的竖向拉长更像被抓住。
  // drag.webp 保留着，以后重画了可以换回来。
  drag: "fall",
};

/**
 * 允许的状态转移。
 *
 * 行走是一串腿（walk → climb → fall → walk …），每换一条腿状态就会跟着切；
 * 所以 walk / climb / fall 之间必须互相可达。另外从 sit / peek / wave / jump / sleep
 * 被用户操作或 API 打断重新起身也是正常路径；落地后可以直接播 peek 等动作。
 * 仍然禁止 boot/off 与未知状态之间的跳转。
 */
const TRANSITIONS: Record<StateName, readonly StateName[]> = {
  boot: ["idle", "off"],
  off: ["boot", "idle"],
  idle: ["walk", "climb", "fall", "land", "sit", "sleep", "peek", "wave", "jump", "drag", "off"],
  walk: ["idle", "climb", "fall", "land", "drag", "off"],
  climb: ["idle", "walk", "fall", "land", "drag", "off"],
  fall: ["idle", "walk", "climb", "land", "drag", "off"],
  land: ["idle", "walk", "climb", "fall", "sit", "sleep", "peek", "wave", "jump", "drag", "off"],
  sit: ["idle", "walk", "climb", "fall", "land", "sleep", "peek", "wave", "jump", "drag", "off"],
  sleep: ["idle", "walk", "climb", "fall", "land", "drag", "off"],
  peek: ["idle", "walk", "climb", "fall", "land", "wave", "jump", "drag", "off"],
  wave: ["idle", "walk", "climb", "fall", "land", "peek", "jump", "drag", "off"],
  jump: ["idle", "walk", "climb", "fall", "land", "drag", "off"],
  drag: ["fall", "idle", "off"],
};

export class StateMachine {
  #state: StateName = "boot";
  #enteredAt = 0;
  #onChange: ((next: StateName, prev: StateName) => void) | null = null;

  get state(): StateName {
    return this.#state;
  }

  get dwellMs(): number {
    return performance.now() - this.#enteredAt;
  }

  onChange(fn: (next: StateName, prev: StateName) => void): void {
    this.#onChange = fn;
  }

  can(next: StateName): boolean {
    if (next === this.#state) return false;
    return TRANSITIONS[this.#state].includes(next);
  }

  /** 强制切到某状态，忽略转移表。只给 mount / unmount 这类生命周期用。 */
  force(next: StateName): void {
    const prev = this.#state;
    this.#state = next;
    this.#enteredAt = performance.now();
    if (prev !== next) this.#onChange?.(next, prev);
  }

  set(next: StateName): boolean {
    // 状态没变不是非法转移：tick 每帧按当前腿设置状态、scroller 重锚都会重复设同一状态。
    if (next === this.#state) return false;
    if (!this.can(next)) {
      if (typeof console !== "undefined") {
        console.warn(`[kkl-pet] illegal transition ${this.#state} → ${next}`);
      }
      return false;
    }
    const prev = this.#state;
    this.#state = next;
    this.#enteredAt = performance.now();
    this.#onChange?.(next, prev);
    return true;
  }
}
