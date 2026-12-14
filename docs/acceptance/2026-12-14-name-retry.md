# 0.61.2：同会话重名恢复与空阶段取消

[运行方法](../ACCEPTANCE.md) · [上一轮只读守卫回归](2026-12-14-guard2.md)

用户再次运行 GUARD-2-SLOTS-V2 时，guard-check-1 已被本会话之前的子代理占用；宿主拒绝后，guard-check-1-r2 仍被继承路由门禁拒绝。0 人阶段不能 finish，面板保持打开。

根因不是必须换新会话：宿主名称在同一父会话中跨轮次保留，而插件将本轮的 DUPLICATE_AGENT_NAME 误分类为 routing。重复预检不会清除 routing，这本来用于保护真实授权失败，却连带拦截了正常改名。

## 修复范围

- 只按宿主结构化错误码识别 DUPLICATE_AGENT_NAME、INVALID_AGENT_NAME、INVALID_ARGS，记录为 usage，保留原文、code、tool、actor。允许修正参数后继续使用同一绑定，不改变模型、权限或配额。未知错误、真实模型拒绝继续走原 routing 门禁。
- 统一入口将原生错误码带入模型可见的错误文本。失败仍是工具失败，不返回伪成功；不自动替换显式名称。
- pstack_collaboration 增加 cancel：必须是同会话当前阶段、0 位参与者、0 个正在启动的名额，并提供取消原因。返回 cancelled、释放阶段占用，面板显示已取消及未执行说明、停止轮询。不能取消已有参与者或人工确认阶段，finish 仍要求原定人数。
- 指令推荐省略 name 由宿主分配，或使用跨轮次唯一名称。重名可以在原会话修正；取消空阶段也不代表验收成功。

## 回归证据

修复前，runtime 用例在同一任务记录重名、重新预检并改名后，仍返回 deny；修复后返回 allow。后续未知后端错误与真实模型授权拒绝仍返回 deny。

安装的 DSH 0.3.0-rc.1 原生 ToolsService、原生 subagent 工具、SessionStore 和 SubagentError 参与以下连续用例；子代理后端确定性返回，不请求付费模型：

1. 同一父会话先完成上一轮两人阶段，继续开启新的两人阶段。
2. 复用 guard-check-1，返回带 DUPLICATE_AGENT_NAME 的原生失败，没有启动新代理。
3. guard-check-1-r2、guard-check-2-r2 均通过 pstack_subagent 成功。startActivation 的 agentOptions 始终为空，没有注入 provider/model/effort。失败调用释放了名额。
4. 两位真实参与者完成后进入人工选择；read-only 收尾 VERIFIED、fallbackReason 为空，usage 保留重名证据，没有 routing 污染。cancel 不能绕过人工选择。
5. 再开空阶段，复用名称失败；finish 继续拒绝 observed 0，cancel 则关闭为 cancelled，并允许后续阶段开启。
6. 随后撤销模型授权，委派仍失败；退出 pstack 后仍不能调用委派。

另外覆盖：并发启动期间不能取消、已有参与者不能取消、取消空阶段释放 per-task 工作流占用、取消回执不生成第二个面板、取消状态不显示上一阶段成功结论且停止轮询。客户端检查为实际组件的确定性渲染和轮询检查，本轮没有重新运行真实浏览器或付费模型验收。

更新插件并重启/重新加载 DSH 插件后，可在同一父会话复跑原提示词，用不同的角色轮次名称；也可故意复用旧名称，再保持绑定和权限改名，以检查恢复路径。已被旧版本误记成 routing 的当前任务状态不会被静默清除；新一轮任务使用新版本重新记录的错误分类，真实 routing 失败仍须说明原因并按正常流程处理。
