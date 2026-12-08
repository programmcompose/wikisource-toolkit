import { randomUUID } from "node:crypto";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ManifestRow } from "./build";

async function writeAtomic(target: string, text: string) {
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await Bun.write(temporary, text);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function writeTransclusionManifest(
  dir: string,
  kind: "pages" | "pages-complex",
  drafts: Array<{ row: Omit<ManifestRow, "file">; id: string; text: string }>,
) {
  const rows: ManifestRow[] = [];
  for (const { row, id, text } of drafts) {
    if (!/^[\w-]+$/.test(id)) throw new Error(`Недопустимый ID статьи: ${id}`);
    const hash = new Bun.CryptoHasher("sha256").update(text).digest("hex");
    const file = `wiki-${kind}/${id}-${hash}.wiki`;
    const target = join(dir, file);
    const previous = Bun.file(target);
    if (!(await previous.exists()) || await previous.text() !== text) await writeAtomic(target, text);
    rows.push({ ...row, file });
  }
  await writeAtomic(join(dir, `manifest-${kind}.jsonl`), rows.map((row) => JSON.stringify(row) + "\n").join(""));
}
