-- 1. 两级变更感知预检表（修复纯 URL 哈希导致活文档更新被丢弃的问题）
CREATE TABLE IF NOT EXISTS triage_seen (
  url_hash TEXT PRIMARY KEY,
  source_url TEXT NOT NULL,
  etag TEXT,
  last_modified TEXT,
  last_content_sha256 TEXT,             -- 仅当内容哈希变化或 force_refresh 时再次进入研究环
  last_decision TEXT NOT NULL,          -- 'ACCEPTED' | 'DROPPED' | 'UNCHANGED'
  last_reason TEXT,
  last_request_id TEXT,                 -- sha256(url_hash + ':' + content_sha256)
  updated_at INTEGER NOT NULL
);

-- 2. 持久化人工审批投影表（与 Pi Durable defineSignal 联动，含 TOCTOU 版本锚点）
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  signal_key TEXT NOT NULL UNIQUE,      -- 唤醒 Signal 键（与 tool_task_id 绑定）
  action_type TEXT NOT NULL,            -- 'OVERWRITE_EVERGREEN' | 'RESOLVE_CONTRADICTION' | 'SEND_NOTIFY'
  target_rel_path TEXT,
  expected_doc_version INTEGER,         -- 审批发起时目标笔记版本号，防 TOCTOU 漂移
  expected_sha256 TEXT,                 -- 审批发起时目标笔记内容哈希
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,                 -- 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED' | 'STALE'
  reviewer_note TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);

-- 3. 幂等 Outbox 投递表
CREATE TABLE IF NOT EXISTS outbox_events (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE, -- 规则：sha256(tool_task_id + ':' + event_type + ':' + target)
  task_id TEXT NOT NULL,
  tool_task_id TEXT NOT NULL,           -- Pi Durable 工具任务 ID（crash-invariant）
  event_type TEXT NOT NULL,             -- 'WEBHOOK_NOTIFY' | 'DIGEST_PUSH'
  target TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,                 -- 'PENDING' | 'IN_FLIGHT' | 'DELIVERED' | 'DEAD_LETTER'
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  last_error TEXT,
  external_receipt_id TEXT,             -- 外部服务回执 ID，用于崩溃对账
  lease_until INTEGER,                  -- IN_FLIGHT 租约过期时间，防投递中断卡死
  next_retry_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 4. Markdown 知识库版本、分层元数据、跨介质自愈与全文检索索引
CREATE TABLE IF NOT EXISTS vault_docs (
  rel_path TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                   -- 'source' | 'note'
  status TEXT NOT NULL,                 -- 'draft' | 'active' | 'disputed' | 'evergreen'
  content_sha256 TEXT NOT NULL,
  pending_sha256 TEXT,                  -- 写磁盘前记录的目标 SHA256，用于崩溃前滚自愈
  version INTEGER NOT NULL DEFAULT 1,
  frontmatter_json TEXT,
  updated_by_task TEXT,
  updated_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS vault_fts USING fts5(
  rel_path UNINDEXED,
  kind UNINDEXED,
  title,
  body,
  tags
);
