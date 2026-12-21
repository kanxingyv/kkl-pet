# AGENTS.md

写给接手这个仓库的 AI 代理。人也能读，但它是按「冷启动」写的。

## 这是什么

浏览器桌面宠物「丁小红白」。**一套 core，两个壳**：Chrome MV3 扩展（可装进任意网站）与站内版（嵌入 kkl.ltd）。

宠物会在页面上走动、沿元素边缘攀爬、坐在卡片顶边、探头看输入框，可拖拽抛掷，也可关闭。

## 三条不能破的约束

改任何东西之前先读这三条。它们不是风格偏好，是这个项目存在的理由。

### 1. 禁止瞬移

**所有自主位置变化必须是连续的 walk / climb / fall 位移段。** 代码里不存在 `setPosition(target)` 这类兜底。

实现方式：

- 图节点是「表面上的采样点」，不是表面本身。只有同一 x 上的两点才能靠 walk / climb 连起来
- 同表面：线性链 walk
- 上方 → 下方：fall（重力积分）
- 下方 → 上方：climb，在源/目标表面都能落脚的同一 x 上**竖直**攀爬（`graph.ts` 的 `ensureNode` 在两侧插端口节点）。不要退回「从任意源节点斜着爬到目标边缘」——横移几百像素、时长却只按 dy 算，就是用户报的「斜着走」
- 左右视口边缘：整条可攀爬的墙
- 不可达的目标**直接放弃**（进 30 秒黑名单），不是「想办法挪过去」

**唯一写明的例外**：`prefers-reduced-motion` 用户拖拽松手后直接落地面（写在 `docs/api.md`）。

滚动 / 缩放 / 结构变化一律不瞬移：`pet.ts` 不在这些路径上直接改 `#y` 去对齐支撑面——那正是用户第二轮否掉的「滚动后又瞬移到对应位置」。滚动后的正确流程：

1. 滚动中原地待命，停掉正在走的路径（走着的腿停在原地；空中的腿等 settle 时从当前高度 fall 到落点）
2. 停下 120ms（`Invalidation` 的 settle 防抖）后确认站位：不在任何表面上就从当前位置连续 fall 到下方最近落点
3. 等页面过渡动画稳定（`RELOCATE_DELAY_MS` 700ms；kkl.ltd 作品卡揭示是 translateY 16px / 700ms，动画中途量到的表面高度是旧的，按它规划会落到旧高度）
4. 重探世界、重建图，`Brain.pickRelocationTarget` 挑一个**新**位置（附近可见表面 / 地板另一段；排除当前与滚动前所在表面），再用正常 walk / climb / fall 走过去

缩放/结构/路由变化只处理站位（不在表面上才落回），不强制换位置。内部可滚动容器的滚动不算页面滚动（两端都只认 `e.target === document` 的 scroll）。

`src/core/pet.ts` 的 `#tick` 里有防退化断言：任何一帧的单帧位移超过物理上限就报 `PET_E_TELEPORT`。这条断言抓到过真实的 bug（climb 到顶时横移 28px）。它只看 runner 的位移段；其余路径不允许直接改坐标（只有「已贴着落点 ≤1px」的贴地修正）。

状态机：一条路径可能连续换腿（walk → climb → fall → walk），状态表必须允许这些互转、允许从 sit/peek/wave/sleep 被叫起来、允许任意状态落/掉；同一个状态重复 `set` 要静默忽略（tick 每帧都在设）。以前表太窄，出现「sit 状态在往下掉」「fall 后卡在 fall clip」和几千条非法转移告警。

### 2. 样式不能靠 `<style>` 或内联 style

宿主页的 CSP 可能是 `style-src 'self'`（kkl.ltd 就是）。所以：

- CSS 在构建期被 esbuild 的 text loader 内联成字符串（`src/core/styles/pet.css`）
- 运行时 `new CSSStyleSheet().replaceSync(css)` + `shadowRoot.adoptedStyleSheets` 注入 shadow root
- 动态值只用 `el.style.*`（CSSOM）和 `el.animate()`（WAAPI）——这两者不受 CSP 限制

`src/core/render/host-el.ts` 里 `adoptStyles()` 有三级降级：adopted → 同源 `<link>` → `<style>`。**不要为了方便直接插 `<style>`**，那会在 kkl.ltd 上直接失效。

### 3. 不碰用户的表单

`peek` 只站在输入框边框上、探个头。**绝不 focus、绝不写入 input。** 验收脚本 `tools/verify-behavior.mjs` 里有断言：`input.value` 与 `document.activeElement` 全程不变。

## 架构

```
src/
├─ entry/site.ts        站内壳（推导资源基址 / 持久化 / Alt+P / 页脚入口）
├─ entry/extension.ts   MV3 content script 壳
└─ core/
   ├─ pet.ts            编排器，全库唯一跑 rAF 的地方
   ├─ machine.ts        表驱动状态机（非法转移会拒绝并 warn；同状态重复 set 静默忽略）
   ├─ brain.ts          行为决策（加权随机 + 冷却 + 失败黑名单）
   ├─ animator.ts       clip 播放与优先级
   ├─ world/probe.ts    家具探测（DFS + 剪枝 + 预算 + 包含去重；只收顶边在视口内的表面）
   ├─ world/world.ts    表面集合、地面、左右墙、落点查找；重探按元素保留 surface id
   ├─ nav/graph.ts      采样点 + 攀爬端口节点 + 有向边（walk / climb / fall）
   ├─ nav/dijkstra.ts   最短路径（代价单位 ms，不是 px）
   ├─ nav/plan.ts       边序列 → 位移段，合并连续 walk
   ├─ nav/exec.ts       位移段执行器（严格连续，段末精确对齐）
   ├─ render/           六层 DOM、sprite 偏移、尘土、调试叠层
   ├─ input/drag.ts     pointer 拖拽 + 抛掷
   ├─ skin/             manifest 协议、校验、注册表
   └─ host/             Host 抽象（两壳唯一差异点）
```

**两壳的唯一差异在 `host/`**：资源 baseURL、持久化（localStorage / chrome.storage.sync）、路由钩子。core 100% 共用。

产物是 **IIFE**：MV3 的 `content_scripts` 不支持 `type:"module"`，这是两壳能共用一份产物的前提。运行时零依赖。

## 常用命令

```bash
npm install
npm run build                  # dist/site + dist/extension
npm run build:dev              # 不压缩 + inline sourcemap
npm run typecheck

npm run serve                  # 带真实 CSP 的测试台 → http://127.0.0.1:5180/
                               # 加 ?pet-debug 看世界叠层（表面/端口/路径）
node tools/serve-web.mjs 5181  # kkl-web 的带 CSP 预览

node tools/verify.mjs http://127.0.0.1:5180/ out.png 1440 900
node tools/verify-nav.mjs      # 导航、路径、零瞬移
node tools/verify-behavior.mjs # 15 秒自动行为 + 拖拽 + 表单安全
node tools/verify-site.mjs     # 三档宽度 + Alt+P + 持久化
node tools/verify-scroll.mjs http://127.0.0.1:5181/  # 滚动后自己找新位置/竖直攀爬/打断/防瞬移（先起 serve-web）
node tools/verify-ext.mjs      # 装扩展实测（会弹真实浏览器窗口）

node scripts/sync-to-web.mjs   # 同步到 ../kkl-web/assets/pet/
```

## 素材怎么改

**不要手改 `skins/*/out/*.webp`**，那是 `tools/petkit` 生成的。

```bash
node tools/petkit/cli.mjs all              # ingest → procedural → qa → pack
node tools/petkit/cli.mjs procedural --only walk   # 只重做一个动作
```

动作骨骼在 `tools/petkit/steps/05-procedural.mjs` 的 `MOTIONS` 表里，每个动作是一个 `fn(i, n)` 返回 `{rotate, scaleX, scaleY, dx, dy}`。全部是刚体变换——**不做肢体再articulation**，这是画风一致的前提。

QA 会检查脚底漂移，阈值按动作区分（`07-qa.mjs` 的 `LIMITS`）。改完一定要跑 `qa` 并看 `out/_contact/<action>.png`（带红线基准）。

素材规格：324×324@2x，锚点 (162, 300)，角色高 258，11 个动作约 924KB。

### 关于 AI 生成

`docs/assets.md` 里有完整实测记录。结论是：**多视角一致性是当前图像模型的硬边界**，两张 AI 侧身图都因为比例/五官漂移而不可用，所以首批素材改成程序化。`03-plan.mjs` + `actions/*.actions.json` 是 AI 通道的接口，接回来时在 `04-normalize` 补归一化。

## 常见陷阱（都踩过）

| 症状 | 原因 | 修法 |
| --- | --- | --- |
| 走路时脚底上下抽 10px | 旋转给图像加了透明边，按图像边界对齐 | 旋转后重量 alpha 包围盒、裁透明边、按内容底边对齐（`lib/image.mjs` 的 `composeFrame`） |
| 用 `--only` 后其他动作消失 | `pack` 覆盖了 `manifest.clips` | 已改成合并写入 |
| 发布包里多 700KB | `copySkins` 把 `out/_contact` 也复制了 | `build.mjs` 里有 filter 排除 |
| 服务器上旧文件删不掉 | install 脚本只覆盖不删除 | 手工 `rm -rf` |
| 首屏出现两只鸟 | 宠物初始位置与主站海报同侧 | 改成底部中偏右（`viewW * 0.72`） |
| 窄屏宠物压住正文 | 162px 在 390 屏上占 1/4 | `displayHeight = min(162, innerWidth * 0.24)` |
| 走路像斜着滑 | 攀爬边从任意源节点连到目标边缘，dx 可达几百像素，时长却只按 dy 算 | 只在两侧都能落脚的同一 x 插端口节点，竖直 climb；exec 时长也兜底计入 dx |
| 滚动后原地不动 / 半空冻结 / 莫名掉落 | 结构重探换了新 surface id，宠物 `#surfaceId` 失效；`onFinished` 用旧坐标 `supportAt` 猜表面 | `World.refresh` 按元素复用 id；`onFinished` 用 `snap.surfaceId`；滚动后确认站位（不在表面上就 fall），再自己挑新位置走 |
| 坐着/走路时错播 fall，告警刷屏 | 状态表没覆盖多腿序列与 sit 起身；同状态 set 也报非法 | 允许 walk/climb/fall 互转、任意状态 fall/idle；同状态静默 |
| 滚动时宠物一小段一小段被拽 | 100ms 节流对齐，滚动过程中反复改 y | 改成 120ms settle 防抖；滚动中停腿待命；停下后先落位/等动画稳定，再自己走 |
| 滚动后「一跳」对齐到原卡片新位置 | 为修「原地不动」在 settle 时直接 `#y = support.rect.y` | 这是瞬移，用户否掉：改成 `Brain.pickRelocationTarget` 挑新位置 + 正常 walk/climb/fall 过去 |
| 落到旧高度、嵌在卡片顶上几像素 | 揭示动画（translateY 16px/700ms）中途量表面并规划路径，到达时表面已移走 | settle 后等 `RELOCATE_DELAY_MS` 再重探/重建图/挑目标；`verify-scroll` 会查终点是否真在元素顶边 |
| 滚动内部表格也触发宠物换位置 | capture scroll 把内部容器滚动也当成页面滚动 | `Pet` 与 `Invalidation` 都只处理 `e.target === document` 的 scroll |
| 宠物爬到屏幕外 | 探测放进顶边已滚出屏幕上方的元素（y 为负） | probe / sync 只收顶边在 `[0, viewH)` 的表面 |
| 滚动中行走被无关 DOM 变动打断 | 结构刷新（哪怕只是别的元素改 class/style）也当成几何变化停腿 | `refreshWorld` 只刷新世界/图，不打断走路；只有滚动/缩放 settle 才停腿；停腿后由滚动流程接管 |

## 约定

- **提交按文件加**，别 `git add -A`
- 代码与素材分开提交；换素材时 message 写清楚哪个动作、多少帧、改了什么参数
- `dist/` 不入库（`npm run build` 可重建）
- `skins/*/out/*.webp` **要**入库——它是设计资产，换一版 sharp 重跑像素就变了
- `skins/*/src/{normalized,gen}` 不入库，可从 `src/raw/base.png` 重新生成
- 中文文档、中文提交信息

## 还没做的

- 扩展的 popup UI（开关 / 皮肤切换 / 本站禁用），现在只能靠 Alt+P 与 API
- MV3 里给页面世界暴露 API（需要 `chrome.scripting.executeScript({ world: 'MAIN' })` 注入桥接）
- 按站点禁用（`disabledHosts`）
- `climb` 的手臂动作帧
- 第二只皮肤（换皮肤流程见 `docs/assets.md`，但还没有实跑验证）
