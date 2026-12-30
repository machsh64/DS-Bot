---
name: issue-triage
description: 给 DS Bot 仓库的 Issue 和 PR 分诊：打类型、优先级、领域标签，判断关闭、追问、转讨论或留着做，并把结论写回 GitHub。
---

# Issue 分诊

标签体系与流程见 [CONTRIBUTING.zh.md](../../../CONTRIBUTING.zh.md#协作方式)。边界：只动标签、评论和关闭状态，不改代码或 Issue 正文，不合并 PR；带 `maintainer` 的条目只分诊、不下结论。

## 1. 取快照与回读校验

```sh
node .agents/skills/issue-triage/scripts/snapshot.mjs --out /tmp/triage
# 写回后回读校验（退出码 0 且输出 OK: 即全部合规）：
node .agents/skills/issue-triage/scripts/snapshot.mjs --verify
```

先读生成的 `digest.md`（按脚本打印的实际路径，Windows Git Bash 下 `/tmp` 会映射到 `%TEMP%`）再判断，不靠标题猜。

## 2. 分类与动作判断

- **类型**（`bug` · `enhancement` · `documentation`）：行为与 [docs/vision.zh.md](../../../docs/vision.zh.md) 或 [docs/plans/](../../../docs/plans/) 不一致才是 `bug`，否则 `enhancement`。
- **优先级**（`P0`–`P3`，每条唯一）：默认保留已有 P 标签（改判须在评论写理由）；`gh issue edit` 改优先级须同时 `--add-label` 与 `--remove-label`（严格区分大小写）。
- **领域**（`area/*`）：仅单一明确领域挂标；PR 不打类型与领域。
- **动作原则**：证据不够就留着做。
  - `dev` 已修未发版：不关，评论写明 PR 号（`Fixes #N` 仅在合入默认分支 `main` 时自动关闭）。
  - `main` 已发版 / 有守卫测试：`--reason "completed"` 关并附 PR/提交/测试证据。
  - 重复 / 上游 / `needs-info` 14 天无回复：`--reason "not planned"` 关并附依据（追问一次说明缺的具体信息与 14 天关闭规则）。
  - 提问类：列入清单请写权限成员在网页点 **Convert to discussion**（`gh` CLI 无此接口）。
  - 涉及方向/架构/已定设计：加 `maintainer`。

## 3. 评论与汇报

- 用 Issue 自身语言；中文评论先写 UTF-8 文件再用 `--comment-file` / `--body-file` 发；查重用全量 JSON 本地过滤（`gh --search` 对中文不可靠）。
- 关闭与追问执行前先列清单（编号、标题、标签、动作、证据）给请求人确认，执行后跑 `--verify` 复核。
