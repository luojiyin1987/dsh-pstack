# DSH pstack

[English](README.md) · **中文** · [文档](docs/README.md)

DSH pstack 将 Lauren Tan 的 pstack 工作方法带到 DeepSeek Harness。你可以用 `/pstack` 排查缺陷、委派编码并评审结果。任务涉及多个模块时，主 Agent 可以在同一工作目录中调度多个会话。

- **模型分工**　为五个角色指定模型和推理强度，也可以使用强、中、弱三档模型池。预检会检查哪些模型路由可用。
- **多 Agent 讨论**　并排查看各个 Agent 的进展和结论，也可以开启人工确认，选定方案后再继续。每阶段人数上限可设为 1–5 人，默认 3 人。
- **多会话协作**　最多同时运行 8 个工作会话，默认上限为 4 个。每个子会话都能独立开展多 Agent 讨论，只有父会话可以调度其他会话。
- **交付验证**　研究代理以只读方式工作。可选的 Codex 或 Cursor CLI 独立评审会对照任务启动时的模块状态检查改动，父会话负责整体验证。
- **项目快捷动作**　在工作区放一份 `pstack.actions.json`，把打包、测试或推送命令变成输入框上方的快捷按钮，支持确认和输出显示。

## 安装

在 Harness 中打开 **插件 → 添加插件**，输入以下 GitHub 来源。

```text
github:zzalancelot/dsh-pstack#main
```

确认安装并启用，按宿主提示重启。在 **插件 → DSH pstack** 中配置角色、本地 CLI 和独立评审。命令行安装与更新方式见[安装指南](docs/GUIDE.zh.md#安装)。

**子模型自动授权默认开启。** 在支持的宿主上，pstack 会尝试开启子代理选模，并将通过校验的原生模型加入宿主授权列表。这项设置对所有会话生效。关闭“自动开启子代理选模并授权配置模型”后会停止同步，保留已有授权。详见[入口授权](docs/GUIDE.zh.md#入口授权)。

## 开始任务

```text
/pstack 复现导出异常，交给编码角色修复，然后运行回归测试。
```

角色配置用于指导委派，配置后不会自动启动子代理。选择 `inherit` 可跟随当前会话模型。输入 `/pstack-off` 可退出工作流程，在同一对话中继续交流。

## 项目快捷动作

在工作区根目录添加 `pstack.actions.json`（或作为回退的 `.pstack/actions.json`），输入框上方就会出现快捷动作按钮。动作既可以是一条明确配置的 Shell 命令，使用当前会话的工作目录和沙箱策略执行；也可以是一段通过输入框发送给当前会话的 prompt。第三种 `remote-package` 动作会在宿主侧通过 DSH 远程插件直接跑完「构建 → 下载 → 部署」整条流水线，不向可见对话发送任何消息。`confirm` 默认为 `true`。

```json
{
  "actions": [
    {
      "id": "build",
      "label": "打包",
      "description": "构建当前项目",
      "command": "npm run build",
      "confirm": false
    },
    {
      "id": "push",
      "label": "推送",
      "command": "git push",
      "confirm": true
    },
    {
      "id": "package",
      "label": "打包",
      "prompt": "使用项目的打包 skill 并回报结果。",
      "confirm": false
    }
  ]
}
```

配置最多 8 个动作，支持 `id`、`label`、`command` **或** `prompt`，以及可选的 `description`、`cwd`、`timeoutMs`（1000–600000）和 `confirm`。`remote-package` 动作改为使用 `bundleCommand`、`bundleName`（`{sha8}` 模板）、`buildMessage`、`deployCommand`（`{localPath}` 模板）、包含 `backend`、`hostId`、`workspaceId`、`sessionId` 的 `remote` 对象，以及可选的 `waitMs`（10000–1200000，默认 600000）。命令与 `remote-package` 动作的结果显示在输出面板中；prompt 动作走正常的对话发送路径。无效条目会被静默跳过。没有配置文件、动作列表为空或没有有效动作时不显示这一行。修改文件后刷新页面即可重新读取。

项目技能也会自动出现为快捷按钮。工作区 `.dsh/skills`（优先级较低的 `.agents/skills`）下可被用户调用的技能——无论是 `<name>/SKILL.md` 打包形式还是扁平的 `<name>.md` 文件——都会依据 frontmatter 里的 `name`、`description` 以及第一个 `#` 标题生成一个按钮。点击技能按钮会向输入框写入 `/<name>` 并提交，通过 DSH 命令路径调用该技能，而不是走宿主执行路由。

你也可以在输入框用 `/pill` 技能创建 pill：`/pill [<作用域>] <label> <预期的用法或作用>`，其中 `<作用域>` 为 `全局`/`global` 或 `工作区`/`workspace`（默认 `工作区`）。该技能会检查当前工作区并保存可复用动作，优先选择不消耗模型 Token 的本地命令；只有没有安全命令能完成目标时才使用 prompt。工作区 pill 保存到已存在的 `pstack.actions.json`；若只有 `.pstack/actions.json` 则更新它；两者都没有时新建根目录的 `pstack.actions.json`。`全局` pill 保存到共享的全局存储（`$DSH_HOME/pstack/actions.json`，回退到 `~/.dsh/pstack/actions.json`），并出现在每个工作区，除非该工作区存在同 id、同名或同命令/prompt 的本地 pill 或已发现技能，此时以本地定义为准。新 pill 默认一键执行（`confirm` 为 `false`），之后可编辑 JSON 调整。

## 跨模块协作

[多会话任务模式](docs/GUIDE.zh.md#多会话任务模式)默认关闭。在父会话进入 `/pstack` 后，打开输入框旁的状态菜单，启用 **多会话任务模式**，然后发送下面的需求。

```text
把订单和库存模块分给两个独立会话，并行运行各自的单元测试。
两个模块共用一个预发布数据库，请安排它们轮流做集成测试。
最后一起验证两个模块，列出尚未解决的问题。
```

写入范围重叠或未指定时，子会话会依次执行。对于数据库、许可证席位、设备等[独占资源](docs/GUIDE.zh.md#独占资源轮换)，主 Agent 可以安排各会话只在需要时占用。面板显示当前占用、排队人数、峰值和利用率。调度范围限于同一父会话管理的任务，外部进程和通用 Shell 命令可能绕过限制。

任务派工非阻塞：连续提交多个需求即可各自派生独立会话，无需等待前面的子会话完成。编辑同一文件的任务用 `preemptiveFiles` 标记该文件，仅编辑步骤通过文件租约串行。用 `pstack_task_batch` 查看批次汇总并收口；正常的 `pstack_verify` 仍是独立评审入口。

## 文档与开发

- [使用指南](docs/GUIDE.zh.md)介绍设置、协作与交付。必需的评审证据缺失或过期时，收尾结果为 `NOT_VERIFIED`。
- [兼容性](docs/COMPATIBILITY.md)列出 DSH 0.3 的验证范围和历史 0.2 接口约定。
- [验收说明](docs/ACCEPTANCE.md)提供可复跑的宿主与浏览器检查步骤。
- [开发说明](docs/DEVELOPMENT.md)介绍如何用 `npm run check` 检查项目、用 `npm run check:pack` 验证安装包。

## 许可

[MIT](LICENSE)。上游 pstack 版权归 Lauren Tan，归属说明见 [NOTICE](NOTICE)。
