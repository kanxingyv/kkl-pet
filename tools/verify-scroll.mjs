/**
 * 滚动 / 竖直攀爬 / 状态机 / 防瞬移 回归验收（2026-12-21）：
 *   1. 斜着走：climb 腿必须竖直（clip=climb 时 x 不变）
 *   2. 瞬移：除物理速度外不允许位置跳变；滚动后不得「对齐」到原表面的新位置
 *   3. 滚动后自己找新位置：滚动期间原地待命；停下后先确认站位（没站住就从当前位置
 *      连续 fall 到落点），再自己挑一个新位置，用 walk / climb / fall 走过去
 * 另外校验：滚动打断行走/攀爬不卡死、不报错；内部滚动容器不触发；自然行为 12s。
 *
 * 用法：node tools/verify-scroll.mjs [baseUrl]
 * 默认 http://127.0.0.1:5181/（kkl-web + 真实 CSP 预览，先 `node tools/serve-web.mjs 5181`）。
 */
import { chromium } from "playwright-core";

const base = process.argv[2] ?? "http://127.0.0.1:5181/";
const failures = [];
const notes = [];
const fail = (msg) => failures.push(msg);
const ok = (cond, msg) => {
  if (!cond) fail(msg);
};

const browser = await chromium.launch({ channel: "msedge" });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1.5 });

const consoleIssues = [];
page.on("console", (m) => {
  if (m.type() === "error" || m.type() === "warning") consoleIssues.push(`${m.type()}: ${m.text().slice(0, 300)}`);
});
page.on("pageerror", (e) => consoleIssues.push(`pageerror: ${String(e).slice(0, 300)}`));
page.on("response", (r) => {
  if (r.status() >= 400) consoleIssues.push(`http ${r.status()} ${r.url()}`);
});

const MOVING = new Set(["walk", "climb", "fall"]);
const sleep = (ms) => page.waitForTimeout(ms);
const state = () =>
  page.evaluate(() => {
    const s = window.kklPet.handle.getState();
    return { x: +s.x.toFixed(2), y: +s.y.toFixed(2), state: s.state, clip: s.clip, surface: s.surface };
  });

async function trackStart() {
  await page.evaluate(() => {
    window.__track = [];
    window.__trackT0 = performance.now();
    window.__trackTimer = setInterval(() => {
      const s = window.kklPet.handle.getState();
      window.__track.push([
        Math.round(performance.now() - window.__trackT0),
        +s.x.toFixed(2),
        +s.y.toFixed(2),
        s.state,
        s.clip,
        s.surface,
      ]);
    }, 25);
  });
}
async function trackStop() {
  return await page.evaluate(() => {
    clearInterval(window.__trackTimer);
    return window.__track;
  });
}
async function scrollToAt(top) {
  return await page.evaluate((t) => {
    window.__scrollMark = Math.round(performance.now() - window.__trackT0);
    window.scrollTo({ top: t, behavior: "instant" });
    return window.__scrollMark;
  }, top);
}
async function scrollByAt(dy) {
  return await page.evaluate((d) => {
    window.__scrollMark = Math.round(performance.now() - window.__trackT0);
    window.scrollTo({ top: window.scrollY + d, behavior: "instant" });
    return window.__scrollMark;
  }, dy);
}

/** 连续两次采样都处于非运动状态才算停稳。 */
async function waitStanding(timeout = 18000) {
  const start = Date.now();
  let quiet = 0;
  while (Date.now() - start < timeout) {
    const s = await state();
    if (!MOVING.has(s.state) && s.state !== "drag") {
      quiet++;
      if (quiet >= 2) return { ...s, timeout: false };
    } else quiet = 0;
    await sleep(35);
  }
  return { ...(await state()), timeout: true };
}

/**
 * 先观察到移动，再等它停稳。
 * 安静窗口取 1100ms：滚动后若先落了地，要停 ~700ms 等页面过渡动画稳定再出发换位置，
 * 不能把「刚落地的短暂休息」当成终点；真正的终点之后有 1.5s 行为冷却，不会被误判成还在旅途中。
 */
async function waitMoveThenSettle(timeout = 25000) {
  const start = Date.now();
  let seenMoving = false;
  let lastMoveAt = 0;
  while (Date.now() - start < timeout) {
    const s = await state();
    if (MOVING.has(s.state)) {
      seenMoving = true;
      lastMoveAt = Date.now();
    } else if (seenMoving && Date.now() - lastMoveAt >= 1100) {
      return { ...s, moved: true, timeout: false };
    }
    await sleep(35);
  }
  return { ...(await state()), moved: seenMoving, timeout: true };
}

/** 轨迹连续性：静止不急动、速度不超物理上限、walk 不纵向漂、climb 不横向漂。 */
function checkMotion(samples, label) {
  const issues = [];
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1];
    const b = samples[i];
    const dt = b[0] - a[0];
    const dx = Math.abs(b[1] - a[1]);
    const dy = Math.abs(b[2] - a[2]);
    const dist = Math.hypot(dx, dy);
    if (!MOVING.has(a[3]) && !MOVING.has(b[3]) && dist > 1.5) {
      issues.push(`静止状态移动 dist=${dist.toFixed(1)} @${b[0]}ms (${a[3]} ${a[1]},${a[2]} → ${b[3]} ${b[1]},${b[2]})`);
    }
    if (dt > 0 && dt <= 80 && dist > 1400 * (dt / 1000) + 5) {
      issues.push(`超速/疑似瞬移 dist=${dist.toFixed(1)} dt=${dt}ms @${b[0]}ms (${a[3]}/${a[4]} → ${b[3]}/${b[4]})`);
    }
    if (a[4] === b[4] && dt <= 60) {
      if (b[4] === "walk" && dy > 1.5) issues.push(`walk 期间纵向漂移 dy=${dy.toFixed(1)} @${b[0]}ms`);
      if (b[4] === "climb" && dx > 1.5) issues.push(`climb 期间横向漂移 dx=${dx.toFixed(1)} @${b[0]}ms`);
    }
  }
  return issues;
}

/** 滚动刚发生、settle 之前（约 120ms 内）：宠物必须原地待命。 */
function maxMoveInWindow(samples, fromMs, toMs, origin) {
  let max = 0;
  for (const r of samples) {
    if (r[0] < fromMs || r[0] > toMs) continue;
    max = Math.max(max, Math.hypot(r[1] - origin.x, r[2] - origin.y));
  }
  return max;
}

/** 终点必须是视口内某个元素的顶边（或地板）。 */
async function onVisibleSupport(s) {
  return await page.evaluate(({ x, y, surface }) => {
    if (y < -1 || y > innerHeight + 1) return false;
    if (surface === "floor") return Math.abs(y - innerHeight) <= 2;
    return [...document.querySelectorAll("body *")].some((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && Math.abs(r.top - y) <= 1.6 && x >= r.left - 5 && x <= r.right + 5;
    });
  }, s);
}

/** 把宠物叫回地板并确认站稳。 */
async function goToFloor(label) {
  const s0 = await state();
  if (s0.surface === "floor" && Math.abs(s0.y - 900) <= 1 && !MOVING.has(s0.state)) return s0;
  const r = await page.evaluate(async () => {
    const res = await window.kklPet.handle.walkTo("floor");
    const s = window.kklPet.handle.getState();
    return { ok: res?.ok === true, x: +s.x.toFixed(2), y: +s.y.toFixed(2), state: s.state, surface: s.surface };
  });
  ok(r.ok && r.surface === "floor", `${label} 准备：walkTo("floor") 应回到地板，实际 ${JSON.stringify(r)}`);
  await sleep(80);
  return await state();
}

/** 选一张当前可见的作品卡，返回它顶边上方一点的坐标（walkTo 点会落到该表面上）。 */
async function visibleCardPoint() {
  const p = await state();
  return await page.evaluate((petX) => {
    const cards = [...document.querySelectorAll(".work-card")]
      .map((e) => e.getBoundingClientRect())
      .filter((r) => r.top > 100 && r.top < innerHeight - 80)
      .map((r) => ({ x: r.left + r.width / 2, y: r.top - 5, d: Math.abs(r.left + r.width / 2 - petX) }))
      .sort((a, b) => a.d - b.d);
    return cards[0] ?? null;
  }, p.x);
}

const fmtSet = (track) => [...new Set(track.map((r) => r[3]))].join("/");

await page.goto(base, { waitUntil: "networkidle", timeout: 30_000 });
await page.waitForFunction(() => !!window.kklPet?.handle, null, { timeout: 10_000 });
await sleep(300);

// ── 0. 开局在地板；内部滚动容器滚动不算页面滚动，不触发换位置 ──
{
  const s0 = await state();
  ok(s0.surface === "floor" && Math.abs(s0.y - 900) <= 1, `开局应站在视口底部地板上，实际 ${JSON.stringify(s0)}`);
  await page.evaluate(() => {
    const box = document.createElement("div");
    box.id = "__inner_scroll";
    Object.assign(box.style, {
      position: "fixed",
      left: "0",
      top: "0",
      width: "120px",
      height: "80px",
      overflow: "auto",
      opacity: "0",
      pointerEvents: "none",
      zIndex: "1",
    });
    const inner = document.createElement("div");
    inner.style.height = "600px";
    box.appendChild(inner);
    document.body.appendChild(box);
    box.scrollTop = 200;
  });
  await sleep(320);
  const s1 = await state();
  ok(
    Math.hypot(s1.x - s0.x, s1.y - s0.y) <= 1.5 && !MOVING.has(s1.state),
    `内部容器滚动不应让宠物动弹/换位置，实际 ${JSON.stringify(s1)}`
  );
  await page.evaluate(() => document.getElementById("__inner_scroll")?.remove());
  notes.push("inner-scroll: ignored");
}

// ── 1. 在地板上滚动：滚动中原地待命；停下后自己走到新位置（不是瞬移/对齐） ──
let sA0 = await state();
ok(!MOVING.has(sA0.state) && sA0.surface === "floor", `A 起始应站在地板上，实际 ${JSON.stringify(sA0)}`);
await trackStart();
const markA = await scrollToAt(1500);
const resA = await waitMoveThenSettle();
const trackA = await trackStop();
{
  const stayA = maxMoveInWindow(trackA, markA, markA + 85, sA0);
  ok(stayA <= 2, `A 滚动进行中（停下前）应原地不动，实际位移 ${stayA.toFixed(1)}px`);
  ok(resA.moved && !resA.timeout, `A 滚动停下后应自己走过去并停下，实际 ${JSON.stringify(resA)}`);
  const issues = checkMotion(trackA, "A");
  ok(issues.length === 0, `A 位移不连续/漂移：${issues.slice(0, 3).join(" | ")}`);
  const dist = Math.hypot(resA.x - sA0.x, resA.y - sA0.y);
  ok(dist >= 60, `A 滚动后应换到新位置（距原地 ≥60px），实际 ${dist.toFixed(1)}px`);
  ok(await onVisibleSupport(resA), `A 滚动后终点应在某个可见表面/地板上，实际 ${JSON.stringify(resA)}`);
  notes.push(`scroll-floor: stay=${stayA.toFixed(1)}px → (${resA.x},${resA.y}) on ${resA.surface}, travel=${dist.toFixed(0)}px, states=${fmtSet(trackA)}`);
}

// ── 2. 站在卡片上滚动：不得对齐到原卡片新位置；先落回表面，再自己换新位置 ──
let walkCard = await page.evaluate(async () => {
  const r = await window.kklPet.handle.walkTo(".work-card");
  const s = window.kklPet.handle.getState();
  return { r, x: +s.x.toFixed(2), y: +s.y.toFixed(2), state: s.state, surface: s.surface };
});
ok(walkCard.r?.ok === true, `B 准备：walkTo(".work-card") 应成功，实际 ${JSON.stringify(walkCard.r)}`);
{
  const cardTops = await page.evaluate(() =>
    [...document.querySelectorAll(".work-card")].map((e) => +e.getBoundingClientRect().top.toFixed(2))
  );
  const visibleTops = cardTops.filter((t) => t >= 0 && t < 900);
  ok(
    walkCard.surface !== "floor" && visibleTops.some((t) => Math.abs(walkCard.y - t) <= 5),
    `B 准备：应站在某张可见作品卡顶边附近（y=${walkCard.y}，卡片顶边 ${JSON.stringify(visibleTops)}）`
  );
}
await sleep(60);
const sB0 = await state();
ok(sB0.surface === walkCard.surface && !MOVING.has(sB0.state), `B 起始应稳站在卡片上，实际 ${JSON.stringify(sB0)}`);
await trackStart();
const markB = await scrollToAt(1620);
const resB = await waitMoveThenSettle();
const trackB = await trackStop();
{
  const stayB = maxMoveInWindow(trackB, markB, markB + 85, sB0);
  ok(stayB <= 2, `B 滚动进行中应原地不动，实际位移 ${stayB.toFixed(1)}px`);
  const oldCardNewY = sB0.y - 120; // 旧实现会把宠物瞬移到这里
  const earlyB = trackB.filter((r) => r[0] > markB + 85 && r[0] <= markB + 700);
  const snapped = earlyB.filter((r) => Math.abs(r[2] - oldCardNewY) <= 3);
  ok(
    snapped.length === 0,
    `B 滚动停下后不应跳到原卡片新位置 y≈${oldCardNewY.toFixed(1)}，实际采样 ${snapped
      .slice(0, 2)
      .map((r) => `t=${r[0]} ${r[1]},${r[2]}`)
      .join("; ")}`
  );
  const minEarlyY = Math.min(...earlyB.map((r) => r[2]));
  ok(minEarlyY >= sB0.y - 3, `B 滚动停下后应往下落/旁边走，不应上飘到原卡片（最小 y=${minEarlyY.toFixed(1)}，原 y=${sB0.y}）`);
  ok(resB.moved && !resB.timeout, `B 落下后应继续自己换位置并停下，实际 ${JSON.stringify(resB)}`);
  const issues = checkMotion(trackB, "B");
  ok(issues.length === 0, `B 位移不连续/漂移：${issues.slice(0, 3).join(" | ")}`);
  ok(trackB.some((r) => r[3] === "fall"), `B 脚下滑动后应先出现 fall，实际状态集 ${fmtSet(trackB)}`);
  ok(resB.surface !== sB0.surface, `B 最终应离开原卡片表面 ${sB0.surface}，实际停在 ${resB.surface}`);
  ok(
    !(Math.abs(resB.x - sB0.x) <= 5 && Math.abs(resB.y - oldCardNewY) <= 4),
    `B 最终位置不能就是原卡片的新位置附近，实际 (${resB.x},${resB.y})`
  );
  ok(await onVisibleSupport(resB), `B 终点应在某个可见表面/地板上，实际 ${JSON.stringify(resB)}`);
  const travel = Math.hypot(resB.x - sB0.x, resB.y - sB0.y);
  ok(travel >= 30, `B 最终应换到新位置（距原位置 ≥30px），实际 ${travel.toFixed(1)}px`);
  notes.push(`scroll-on-card: stay=${stayB.toFixed(1)}px, oldCardNewY=${oldCardNewY.toFixed(1)}→ final (${resB.x},${resB.y}) on ${resB.surface}, states=${fmtSet(trackB)}`);
}

// ── 3. 自然行为 12s：竖直攀爬 / 不漂移 / 静止不滑动 / 无超速 ──
await trackStart();
await sleep(12_000);
const trackC = await trackStop();
{
  const issues = checkMotion(trackC, "C");
  ok(issues.length === 0, `C 轨迹异常：${issues.slice(0, 4).join(" | ")}`);
  notes.push(
    `natural: samples=${trackC.length} walk=${trackC.filter((r) => r[4] === "walk").length} climb=${trackC.filter((r) => r[4] === "climb").length} states=${fmtSet(trackC)}`
  );
}

// ── 4. 行走途中滚动：停下旧路径、不瞬移，之后自己换位置；API 返回 ok:false ──
let sE0 = await waitStanding(18000);
ok(!sE0.timeout, `E 准备：宠物应能停稳，实际 ${JSON.stringify(sE0)}`);
sE0 = await goToFloor("E");
{
  const targetX = sE0.x < 720 ? 1340 : 100;
  await page.evaluate((x) => {
    window.__wWalk = window.kklPet.handle.walkTo({ x, y: 890 });
  }, targetX);
  await sleep(650);
  const midE = await state();
  ok(midE.clip === "walk" && midE.surface === "floor", `E 滚动前应在沿地板走（clip=walk），实际 ${JSON.stringify(midE)}`);
  const atScroll = await state();
  await trackStart();
  const markE = await scrollByAt(150);
  const resE = await waitMoveThenSettle();
  const rE = await page.evaluate(() => window.__wWalk);
  const trackE = await trackStop();
  ok(rE?.ok === false, `E 行走被滚动打断后 walkTo 应返回 ok:false，实际 ${JSON.stringify(rE)}`);
  const stayE = maxMoveInWindow(trackE, markE, markE + 85, atScroll);
  ok(stayE <= 2, `E 滚动进行中应原地不动，实际位移 ${stayE.toFixed(1)}px`);
  ok(resE.moved && !resE.timeout, `E 滚动后应自己换位置并停下，实际 ${JSON.stringify(resE)}`);
  const issues = checkMotion(trackE, "E");
  ok(issues.length === 0, `E 位移不连续/漂移：${issues.slice(0, 3).join(" | ")}`);
  ok(await onVisibleSupport(resE), `E 终点应在某个可见表面/地板上，实际 ${JSON.stringify(resE)}`);
  notes.push(`walk-interrupt: stay=${stayE.toFixed(1)}px → (${resE.x},${resE.y}) on ${resE.surface}, states=${fmtSet(trackE)}`);
}

// ── 5. 攀爬途中滚动：空中被打断 → 从当前高度落回表面，再自己换位置；不跳回目标卡 ──
{
  let sD0 = await waitStanding(18000);
  ok(!sD0.timeout, `D 准备：宠物应能停稳，实际 ${JSON.stringify(sD0)}`);
  sD0 = await goToFloor("D");
  const point = await visibleCardPoint();
  ok(!!point, `D 准备：应能选到一张当前可见的作品卡（scrollY=${await page.evaluate(() => Math.round(window.scrollY))}）`);
  if (point) {
    await page.evaluate((p) => {
      window.__wClimb = window.kklPet.handle.walkTo({ x: p.x, y: p.y });
    }, point);
    await page.waitForFunction(() => window.kklPet.handle.getState().clip === "climb", null, { timeout: 30_000 });
    await sleep(350); // 爬升一小段，确保是「空中被打断」
    const climbD = await state();
    await trackStart();
    const markD = await scrollByAt(150);
    const resD = await waitMoveThenSettle();
    const rD = await page.evaluate(() => window.__wClimb);
    const trackD = await trackStop();
    ok(rD?.ok === false, `D 攀爬被滚动打断后 walkTo 应返回 ok:false，实际 ${JSON.stringify(rD)}`);
    const stayD = maxMoveInWindow(trackD, markD, markD + 85, climbD);
    ok(stayD <= 2, `D 滚动进行中应原地停住（攀爬暂停），实际位移 ${stayD.toFixed(1)}px`);
    ok(
      trackD.some((r) => r[3] === "fall"),
      `D 空中被打断后应出现 fall（从当前高度落下），实际状态集 ${fmtSet(trackD)}`
    );
    ok(resD.moved && !resD.timeout, `D 落地后应自己换位置并停下，实际 ${JSON.stringify(resD)}`);
    const issues = checkMotion(trackD, "D");
    ok(issues.length === 0, `D 位移不连续/漂移：${issues.slice(0, 3).join(" | ")}`);
    ok(await onVisibleSupport(resD), `D 终点应在某个可见表面/地板上，实际 ${JSON.stringify(resD)}`);
    notes.push(`climb-interrupt: climbY=${climbD.y} stay=${stayD.toFixed(1)}px → (${resD.x},${resD.y}) on ${resD.surface}, states=${fmtSet(trackD)}`);
  }
}

// ── 6. 全程无 console error / warning / 失败请求 ──
ok(consoleIssues.length === 0, `console/网络异常：${JSON.stringify(consoleIssues.slice(0, 6))}`);

console.log(JSON.stringify({ ok: failures.length === 0, failures, notes, consoleIssues }, null, 2));
await browser.close();
process.exitCode = failures.length === 0 ? 0 : 1;
