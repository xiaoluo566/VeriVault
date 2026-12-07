import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { defineTool, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import type { SharedSqliteAdapter } from "../../storage/sqlite-adapter.js";

export interface WriteNoteToolOptions {
  readonly vaultDir: string;
  readonly adapter: SharedSqliteAdapter;
}

function validateVaultRelPath(
  vaultDir: string,
  rawPath: string,
): { ok: true; relPath: string; absPath: string } | { ok: false; error: string } {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "rel_path must not be empty." };
  }
  if (isAbsolute(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[a-zA-Z]:/.test(trimmed)) {
    return { ok: false, error: `Absolute paths are not allowed: ${rawPath}` };
  }

  const normalized = trimmed.replace(/\\/g, "/");
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return { ok: false, error: `Path traversal or empty segment is not allowed: ${rawPath}` };
  }
  if (!normalized.endsWith(".md")) {
    return { ok: false, error: `Vault notes must use .md extension: ${rawPath}` };
  }

  const vaultRoot = resolve(vaultDir);
  const absPath = resolve(vaultRoot, normalized);
  const relCheck = relative(vaultRoot, absPath);
  if (relCheck.startsWith("..") || isAbsolute(relCheck) || !absPath.startsWith(`${vaultRoot}${sep}`)) {
    return { ok: false, error: `Path escapes vault directory: ${rawPath}` };
  }

  return { ok: true, relPath: normalized, absPath };
}

function renderMarkdownNote(
  title: string,
  content: string,
  tags: readonly string[],
  nowMs: number,
): string {
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const tagList = tags.map((t) => `"${t.replace(/"/g, "")}"`).join(", ");
  const hasFrontmatter = content.trimStart().startsWith("---\n") || content.trimStart().startsWith("---\r\n");
  if (hasFrontmatter) {
    return content.endsWith("\n") ? content : `${content}\n`;
  }

  const frontmatter = [
    "---",
    `title: "${title.replace(/"/g, "")}"`,
    "type: note",
    "status: active",
    `topics: [${tagList}]`,
    `created: ${today}`,
    `updated: ${today}`,
    "confidence: medium",
    "---",
    "",
  ].join("\n");

  const body = content.trimStart().startsWith("#") ? content : `# ${title}\n\n${content}`;
  return `${frontmatter}${body.endsWith("\n") ? body : `${body}\n`}`;
}

export function createTrustedWriteNoteTool(options: WriteNoteToolOptions) {
  const { vaultDir, adapter } = options;

  return defineTool({
    name: "write_note",
    description: "Write a Markdown research note atomically into the local Vault and update vault_docs + vault_fts.",
    parameters: obj({
      rel_path: str({ description: "Vault-relative Markdown file path (e.g. notes/pi-durable.md)." }),
      title: str({ description: "Note title." }),
      content: str({ description: "Markdown body content." }),
      tags: opt(arr(str(), { description: "Optional topic tags." })),
    }),
    replay: "safe",
    async execute(args, api): Promise<ToolExecutionResult> {
      const checked = validateVaultRelPath(vaultDir, args.rel_path);
      if (!checked.ok) {
        return {
          isError: true,
          output: [{ type: "text", text: checked.error }],
        };
      }

      const now = api.now();
      const tags = args.tags ?? [];
      const markdown = renderMarkdownNote(args.title, args.content, tags, now);
      const sha256 = createHash("sha256").update(markdown, "utf8").digest("hex");

      await mkdir(dirname(checked.absPath), { recursive: true });
      const tmpPath = `${checked.absPath}.tmp.${randomUUID()}`;
      await writeFile(tmpPath, markdown, "utf8");
      await rename(tmpPath, checked.absPath);

      const version = await adapter.transaction(async (tx) => {
        const existing = await tx.get<{ version: number }>(
          "SELECT version FROM vault_docs WHERE rel_path = ?",
          checked.relPath,
        );
        const nextVersion = existing ? existing.version + 1 : 1;

        await tx.run(
          `INSERT INTO vault_docs (rel_path, content_sha256, pending_sha256, version, frontmatter_json, updated_by_task, updated_at)
           VALUES (?, ?, NULL, ?, ?, ?, ?)
           ON CONFLICT(rel_path) DO UPDATE SET
             content_sha256 = excluded.content_sha256,
             pending_sha256 = NULL,
             version = excluded.version,
             frontmatter_json = excluded.frontmatter_json,
             updated_by_task = excluded.updated_by_task,
             updated_at = excluded.updated_at`,
          checked.relPath,
          sha256,
          nextVersion,
          JSON.stringify({ title: args.title, tags }),
          String(api.taskId),
          now,
        );

        await tx.run("DELETE FROM vault_fts WHERE rel_path = ?", checked.relPath);
        await tx.run(
          "INSERT INTO vault_fts (rel_path, title, body, tags) VALUES (?, ?, ?, ?)",
          checked.relPath,
          args.title,
          markdown,
          tags.join(" "),
        );

        return nextVersion;
      });

      return {
        output: [
          {
            type: "text",
            text: `Saved ${checked.relPath} (version=${version}, sha256=${sha256.slice(0, 12)})`,
          },
        ],
        details: {
          relPath: checked.relPath,
          version,
          sha256,
        },
      };
    },
  });
}
