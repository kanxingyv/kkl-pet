/**
 * 滚动 / 竖直攀爬 / 状态机 回归验收（针对 2026-12-21 用户反馈的三类问题）：
 *   1. 有时斜着走  → climb 腿必须竖直（采样期间 clip=climb 时 x 不变）
 *   2. 有时瞬移    → 除滚动结束后的「对齐支撑面」外，不允许突然跳位；
 *                    站在表面/静止时不能被带着走；下落速度有上限
 *   3. 滚动后原地不动 → 滚动停下后，站在卡片上的宠物要跟到卡片新位置；
 *                    卡片滚出视口后从当前位置连续落到下一个落点
 * 另外校验：滚动打断行走/攀爬时不卡死、不报错，非法状态转移告警为 0。
 *
 * 用法：node tools/verify-scroll.mjs [baseUrl]
 * 默认 http://127.0.0.1:5181/（kkl-pet 自带的 kkl-web + 真实 CSP 预览，见 tools/serve-web.mjs）。
 * 需要该服务已启动；本脚本用本机 Edge 跑真实浏览器。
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

const state = () =>
  page.evaluate(() => {
    const s = window.kklPet.handle.getState();
    return { x: +s.x.toFixed(1), y: +s.y.toFixed(1), state: s.state, clip: s.clip, surface: s.surface, surfaces: s.surfaces };
  });
const scrollTo = (top) =>
  page.evaluate((t) => window.scrollTo({ top: t, behavior: "instant" }), top);
const cardTops = () =>
  page.evaluate(() =>
    [...document.querySelectorAll(".work-card")]
      .map((e) => +e.getBoundingClientRect().top.toFixed(2))
      .filter((t) => t >= 0)
  );
const sleep = (ms) => page.waitForTimeout(ms);
const MOVING = new Set(["walk", "climb", "fall"]);
const SETTLED = new Set(["idle", "sit", "sleep", "peek", "wave", "jump", "land"]);
const near = (a, b, tol = 2.5) => Math.abs(a - b) <= tol;

await page.goto(base, { waitUntil: "networkidle", timeout: 30_000 });
await page.waitForFunction(() => !!window.kklPet?.handle, null, { timeout: 10_000 });

// ── 0. 开局在视口底部，与图表面的口径一致；在地板上滚轮后位置不变 ──
{
  const s = await state();
  ok(near(s.y, 900, 1), `开局应站在视口底部 y=900，实际 ${s.y}`);
  await scrollTo(300);
  await sleep(400);
  const after = await state();
  ok(after.surface === "floor", `开局滚动后宠物应仍在地板上，实际 ${after.surface}`);
  ok(near(after.y, 900, 1.5), `地板宠物滚动后不应移动，期望 y=900，实际 ${after.y}`);
  await scrollTo(0);
  await sleep(400);
  notes.push("floor-scroll: ok");
}

// ── 1. 走到作品卡顶上；滚动停止后宠物跟到卡片新位置 ──
await scrollTo(1500);
await sleep(500);
let cardTop = Math.min(...(await cardTops()));
ok(Number.isFinite(cardTop), "工作区应能测到 .work-card 顶边");

const walk0 = await page.evaluate(async () => {
  const r = await window.kklPet.handle.walkTo(".work-card");
  return { ok: r?.ok, s: { x: +window.kklPet.handle.getState().x.toFixed(1), y: +window.kklPet.handle.getState().y.toFixed(1), state: window.kklPet.handle.getState().state, surface: window.kklPet.handle.getState().surface } };
});
ok(walk0.ok === true, `walkTo(".work-card") 应成功，实际 ${JSON.stringify(walk0)}`);
ok(near(walk0.s.y, cardTop, 3), `应站在卡片顶边 y≈${cardTop}，实际 ${walk0.s.y}`);
const cardSurface = walk0.s.surface;
const baseY = walk0.s.y;
await sleep(80);

// 滚动 120：停下后一次性对齐到卡片新位置（用户期望的「滚动结束后一跳」）
await scrollTo(1620);
await sleep(450);
let s = await state();
ok(near(s.y, baseY - 120, 2.5), `滚 120 后应站在卡片新位置 y≈${(baseY - 120).toFixed(1)}，实际 ${s.y}`);
ok(s.surface === cardSurface, `滚动后支撑面应保持 ${cardSurface}，实际 ${s.surface}`);
ok(SETTLED.has(s.state) || !MOVING.has(s.state), `滚动后不应还在运动中，实际状态 ${s.state}`);

// 再滚 200：继续跟
await scrollTo(1820);
await sleep(450);
s = await state();
ok(near(s.y, baseY - 320, 2.5), `再滚 200 后应站在 y≈${(baseY - 320).toFixed(1)}，实际 ${s.y}`);
ok(s.surface === cardSurface, `滚动后支撑面应保持 ${cardSurface}，实际 ${s.surface}`);
notes.push(`carry: baseY=${baseY} → ${(baseY - 320).toFixed(1)}`);

// 再滚 400：卡片顶边滚出屏幕上沿，支撑面消失 → 从当前位置连续落到下方落点，不能挂在屏幕外
const oldY = baseY - 320;
await scrollTo(2220);
await sleep(1500);
s = await state();
ok(s.y >= -1 && s.y <= 901, `卡片滚出后宠物应仍落在视口内的表面上，实际 y=${s.y}`);
ok(s.y > oldY + 1, `卡片滚出后应向下落到新落点，旧位置 y=${oldY}，实际 y=${s.y}`);
ok(!MOVING.has(s.state), `卡片滚出后应已落地，实际状态 ${s.state}`);
ok(s.surface !== cardSurface, `支撑面已滚走，不应继续挂在 ${cardSurface} 上`);
notes.push(`surface-gone: oldY=${oldY} → landed y=${s.y} surface=${s.surface} state=${s.state}`);

// ── 2. 攀爬途中滚动：空中被打断 → 从当前高度落回下方表面，不瞬移不卡死 ──
await scrollTo(1500);
await sleep(600);
await page.evaluate(() => {
  window.__wClimb = window.kklPet.handle.walkTo(".work-card");
});
await page.waitForFunction(() => window.kklPet.handle.getState().clip === "climb", null, { timeout: 15_000 });
const midClimb = await state();
await scrollTo(1650);
await sleep(1800);
const rClimb = await page.evaluate(() => window.__wClimb);
s = await state();
ok(typeof rClimb?.ok === "boolean", `攀爬被滚动打断后 walk promise 应正常结束，实际 ${JSON.stringify(rClimb)}`);
ok(s.y >= -1 && s.y <= 901, `攀爬被打断后应落在视口内，实际 y=${s.y}`);
ok(!MOVING.has(s.state), `攀爬被打断 1.8s 后应已落地，实际状态 ${s.state} clip=${s.clip}`);
notes.push(`climb-interrupt: mid=${JSON.stringify(midClimb)} → y=${s.y} state=${s.state} ok=${rClimb?.ok}`);

// ── 3. 行走途中滚动：停下并重锚，不卡在走路状态/半空 ──
// 场景：宠物在地板上向右长距离走（walk 腿），途中滚动。走的腿被打断后应原地停住、
// 回到待机，而不是继续按旧路径走/卡在 walk 状态。
await scrollTo(1500);
await sleep(600);
await page.evaluate(() => {
  window.__wWalk = window.kklPet.handle.walkTo({ x: 1300, y: 890 });
});
await sleep(700);
const midWalk = await state();
ok(midWalk.clip === "walk", `此场景滚动前应在走（clip=walk），实际 ${midWalk.clip}/${midWalk.state}`);
await scrollTo(1650);
await sleep(1500);
const rWalk = await page.evaluate(() => window.__wWalk);
s = await state();
ok(rWalk?.ok === false, `行走被滚动打断后 walk promise 应以 false 结束，实际 ${JSON.stringify(rWalk)}`);
ok(s.y === 900, `地板行走被打断后应仍在地板上 y=900，实际 y=${s.y}`);
ok(!MOVING.has(s.state), `行走被打断后应回到非运动状态，实际 ${s.state}/${s.clip}`);
ok(s.x < 1300, `行走被打断后不应到达目标，实际 x=${s.x}`);
notes.push(`walk-interrupt: mid=${JSON.stringify(midWalk)} → x=${s.x} y=${s.y} state=${s.state} ok=${rWalk?.ok}`);

// ── 4. 自然行为 12s：竖直攀爬 / 走路不漂移 / 静止状态不滑动 / 无超速、无瞬移告警 ──
await scrollTo(1500);
await sleep(500);
await page.evaluate(() => {
  window.__track = [];
  window.__trackTimer = setInterval(() => {
    const st = window.kklPet.handle.getState();
    window.__track.push([Math.round(performance.now()), +st.x.toFixed(2), +st.y.toFixed(2), st.state, st.clip, st.surface]);
  }, 25);
});
await sleep(12_000);
const track = await page.evaluate(() => {
  clearInterval(window.__trackTimer);
  return window.__track;
});
let climbSamples = 0;
let climbDxMax = 0;
let walkSamples = 0;
let walkDyMax = 0;
let staticMoveMax = 0;
for (let i = 1; i < track.length; i++) {
  const a = track[i - 1];
  const b = track[i];
  const dt = b[0] - a[0];
  const dx = Math.abs(b[1] - a[1]);
  const dy = Math.abs(b[2] - a[2]);
  // 只看同一条腿内的连续采样：换腿瞬间（如 fall→walk）跨采样位移是上一条腿的尾巴，
  // 不是新腿的漂移，也不是瞬移。
  const sameLeg = a[4] === b[4] && dt <= 60;
  if (b[4] === "climb") {
    climbSamples++;
    if (sameLeg) climbDxMax = Math.max(climbDxMax, dx);
  }
  if (b[4] === "walk") {
    walkSamples++;
    if (sameLeg) walkDyMax = Math.max(walkDyMax, dy);
  }
  if (!MOVING.has(b[3]) && !MOVING.has(a[3])) {
    staticMoveMax = Math.max(staticMoveMax, Math.hypot(dx, dy));
  }
  if (b[4] === "fall" && dt > 0) {
    ok(dy <= 1400 * (dt / 1000) * 1.5 + 4, `下落超速：dy=${dy.toFixed(1)} dt=${dt}ms @${b[0]}`);
  }
  if (sameLeg && b[4] === "walk") {
    ok(dx <= 85 * (dt / 1000) * 1.6 + 2, `走路横向超速：dx=${dx.toFixed(1)} dt=${dt}ms @${b[0]}`);
  }
  if (sameLeg && b[4] === "climb") {
    ok(dy <= 90 * (dt / 1000) * 1.6 + 2, `攀爬纵向超速：dy=${dy.toFixed(1)} dt=${dt}ms @${b[0]}`);
  }
}
ok(climbSamples === 0 || climbDxMax <= 1.5, `climb 期间不应横向移动（斜着走），最大 dx=${climbDxMax.toFixed(1)}`);
ok(walkSamples === 0 || walkDyMax <= 1.5, `walk 期间不应纵向移动，最大 dy=${walkDyMax.toFixed(1)}`);
ok(staticMoveMax <= 1.5, `非运动状态下不应移动，最大位移=${staticMoveMax.toFixed(2)}`);
notes.push(`natural: samples=${track.length} climb=${climbSamples} climbDxMax=${climbDxMax.toFixed(1)} walk=${walkSamples} walkDyMax=${walkDyMax.toFixed(1)} staticMax=${staticMoveMax.toFixed(2)}`);

// ── 5. 全程无 console error / warning / 失败请求 ──
ok(consoleIssues.length === 0, `console/网络异常：${JSON.stringify(consoleIssues.slice(0, 6))}`);

const result = { ok: failures.length === 0, failures, notes, consoleIssues };
console.log(JSON.stringify(result, null, 2));
await browser.close();
process.exitCode = failures.length === 0 ? 0 : 1;
