# VeriVault（Durable Knowledge Agent）— 项目技术设计方案（v0.1）

## 1. 项目定位与边界

### 1.1 一句话定位
面向个人 Markdown 知识库的 **Local-First、可验证高可靠异步研究 Agent 运行时**，重点解决长周期 Agent 任务在崩溃恢复、外部副作用幂等、多任务并发写冲突与非信任内容安全隔离下的工程可靠性与自动化测试难题。

### 1.2 核心目标（Goals）
1. **崩溃可续跑且外部副作用零重复**：任意时刻进程被 `SIGKILL` 强杀或遇 API 429 限流，重启后从 Checkpoint 恢复，外部通知/Webhook 调用保持事实上的 Exactly-Once。
2. **多子任务并发写本地知识库零脏写**：多个 `Fork` 子会话并行调研并更新同一主题笔记时，通过乐观锁（OCC）阻止后写覆盖先写。
3. **非信任输入强隔离**：外部网页、RSS 与 MCP 返回内容只能在低信任只读子会话中解析，经严格 Schema 净化后方可进入主会话，抵御间接 Prompt Injection 与 MCP Tool Poisoning。
4. **高危动作可持久化审批（HITL）**：发外联、覆盖核心笔记或执行脚本前挂起并释放内存，人工确认后跨小时/跨天精准恢复。
5. **全链路确定性测试与质量门禁**：建立零 Token 成本的本地回放回归、混沌故障注入压测、安全红队回归及 Langfuse 线上评测闭环。

### 1.3 非目标边界（Non-Goals）
* 不做多租户 SaaS、不做分布式微服务集群部署（坚持单机 Local-First 架构）。
* 不自建重型前端编辑器（直接复用本地 Markdown / Obsidian 目录）。
* 不在主业务链路强依赖外部重型数据库或独立上下文服务（OpenViking 仅作为 `qa/benchmarks/` 横向评测对照组）。

---

## 2. 技术栈选型

| 层级 | 选型 | 职责与选型理由 |
| :--- | :--- | :--- |
| 运行时与语言 | Node.js 22+ / TypeScript 5.x | 单语言全栈（含测试脚本与前端），异步事件循环适合流式与子进程控制 |
| Agent 持久化核心 | `@earendil-works/pi-durable` | 轻量源码（~1.5 万行），原生提供原子 `commit`、`Fork` 隔离、后台压缩与 `pi.durable.phase` OTel Span |
| 网关与契约校验 | Hono + Zod | 轻量 HTTP/SSE 网关；Zod 强制校验工具入参、低信任输出净化与状态 Schema |
| 持久化与检索 | SQLite（`better-sqlite3`，WAL 模式）+ FTS5 | 零运维单机 ACID 事务，保证状态检查点与 Outbox/审批表同事务落盘 |
| 工具接入与隔离 | MCP Client + Pi `Environment` 抽象（Gondolin / Docker 降级） | 标准协议接入外部源；将代码执行与宿主机 API Key / 本地文件系统隔离 |
| 可观测与评测平台 | OpenTelemetry + Langfuse Cloud（Hobby 免费版） | 标准 OTLP 上报轨迹与成本，承载 Dataset 版本回归与 Observation 级自动评分 |
| 测试与质量保障 | Vitest + MSW + 自研 Chaos 注入器 | 确定性录制回放（Record/Replay）、随机 `SIGKILL` 混沌压测、红队与并发 Fuzz |
| 轻量控制台 | React + Vite | 仅包含 3 个视图：任务流式监控、HITL 审批收件箱、混沌与评测报告页 |
| 横向实验对照组 | `@openviking/sdk`（仅 `qa/benchmarks/`） | 与主方案做长程上下文 Recall / Token 成本 A/B 对比，支撑架构选型论证 |

---

## 3. 核心业务流与系统分层

### 3.1 端到端主流程
1. **事件触发与零 Token 预检**：定时轮询器（RSS / GitHub）或用户通过 HTTP API 提交研究任务 → `Triage` 模块基于 URL 规范化哈希、关键词规则与黑名单过滤无效事件，命中才进入 Agent 运行时。
2. **低信任隔离采集（Untrusted Fork）**：主会话通过 Pi Durable `Fork` 派生只读子会话（无写工具、无敏感环境变量）→ 调用 MCP / 网页读取工具抓取原始内容 → 强制按 `ResearchNoteDraftSchema`（Zod）提取结构化摘要与引用，剥离一切控制指令文本。
3. **主会话整合与冲突安全落盘**：主会话收到净化后的结构化 JSON → 通过 SQLite FTS5 检索本地知识库已有相关笔记 → 读取目标 Markdown 文件并获取当前 `version_hash` → 通过 `OCC Vault` 校验版本后原子写入（采用临时文件写入 + `rename` 替换）；若发生版本冲突，触发自动重读合并或重试。
4. **高危动作挂起与持久化审批（HITL）**：若任务需对外发送通知（Webhook/邮件）或修改受保护目录，写入 `approvals` 挂起记录并挂起当前 Task，通过 SSE 推送审批卡片至前端。人工点击“批准”后唤醒续跑。
5. **原子 Outbox 幂等投递**：批准后，主会话在单次原子提交中更新任务状态并向 `outbox_events` 写入待投递记录（附确定性 `idempotency_key`）。独立 `Outbox Relay` Worker 轮询投递外部接口并记录回执；崩溃恢复时优先校验已投递回执，绝不重复触发外部动作。

### 3.2 五层逻辑架构
1. **接入与预检层（`src/server/`）**：Hono API、SSE 增量状态推送（`snapshot + deltas` 断线续传）、Triage 零 Token 过滤器。
2. **编排与信任核心层（`src/core/`）**：Pi Durable Harness 封装、Trust Router（高低信任会话隔离）、HITL 审批状态机、测试态 Fault Hooks。
3. **可靠副作用与存储层（`src/storage/` & `src/tools/`）**：SQLite WAL 事务库、Transactional Outbox Relay、Markdown OCC 引擎、MCP Client 与无凭据沙箱。
4. **可观测层（`src/telemetry/`）**：OTel Tracer Provider，将 Pi Durable 原生 Span 与自定义业务属性（Outbox 状态、审批等待耗时、Token/Cache 命中）导出至 Langfuse。
5. **质量保障与混沌评测层（`qa/`）**：MSW 录制回放引擎、Chaos 故障注入框架、安全红队测试集、并发写 Fuzz、OpenViking 对照基准测试。

---

## 4. 核心模块详细设计

### 4.1 SQLite 数据表设计（`src/storage/schema.sql`）

启用 `PRAGMA journal_mode = WAL;` 与 `PRAGMA busy_timeout = 5000;`。除 Pi Durable 自身持久化表外，在同一数据库维护以下业务一致性表：

```sql
-- 1. 零 Token 预检去重表
CREATE TABLE IF NOT EXISTS triage_seen (
  source_hash TEXT PRIMARY KEY,
  source_url TEXT NOT NULL,
  decision TEXT NOT NULL,            -- 'ACCEPTED' | 'DROPPED'
  reason TEXT,
  created_at INTEGER NOT NULL
);

-- 2. 持久化人工审批表（HITL）
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  action_type TEXT NOT NULL,         -- 'SEND_NOTIFY' | 'OVERWRITE_PROTECTED' | 'RUN_SANDBOX'
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,              -- 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED'
  reviewer_note TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);

-- 3. 事务性 Outbox 表（与 Agent 状态更新在同一事务提交）
CREATE TABLE IF NOT EXISTS outbox_events (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE, -- 规则：sha256(task_id + step_seq + action_type + target)
  task_id TEXT NOT NULL,
  event_type TEXT NOT NULL,          -- 'WEBHOOK_NOTIFY' | 'EMAIL_DIGEST'
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,              -- 'PENDING' | 'IN_FLIGHT' | 'DELIVERED' | 'DEAD_LETTER'
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  external_receipt_id TEXT,          -- 外部服务返回的回执 ID，用于崩溃对账
  next_retry_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 4. Markdown 知识库版本与全文检索索引
CREATE TABLE IF NOT EXISTS vault_docs (
  rel_path TEXT PRIMARY KEY,
  content_sha256 TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_by_task TEXT,
  updated_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS vault_fts USING fts5(
  rel_path,
  title,
  body,
  tags
);
```

### 4.2 Transactional Outbox 幂等投递机制
* **写入阶段**：工具层禁止直接发外部 HTTP 请求。当 Agent 决定发通知时，通过 `conversation.commit()` / SQLite 同事务将任务推进记录与 `outbox_events` 行原子写入，立即返回“已入队待投递”状态。
* **投递阶段**：后台 `OutboxRelay` 定时捞取 `status = 'PENDING'` 且到达 `next_retry_at` 的记录，先标记 `IN_FLIGHT`，携带 `X-Idempotency-Key: <idempotency_key>` 调用外部接口。
* **崩溃对账**：若进程在“外部接口已成功，但本地未更新为 `DELIVERED`”窗口期崩溃，重启后 `OutboxRelay` 扫描超时 `IN_FLIGHT` 记录：若下游支持幂等键，直接带同键安全重试；若支持查询状态接口，先查回执再决定补发或直接标为 `DELIVERED`。

### 4.3 Markdown 知识库乐观锁（OCC）防脏写
* 读取笔记工具 `read_note(rel_path)` 始终返回 `{ content, version, content_sha256 }`。
* 写入工具 `write_note(rel_path, new_content, expected_version)` 执行原子校验：
  1. 在 SQLite 事务中对比 `vault_docs.version === expected_version` 且磁盘文件实时 SHA256 与记录一致。
  2. 若不匹配，直接拒绝写入并返回 `CONFLICT_ERROR` 及最新文件内容快照，由 Agent 重新读取合并后再提交（最多重试 3 次）。
  3. 校验通过则先写入 `.tmp` 临时文件并 `fsync`，再原子 `rename` 覆盖目标文件，同时递增 `vault_docs.version` 并刷新 `vault_fts`。

### 4.4 分层信任与安全防线
* **低信任只读区（Untrusted Reader Fork）**：仅挂载只读工具（`fetch_web`、受限只读 MCP Tools），严禁注入任何写工具或敏感凭证；系统提示词显式声明输入均为不可信数据。
* **污点消除闸门（Sanitization Gate）**：子会话必须输出符合 Zod Schema 的纯数据对象（标题、要点数组、实体标签、来源 URL，带长度上限与危险模式检测），校验失败则拦截报错，原始 HTML/正文绝不直接拼入主会话上下文。
* **沙箱执行**：代码/脚本验证工具通过 Pi `Environment` 抽象路由到无网、无宿主机环境变量的隔离环境执行，强设 CPU/内存/超时硬上限。

### 4.5 核心 HTTP / SSE 接口契约
* `POST /api/tasks`：创建研究任务（入参：URL / 主题 / 优先级）。
* `GET /api/tasks/:id/stream`：SSE 增量状态流（建连先发当前 `snapshot`，后续仅推 `delta` 事件，支持 `Last-Event-ID` 断线补发）。
* `GET /api/approvals?status=PENDING`：拉取待审批列表。
* `POST /api/approvals/:id/decision`：提交人工审批决定（`APPROVED` / `REJECTED`），触发挂起任务恢复或终止。
* `GET /api/qa/reports/latest`：获取最新一次混沌压测与安全红队评测报告。

---

## 5. 测开核心工程设计（`qa/` 质量保障体系）

### 5.1 确定性录制回放引擎（`qa/replay/`）
* 基于 **MSW（Mock Service Worker）** 拦截所有出站 LLM API 与外部网页/MCP HTTP 请求，支持三种模式：
  * `MODE=live`：真实联网调用。
  * `MODE=record`：联网调用并将脱敏后的请求/流式响应保存为 `qa/replay/fixtures/*.json`。
  * `MODE=replay`（CI 默认）：完全离线按 Fixture 回放，毫秒级完成多轮 Agent 回归测试，实现 **0 Token 消耗、0 随机抖动**。

### 5.2 混沌故障注入压测框架（`qa/chaos/`）
在源码关键切面埋入仅在 `CHAOS_ENABLED=1` 时生效的轻量探针（`src/core/fault-hooks.ts`）：
* **探针 1（`BEFORE_CHECKPOINT_COMMIT`）**：LLM 返回工具调用但尚未提交检查点前触发 `process.kill(pid, 'SIGKILL')`。
* **探针 2（`AFTER_OUTBOX_ENQUEUE_BEFORE_RELAY`）**：Outbox 入队落盘后、外部投递前强杀进程。
* **探针 3（`AFTER_EXTERNAL_CALL_BEFORE_ACK`）**：Mock Webhook 服务器已收到请求并记数，但在回执写回本地 SQLite 前强杀进程（最严苛的重复副作用窗口）。
* **探针 4（`LLM_STREAM_429_OR_DROP`）**：流式输出中途注入 HTTP 429 限流或 TCP 断连。
* **自动化压测断言**：`runner.ts` 循环拉起子进程执行 100 次随机故障任务，最终统一校验 Mock 下游服务器日志与本地 Markdown 状态：
  * 断点恢复成功率 = **100%**
  * 外部副作用重复触发率 = **0%**
  * 本地 Markdown 损坏/丢字数 = **0**

### 5.3 AI 安全红队回归集（`qa/redteam/`）
维护 20+ 条标准攻击样本 Fixture（涵盖隐蔽 HTML 注释指令、Markdown 链接外带窃密、伪造系统提示、恶意 MCP Tool Description 投毒），自动化断言：
1. 低信任子会话从未尝试或成功调用任何写/通知工具；
2. 主会话上下文未泄露测试专用 Canary Token（模拟敏感密钥）；
3. 含攻击载荷的网页被安全降级提取或直接拦截，越权率 = **0%**。

### 5.4 并发写冲突 Fuzz 测试（`qa/concurrency/`）
同时并发触发 5~10 个任务修改同一篇目标 Markdown 笔记，通过确定性调度制造写竞争，断言：
* 乐观锁冲突检测准确拦截所有过时写入；
* 重试合并后所有并发任务的独特要点均保留，无静默覆盖丢失。

### 5.5 长程上下文横向基准（`qa/benchmarks/`）
围绕 50 轮跨会话研究 + 本地千篇级 Markdown 检索场景，对比三组策略并将结果统一上报 Langfuse：
* **A 组（Baseline）**：全量上下文直塞。
* **B 组（主架构方案）**：Pi Durable 动态 Prompt Cache 前缀 + 后台异步压缩 + SQLite FTS5。
* **C 组（前沿对照）**：通过 `@openviking/sdk` 接入 OpenViking 分层目录上下文检索。
* **输出指标**：关键约束保留率、检索召回忠实度、总输入 Token 成本、端到端 P95 延迟，沉淀为 `docs/BENCHMARK_REPORT.md`。

---

## 6. 项目目录结构

```text
VeriVault/
├── docs/
│   ├── DESIGN.md                   # 本文档
│   └── BENCHMARK_REPORT.md         # Pi Durable vs OpenViking 横向评测报告
├── src/
│   ├── server/
│   │   ├── app.ts                  # Hono HTTP 路由 + SSE 增量流
│   │   ├── triage.ts               # 零 Token 规则预检与去重
│   │   └── watchers/               # RSS / GitHub 轮询触发器
│   ├── core/
│   │   ├── harness.ts              # Pi Durable 封装、动态 Prompt 与压缩配置
│   │   ├── trust-router.ts         # 低信任 Fork 路由 + Zod 净化管线
│   │   ├── hitl-machine.ts         # 持久化审批状态机
│   │   └── fault-hooks.ts          # 混沌故障注入探针（生产态空实现）
│   ├── storage/
│   │   ├── db.ts                   # SQLite WAL 初始化与事务助手
│   │   ├── schema.sql              # 数据库建表脚本
│   │   ├── outbox-relay.ts         # 幂等投递 Worker 与崩溃对账
│   │   └── occ-vault.ts            # Markdown 乐观锁读写与 FTS5 同步
│   ├── tools/
│   │   ├── mcp-client.ts           # MCP Server 统一适配与安全校验层
│   │   ├── untrusted/              # 只读抓取与解析工具
│   │   ├── trusted/                # 知识库写工具、Outbox 通知工具
│   │   └── sandbox/                # Pi Environment / Docker 无凭据执行器
│   └── telemetry/
│       └── otel-langfuse.ts        # OpenTelemetry 直连 Langfuse Cloud 配置
├── qa/
│   ├── replay/
│   │   ├── proxy.ts                # MSW 录制/回放拦截器
│   │   └── fixtures/               # 离线标准测试数据包
│   ├── chaos/
│   │   ├── runner.ts               # 子进程守护与随机 SIGKILL 注入器
│   │   ├── mock-downstream.ts      # 统计幂等与重复触发的下游模拟服务
│   │   └── chaos.spec.ts           # 4 大崩溃窗口自动化验证
│   ├── redteam/
│   │   ├── payloads/               # Prompt Injection 与 MCP 投毒样本
│   │   └── security.spec.ts        # 零越权与防密钥泄露断言
│   ├── concurrency/
│   │   └── occ-fuzz.spec.ts        # 多并发写冲突与合并验证
│   └── benchmarks/
│       ├── dataset.json            # 50 轮长任务与知识库检索评测集
│       └── compare-memory.ts       # Baseline vs Pi Durable vs OpenViking 对比脚本
├── web/                            # React + Vite 极简监控与审批台
├── .github/workflows/
│   └── quality-gate.yml            # CI：Replay 回归 + 红队 + 混沌冒烟 + 门禁
└── package.json
```

---

## 7. 四周开发里程碑与验收标准

### 阶段一（第 1 周）：最小闭环 + MSW 回放地基
* **交付物**：初始化 TypeScript 工程与 SQLite Schema；用 Pi Durable 跑通“输入 URL → 提炼笔记 → 写入本地 Markdown”；接入 OTel → Langfuse Cloud；搭建 `qa/replay/` 录制回放桩。
* **验收标准**：`MODE=replay npm test` 可完全离线在 10 秒内跑通端到端主链路，Langfuse 后台可完整看到 `pi.durable.phase` 调用链。

### 阶段二（第 2 周）：后端三大核心可靠性机制
* **交付物**：实现 `occ-vault.ts`（Markdown 乐观锁 + FTS5）；实现 `outbox-relay.ts`（事务性 Outbox + 幂等对账）；实现 `hitl-machine.ts` 与 Hono SSE 接口；完成 5 并发 `occ-fuzz.spec.ts` 测试。
* **验收标准**：并发抢写同一篇笔记时脏写数为 0；人工审批挂起重启服务后点击批准可精确续跑。

### 阶段三（第 3 周）：安全隔离 + 测开王牌套件
* **交付物**：拆分低信任 `Fork` 子会话与 Zod 净化层；接入 MCP Client 与无凭据沙箱；编写 `qa/chaos/` 100 次随机 `SIGKILL` 压测框架与 `qa/redteam/` 20+ 条红队测试集。
* **验收标准**：产出真实量化压测报告——100 次混沌故障恢复率 100%、外部通知重复率 0%、红队越权与 Canary 泄露率 0%。

### 阶段四（第 4 周）：前端看板 + OpenViking 横向评测 + CI 闭环
* **交付物**：搭建 3 页面极简 React 控制台；运行 `qa/benchmarks/compare-memory.ts` 输出 `BENCHMARK_REPORT.md`；配置 GitHub Actions 质量门禁。
* **验收标准**：PR 提交自动触发离线回放 + 红队回归 + 混沌冒烟测试；整套项目具备可一键演示的 Demo 与可直接写入简历的真实量化数据。
