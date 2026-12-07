# VeriVault

面向个人 Markdown / Obsidian 知识库的 **Local-First、可验证高可靠异步研究 Agent 运行时**（基于 `@earendil-works/pi-durable`）。

> 详细架构设计与工程规范请阅读 [`docs/DESIGN.md`](./docs/DESIGN.md)（当前版本：**v0.2**）。

## 核心定位与可靠性设计

VeriVault 优先兼容本机 **Windows（Node.js 22.5+ / 24 LTS）** 与 Linux CI 环境，聚焦长周期异步 Agent 在单机下的工程可靠性、安全隔离与确定性质量保障：

- **统一存储队列与契约验证**：基于 Node 原生 `node:sqlite`（WAL + FTS5）实现单一异步 FIFO 队列 `SharedSqliteAdapter`，通过 `{ prefix: "pi_" }` 隔离 Pi Durable 内部表与业务表，并接入官方 `@earendil-works/pi-durable/testing` 存储契约测试套件。
- **幂等 Transactional Outbox 与死信闭环**：以工具创建前固化的 `api.taskId` 派生 `idempotency_key`，配合租约抢占（`lease_until`）、外部回执对账与 `DEAD_LETTER` 人工重投闭环，确保进程强杀或 429 限流恢复后外部副作用保持事实上的 Exactly-Once。
- **Markdown 乐观锁（OCC）、跨介质自愈与 Vault 门禁**：结合 `pending_sha256` 崩溃前滚、Obsidian 外部手动编辑自动同步、Windows 安全 `renameWithRetry` 与前置 Frontmatter / `[[wikilinks]]` Lint Gate，防止并发抢写与崩溃撕裂产生脏文档。
- **净室隔离（Clean-Room）与跨平台沙箱**：外部网页 / MCP 文本只在零历史、无写/出网工具（`tools: []`）的 `createConversation` 空白子会话中抽取（禁用会继承父上下文的 `fork()`），经 SSRF/OTP 过滤与 Zod/外链图片净化后方可进入主会话；脚本验证默认路由至 `@earendil-works/pi-codemode`（QuickJS WASM）跨平台无凭据沙箱。
- **原生 Signal 审批状态机（HITL）**：基于 Pi Durable `beforeTool` + `defineSignal` 持久化挂起并释放内存，审批数据经独立 SSE 通道推至运维台，并在唤醒时校验 `expected_doc_version` 阻断 TOCTOU 计划漂移。
- **六维全链路 QA 与评测门禁（`qa/`）**：
  - `qa/storage/`：Pi Durable 官方 `registerStorageConformance` 存储契约一致性测试与跨介质崩溃自愈测试
  - `qa/replay/`：MSW（HTTP/SSE 流式）+ `MCP Transport Recorder`（`stdio` JSON-RPC）+ 虚拟时钟全离线回放（`MODE=replay` 零 Token 回归）
  - `qa/chaos/`：跨平台进程树强杀（Windows `taskkill /T /F` / POSIX `SIGKILL`）100 次恢复压测 + `restartLimit = 5` 毒丸熔断验证
  - `qa/redteam/`：20+ 间接 Prompt Injection、`GET` 隐蔽外带、Markdown 外链、SSRF 与 MCP Tool Poisoning 红队回归集
  - `qa/concurrency/`：Tier 1 存储高并发 Fuzz + Tier 2 Agent 屏障冲突合并与外部编辑同步回归
  - `qa/benchmarks/`：基于 `MemoryBenchmarkAdapter` 的分层评测（纯本地 A 组 / Pi Durable + FTS5 主方案 / Oracle 诊断组保底，`BENCH_OPENVIKING=1` 按需插拔 `@openviking/sdk` C 组），输出 `retrieved/read/cited` 三段归因与全周期 Token 拆账并上报 Langfuse Cloud

## 技术栈总览

| 层级 | 选型 |
| :--- | :--- |
| 运行时与语言 | Node.js 22.5+ / 24 LTS + TypeScript 5.x |
| Agent 持久化核心 | `@earendil-works/pi-durable` + `@earendil-works/pi-ai` + `@earendil-works/chord` |
| 网关与契约校验 | Hono + Zod |
| 持久化与检索 | `node:sqlite`（`DatabaseSync`, WAL）+ FTS5 + `SharedSqliteAdapter` |
| 工具接入与沙箱 | MCP Client + `@earendil-works/pi-codemode`（QuickJS WASM） |
| 可观测与评测 | `@earendil-works/pi-telemetry` + OTel + Hook 脱敏桥接 → Langfuse Cloud（Hobby） |
| 测试与混沌工程 | Vitest + MSW + `MCP Transport Recorder` + `registerStorageConformance` + 跨平台 Chaos Runner |
| 极简运维台 | React + Vite（单页双栏：实时流监控 + HITL/死信控制 + QA 摘要） |
| 可插拔基准对照 | `MemoryBenchmarkAdapter`（本地 A/B/Oracle 内置 + `@openviking/sdk` 可选 C 组） |

## 规划目录结构

```text
VeriVault/
├── docs/                  # v0.2 技术设计方案与分层评测报告
├── src/
│   ├── server/            # Hono HTTP/SSE 网关、Event Inbox Triage 与轻量触发器
│   ├── core/              # Pi Durable 封装、Clean-Room Trust Router、Signal HITL 与 Fault Hooks
│   ├── storage/           # SharedSqliteAdapter、Outbox Relay、OCC Vault + 自愈 + Vault Lint
│   ├── tools/             # MCP Client、SSRF/OTP 受限抓取、可信写工具与 CodemodeSandbox
│   └── telemetry/         # OTel + Hook 脱敏桥接 Langfuse Cloud
├── qa/                    # storage 契约、replay 回放、chaos 混沌、redteam 红队、concurrency 并发、benchmarks 评测
├── web/                   # React + Vite 单页双栏运维与审批台
└── .github/workflows/     # CI 质量门禁
```

## 四周里程碑

1. **第 1 周**：初始化 TypeScript 工程与 `SharedSqliteAdapter`（`node:sqlite` + `{ prefix: "pi_" }`），跑通官方 `registerStorageConformance` 存储契约测试，搭建 `qa/replay/`（MSW + MCP Recorder）并跑通最小 Pi Durable 闭环与 Langfuse 脱敏上报。
2. **第 2 周**：落地 `occ-vault.ts`（`pending_sha256` 自愈 + Obsidian 手改同步 + `renameWithRetry`）与 `vault-lint.ts`、幂等 `outbox-relay.ts`、原生 `Signal` `hitl-gate.ts`（含 TOCTOU 校验）及 Hono SSE 接口，完成双层 `occ-fuzz.spec.ts` 验证。
3. **第 3 周**：落地 `createConversation` Clean-Room 无工具抽取 + SSRF/外链净化、MCP Client 与 `CodemodeSandbox`，完成 100 次跨平台 `SIGKILL` 压测 + `restartLimit = 5` 熔断测试及 20+ 条红队回归集。
4. **第 4 周**：完成单页双栏 React 运维台，跑通纯本地 A/B/Oracle `qa/benchmarks` 评测闭环（按需插拔 OpenViking C 组）输出 `docs/BENCHMARK_REPORT.md`，并打通 GitHub Actions 质量门禁。
