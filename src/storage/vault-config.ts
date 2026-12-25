export interface VaultLayoutConfig {
  readonly sourcesDir: string;
  readonly notesDir: string;
  readonly protectedHumanNotesHeading: string;
}

export const DEFAULT_VAULT_LAYOUT: VaultLayoutConfig = Object.freeze({
  sourcesDir: "sources",
  notesDir: "notes",
  protectedHumanNotesHeading: "## My Notes",
});

// Apply Windows rules on both hosts so a vault remains safe to sync across platforms.
export function normalizeVaultPath(raw: string): string | undefined {
  const path = raw.trim().replaceAll("\\", "/");
  const unsafe = path.split("/").some(segment =>
    !segment || /[. ]$|[<>:"|?*\x00-\x1f]/.test(segment) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)
  );
  return unsafe ? undefined : path;
}

export function resolveVaultLayout(override: Partial<VaultLayoutConfig> = {}): VaultLayoutConfig {
  const sourcesDir = normalizeVaultPath(
    override.sourcesDir ?? (process.env.VAULT_SOURCES_DIR?.trim() || DEFAULT_VAULT_LAYOUT.sourcesDir),
  );
  const notesDir = normalizeVaultPath(
    override.notesDir ?? (process.env.VAULT_NOTES_DIR?.trim() || DEFAULT_VAULT_LAYOUT.notesDir),
  );
  if (!sourcesDir || !notesDir) throw new Error("Vault directories must be safe relative paths.");

  const sources = sourcesDir.toLowerCase() + "/";
  const notes = notesDir.toLowerCase() + "/";
  if (sources.startsWith(notes) || notes.startsWith(sources)) {
    throw new Error("Source and note directories must not overlap.");
  }
  const protectedHumanNotesHeading = override.protectedHumanNotesHeading ?? DEFAULT_VAULT_LAYOUT.protectedHumanNotesHeading;
  if (!protectedHumanNotesHeading.trim() || /[\r\n]/.test(protectedHumanNotesHeading)) {
    throw new Error("The human notes heading must be a single non-empty line.");
  }
  return { sourcesDir, notesDir, protectedHumanNotesHeading };
}
