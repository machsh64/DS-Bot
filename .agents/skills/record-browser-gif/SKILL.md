---
name: record-browser-gif
description: 把浏览器 / Web 界面操作录成优化过的 GIF 并按需附到 PR：优先用当前浏览器工作流（支持 recordVideo 时录视频），用 scripts/encode_gif.py 编码校验，优先 gh --attach 发布。
---

# 录制浏览器演示 GIF

编码参数、错误校验与单测均内置在 `scripts/encode_gif.py`（运行 `python3 .agents/skills/record-browser-gif/scripts/encode_gif.py --help` 查看）。本文件只保留脚本无法替代的证据与发布纪律。

## 1. 证据真实性与隔离

- **录制与发布分开**：录制只写 gitignored 的 `.playwright-mcp/` 本地文件；仅当任务要求挂到 PR 时才执行发布，且绝不把 GIF 提交到 PR 分支或长期分支。
- **单次真实运行**：从该 PR 干净构建树启动服务（记录 `git rev-parse HEAD`），在隔离数据目录（`dev/bench.sh ... reset` 或一次性 `DS_BOT_HOME`）和隔离浏览器 context 里用真实 API / 真实回合录制；不拿 fixture/mock 冒充真实演示，不拼接不同运行的帧。结束必用 `dev/bench.sh ... stop` 停服务（勿用 `pkill -f`）。
- **无敏感信息**：绝不拍到密钥、token、个人数据或带凭证 URL。

## 2. 采集与编码关键坑

- Playwright 录像必须让 `viewport` 与 `recordVideo.size` 一致（否则缩成 800×800 模糊），且先 `await context.close()` 再 `await video.saveAs(...)` 确保落盘。
- 挑 3–6 个有意义状态，用唯一语义定位器等待，不用固定 `sleep` 等就绪；保留动画与滚动。
- 编码后亲自查看最终 `.gif`（不只看源帧）并核对 `git status --short` 仅在 ignored 目录；在 GIF 旁披露 commit SHA、录制条件、加速倍率与源区间。

## 3. 挂到 PR

- **优先 `gh --attach`**（需 `gh >= v2.99.0`、github.com、GIF ≤ 10 MB）：正文写与 `--attach` 一致的本地路径引用，挂上前一刻与挂上后均重读 PR 实时头确认未漂移，并验证线上 Markdown 渲染与图片 `200 image/gif`。
- **退回孤儿 assets 分支**（命名 `<series>-assets`）：仅当 `gh --attach` 不可用时，在临时浅克隆里追加提交（绝不 force-push 或改写历史），正文用 `?raw=true` blob URL，并用带认证请求校验 `200` 与校验和。
