import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseDocument } from "yaml";
import { z } from "zod";
import { normalizeVaultPath, resolveVaultLayout, type VaultLayoutConfig } from "./vault-config.js";

export const HUMAN_NOTES_START = "<!-- human-notes:start -->";
export const HUMAN_NOTES_END = "<!-- human-notes:end -->";

export type VaultLintErrorCode =
  | "INVALID_PATH"
  | "INVALID_FRONTMATTER"
  | "HUMAN_NOTES_TAMPERED"
  | "INVALID_WIKILINK"
  | "DANGLING_SOURCE_LINK"
  | "MISSING_SOURCE_CITATION"
  | "SOURCE_OVERWRITE_FORBIDDEN";

export interface VaultLintIssue {
  readonly code: VaultLintErrorCode;
  readonly message: string;
}

export const VaultFrontmatterSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  kind: z.enum(["source", "note"]),
  status: z.enum(["draft", "active", "disputed", "evergreen"]),
  tags: z.array(z.string().min(1)),
  sources: z.array(z.string().min(1)),
  updated_at: z.string().regex(/^\d{4}-\d{2}-\d{2}/),
}).passthrough();

export type VaultFrontmatter = z.infer<typeof VaultFrontmatterSchema>;

interface VaultWriteInput {
  readonly vaultDir: string;
  readonly relPath: string;
  readonly content: string;
  readonly previousContent?: string;
  readonly existingSourcePaths?: ReadonlySet<string>;
  readonly layout?: Partial<VaultLayoutConfig>;
}

export function validateVaultRelPath(vaultDir: string, rawPath: string) {
  const relPath = normalizeVaultPath(rawPath);
  if (!relPath?.endsWith(".md")) {
    return { ok: false, error: "Expected a vault-relative Markdown path." } as const;
  }

  // Lexical containment alone would allow a symlink or Windows junction to escape the vault.
  let current = resolve(vaultDir);
  const segments = relPath.split("/");
  for (const [i, segment] of segments.entries()) {
    current = join(current, segment);
    const entry = lstatSync(current, { throwIfNoEntry: false });
    if (entry && !(i === segments.length - 1 ? entry.isFile() : entry.isDirectory())) {
      return { ok: false, error: "Vault paths must use regular directories and files." } as const;
    }
  }
  return { ok: true, relPath, absPath: current } as const;
}

export function parseFrontmatter(markdown: string) {
  const opening = /^---\r?\n/.exec(markdown);
  if (!opening) return undefined;
  const remaining = markdown.slice(opening[0].length);
  const closing = /^---[ \t]*(?:\r?\n|$)/m.exec(remaining);
  if (!closing) return undefined;
  const raw = remaining.slice(0, closing.index);
  const body = remaining.slice(closing.index + closing[0].length);
  try {
    const doc = parseDocument(raw, { version: "1.2" });
    if (doc.errors.length || doc.warnings.length) return undefined;
    // Metadata is also persisted as JSON. Reject recursive aliases and expansion bombs.
    const data: unknown = doc.toJS({ maxAliasCount: 0 });
    if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
    return { raw, data: data as Record<string, unknown>, body };
  } catch {
    return undefined;
  }
}

export function extractHumanNotesBlock(markdown: string) {
  const start = markdown.indexOf(HUMAN_NOTES_START);
  const end = markdown.indexOf(HUMAN_NOTES_END);
  if (start === -1 && end === -1) return undefined;
  if (start === -1 || end < start ||
      markdown.lastIndexOf(HUMAN_NOTES_START) !== start || markdown.lastIndexOf(HUMAN_NOTES_END) !== end) {
    return { malformed: true } as const;
  }
  return markdown.slice(start, end + HUMAN_NOTES_END.length);
}

function reject(code: VaultLintErrorCode, message: string) {
  const errors: VaultLintIssue[] = [{ code, message }];
  return { ok: false, errors } as const;
}

function sourceExists(input: VaultWriteInput, prefix: string, target: string) {
  const normalized = normalizeVaultPath(target);
  if (!normalized?.startsWith(prefix)) return false;
  const path = normalized.endsWith(".md") ? normalized : normalized + ".md";
  const checked = validateVaultRelPath(input.vaultDir, path);
  if (!checked.ok) return false;
  return input.existingSourcePaths?.has(checked.relPath) ||
    input.existingSourcePaths?.has(checked.relPath.slice(0, -3)) ||
    lstatSync(checked.absPath, { throwIfNoEntry: false })?.isFile();
}

function checkLinks(input: VaultWriteInput, sources: string[], body: string, prefix: string) {
  for (const source of sources) {
    if (!sourceExists(input, prefix, source)) {
      return reject("DANGLING_SOURCE_LINK", "Every sources entry must reference existing evidence.");
    }
  }
  for (const fragment of body.split("[[").slice(1)) {
    const end = fragment.indexOf("]]");
    const target = fragment.slice(0, end).split(/[|#]/, 1)[0]?.trim();
    const path = target && normalizeVaultPath(target);
    if (end < 0 || !path || /[\[\]\r\n]/.test(fragment.slice(0, end))) {
      return reject("INVALID_WIKILINK", "Expected a closed wikilink with a safe relative target.");
    }
    if (path.startsWith(prefix) && !sourceExists(input, prefix, path)) {
      return reject("DANGLING_SOURCE_LINK", "Source wikilink has no corresponding evidence file.");
    }
  }
  return undefined;
}

export function lintVaultWrite(input: VaultWriteInput) {
  const checked = validateVaultRelPath(input.vaultDir, input.relPath);
  if (!checked.ok) return reject("INVALID_PATH", checked.error);
  const parsed = parseFrontmatter(input.content);
  const result = VaultFrontmatterSchema.safeParse(parsed?.data);
  if (!parsed || !result.success) {
    return reject("INVALID_FRONTMATTER", "Expected YAML frontmatter matching the vault schema.");
  }

  const frontmatter = result.data;
  const layout = resolveVaultLayout(input.layout);
  const isSource = frontmatter.kind === "source";
  const directory = isSource ? layout.sourcesDir : layout.notesDir;
  if (!checked.relPath.startsWith(directory + "/")) {
    return reject("INVALID_PATH", "Document kind does not match the configured directory.");
  }
  if (isSource && input.previousContent !== undefined) {
    return reject("SOURCE_OVERWRITE_FORBIDDEN", "Save new evidence under a different slug.");
  }

  // Compare the original strings without YAML decoding, trimming, or normalizing line endings.
  const previous = extractHumanNotesBlock(input.previousContent ?? "");
  const current = extractHumanNotesBlock(input.content);
  if (typeof current === "object" || (previous !== undefined && previous !== current) ||
      (current !== undefined && !parsed.body.includes(current))) {
    return reject("HUMAN_NOTES_TAMPERED", "Keep the protected human notes block intact in the body.");
  }
  if (!isSource && frontmatter.status !== "draft" && !frontmatter.sources.length) {
    return reject("MISSING_SOURCE_CITATION", "Non-draft notes require at least one source.");
  }
  const issue = checkLinks(input, frontmatter.sources, parsed.body, layout.sourcesDir + "/");
  return issue ?? { ok: true, frontmatter, normalizedRelPath: checked.relPath, body: parsed.body } as const;
}
