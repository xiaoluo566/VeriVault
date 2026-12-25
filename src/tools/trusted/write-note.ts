import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import type { SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import type { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { arr, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { stringify } from "yaml";
import { resolveVaultLayout, type VaultLayoutConfig } from "../../storage/vault-config.js";
import {
  extractHumanNotesBlock, HUMAN_NOTES_END, HUMAN_NOTES_START, lintVaultWrite,
  parseFrontmatter, validateVaultRelPath, type VaultLintIssue,
} from "../../storage/vault-lint.js";

export interface WriteNoteToolOptions {
  readonly vaultDir: string;
  readonly db: NodeSqliteDatabase;
  readonly layout?: Partial<VaultLayoutConfig>;
}

type ValidDocument = Extract<ReturnType<typeof lintVaultWrite>, { ok: true }>;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function rejected(errors: readonly VaultLintIssue[]): ToolExecutionResult {
  return { isError: true, output: [{ type: "text", text: JSON.stringify(errors) }] };
}

function invalidPath(): ToolExecutionResult {
  return rejected([{ code: "INVALID_PATH", message: "Expected a safe Markdown path in the configured layer." }]);
}

async function readPrevious(path: string) {
  try {
    const bytes = await readFile(path);
    return isUtf8(bytes) ? bytes.toString("utf8") : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function publish(path: string, markdown: string) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${randomUUID()}`;
  try {
    await writeFile(tmp, markdown, { flag: "wx", flush: true });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

async function indexDocument(
  tx: SqliteExecutor, doc: ValidDocument, sha256: string, task: string, now: number,
) {
  const { normalizedRelPath: path, frontmatter: meta, body } = doc;
  const row = await tx.get<{ version: number }>(
    `INSERT INTO vault_docs
       (rel_path, kind, status, content_sha256, frontmatter_json, updated_by_task, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(rel_path) DO UPDATE SET
       kind = excluded.kind, status = excluded.status, content_sha256 = excluded.content_sha256,
       pending_sha256 = NULL, version = vault_docs.version + 1,
       frontmatter_json = excluded.frontmatter_json, updated_by_task = excluded.updated_by_task,
       updated_at = excluded.updated_at
     RETURNING version`,
    path, meta.kind, meta.status, sha256, JSON.stringify(meta), task, now,
  );
  if (!row) throw new Error("Missing vault document version after upsert");
  await tx.run("DELETE FROM vault_fts WHERE rel_path = ?", path);
  await tx.run(
    "INSERT INTO vault_fts (rel_path, kind, title, body, tags) VALUES (?, ?, ?, ?, ?)",
    path, meta.kind, meta.title, body, meta.tags.join(" "),
  );
  return row.version;
}

interface WriteRequest {
  readonly relPath: string;
  readonly sourceHash?: string;
  readonly render: (id: string, timestamp: string, previous?: string) => string;
}

function createWriter({ vaultDir, db, layout: override }: WriteNoteToolOptions) {
  const layout = resolveVaultLayout(override);
  async function write(request: WriteRequest, api: ToolExecutionApi): Promise<ToolExecutionResult> {
    const { sourceHash } = request;
    const layer = sourceHash ? layout.sourcesDir : layout.notesDir;
    // Serialize the disk check and publication with the index update on Pi's FIFO queue.
    return db.transaction(async (tx): Promise<ToolExecutionResult> => {
      const checked = validateVaultRelPath(vaultDir, request.relPath);
      if (!checked.ok || !checked.relPath.startsWith(layer + "/")) return invalidPath();
      const { relPath, absPath } = checked;
      const previousContent = await readPrevious(absPath);
      if (previousContent === null) {
        return rejected([{
          code: sourceHash ? "SOURCE_OVERWRITE_FORBIDDEN" : "HUMAN_NOTES_TAMPERED",
          message: "Cannot safely preserve an existing document with invalid UTF-8.",
        }]);
      }
      if (sourceHash && previousContent !== undefined) {
        const old = parseFrontmatter(previousContent);
        if (old?.data.content_sha256 === sourceHash && digest(old.body) === sourceHash) {
          return {
            output: [{ type: "text", text: `Already saved ${relPath}` }],
            details: { relPath, already_exists: true, content_sha256: sourceHash },
          };
        }
      }
      const now = api.now();
      const content = request.render(basename(relPath, ".md"), new Date(now).toISOString(), previousContent);
      const doc = lintVaultWrite({ vaultDir, relPath, content, previousContent, layout });
      if (!doc.ok) return rejected(doc.errors);
      const sha256 = digest(content);
      const version = await indexDocument(tx, doc, sha256, String(api.taskId), now);
      await publish(absPath, content);
      return {
        output: [{ type: "text", text: `Saved ${relPath} (version=${version})` }],
        details: { relPath, version, sha256, already_exists: false },
      };
    });
  }
  return { layout, write };
}

function documentWithBody(fields: Record<string, unknown>, body: string) {
  return `---\n${stringify(fields, { lineWidth: 0 })}---\n${body}`;
}

export function createSaveSourceTool(options: WriteNoteToolOptions) {
  const { layout, write } = createWriter(options);
  return defineTool({
    name: "save_source",
    description: "Save immutable evidence from fetch_web. Use a new slug when the text changes.",
    parameters: obj({
      slug: str(), title: str(), source_url: str(), content: str(),
      tags: opt(arr(str())), etag: opt(str()), last_modified: opt(str()),
    }),
    replay: "safe",
    async execute(args, api): Promise<ToolExecutionResult> {
      const slug = args.slug.trim().replace(/\.md$/, "");
      if (!slug || /[/\\]|\.\./.test(args.slug)) return invalidPath();
      const sourceHash = digest(args.content);
      return write({
        relPath: `${layout.sourcesDir}/${slug}.md`,
        sourceHash,
        render: (id, timestamp) => documentWithBody({
          id, title: args.title, kind: "source", status: "active", tags: args.tags ?? [],
          sources: [], updated_at: timestamp.slice(0, 10), source_url: args.source_url,
          etag: args.etag, last_modified: args.last_modified,
          content_sha256: sourceHash, fetched_at: timestamp,
        }, args.content),
      }, api);
    },
  });
}

export function createTrustedWriteNoteTool(options: WriteNoteToolOptions) {
  const { layout, write } = createWriter(options);
  return defineTool({
    name: "write_note",
    description: "Write a Markdown theme note. Cite immutable evidence in sources and inline wikilinks.",
    parameters: obj({
      rel_path: str({ description: `Vault-relative path under ${layout.notesDir}/ ending in .md` }),
      title: str(), content: str(), status: opt(oneOf(["draft", "active", "disputed", "evergreen"])),
      tags: opt(arr(str())), sources: opt(arr(str())),
    }),
    replay: "safe",
    async execute(args, api): Promise<ToolExecutionResult> {
      return write({
        relPath: args.rel_path,
        render(id, timestamp, previous) {
          if (/^---\r?\n/.test(args.content)) return args.content;
          const old = extractHumanNotesBlock(previous ?? "");
          const block = typeof old === "string" ? old : `${HUMAN_NOTES_START}\n${HUMAN_NOTES_END}`;
          return documentWithBody({
            id, title: args.title, kind: "note", status: args.status ?? "active",
            tags: args.tags ?? [], sources: args.sources ?? [], updated_at: timestamp.slice(0, 10),
          }, `${args.content}\n\n${layout.protectedHumanNotesHeading}\n\n${block}\n`);
        },
      }, api);
    },
  });
}
