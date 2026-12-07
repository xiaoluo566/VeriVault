# VeriVault

面向个人 Markdown 知识库的 **Local-First、可验证高可靠异步研究 Agent 运行时**（基于 `@earendil-works/pi-durable`）。

> 详细架构设计与工程规范请阅读 [`docs/DESIGN.md`](./docs/DESIGN.md)。

## 核心定位与可靠性设计

VeriVault 聚焦长周期异步 Agent 在单机环境下的工程可靠性、安全隔离与确定性质量保障：

- **崩溃可续跑与幂等副作用**：基于 `@earendil-works/pi-durable` 原子检查点与 SQLite WAL 同事务 **Transactional Outbox**（`idempotency_key` + `external_receipt_id` 崩溃对账），确保进程被 `SIGKILL` 或遇 429 限流恢复后外部通知保持事实上的 Exactly-Once。
- **Markdown 乐观锁（OCC）+ FTS5**：通过 `version` 与内容 `SHA-256` 校验配合临时文件原子 `rename` 落盘，防止多子任务并发更新同一主题笔记时产生脏写。
- **分层信任与沙箱隔离**：外部网页 / RSS / MCP 返回只在低信任只读 `Fork` 子会话中解析，经 Zod Schema 净化后才允许进入主会话；脚本验证路由至无凭据 Pi `Environment`（Gondolin / Docker 降级）沙箱。
- **持久化审批状态机（HITL）**：外发通知、覆盖受保护笔记或执行沙箱脚本前自动挂起并释放内存，通过 SSE 推送审批卡片，人工批准后精准恢复。
- **全链路 QA 与评测门禁（`qa/`）**：
  - `qa/replay/`：MSW 确定性录制/回放引擎，CI 默认 `MODE=replay` 零 Token 离线回归
  - `qa/chaos/`：4 类崩溃窗口随机 `SIGKILL` / 429 故障注入压测
  - `qa/redteam/`：间接 Prompt Injection、数据外带与 MCP Tool Poisoning 红队测试集
  - `qa/concurrency/`：多任务并发写冲突 Fuzz 验证
  - `qa/benchmarks/`：Baseline vs. Pi Durable vs. `@openviking/sdk` 长程上下文横向基准评测，统一通过 OTel 上报 Langfuse Cloud

## 技术栈总览

| 层级 | 选型 |
| :--- | :--- |
| 运行时与语言 | Node.js 22+ / TypeScript 5.x |
| Agent 持久化核心 | `@earendil-works/pi-durable` |
| 网关与契约校验 | Hono + Zod |
| 持久化与检索 | SQLite（`better-sqlite3`, WAL）+ FTS5 |
| 工具接入与隔离 | MCP Client + Pi `Environment`（Gondolin / Docker 降级） |
| 可观测与评测 | OpenTelemetry + Langfuse Cloud（Hobby） |
| 测试与混沌工程 | Vitest + MSW + 自研 Chaos 注入器 |
| 轻量控制台 | React + Vite |
| 横向对照基准 | `@openviking/sdk`（仅 `qa/benchmarks/`） |

## 规划目录结构

```text
VeriVault/
├── docs/                  # 设计文档与横向评测报告
├── src/
│   ├── server/            # Hono HTTP/SSE 网关、Triage 预检与轮询器
│   ├── core/              # Pi Durable 封装、Trust Router、HITL 状态机、Fault Hooks
│   ├── storage/           # SQLite WAL、Transactional Outbox Relay、Markdown OCC + FTS5
│   ├── tools/             # MCP Client、低/高信任工具与无凭据沙箱
│   └── telemetry/         # OTel -> Langfuse Cloud
├── qa/                    # 离线回放、混沌压测、红队、并发 Fuzz 与横向基准
├── web/                   # React + Vite 极简监控与审批台
└── .github/workflows/     # CI 质量门禁
```

## 四周里程碑

1. **第 1 周**：初始化 TypeScript 工程与 SQLite Schema，搭建 `qa/replay/` MSW 回放地基，跑通 Pi Durable 端到端闭环与 OTel → Langfuse 上报。
2. **第 2 周**：落地 `occ-vault.ts`、`outbox-relay.ts`、`hitl-machine.ts` 与 Hono SSE 接口，完成 5 并发 `occ-fuzz.spec.ts` 验证。
3. **第 3 周**：落地低信任 `Fork` + Zod 净化、MCP Client 与无凭据沙箱，完成 100 次随机 `SIGKILL` 混沌压测与 20+ 条红队回归集。
4. **第 4 周**：完成 3 视图极简 React 控制台、运行 `qa/benchmarks/compare-memory.ts` 输出评测报告，并打通 GitHub Actions 质量门禁。
