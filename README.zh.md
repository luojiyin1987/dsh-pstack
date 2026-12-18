# DSH pstack

<p align="center">
  <a href="README.md">English</a> · <strong>中文</strong>
</p>

<p align="center">
  <a href="docs/README.md"><img src="https://img.shields.io/badge/%E6%96%87%E6%A1%A3%E4%B8%AD%E5%BF%83-1677BA?logo=googledocs&amp;logoColor=white" alt="文档中心"></a>
  <a href="docs/GUIDE.zh.md"><img src="https://img.shields.io/badge/%E4%BD%BF%E7%94%A8%E6%8C%87%E5%8D%97-536DFE?logo=readthedocs&amp;logoColor=white" alt="使用指南"></a>
  <a href="https://github.com/zzalancelot/dsh-pstack/issues"><img src="https://img.shields.io/badge/%E9%97%AE%E9%A2%98%E5%8F%8D%E9%A6%88-23845B?logo=github&amp;logoColor=white" alt="问题反馈"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/ds-harness-pstack"><img src="https://img.shields.io/npm/v/ds-harness-pstack?logo=npm&amp;logoColor=white&amp;color=CB3837" alt="npm 最新版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF-MIT-1677BA" alt="MIT 许可证"></a>
  <a href="https://github.com/zzalancelot/dsh-pstack/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/zzalancelot/dsh-pstack/ci.yml?branch=main&amp;label=CI&amp;logo=githubactions&amp;logoColor=white" alt="持续集成状态"></a>
  <a href="https://www.npmjs.com/package/ds-harness-pstack"><img src="https://img.shields.io/npm/dm/ds-harness-pstack?color=20A77B&amp;label=%E6%9C%88%E4%B8%8B%E8%BD%BD%E9%87%8F" alt="npm 月下载量"></a>
</p>

DSH pstack 将 [Lauren Tan 的 pstack 工作方法](NOTICE)带到 DeepSeek Harness。你可以在一个会话中用 `/pstack` 排查缺陷、比较方案、评审修复结果。需求涉及多个模块时，父会话可以把工作分给独立会话，派单后继续接收新需求。

[安装](#安装) · [选择模式](#选择模式) · [跨模块协作](#跨模块协作) · [并发与审批](#并发与审批) · [项目快捷动作](#项目快捷动作)

## 安装

在 DeepSeek Harness 中打开 **插件 → 添加插件**，输入以下 npm 包名和版本号。

```text
ds-harness-pstack@0.70.2
```

安装并启用插件，按宿主提示重启。在 **插件 → DSH pstack** 中配置模型，也可以选用 Codex 或 Cursor CLI 进行独立评审。命令行安装与更新方式见[安装指南](docs/GUIDE.zh.md#安装)。

## 选择模式

| 模式 | 如何进入 | 工作方式 |
| --- | --- | --- |
| **Lite** | 保持 pstack 关闭，或输入 `/pstack-off` | 普通会话沿用 DSH 原有流程。受父会话调度的 Lite 工作会话自行完成任务，不能委派 Agent。 |
| **Standard** | 输入 `/pstack`，保持多会话模式关闭 | 在当前会话内按阶段组织 Agent 调研、开发和评审。 |
| **Full** | 父会话进入 `/pstack` 后，在输入框旁的状态菜单开启 **多会话任务模式** | 父会话将任务派给同一工作区的独立会话，最后由独立验收会话检查集成结果。 |

### 开始任务

```text
/pstack 复现导出异常，交给编码角色修复，然后运行回归测试。
```

你可以为五个角色分别指定模型和推理强度，使用强、中、弱三档模型池，或选择 `inherit` 跟随当前会话模型。预检会检查模型路由是否可用。角色配置用于指导委派，配置后不会自动启动 Agent。调研 Agent 以只读方式工作。

## 跨模块协作

先开启 [Full 模式](docs/GUIDE.zh.md#多会话任务模式)，再发送下面的需求。

```text
把订单和库存模块分给两个独立会话，分别运行单元测试。
下单成功时库存只能扣减一次，下单失败时库存应保持不变。
最后运行集成测试，列出尚未验证的情况。
```

```mermaid
flowchart TD
    P["父会话派单并保存回执"] --> N(["父会话可接收下一条需求"])
    P --> R["工作会话登记资源，冲突时排队"]
    R --> A["订单开发与自测"]
    R --> B1["库存开发与自测"]
    A --> V["独立验收会话执行跨模块测试"]
    B1 --> V
    V -->|通过| D(["验收完成"])
    V -->|缺陷可定位| F["定向修复，最多两轮"]
    F -->|重新验收| V
    V -->|证据不足或问题未解决| B["阻塞"]
```

工作会话按父会话分配的任务设计方案，修改前登记接口。方案不兼容时由父会话协调，需要时再申请[独占资源](docs/GUIDE.zh.md#独占资源轮换)。

所有必要任务通过后，独立的 Standard 会话对照原始需求和后续修订验收。根目录 `package.json` 中声明的 `test:integration` 和 `test:e2e` 都必须运行并通过。

**父会话显示“空闲中”，任务还在跑吗？** 父会话空闲时，工作会话仍可继续执行。打开输入框旁状态菜单里的 **任务与审批中心**，展开任务即可查看模式、写入范围、阻塞原因和测试结果。仅凭 DSH 的“子智能体”计数无法判断正在运行的独立工作会话数量。

## 并发与审批

在 **插件 → DSH pstack → 多 Agent 协作** 中，两个上限分别控制不同层级。

| 设置 | 控制范围 | 默认值 |
| --- | --- | --- |
| 并行工作会话上限 | 每个 Full 父会话同时运行的工作会话数。`taskConcurrency` 可设为 1–8，设为 0 表示插件不限并发。 | 不限，实际仍受宿主容量和资源冲突影响 |
| 每阶段人数上限 | 单个 Standard 会话内一个协作阶段的参与人数。`discussionAgents` 可设为 1–5。 | 工作阶段默认 3 人，评审阶段默认 1 人 |

升级会保留已保存的上限。例如，设为 **3 个工作会话、每阶段 2 人** 时，三个名额用满后，第四个工作会话需要排队。每个 Standard 会话每阶段最多安排两名 Agent。Lite 工作会话不能委派 Agent。

- **工作会话升级。** 开发和修复会话从 Lite 开始。只有用户能在 DSH 原生审批卡片上批准开启 `/pstack`，升级到 Standard。升级后只允许委派一层 Agent。工作会话不能进入 Full，也不能再创建工作会话。
- **提问与选方案。** 工作会话默认向用户提问。用户可将单个问题或同一需求的后续问题交给父会话决定。“选定方案后继续”只控制讨论结束后是否等待用户选择方案，与升级审批相互独立。
- **启用方式。** 可选“/pstack 后持续启用”（默认）、“仅当前任务”或“始终启用”。进入 Full 仍需单独开启多会话任务模式。
- **子模型自动授权。** 默认开启。在支持的宿主上，插件会尝试开启子代理选模，并将通过校验的原生模型加入 DSH 授权列表，对所有会话生效。关闭后停止同步，保留已有授权。详见[入口授权](docs/GUIDE.zh.md#入口授权)。

## 项目快捷动作

输入 `/pill 工作区 单测 运行当前项目的单元测试`，即可在输入框上方创建快捷按钮。将“工作区”换成“全局”可跨项目使用。

全局 pill 会显示在工作区 pill 的前方；同名、同命令或同 skill 的本地 pill 仍优先覆盖全局 pill。

<details>
<summary>用 JSON 配置命令、提示词和远程构建</summary>

在工作区根目录创建 `pstack.actions.json`，也可使用备用路径 `.pstack/actions.json`。每个文件最多配置 8 个动作。手写配置省略 `confirm` 时默认要求确认，`/pill` 创建的按钮默认一键执行。

```json
{
  "actions": [
    {
      "id": "build",
      "label": "构建",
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

每个动作都需要 `id` 和 `label`。可选字段包括 `description`、`cwd`、`timeoutMs`（1000–600000）和 `confirm`。

- `command` 在会话工作目录中按沙箱策略执行 Shell 命令，结果显示在输出面板。
- `prompt` 通过输入框向当前会话发送消息。与 `command` 二选一。
- `remote-package` 通过 DSH 远程插件在宿主侧构建、下载和部署，结果显示在输出面板。配置 `bundleCommand`、`bundleName`（支持 `{sha8}`）、`buildMessage`、`deployCommand`（支持 `{localPath}`）和含 `backend`、`hostId`、`workspaceId`、`sessionId` 的 `remote` 对象。可选的 `waitMs` 范围为 10000–1200000，默认 600000。

修改后刷新页面。无效条目会被跳过，没有可用动作时隐藏按钮行。

**项目技能。** 插件优先从 `.dsh/skills` 读取用户可调用的技能，其次读取 `.agents/skills`。支持 `<name>/SKILL.md` 和 `<name>.md`。按钮使用文件头的 `name`、`description` 和首个一级标题，点击后通过输入框提交 `/<name>`。

**快捷按钮的作用域。** `/pill [作用域] 名称 预期效果` 默认选择工作区（`工作区` 或 `workspace`）。技能优先使用无需调用模型的本地命令，无法安全完成时才使用提示词。它会更新已有配置，两个路径都不存在时新建根目录文件。

选择 `全局` 或 `global` 时，按钮保存在 `$DSH_HOME/pstack/actions.json`，默认路径为 `~/.dsh/pstack/actions.json`。本地动作或项目技能与全局按钮的 ID、名称、命令或提示词相同时，优先显示本地项。

</details>

## 文档与开发

- [使用指南](docs/GUIDE.zh.md)介绍设置、协作与交付。必需的评审证据缺失或过期时，收尾结果为 `NOT_VERIFIED`。
- [兼容性](docs/COMPATIBILITY.md)列出 DSH 0.3 的验证范围和历史 0.2 接口约定。
- [验收说明](docs/ACCEPTANCE.md)提供可复跑的宿主与浏览器检查步骤。
- [开发说明](docs/DEVELOPMENT.md)介绍如何用 `npm run check` 检查项目、用 `npm run check:pack` 验证安装包。

## 许可

[MIT](LICENSE)。上游 pstack 版权归 Lauren Tan，归属说明见 [NOTICE](NOTICE)。
