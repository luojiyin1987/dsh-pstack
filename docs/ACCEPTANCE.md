# 用户路径验收

最新回归：[0.63.0 CLI 评审与并发写入](acceptance/2026-12-14-review-and-attribution.md)。

真实模型与返回通道记录：[QUICK-063 实测及 0.63.1 JSON 修复](acceptance/2026-12-14-quick063.md)。

[文档目录](README.md) · [浏览器与沙箱实测](acceptance/2026-12-14.md) · [GUARD-2-SLOTS-V2 回归](acceptance/2026-12-14-guard2.md) · [同会话重名恢复与空阶段取消](acceptance/2026-12-14-name-retry.md) · [CLI 添加与评审联动](acceptance/2026-12-14-cli-settings.md) · [评审 CLI 保存校验](acceptance/2026-12-14-reviewer-save.md)

自动验收使用临时 `DSH_HOME`、独立浏览器上下文和本地插件安装，不修改日常 profile，不请求真实模型。真实 DSH 负责设置页面、HTTP、ConfigEditor、预设和沙箱；委派授权、人数、人工选择与退出另外经过安装宿主的原生工具管线，子代理后端使用确定性数据。0.62.0 还实测默认授权选项、正式设置 API 写入、原有模型与默认模型保留，以及实时授权结果，见[自动授权记录](acceptance/2026-12-14-auto-authorization.md)。

## 运行

需要已安装 DSH 0.3、Node.js 24 和本机 CDP 浏览器。先启动浏览器端点：

```sh
moli serve --layout --port 9222
```

另一个终端运行：

```sh
PSTACK_BROWSER_CDP=http://127.0.0.1:9222 npm run test:acceptance
```

macOS 默认读取 `/Applications/DeepSeek Harness.app`。其他安装需设置 `DSH_HOST_MODULE_ROOT` 为宿主的 `node_modules/@deepseek-ai` 路径，必要时设置 `DSH_TEST_EXECUTABLE` 为该安装兼容的 Node/Electron。脚本不安装浏览器或下载依赖。

使用独立测试端点。若浏览器不能执行 DSH 页面，换用兼容的 CDP 浏览器。2026-12-14 的 Moli 1.1.27 在该页面脚本执行超时，实测使用独立 Chrome 配置：

```sh
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --headless=new --remote-debugging-port=9222 \
  --user-data-dir=/tmp/pstack-browser-acceptance --no-first-run about:blank
```

## 多会话验收

脚本会在隔离的 DSH Web 中检查默认并行工作会话数与每阶段人数能否分别保存，通过输入框状态菜单切换 Standard 和 Full，读取任务中心，并恢复一条暂停中的 Lite 升级申请。脚本在任务中心关闭时点击 DSH 原生审批卡片的「允许开启 /pstack」，再检查服务端记录的审批人、Standard 模式和暂停状态。暂停用于确保该步骤不会请求真实模型。没有任务时 **StopAll** 应隐藏。仅有暂停任务时，按钮仍可点击，重复暂停不会取消任务。取消整个需求且没有其他未完成任务后，按钮隐藏。脚本会启动两个离线工作会话，分别在步骤开始前和模型请求前等待取消。检查按钮紧邻发送键右侧，取消弹窗后两个会话都继续运行，点击红色「确认全部暂停」后两个任务都已暂停且按钮保留。可用 `full-center.png`、`full-approval.png`、`full-stop-all.png` 和 `full-pause-confirm.png` 核对布局。

## 自动检查

1. 临时 profile 加载当前工作区插件，打开“插件 → DSH pstack”，等待真实设置表单。
2. 修改人数并保存，核对服务器值和已保存状态。
3. 模拟另一页面更新，再从旧页面保存：服务器值不被覆盖，草稿保留并显示冲突。
4. 刷新页面，核对草稿恢复与服务器版本变化提示。
5. 取消放弃时保留草稿；确认后读取服务器最新值。
6. 创建真实只读预设代理：允许读取；文件写入、编辑、Shell 写入、提权和继续委派被拒绝。检查文件实际不存在，不把工具成功状态当作沙箱通过。
7. 创建标准预设的离线真实会话，用原生 `todo_write` 建立 1 个进行中、7 个待处理；故意不再更新清单直接结束本轮，确认八项保留且没有进行中。打开真实侧栏会话，检查面板仅出现一次、标题为“待办计划”、显示“本轮已结束 · 8 项计划未完成”。随后原生工具手动标为完成，确认进行中/待处理归零。
8. 运行安装宿主的原生管线测试，核对绑定解析、授权、阶段限额、人工确认、退出和 todo 结算。子代理完成数据是确定性后端，不是真实推理。

产物位于 `artifacts/acceptance/<时间>/`：`result.json`、`settings.png`、`todo-paused.png`、`todo-completed.png`、脱敏 `host.log` 和 `native-pipeline.log`。`PSTACK_ACCEPTANCE_OUTPUT` 可指定目录。失败返回非零；无配置、超时或沙箱不可用不算通过。

探针仅由脚本在其临时 `DSH_HOME` 挂载，不在产品补丁注册。结束后停止测试宿主、关闭新建浏览器上下文、删除临时 profile；浏览器端点由启动者关闭。

## 真实模型人工验收

自动检查不证明模型遵守流程、跨厂商凭据可用、方案质量或 Token 成本。更新插件并重启 DSH 后，设置人数为 3，开启“选定方案后继续”，配置宿主允许的模型，然后使用：

```text
/pstack 请只读调查当前项目的一项现有行为，不修改代码。
先开启一个 3 人工作阶段，由“调用链调查”“约束核验”“反例检查”三个角色提出结论。
用 pstack_subagent、access=read-only、实际配置的角色或模型池委派，每位提供独立完整的任务说明。
展示各角色的模型、公开进展和证据，汇总后等待我的方案选择。
收到选择后，再单独开启 1 人评审阶段核验所选结论，最后说明证据和未验证项。
不要将工作和评审合在一个人数配额内，不要申请更宽权限。
```

核对独立折叠标题、角色/模型行、人数、偏好按钮和等待状态；未点击前不能继续。评审阶段开启人工确认时需要再选一次。实际模型不符或出现上游拒绝，应如实报告，不能静默换模型。最后 `/pstack-off`，检查普通请求不再触发 pstack；重启后确认设置仍在。
