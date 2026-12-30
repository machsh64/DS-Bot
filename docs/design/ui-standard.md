# DS Bot UI 设计标准

适用于 `ds-bot/src/client/` 与 `app/ui/src/` 中的全部桌面与插件界面。具体色值、字号、圆角、图层、弹簧数值与组件导出均以代码为唯一真相（`themes.js`、`inks.js`、`motion.js`、`ui/layers.js`、`ui/index.js`），静态门禁由 `npm test` 与 `npm run lint` 自动执行（`style-debt`、`ui-architecture-guard`、`composer-slot-guard`、`ui-standard-guards`、`i18n`、`oxlint`）。本文件只保留静态检查无法替代的设计判断。

## 1. 设计原则

1. **一个表面在变形**：状态切换尽量让同一表面平滑变形（参考顶部胶囊 `DynamicIsland`、用量页与设置窗 `LiquidSurface`），不要旧元素突兀消失、新元素突然出现。
2. **形状只用弹簧**：尺寸、位置、圆角变化用 `motion.js` 弹簧常量；固定时长（`.12s`–`.22s`）只用于颜色与透明度。
3. **有进就有出**：弹层、对话框、菜单关闭时用 `useLinger` 播退场，不直接卸载；关键帧只动独立 `translate` / `scale`，不覆盖 `transform`。逐帧动画仅动合成属性，唯一例外是设置窗 `ui/liquid.js`（脱离文档流并用 `contain:layout` 隔离，内容只按最终宽度排版一次）。
4. **没事就安静**：界面与头像只在状态变化或交互时动；无限循环动画交由 `motion-rest.js` 在隐藏或 30s 静置时暂停；JS 动画启动前检查 `reducedMotion()` / `reducedEffects()`。
5. **内容等表面到位**：变形期间内部不重排，大块内容到位后渲染；切页走 View Transition（弹簧 `SPRING_TAP`）保持旧页直达新页就绪，不闪白或出「Loading…」。设置窗为一个输入框展开同一块玻璃，详见 [2026-12-18-settings-intent.md](../plans/2026-12-18-settings-intent.md)。
6. **原件复用优先**：全部交互面必须组合 `ds-bot/src/client/ui/index.js` 唯一载体（`DeepView` / `DeepViewRow`、`DynamicIsland`、`Dialog`、`LiquidSurface`、`Slider`、`PopoverMenu` / `HoverTip`、`controls.js`、`LAYER`），严禁新造平行卡片、输入框上方状态 Dock 或私有弹窗壳。

## 2. 交互质感、省略与零布局偏移

- **悬停意图与热切换**：按视觉体量复用 `HOVER_TIMING` + `createHoverGroup` + `useHoverIntent` / `HoverTip`（轻提示 `380ms`、资料卡 `450ms`、大预览 `720ms`；组内 `0ms` 热切并清退旧提示，离开冷却重置）；可移入浮层在触发器与浮层缝隙加透明桥接区；触屏（`noHover()`）禁用悬停浮层。
- **浮层避让与滚动渐隐**：菜单走 `PopoverMenu` / `SelectMenu` 自动翻边与限高滚动；可滚动内层接 `useScrollFade`（`data-fade` / `data-fade-x`），遮罩只加在内层滚动容器，绝不加在带边框/圆角/阴影的外壳上。
- **字号取整数像素**：界面文字用 `11 / 12 / 13 / 14 / 15px` 阶梯（标题另用 `16 / 22px` 一类大号），不写 `12.5px` 这样的半像素档（`ui-standard-guards` 拦截；10px 以下的计数角标除外）。分组标题与其下内容的间距小于与上一组的间距。
- **智能省略**：路径、带版本号文件名、长密钥等靠末尾区分的字符串使用 `MiddleEllipsis`（保留复制/搜索/读屏完整原文）；单行省略的 Flex 子项声明 `min-width: 0`；精确数字用 `tabular-nums` 不截断末位。
- **零布局偏移（Layout Shift）**：① 先占位再出现（图片/头像预设尺寸）；② 同位同尺寸；③ 异步状态按钮（如 `Check for updates` → `Checking…`）用 `useStableBusyWidth` 锁进入 `busy` 时的最小宽度，空闲态释放；④ 必要结构变化走弹簧过渡。
- **克制图标微动**：默认静止；严禁在菜单、导航栏或紧排工具栏（`.bt-tools`）里做孤立微动，仅对无邻居干扰的独立主动作按钮按纯 CSS 零过冲微动启用并门控 `hover: hover`、`prefers-reduced-motion`、`data-bt-effects` 与 `:not([data-spinning])`。
- **视觉克制**：一屏大面积强调色不超过两处；浮起表面用 `.5px var(--bt-line-2)` 发丝边，平面卡片用 `1px var(--bt-line)`（设置窗内由 `settings-look.js` 统一去卡片边框，新页面沿用 `.bt-set-card` / `.bt-set-row` 不自画框）；危险操作用 `--bt-danger`，放菜单末尾加分隔线，不可逆操作须经 `Dialog` 二次确认。

## 3. Bot 形象与状态动画

- 3D 模型在 `avatar/models.js`，由 `ds-bot/dev/characters.mjs` 烘焙平面图，不手改烘焙数据，不含第三方原型。
- **仅靠动作可辨状态**：不为工作状态加文字角标，每个状态在小尺寸（18px）也须有可区分的身体节奏（`avatar-motion.test.js`）；身体转身不超过 `5°`（转圈除外），避免剪影露侧。
- 新动作在 `avatar/clips.js` 与 `states.js` 加多轨片段，不写 CSS 关键帧。

## 4. 文案、术语与多语言

- **只写用户需要的信息**：不把内部实现、计划或过程词（「马上」「下个版本」）写进界面；设置项默认不加说明文字，确有必要时仅写一句中性描述，不比较选项。
- **更新日志**：`release-notes.json` 面向普通用户、说人话、一屏读完（由 `build-release-notes.mjs` 校验字数、句式与禁词）。
- **源文案**：英文 sentence case，按钮动词开头不加句号，一律走 `t()` 并补齐全部 7 种非英文语言（`i18n.test.js`）。
- **统一术语**：`Bot` → `Bot` · `Main Bot` → `主 Bot` · `Group chat` → `群聊` · `Group admin` → `群管理员` · `DSH Agent` → `DSH Agent` · `Memory` → `记忆` · `Connectors` → `连接器` · `Extensions`（插件和连接器）→ `扩展` · `Scheduled tasks` → `定时任务` · `Usage` → `用量`。

## 5. 可访问性

- 可点击区域不小于 `28 × 28`；图标按钮必具 `aria-label`；菜单 `role="menu"`、对话框 `role="dialog"` + `aria-modal`、开关 `role="switch"` + `aria-checked`、分段控件 `role="group"` + `aria-pressed`。
- `Esc` 只关闭最上层浮层（遵循 `ESCAPE_PRIORITY`），`Tab` 顺序与视觉一致，`:focus-visible` 显示 `2px solid var(--bt-accent)` 焦点环，强调色上的文字和图标一律用 `--bt-accent-ink`。
