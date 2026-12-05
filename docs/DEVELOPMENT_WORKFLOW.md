# OhmWatch 开发与分支管理规范

本规范适用于 **v0.7.0（Phase 2 / Phase 3）及后续版本** 的日常开发与 Codex / AI 助手协作。

---

## 1. 双主干分支结构

```text
main (默认稳定分支 · 仅存放已验收稳定版本与正式 Tag，如 v0.6.1)
  │
  │  从稳定基线维护唯一长期开发分支
  ▼
feat/v0.7.0-agent-core
  │
  ├── Phase 1 收尾与兼容测试
  ├── Phase 2 开发与测试
  ├── Phase 3 开发、集成测试与 Code Review
  ▼
Pull Request (目标: main · 需 CI 全绿 + 人工 Review)
  │
  ▼
main (合并并打正式版本 Tag，如 v0.7.0)
```

- **禁止直接在 `main` 上开发或直推未审查代码。**
- 后续版本按同等模式从 `main` 切出单一长期开发分支，完成后通过 Pull Request 合并回 `main`。

---

## 2. 开发前置核对（人工与 Codex 均适用）

1. 确认当前分支：`git branch --show-current` 必须为 `feat/v0.7.0-agent-core`（不得在 `main` 上直接改动）。
2. 同步远端状态：`git fetch origin` 与 `git status -sb`。
3. 提交前门禁：
   - `npm test` 必须 100% 通过（0 fail，0 skipped）；
   - `git status --short` 与 `git diff --stat` 人工复核，确认无 `.env`、无真实 API Key、无本机绝对路径、无大型临时文件。

---

## 3. 严格禁止的操作

1. 禁止 `git reset --hard`
2. 禁止 `git clean -fd`
3. 禁止 `git push --force` / `git push -f`
4. 禁止删除或改写已推送的历史提交
5. 禁止未经确认删除远程分支或直接合并未验证代码到 `main`
