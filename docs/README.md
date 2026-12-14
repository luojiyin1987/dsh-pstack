# DSH pstack 文档

[中文首页](../README.zh.md) · [English README](../README.md)

首页介绍功能与快速开始；使用指南说明操作；开发和兼容性文档维护实现约定与验证边界。

## 使用与安装 / Getting started

| 文档 / Document | 用途 / Scope |
| --- | --- |
| [项目介绍](../README.zh.md)（[English](../README.md)） | 功能、快速开始与常见问题 / Features, quick start and FAQ |
| [使用指南](GUIDE.zh.md)（[English](GUIDE.md)） | 安装更新、角色配置、进入退出、讨论与交付 / Installation, settings, discussion and delivery |
| [宿主兼容性](COMPATIBILITY.md) | 已验证基线、宿主服务、降级与升级验收 / Tested host contracts and limitations |

第一次使用：安装插件 → 配置角色和模型池 → 输入 `/pstack 任务` → 查看讨论与验证结果 → `/pstack-off`。

## 开发与集成 / Development

| 文档 / Document | 权威范围 / Scope |
| --- | --- |
| [开发说明](DEVELOPMENT.md) | 环境、检查命令、npm 打包与 CI、模块职责和实现约定 / Setup, packaging, CI and implementation contracts |
| [用户路径验收](ACCEPTANCE.md) | 隔离真实 DSH/浏览器验收、复跑命令与人工模型检查 / Reproducible user journeys |
| [DSH 移植映射](../assets/references/dsh-mapping.md) | 上游能力在 DSH 中的实现或替代方式 / Mapping upstream primitives to DSH |
| [资源覆盖](../assets/references/coverage.md) | 随包技能与资源的覆盖情况 / Bundled resource coverage |
| [上游指南](../assets/guides/README.md) | 保留的 pstack 参考材料 / Preserved upstream references |

## 历史记录 / Historical reports

以下报告保留原始调查、假设和后续修复核验，不作为当前操作说明。当前行为以使用指南、开发文档和测试为准。

These reports preserve investigations and subsequent verification. Their original hypotheses are not current behavior contracts.

| 报告 / Report | 内容 / Contents |
| --- | --- |
| [入口授权与模式标识](DEFECT-entry-authorization.md) | 授权诊断修正、模式标识 Hook 生命周期修复 |
| [路由门与角色参与](DEFECT-route-gate-2026-12-11.md) | 参数与授权错误区分、真实参与和源码写入证据 |

## 文档维护 / Maintenance

- 功能变化同步更新中英文首页与使用指南；技术约定集中在开发和兼容性文档，避免重复维护。
- 版本以 [package.json](../package.json) 为准；测试通过、实机验收和发布状态分别说明。
- 新的单次日志、机器路径、会话记录和验收报告放 Issue/PR 或本地记录，不继续堆入长期指南。已有历史报告保留追溯入口。
- 修改后运行 `node scripts/check-links.mjs`；完整开发检查见 [Development](DEVELOPMENT.md)。

Keep English and Chinese entry points aligned, maintain each technical contract in one place, and distinguish automated checks from installed-app verification. Preserve upstream licensing: [LICENSE](../LICENSE), [NOTICE](../NOTICE), [LICENSES](../LICENSES/).
