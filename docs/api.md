# 对外 API

站内版挂在 `window.KKLPet`，同时提供 `window.kklPet` 这个更短的控制入口。
扩展版跑在 content script 的隔离世界里，页面脚本拿不到（这是浏览器的隔离语义，不是缺陷）。

## mount

```js
const handle = KKLPet.mount({
  skin: "kkl-whitebird",     // 皮肤 id 或 manifest 对象
  scale: 1,                  // 相对 manifest.display.height
  zIndex: 2147483000,
  target: document.body,     // 挂载父节点
  reducedMotion: "auto",     // auto | force | off
  interactive: true,         // 是否允许拖拽
  debug: false,              // 世界叠层，等价于 URL 加 ?pet-debug
});
```

窄屏会自动收尺寸：`displayHeight = min(162, innerWidth * 0.24)`，否则 390px 的手机屏上会压住正文。

## handle

| 方法 | 说明 |
| --- | --- |
| `getState()` | `{ clip, frame, state, x, y, surface, reduced, surfaces, enabled }` |
| `diag()` | 探针耗时、表面数、图规模，验收用 |
| `walkTo(target)` | 走到选择器对应元素所在表面，或 `{x, y}` 点下方。返回 `{ok, code}` |
| `hide()` / `show()` | 隐藏 / 显示（不卸载） |
| `dismiss()` | 关闭并持久化，下次访问不再出现 |
| `summon()` | 唤醒并持久化 |
| `unmount()` | 完全移除 DOM、观察器、事件 |

```js
const r = await handle.walkTo(".card");
// 可达 → { ok: true }
// 不可达 → { ok: false, code: "PET_E_UNREACHABLE" }，宠物原地不动
```

`walkTo("body")` / `walkTo("floor")` 表示回到地面。

走位途中用户滚动页面时，这次调用会被打断并返回 `{ ok: false, code: "PET_E_UNREACHABLE" }`（宠物没有走到目标）；随后宠物会按滚动后的规则自己找个新位置（见「运行时约束」）。

## 事件

```js
const off = KKLPet.on("statechange", (e) => console.log(e));
off(); // 取消订阅
```

`ready` · `statechange` · `actionstart` · `actionend` · `navigatefail` · `dragstart` · `dragend` · `error`

## 其他

```js
KKLPet.skins();                    // ["kkl-whitebird"]
KKLPet.registerSkin(id, manifest);
KKLPet.version;                    // "0.1.0"
KKLPet.errors;                     // 错误码表
```

## 错误码

| 码 | 含义 |
| --- | --- |
| `PET_E_MANIFEST` | manifest 字段非法，信息里会指出具体字段 |
| `PET_E_NO_SKIN` | 皮肤未注册 |
| `PET_E_UNREACHABLE` | 目标不可达（正常结果，不是异常） |
| `PET_E_TELEPORT` | 防退化断言触发：出现了非连续位移 |
| `PET_E_ASSET` | 素材加载失败 |
| `PET_E_NO_FETCH` | 站内版受 `connect-src 'none'` 限制，不能远程拉 manifest |

## 站内版额外的入口

- 页脚「打开桌面宠物」链接（关闭后才显示）
- `Alt + P` 切换（宠物不进 tab 序，这是键盘用户唯一的开关）
- `window.kklPet.summon()` / `.dismiss()` / `.handle`

## 运行时约束

`prefers-reduced-motion: reduce` 下：

- 只播 idle 的第一帧（静态）
- 不发起自主移动
- 仍可拖拽，但松手后**直接落到地面、不播下落动画**——无障碍要求的「非连续」例外

其余自主移动（初始出现后的导航、走位、拖拽抛掷后的下落、滚动/缩放/结构变化后的落位与换位）都是连续位移。

滚动时不会瞬移，也不会「原地不动」：

- 滚动 **过程中** 原地待命；正在走的路径被打断（走的腿停在原地，爬/落的空中腿在停下后从当前高度 fall）
- 滚动停下（约 120ms）后先确认站位：脚下表面被滚走/移开就从当前位置连续 fall 到下方最近落点
- 等页面过渡动画稳定（约 0.7s）后，自己挑一个当前可见的新位置（附近元素顶边或地板另一段，避开当前和滚动前所在的表面），用 walk / climb / fall 走过去
- 缩放 / 结构 / 路由变化只处理站位（不在表面上就落回落点），不强制换位置
- 内部可滚动容器（表格、代码块等）的滚动不算页面滚动，不会触发

`prefers-reduced-motion: reduce` 下松手直接落地是唯一写明的「非连续」例外；滚动后仍是先 fall 回表面再换位置，不会瞬移。`tools/verify-scroll.mjs` 覆盖这些行为。
