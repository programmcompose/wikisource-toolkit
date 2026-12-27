import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { checkTable, parseTable, renderTable, tableDigest, type SumRule } from "./tables";
import { renderPagesTag } from "./parse";
import type { ManifestRow } from "./build";

export const profiles = {
  bse1: { kind: "encyclopedia", prefix: "БСЭ1/" },
  mse1: { kind: "encyclopedia", prefix: "МСЭ1/" },
  sse: { kind: "encyclopedia", prefix: "ССЭ/" },
  census1897: { kind: "statistics", prefix: "" },
  su1919: { kind: "legislation", prefix: "" },
  custom: { kind: "text", prefix: "" },
} as const;

type Author = { id: string; name: string };
type Approval = { status: "confirmed"; basis: string; evidence: string; reviewer: string };
type Law = { year: number; issue: number; number: number; appendix?: number };
export type Provenance = {
  tableSha256?: string;
  profile: keyof typeof profiles; edition: string; volume: string; id: string; authors: Author[];
  approval: Approval; index: string; from: number; to: number; law?: Law; textSha256: string;
};
type Item = {
  id: string; title: string; page?: string; authors: string[]; from: number; to: number; law?: Law;
  section?: string; wiki?: string; csv?: string; checks?: SumRule[];
};
type Project = {
  profile: Provenance["profile"]; edition: string; volume: string; prefix?: string; index: string;
  summary: string; authors: Author[]; rights: Record<string, Approval | { status: "pending" | "blocked" }>; items: Item[];
};

const filled = (s: unknown): s is string => typeof s === "string" && s.trim() === s && !!s;
const positive = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0;
const safe = (s: unknown) => filled(s) && !/[|#\[\]{}<>"\x00-\x1f]/.test(s);
const approved = (r: any): r is Approval => r?.status === "confirmed" && filled(r.basis) && filled(r.reviewer)
  && filled(r.evidence) && /^https?:\/\//i.test(r.evidence) && URL.canParse(r.evidence);
const validLaw = (law?: Law) => law && [law.year, law.issue, law.number].every(positive)
  && (law.appendix === undefined || positive(law.appendix));
const validAuthor = (a: Author) => filled(a?.id) && filled(a.name);

export function validProvenance(p: Provenance) {
  return !!p && Object.hasOwn(profiles, p.profile) && [p.edition, p.volume, p.id].every(filled)
    && Array.isArray(p.authors) && p.authors.length > 0 && p.authors.every(validAuthor)
    && approved(p.approval) && safe(p.index) && positive(p.from) && positive(p.to) && p.to >= p.from
    && (p.profile === "su1919" ? validLaw(p.law) && p.law?.year === 1919 : p.law === undefined)
    && (p.tableSha256 === undefined || /^[a-f0-9]{64}$/.test(p.tableSha256))
    && /^[a-f0-9]{64}$/.test(p.textSha256);
}

async function input(root: string, file: string) {
  if (!filled(file)) throw Error("Нет имени файла");
  const path = await realpath(resolve(root, file));
  const rel = relative(root, path);
  if (!rel || isAbsolute(rel) || rel.split(sep).includes("..")) {
    throw Error("Файл вне каталога проекта");
  }
  return Bun.file(path).text();
}

export async function buildEdition(path: string, dir: string) {
  const root = await realpath(dirname(path));
  const project: Project = await Bun.file(path).json();
  const { profile, edition, volume, index, summary, rights } = project;
  if (!Object.hasOwn(profiles, profile) || ![edition, volume, summary].every(filled) || !safe(index)
    || !Array.isArray(project.authors) || !project.authors.every(validAuthor) || !Array.isArray(project.items)
    || !project.items.length || !rights || typeof rights !== "object" || Array.isArray(rights)) throw Error("Некорректный проект издания");
  const prefix = project.prefix ?? profiles[profile].prefix;
  const registry = new Map(project.authors.map(a => [a.id, a.name]));
  if (typeof prefix !== "string" || registry.size !== project.authors.length) throw Error("Проверьте префикс и идентификаторы авторов");
  const ids = new Set<string>(), pages = new Set<string>(), laws = new Set<string>();
  const ready: ManifestRow[] = [], held: { id: string; reason: string }[] = [];
  for (const [i, item] of project.items.entries()) {
    const { id, title, from, to, law } = item;
    if (!filled(id) || ids.has(id) || !safe(title) || !positive(from) || !positive(to) || to < from) throw Error("Ошибка карточки № " + (i + 1));
    ids.add(id);
    let page = prefix + title;
    if (profile === "su1919") {
      if (!validLaw(law) || law?.year !== 1919) throw Error("Нужны год 1919, выпуск и номер документа: " + id);
      const identity = [law.year, law.issue, law.number, law.appendix ?? 0].join("/");
      if (laws.has(identity)) throw Error("Повтор документа: " + identity);
      laws.add(identity);
      page = prefix + law.year + "/№ " + law.issue + "/Ст. " + law.number
        + (law.appendix ? "/Приложение " + law.appendix : "") + "/" + title;
    } else if (law !== undefined) throw Error("Для law требуется профиль su1919");
    if (item.page !== undefined) {
      if (!safe(item.page)) throw Error("Проверьте название страницы: " + id);
      page = item.page;
    }
    const key = page.normalize("NFC").replace(/[\s_]+/g, " ").toLowerCase();
    if (!safe(page) || pages.has(key)) throw Error("Некорректное или повторное название: " + page);
    pages.add(key);
    const approval = Object.hasOwn(rights, id) ? rights[id] : undefined;
    if (!approved(approval)) {
      held.push({ id, reason: approval?.status === "blocked" ? "blocked" : "unconfirmed" });
      continue;
    }
    if (!Array.isArray(item.authors) || !item.authors.length || item.authors.some(a => !registry.has(a))) {
      held.push({ id, reason: "unknown_author" });
      continue;
    }
    const authors = item.authors.map(id => ({ id, name: registry.get(id)! }));
    if ([item.csv, item.wiki, item.section].filter(v => v !== undefined).length !== 1
      || (item.checks !== undefined && !item.csv)) throw Error("Укажите один источник: " + id);
    const name = String(i + 1).padStart(4, "0");
    let text: string, tableSha256: string | undefined;
    if (item.section !== undefined) {
      if (!safe(item.section) || to - from >= 500) throw Error("Некорректное включение: " + id);
      text = renderPagesTag({ index, from, to, section: item.section });
    } else if (item.csv !== undefined) {
      const rows = parseTable(await input(root, item.csv));
      const errors = checkTable(rows, item.checks ?? []);
      if (errors.length) { held.push({ id, reason: errors.join("; ") }); continue; }
      const table = renderTable(rows);
      tableSha256 = tableDigest(rows);
      text = table.wiki;
      await Bun.write(join(dir, "text", name + ".txt"), table.text);
    } else {
      text = await input(root, item.wiki!);
      if (!text.trim() || /<\s*pages\b/i.test(text)) throw Error("Пустой текст или включение без section: " + id);
    }
    const file = "wiki/" + name + ".wiki";
    const textSha256 = new Bun.CryptoHasher("sha256").update(text).digest("hex");
    const provenance = { profile, edition, volume, id, index, from, to, authors, approval, law, textSha256, tableSha256 };
    ready.push({ title, page, file, summary, provenance });
    await Bun.write(join(dir, file), text);
  }
  await Bun.write(join(dir, "manifest.jsonl"), ready.map(r => JSON.stringify(r) + "\n").join(""));
  const report = { profile, edition, volume, ready: ready.length, held };
  await Bun.write(join(dir, "report.json"), JSON.stringify(report, null, 2) + "\n");
  return report;
}
