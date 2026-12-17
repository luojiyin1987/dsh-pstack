## v0.70.2

**Keep submitting requests while your AI agents work in parallel.**

DSH pstack brings [Lauren Tan’s pstack](https://github.com/cursor/plugins/tree/main/pstack) to DeepSeek Harness. This first GitHub release introduces the workflow available in the published npm package.

### Highlights

- **Async development.** Hand off a request in Full mode and keep working in the parent chat. Track goals, pause workers, revise tasks and review approvals in the task center.
- **Model routing.** Assign models to five roles or choose from three model pools. Compare proposals and approve a Lite worker’s upgrade to Standard.
- **Shared workspaces.** Workers register their plans and file scopes before editing. Conflicting writes queue up. Workers can lease shared devices and test environments.
- **Independent acceptance.** A separate session checks the integrated result against the original requirements and runs automated checks. Defects with a known owner can go back for up to two repair rounds.
- **Project shortcuts.** Global Pills now appear before workspace Pills. Workspace actions take precedence on conflicts.

### Getting started

In DeepSeek Harness, open **Plugins → Add Plugin** and enter `ds-harness-pstack@0.70.2`. Enable it and restart if prompted.

Try `/pstack` for a single-session workflow. Turn on **Multi-session Task Mode** in the status menu for Full mode. For example, try this request.

> Split order handling and inventory into two sessions. Verify that a successful order deducts stock once and a failed order leaves it unchanged.

### 中文介绍

**同一个对话里连续提需求，多个会话并行开发，最后独立验收。**

- **持续接单**　父会话派单后就能接收下一条需求。在任务中心查看进度、暂停任务、修改需求或处理审批。
- **多模型协作**　配置五个角色和三档模型池，比较不同方案。Lite 工作会话经用户批准可以升级到 Standard。
- **资源协调**　先登记方案和文件范围，再申请写入权限。冲突的写入排队执行，设备和测试环境可按需轮换。
- **整体验收**　独立会话对照原始需求运行自动化检查。能定位到责任任务的问题，最多自动派回修复两轮。
- **快捷按钮**　全局 Pill 排在工作区 Pill 前面。同名时优先使用工作区配置。

在 DeepSeek Harness 打开 **插件 → 添加插件**，输入 `ds-harness-pstack@0.70.2`。启用后按提示重启。输入 `/pstack` 进入 Standard，在状态菜单开启 **多会话任务模式** 即可使用 Full。

[English guide](https://github.com/zzalancelot/dsh-pstack/blob/v0.70.2/docs/GUIDE.md) · [中文指南](https://github.com/zzalancelot/dsh-pstack/blob/v0.70.2/docs/GUIDE.zh.md) · [npm](https://www.npmjs.com/package/ds-harness-pstack/v/0.70.2)

Thanks to [Lauren Tan (@poteto)](https://x.com/poteto) for creating pstack and inspiring this project.
