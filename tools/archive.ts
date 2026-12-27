import { join, resolve } from "node:path";
import { Client } from "../pipeline/lib";
import { inspect, load, readReceipts, sha, type Options, type Operation } from "./batch";
import { newDirectory } from "./queue";

const entities = new Map(Object.entries({
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", thinsp: " ", shy: "",
  ndash: "–", mdash: "—", laquo: "«", raquo: "»", hellip: "…", minus: "−", times: "×",
}));

export async function plainText(html: string) {
  const clean = new HTMLRewriter()
    .on("style, script, .pagenumber, .mw-editsection, .mw-cite-backlink, .noprint", { element(e) { e.remove(); } })
    .on("p, div, li, tr, h1, h2, h3, h4, h5, h6, br, hr, dt, dd", { element(e) { e.after("\n"); } })
    .on("td, th", { element(e) { e.after("\t"); } })
    .transform(new Response(html));
  let text = "";
  await new HTMLRewriter().onDocument({ text(chunk) { text += chunk.text; } }).transform(clean).text();
  const result = text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (raw, name: string) => {
    if (!name.startsWith("#")) return entities.get(name) ?? raw;
    const value = Number(name.slice(1).replace(/^x/i, "0x"));
    return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : raw;
  }).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!result || /<pages\b|\{\{|\[\[/i.test(result)) throw Error("Нет самостоятельного текста или осталась викиразметка");
  return result + "\n";
}

type Entry = Pick<Operation, "title" | "page" | "sources"> & {
  revid: number; url: string; wiki: string; txt: string; wikiSha256: string; txtSha256: string;
};
type Catalog = { version: 1; edition: string; volume: string; planSha256: string; api: string; entries: Entry[] };
const revisionUrl = (api: string, page: string, id: number) => {
  const url = new URL("index.php", api);
  url.search = new URLSearchParams({ title: page, oldid: String(id) }).toString();
  return url.href;
};

async function verify(dir: string) {
  const data = await Bun.file(join(dir, "catalog.json")).bytes();
  const checksum = await Bun.file(join(dir, "catalog.sha256")).text();
  if (new Bun.CryptoHasher("sha256").update(data).digest("hex") !== checksum.trim()) throw Error("Изменена опись");
  const catalog: Catalog = JSON.parse(new TextDecoder().decode(data));
  if (catalog.version !== 1 || !catalog.edition?.trim() || !catalog.volume?.trim()
      || !/^[a-f0-9]{64}$/.test(catalog.planSha256) || !Array.isArray(catalog.entries) || !catalog.entries.length) {
    throw Error("Некорректная опись");
  }
  const pages = new Set<string>(), revisions = new Set<number>();
  for (const e of catalog.entries) {
    if (!e.title || !e.page || pages.has(e.page) || revisions.has(e.revid) || !Number.isSafeInteger(e.revid) || e.revid <= 0
      || e.url !== revisionUrl(catalog.api, e.page, e.revid) || !Array.isArray(e.sources)
      || e.sources.some(s => !s.page || !Number.isSafeInteger(s.revid) || s.revid < 1)
      || e.wiki !== e.revid + ".wiki" || e.txt !== e.revid + ".txt") throw Error("Ошибка описи: " + e.page);
    pages.add(e.page);
    revisions.add(e.revid);
    for (const ext of ["wiki", "txt"] as const) {
      const file = Bun.file(join(dir, e[ext]));
      const expected = ext === "wiki" ? e.wikiSha256 : e.txtSha256;
      if (!file.size || new Bun.CryptoHasher("sha256").update(await file.bytes()).digest("hex") !== expected) {
        throw Error("Ошибка контрольной суммы: " + e[ext]);
      }
    }
  }
  return catalog.entries.length;
}

export async function runArchive(command: string, options: Options & { edition?: string; volume?: string }) {
  if (!options.dir) throw Error("Укажите --dir");
  const dir = resolve(options.dir);
  let destination = dir;
  if (command === "export") {
    const { edition, volume, out } = options;
    if (!edition?.trim() || !volume?.trim() || !out) throw Error("Укажите --edition, --volume и --out");
    destination = resolve(out);
    const { plan, hash } = await load(dir);
    const receipts = await readReceipts(dir, hash, plan);
    if (receipts.size !== plan.operations.length) throw Error("Не все статьи опубликованы");
    const api = new Client(undefined, console.error);
    const catalog: Catalog = { version: 1, edition, volume, planSha256: hash, api: plan.api, entries: [] };
    await newDirectory(destination, async stage => {
      for (const op of plan.operations) {
        const revid = receipts.get(op.page)!;
        const { result, text, preview } = await inspect(api, dir, op, revid, true);
        if (result.code !== "verified" || !preview) throw Error(op.page + ": " + result.code);
        const plain = await plainText(preview);
        const wiki = revid + ".wiki", txt = revid + ".txt";
        await Bun.write(join(stage, wiki), text);
        await Bun.write(join(stage, txt), plain);
        catalog.entries.push({ title: op.title, page: op.page, sources: op.sources, revid,
          url: revisionUrl(plan.api, op.page, revid), wiki, txt, wikiSha256: op.sha256, txtSha256: sha(plain) });
      }
      const data = JSON.stringify(catalog, null, 2) + "\n";
      await Bun.write(join(stage, "catalog.json"), data);
      await Bun.write(join(stage, "catalog.sha256"), sha(data) + "\n");
      await verify(stage);
    });
  }
  const verified = await verify(destination);
  console.log(options.json ? JSON.stringify({ dir: destination, verified }) : "Проверено статей: " + verified + " · " + destination);
}
