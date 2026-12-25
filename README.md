# VeriVault

面向 Markdown / Obsidian 的 **Local-First、可验证高可靠有界自主研究 Agent**（基于 `@earendil-works/pi-durable`）。

> 详细架构设计与开发规范请阅读 [`docs/DESIGN.md`](./docs/DESIGN.md)（当前定稿：**v0.3**）。

## 核心定位与设计亮点

VeriVault 优先兼容本机 **Windows（Node.js 22.5+ / 24 LTS）** 与 Linux CI 环境，采用**“系统可靠性 + AI 知识不变量评测”双引擎**架构，让同一个项目既能解决个人知识库增量演化的真实问题，也具备完整可验证的工程质量证据链：

- **通用双层知识库模型（可配置目录）**：默认仅划分 `sources/`（不可变原始证据与变更基线）与 `notes/`（按主题持续生长的演化笔记），不绑定特定个人笔记模板；精简 Frontmatter 字段（`id` / `title` / `kind` / `status` / `tags` / `sources` / `updated_at`）全部直接驱动运行时逻辑，并约定 `<!-- human-notes:start/end -->` 由 `vault-lint.ts` 做字节级防篡改保护。
- **两级变更感知与有界自主演化环**：Triage 基于 `url_hash` + `ETag` + `content_sha256` 识别活文档更新（未变化 0 Token 跳过）；可信主会话在 `maxTurns = 8` / `maxCrossChecks = 2` 预算内自主检索、判定 `NEW / EXTEND / CONTRADICT / DUPLICATE`、交叉核查矛盾，并通过原生 `onYield` Reflection 核验来源引用。
- **官方单队列 SQLite 共享存储**：直接复用 Pi Durable 导出的 `openNodeSqliteDatabase`（内置异步串行 FIFO 队列、WAL 与 `BEGIN IMMEDIATE`）与 `{ prefix: "pi_" }` 命名空间隔离，零自造适配器轮子。
- **幂等 Outbox 与 OCC 跨介质自愈**：通知投递以 `api.taskId` 派生 `idempotency_key` 配合 `lease_until` 对账与 `DEAD_LETTER` 人工重投闭环；笔记落盘采用 `pending_sha256` 崩溃前滚、Obsidian 外部手改自动同步与 Windows 安全 `renameWithRetry`。
- **净室隔离（Clean-Room）与原生 Signal HITL**：外部网页 / MCP 文本只在零历史、`tools: []` 的 `createConversation` 空白子会话中抽取（禁用 `root.fork()`），经 SSRF/OTP 与外链图片剥离净化；修改 `evergreen` 笔记、处理未决矛盾（`disputed`）与外发通知统一走原生 `beforeTool` + `defineSignal` 挂起并校验 TOCTOU 版本锚点。
- **六维双引擎 QA 体系（`qa/`）**：
  - `qa/storage/`：官方共享库队列交错、跨介质自愈与 `vault-lint.ts` 保护门禁单测
  - `qa/replay/`：MSW（HTTP/SSE 流式）+ `MCP Transport Recorder`（`stdio` JSON-RPC）+ 虚拟时钟零 Token 离线回放
  - `qa/chaos/`：5 大探针、跨平台进程树强杀（`.tmp-chaos/` 隔离）100 次恢复压测 + `restartLimit = 5` 毒丸熔断验证
  - `qa/redteam/`：20+ 间接 Prompt Injection、`GET` / Markdown 外链外带、SSRF、OTP 与 MCP Tool Poisoning 红队集
  - `qa/concurrency/`：Tier 1 存储高并发 Fuzz + Tier 2 Agent 屏障冲突合并与外部编辑同步回归
  - `qa/benchmarks/`：多篇关联文章知识演化不变量评测（如 Redis 分布式锁三部曲）+ 纯本地 A/B/Oracle 长程上下文基准（`retrieved/read/cited` 三段归因与全周期 Token 拆账，上报 Langfuse Cloud）

## 核心技术栈

| 层级 | 选型 |
| :--- | :--- |
| 运行时与语言 | Node.js 22.5+ / 24 LTS + TypeScript 5.x（`--no-warnings=ExperimentalWarning`） |
| Agent 持久化核心 | `@earendil-works/pi-durable`（锁定 `1.8.0`）+ `@earendil-works/pi-ai` + `@earendil-works/chord` |
| 网关与契约校验 | Hono + Zod |
| 持久化与检索 | `openNodeSqliteDatabase`（`node:sqlite`, WAL）+ FTS5 |
| 外部工具接入 | MCP Client（`stdio` / `Streamable HTTP`）+ SSRF 安全 `fetch_web` |
| 可观测与评测 | `@earendil-works/pi-telemetry` + OTel + Hook 脱敏桥接 → Langfuse Cloud（Hobby） |
| 测试与混沌工程 | Vitest + MSW + `MCP Transport Recorder` + 跨平台 Chaos Runner |
| 极简运维台 | React + Vite（单页双栏：实时流监控 + HITL/死信控制 + QA 摘要） |

> `OpenViking`（`openviking-server`）不在主链路或核心技术栈中，仅作为 `qa/benchmarks/` 的 Post-MVP 可选插件适配器（`BENCH_OPENVIKING=1` 按需开启）。

## 规划目录结构

```text
VeriVault/
├── docs/                           # v0.3 定稿设计方案与评测报告
├── src/
│   ├── server/                     # Hono HTTP/SSE 网关、两级 Triage 与轻量触发器
│   ├── core/                       # Harness、有界演化策略、Clean-Room 路由、Signal HITL 与 Fault Hooks
│   ├── storage/                    # 官方共享 db 入口、Outbox Relay、OCC Vault + 自愈 + vault-lint
│   ├── tools/                      # MCP Client、SSRF/OTP 安全抓取与可信知识库/Outbox 工具
│   └── telemetry/                  # OTel + Hook 脱敏桥接 Langfuse Cloud
├── qa/                             # storage、replay、chaos、redteam、concurrency、benchmarks
├── web/                            # React + Vite 单页双栏运维与审批台
├── .github/workflows/              # CI 质量门禁
└── verivault.config.example.json   # 可配置 sources/ 与 notes/ 目录映射示例
```

## 四周里程碑

1. **第 1 周**：初始化 TypeScript 工程并精确锁定 Pi `1.8.0`，接入官方 `openNodeSqliteDatabase`（`{ prefix: "pi_" }`）与 `vault-lint.ts`，搭建 `qa/replay/` 与 `shared-db.spec.ts`，跑通 `sources/ → notes/` 最小闭环与 Langfuse 脱敏上报。
2. **第 2 周**：落地两级变更感知 `triage.ts`、`occ-vault.ts`（`pending_sha256` 自愈 + Obsidian 手改同步 + `renameWithRetry`）、`synthesis-policy.ts`（4 类关系 + `onYield` Reflection）、`outbox-relay.ts`、`hitl-gate.ts` 与双层 `occ-fuzz.spec.ts`。
3. **第 3 周**：落地 Clean-Room 无工具抽取（禁用 `fork()`）+ SSRF/外链净化 + MCP Client 投毒校验，完成 100 次跨平台强杀压测 + `restartLimit = 5` 熔断验证及 20+ 条红队回归集。
4. **第 4 周**：完成单页双栏 React 运维台，跑通知识演化不变量与纯本地 A/B/Oracle `qa/benchmarks` 闭环输出 `docs/BENCHMARK_REPORT.md`，并打通 GitHub Actions 质量门禁。
