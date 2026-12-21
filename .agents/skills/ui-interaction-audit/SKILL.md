---
name: ui-interaction-audit
description: 按 DS Bot UI 设计标准对前端界面做工程化交互巡检与就地打磨：先读代码诊断悬停意图、浮层避让、智能省略与滚动渐隐、布局偏移、CJK/多语言排版、图标微动与统一载体合规，按频次和成本排序后在现有共享组件与 token 上就地修复。触发词：UI 巡检、交互审查、界面打磨、布局抖动、悬停防误触、文字截断、多语言排版检查。
---

# DS Bot UI 交互巡检

目标：在静态单测门禁（`style-debt`、`ui-architecture-guard`）之外，系统排查并就地修复 AI 或多人迭代中最容易引入的**交互质感退化**，让界面在窄窗、长数据、8 种语言与明暗双主题下保持稳定克制。

所有设计红线与参数以 [docs/design/ui-standard.md](../../../docs/design/ui-standard.md) 为准。

**硬边界**：
- 先诊断、列清单，再按确认范围在**现有共享载体与 token** 上就地修复；原本放得下、没问题的区域保持原样。
- 只复用 `ds-bot/src/client/ui/` 唯一交互载体（`DynamicIsland`、`DeepView` / `DeepViewRow`、`Slider`、`Dialog`、`PopoverMenu` / `HoverTip`、`controls.js`），严禁新造平行卡片、私有外壳、输入框上方挂载点或新增第三方 UI 依赖。
- 严禁调高 `style-debt.json` 或 `ui-architecture-debt.json`。

## 1. 先读代码再诊断

拿到目标页面、组件或 PR diff 后，先按以下 7 个维度逐项读代码排查（重点检查最窄窗口、真实超长路径/密钥/名称、异步 loading 中间态、以及德/法/中文译文长度）：

| 维度 | 检查什么 | 标准落点与判定 |
|---|---|---|
| **1. 悬停意图与防误触** | 是否用写死短延时（< 250ms）触发大浮层？同组工具栏/列表行切换是否每次重等、跨缝叠层或上下抽动？触发器与可交互浮层间缝隙是否断触？ | 复用 `createHoverGroup` + `useHoverIntent` / `HoverTip`（`ui/hover.js`）：轻提示 `380ms`、资料卡 `450ms`、大预览 `720ms`；同组带 `65ms` 跨缝宽限、`0ms` 热切换（`data-warm` 无弹跳）并清退旧提示残影保证同时最多 1 个提示；离开组 `400ms` 冷却；可移入浮层加透明桥接伪元素（外框 `overflow: visible`）与 `200–280ms` 缓冲；触屏 `noHover()` 禁用 |
| **2. 浮层避让与滚动渐隐** | 浮层靠近视窗边缘或长列表底部是否裁切？限高可滚动菜单/列表、横向可滚动标签栏是否缺少截断提示？ | 菜单走 `PopoverMenu` / `SelectMenu`，视窗安全区翻转 + 限高滚动 + 外部滚动收起；可滚动内层接 `useScrollFade`（`ui/scroll-fade.js`，`data-fade` / `data-fade-x`），遮罩只加在内容滚动层，绝不加在带边框/圆角/阴影的外壳上 |
| **3. 智能省略与信息保留** | 长文件路径、版本号文件名、密钥名、ID 是否一律末尾 `...` 裁掉真正区分彼此的后缀？Flex 子项省略是否失效？ | 路径与标识符改用 `MiddleEllipsis`（`ui/controls.js`），保持复制/搜索/读屏为完整原文；所有单行省略 Flex 子项确认具备 `min-width: 0`；精确数值（金额、计数、日期）优先等宽或简写，不截断末尾数字 |
| **4. 零布局偏移（Layout Shift）** | 异步按钮文案切换（`Check for updates` → `Checking…`）是否回缩挤压相邻按钮？媒体/附件/头像加载前是否塌陷？报错插入是否猛推整页？ | 遵循 4 原则：先占位再出现、同位同尺寸、少变化晚变化、必要变化走过渡；异步操作按钮用 `useStableBusyWidth` 以 `min-width` 锁定进入 `busy` 时的最小宽度（防回缩且不截断较长多语言译文），空闲态释放；动态数字一律 `tabular-nums` |
| **5. CJK 与多语言排版** | 标题/空状态是否尾行落单？中英混排是否粘连或行首引号未对齐？代码块是否被误伤？窄容器按钮是否意外折行？ | 标题与空状态 `text-wrap: balance`；正文/说明 `text-wrap: pretty; text-autospace: normal; text-spacing-trim: trim-start`；`pre`/`code`/`kbd`/`samp` 显式豁免 `text-autospace: no-autospace; text-spacing-trim: space-all`；按钮 `white-space: nowrap` |
| **6. 图标与克制动效** | 是否滥用循环动画、自写 `cubic-bezier` 或硬编码弹簧？是否在同一菜单、导航栏或紧排工具栏里出现孤立微动或小图标抖动？是否忽略 `reducedMotion` / `data-bt-effects`？ | 形状位移只用 `motion.js` 导出弹簧常量；图标纯 CSS 父级 `:hover` 微动（零过冲 `SPRING_SLIDE`）仅按独立无邻居干扰的直接动作按钮显式作用域启用，菜单、设置导航、命令面板与紧排消息工具栏 `.bt-tools` 保持图标静止；避开 `[data-spinning]` 并受 `hover: hover`、`prefers-reduced-motion` 与 `data-bt-effects` 门控 |
| **7. 统一载体与门禁** | 是否偷造裸控件/平行卡片/硬编码色值/非档位圆角/不合规则的 Hook 顺序？ | 全部归口 `ds-bot/src/client/ui/`；颜色只用 `--bt-*`；圆角仅用规范档位；浮层包在 `OverlayBoundary` 内 |

## 2. 输出诊断表（修复前）

按「高频暴露 × 改造成本」排序输出诊断清单：

```text
| 优先级 | 位置（文件:行） | 维度 | 现存问题 | 最小改造方案（复用载体/样式） |
```

原则：**先修共享层（`ui/`、`styles.js`、`icons.js`）让全站受益，再修具体高频业务页。**

## 3. 就地改造与验证

1. 按清单修改 `ds-bot/src/client/`，同步更新或补充单元测试（覆盖核心交互逻辑、边界与降级态）。
2. 在 `ds-bot/` 运行完整构建与门禁：
   ```sh
   npm run build
   node scripts/build-client.mjs --check
   npm run lint
   node --test --test-concurrency=2 test/style-debt.test.js test/ui-architecture-guard.test.js test/ui-carriers.test.js test/styles.test.js
   ```
3. 实机预览核查：明暗双主题 + 窄窗宽 + 条件态全部点亮，并对改动区域放大 **200%** 检查边缘渐隐、圆角边框完整性、文字对齐与微动手感。
4. 若新增或调整了通用设计规则，同步更新 [docs/design/ui-standard.md](../../../docs/design/ui-standard.md) 并在第 13 节登记决定。
