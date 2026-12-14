# 审计：P0/P1 提速改动的独立复核

日期：2026-12-14。审计对象：Codex 在 `lib/verification.mjs`、`lib/review-evidence.mjs`、`lib/session-runtime.mjs`、`lib/model-catalog.mjs`、`lib/review-diagnostics.mjs` 实现的 P0（诊断计时）+ P1（有界证据包、按指纹复用评审、单飞、preflight 记忆化、并发路由探测）。

三路独立证据：

- Cursor（`agent -p --mode ask --model composer-2.5`，brief `/tmp/pstack-speed/audit-brief.md`，原文 `/tmp/pstack-speed/audit.md`，16,710 字）。
- Codex 的评审（`pstack_verify` 真实运行，输出 `.pstack/verification/<id>.json`）。
- 我自己的逐文件复核 + 本机真实基准。

## 1. 实测数字

`/tmp/pstack-bench` 是工作区副本，`bench.mjs` 用真 codex CLI（`/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`）跑三次 `verifyProject`。

| 场景 | 改动前 | 改动后 |
|---|---|---|
| 首次评审（含模型） | 132.059 s | 87.198 s → 96.680 s（两次实测，模型结论不同属正常） |
| 同指纹重复评审 | 132.059 s | **0.121 – 0.141 s** |
| 证据包采集 | — | 23,998 字符 / 27 – 315 ms |
| 测试套件 | 137 / 126 pass | 164 / 153 pass / 0 fail / 11 skip |

首次评审仍是模型时间为主：进程启动到首条命令 8.6 – 24.1 s（本机热/冷差异），之后每条命令都要一次模型往返。4 条命令预算把轮数从 ~14 压到 4，所以 132 s → 87 s 而不是更少。重复评审 0.13 s ≈ **1000x**，这也是「100 倍」唯一可兑现的路径。

## 2. 已确认并修复的缺陷

| # | 缺陷 | 位置 | 修法 |
|---|---|---|---|
| 1 | 缓存条目与回执都在工作区内，可被改写成伪造的 PASS（**Codex 自己审出来的 P1**） | `lib/verification.mjs` 命中分支 | 用工作区之外的 HMAC 密钥（`~/.dsh/pstack/review-cache.key`）签名，未签名/签名不符一律当未命中，强制真跑一次评审 |
| 2 | 单飞用首个调用方的 `AbortSignal`，一个调用方取消会连带杀掉别人正在等的评审 | `verifyProject` 的 `inFlight` | 飞行自持 controller，等待方只停等待（`awaitShared`），abort 不再传染 |
| 3 | preflight 记忆化同样绑定首个 signal，并发时可能收到别人的 abort | `lib/session-runtime.mjs:168-181` | 同上；且只有真正的检查失败才清缓存，等待方取消不清 |
| 4 | `cacheKey` 不含评审语义（policy 文案、schema、沙箱参数、timeout、环境） | `verifyProject` | 并入 `semanticsIdentity()` 哈希 |
| 5 | `verificationMaxCommands` 允许 0 → 可能零命令直接 PASS | `lib/settings.mjs`、`index.js` | 下限改为 1 |
| 6 | 非 git 仓库清单超过 20000 条时静默截断 | `lib/review-evidence.mjs` | 截断写进 `reason`，证据包明确说明 |

修复后新增测试 3 条（伪造缓存、waiter 取消不连坐、未跟踪 `.env` 只出文件名不出内容），全套 164 条、0 失败。

## 3. 复核后判定为不成立的指控

- **「改 gitignore 内的文件可假 PASS」**：指纹（`ls-files --cached --others --exclude-standard`）与证据包用的是同一可见集合，评审看不到的东西复用也看不到，二者一致；这是**验证边界**而不是新缺陷。已在文档里写明 ignore 文件不在保证范围内。
- **「preflight 跨任务不失效」**：`fold` 收到 `task` 事件时先 `states.delete(session.id)`，`stateOf` 随即创建新对象，而 `preflights` 是以该对象为键的 WeakMap → 旧条目自然不可达。实测无效。
- **「证据包泄漏 `.env` 内容」**：未跟踪文件只进 `changedPaths`（文件名），`git diff` 不含未跟踪内容。已补回归测试锁死这一点。
- **「空 bundle 哈希碰撞」**：采集失败与「真的没变更」的 `reason` 文本不同，哈希不同。
- **「诊断 5000 条 shift 有性能问题」**：每事件至多一次 shift，量级微秒，忽略。

## 4. 保留并记录在案的设计取舍

- **ISSUES / BLOCKED 也会被复用**：同指纹、同 scope、同评审器字节下重复问同一个问题，答案本就该相同；要新意见用 `verificationReuse: off` 或换 scope。风险是负面结论被「冻住」，属可解释行为。
- **复用行在决策日志里 `result` 仍是 `PASS:`**：`check-decisions --require-verifier` 会把它当通过。语义上是「PASS，但来自复用」，closeout 已明确输出 `VERIFIED_WITH_DEGRADATION` 与来源回执。
- **prompt 前缀并非逐字节稳定**：scratch 路径每次随机，但它排在证据包之后，且命中缓存不 spawn，不影响缓存键。
- **回执比对依赖 JSON key 顺序**：偏保守（不一致就重跑），且现在有 HMAC 兜底。

## 5. 结论

P0/P1 的方向和实现成立：重复验证从 132 s 降到 0.13 s，首次评审降到 87 s，且不再存在「伪造缓存直接拿 PASS」的新口子。真正的剩余成本在模型侧：进程启动 + 每条命令一次往返。要继续压，只能减少命令轮数或换更快的评审器，这两条都写进了 `docs/speed-audit-2026-12-14.md` 的 P2。
