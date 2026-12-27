import { renderedDigest } from "../pipeline/tables";
import { validProvenance } from "../pipeline/edition";
import { appendFile, lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { API, Client, csrfToken, localTestMode, login, sleep } from "../pipeline/lib";
import { lockPublisher } from "../pipeline/lock";
import { BSE1 } from "../pipeline/profile";
import type { ManifestRow } from "../pipeline/build";

export type Options = { dir?: string; manifest?: string; out?: string; approve?: string; limit?: string; json?: boolean; "page-namespace"?: string };
type Source = { page: string; revid: number };
export type Operation = Omit<ManifestRow, "file"> & { sha256: string; renderSha256: string; sources: Source[] };
type Plan = { schemaVersion: 1; api: string; operations: Operation[] };
type Receipt = { schemaVersion: 1; planSha256: string; page: string; revid: number; at: string };
type Code = "ready" | "verified" | "pending" | "payload_changed" | "source_changed" | "target_exists"
  | "matching_unrecorded" | "published_changed" | "render_changed" | "render_error";
type Result = { page: string; code: Code; revid?: number; source?: string };
type Live = { revid: number; content: string };

export const sha = (data: string) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
const validSha = (hash: unknown): hash is string => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash);
const validTitle = (title: unknown): title is string =>
  typeof title === "string" && title.trim() === title && title.length > 0 && !/[|#\[\]{}<>\x00-\x1f]/.test(title);
const nonempty = (s: unknown): s is string => typeof s === "string" && s.trim().length > 0;
const positiveInt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const safePayload = (text: string) => !!text.trim() && !/\{\{\s*БСЭ1\/Автор|<\s*(?:section|noinclude)\b/i.test(text);
const payload = (dir: string, hash: string) => join(dir, "text", `${hash}.wiki`);
const renderError = (html: string) => /class=["'][^"']*\b(?:error|mw-ext-error|prp-pages-output-error|mw-broken-media)\b/i.test(html);

function sourceTitles(text: string, namespace: string) {
  const tags = text.match(/<\s*pages\b[^>]*>/gi) ?? [];
  const pages = new Set<string>();
  for (const tag of tags) {
    const match = /^<pages index="([^"]+)" from=(\d+) to=(\d+) fromsection="[^"]+" tosection="[^"]+" \/>$/.exec(tag);
    if (!match) throw new Error("Поддерживается формат <pages>, создаваемый transclude.ts");
    const [, file, from, to] = match;
    const first = Number(from), last = Number(to);
    if (!validTitle(file) || !positiveInt(first) || !positiveInt(last) || last < first || last - first >= 500) {
      throw new Error(`Недопустимый диапазон включения: ${tag}`);
    }
    for (let n = first; n <= last; n++) pages.add(`${namespace}:${file}/${n}`);
  }
  return [...pages];
}

export async function lookup(api: Client, titles: string[]): Promise<Map<string, Live | null>> {
  const result = new Map<string, Live | null>();
  for (let i = 0; i < titles.length; i += 50) {
    const batch = titles.slice(i, i + 50);
    const data = await api.call({ action: "query", titles: batch.join("|"), prop: "revisions", rvprop: "ids|content", rvslots: "main" });
    if (!Array.isArray(data.query?.pages)) throw new Error(`Не удалось прочитать ревизии: ${data.error?.code ?? "unexpected_response"}`);
    for (const page of data.query.pages) {
      const rev = page.revisions?.[0];
      if (page.missing) result.set(page.title, null);
      else if (positiveInt(rev?.revid) && typeof rev?.slots?.main?.content === "string") {
        result.set(page.title, { revid: rev.revid, content: rev.slots.main.content });
      }
    }
    const absent = batch.find((title) => !result.has(title));
    if (absent) throw new Error(`API не вернул страницу «${absent}». Проверьте каноническое название и доступность ревизии.`);
  }
  return result;
}

async function render(api: Client, page: string, text?: string, revid?: number) {
  const data = await api.call({
    action: "parse", prop: "text|revid", disablelimitreport: "1", disableeditsection: "1",
    ...(text === undefined ? { oldid: String(revid) } : { title: page, text, contentmodel: "wikitext" }),
  });
  if (typeof data.parse?.text !== "string" || (revid !== undefined && data.parse.revid !== revid)) {
    throw new Error(`Не удалось получить рендер «${page}»: ${data.error?.code ?? "unexpected_response"}`);
  }
  return data.parse.text as string;
}

function validateOperation(value: Operation): boolean {
  return !!value && validTitle(value.page) && nonempty(value.title) && nonempty(value.summary)
    && (value.provenance === undefined || (validProvenance(value.provenance) && value.provenance.textSha256 === value.sha256))
    && validSha(value.sha256) && validSha(value.renderSha256) && Array.isArray(value.sources)
    && value.sources.every((source) => !!source && validTitle(source.page) && positiveInt(source.revid))
    && new Set(value.sources.map((source) => source.page)).size === value.sources.length;
}

export async function load(dir: string) {
  const data = await Bun.file(join(dir, "plan.json")).text();
  const plan: Plan = JSON.parse(data);
  if (plan?.schemaVersion !== 1 || !Array.isArray(plan.operations) || !plan.operations.length
      || !plan.operations.every(validateOperation)
      || new Set(plan.operations.map((item) => item.page)).size !== plan.operations.length) {
    throw new Error("Некорректный план партии (plan.json)");
  }
  if (plan.api !== API) throw new Error(`Партия принадлежит ${plan.api}; установите соответствующий WS_API`);
  return { plan, hash: sha(data) };
}

export async function readManifest(manifest: string) {
  const rows = (await Bun.file(manifest).text()).split(/\r?\n/).filter((line) => line.trim()).map((line, i) => {
    const row: ManifestRow = JSON.parse(line);
    if (!row || (row.provenance !== undefined && !validProvenance(row.provenance)) || !validTitle(row.page) || !nonempty(row.title) || !nonempty(row.summary)
        || !/^wiki(?:-pages(?:-complex)?)?\/[^/\\:]+\.wiki$/.test(row.file)) {
      throw new Error(`Некорректная строка манифеста: ${i + 1}`);
    }
    return row;
  });
  if (!rows.length) throw Error("Пустой манифест");
  return rows;
}

export async function sourceText(parent: string, row: ManifestRow) {
  const file = await realpath(join(parent, row.file));
  const location = relative(parent, file).split(sep);
  if (location.length !== 2 || !/^wiki(?:-pages(?:-complex)?)?$/.test(location[0])) {
    throw new Error(`Файл манифеста за пределами каталога викитекста: ${row.file}`);
  }
  const text = await Bun.file(file).text();
  if (row.provenance && sha(text) !== row.provenance.textSha256) throw Error("После сборки изменён текст: " + row.page);
  return text;
}

export async function makePlan(api: Client, manifest: string, dir: string, namespace: string, rows?: ManifestRow[]) {
  if (!validTitle(namespace) || namespace.includes(":")) throw new Error("Некорректное имя пространства Страница");
  rows ??= await readManifest(manifest);
  if (!rows.length || new Set(rows.map((row) => row.page)).size !== rows.length) throw new Error("Манифест пуст или содержит повторяющиеся страницы");
  if (await lstat(dir).catch((error) => { if (error.code !== "ENOENT") throw error; })) throw new Error(`Каталог уже существует: ${dir}`);
  const parent = await realpath(dirname(manifest));
  await mkdir(dirname(dir), { recursive: true });
  const staging = await mkdtemp(join(dirname(dir), ".wst-plan-"));
  const operations: Operation[] = [];
  try {
    for (const row of rows) {
      const text = await sourceText(parent, row);
      if (!safePayload(text)) throw new Error(`Недопустимый викитекст: ${row.page}`);
      const titles = sourceTitles(text, namespace);
      const snapshot = await lookup(api, titles);
      const sources = titles.map((page) => {
        const entry = snapshot.get(page);
        if (!entry) throw new Error(`Страница включения отсутствует: ${page}`);
        return { page, revid: entry.revid };
      });
      const preview = await render(api, row.page, text);
      if (renderError(preview) || !preview.trim()) throw new Error(`Ошибка в предпросмотре: ${row.page}`);
      if (row.provenance?.tableSha256 && await renderedDigest(preview) !== row.provenance.tableSha256) {
        throw Error("Ячейки предпросмотра расходятся с CSV: " + row.page);
      }
      const digest = sha(text);
      await Bun.write(payload(staging, digest), text);
      operations.push({ provenance: row.provenance, title: row.title, page: row.page, summary: row.summary, sha256: digest, renderSha256: sha(preview), sources });
    }
    const plan: Plan = { schemaVersion: 1, api: API, operations };
    await Bun.write(join(staging, "plan.json"), JSON.stringify(plan, null, 2) + "\n");
    await rename(staging, dir);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function readReceipts(dir: string, hash: string, plan: Plan) {
  const file = Bun.file(join(dir, "journal.jsonl"));
  const rows = await file.exists() ? (await file.text()).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as Receipt) : [];
  const receipts = new Map<string, number>();
  for (const row of rows) {
    if (row?.schemaVersion !== 1 || row.planSha256 !== hash || !positiveInt(row.revid)
        || !plan.operations.some((op) => op.page === row.page) || receipts.has(row.page)) {
      throw new Error("Журнал повреждён или принадлежит другому плану");
    }
    receipts.set(row.page, row.revid);
  }
  return receipts;
}

export async function inspect(api: Client, dir: string, op: Operation, receipt?: number, audit = false) {
  const result = (code: Code, extra?: Omit<Result, "code" | "page">) => ({ page: op.page, code, ...extra });
  const file = Bun.file(payload(dir, op.sha256));
  const text = await file.exists() ? await file.text() : "";
  if (sha(text) !== op.sha256 || !safePayload(text)) return { result: result("payload_changed"), text };
  const current = await lookup(api, [...new Set([op.page, ...op.sources.map((source) => source.page)])]);
  const target = current.get(op.page);
  if (receipt !== undefined && (target?.revid !== receipt || sha(target.content) !== op.sha256)) {
    return { result: result("published_changed", { revid: receipt }), text };
  }
  if (receipt === undefined && target) {
    return { result: result(sha(target.content) === op.sha256 ? "matching_unrecorded" : "target_exists"), text };
  }
  const changed = op.sources.find((source) => current.get(source.page)?.revid !== source.revid);
  if (changed) return { result: result("source_changed", { source: changed.page, ...(receipt === undefined ? {} : { revid: receipt }) }), text };
  if (receipt === undefined && audit) return { result: result("pending"), text };
  const preview = await render(api, op.page, receipt === undefined ? text : undefined, receipt);
  if (renderError(preview) || !preview.trim()) return { result: result("render_error"), text, preview };
  if (sha(preview) !== op.renderSha256) return { result: result("render_changed", receipt === undefined ? {} : { revid: receipt }), text, preview };
  if (receipt !== undefined) return { result: result("verified", { revid: receipt }), text, preview };
  return { result: result("ready"), text, preview };
}

const escape = (text: string) => Bun.escapeHTML(text);
const allowed = (result: Result) => result.code === "ready" || result.code === "verified" || result.code === "pending";

export async function runBatch(command: string, options: Options) {
  const api = new Client(undefined, console.error);
  const release = command === "publish" ? lockPublisher(API, api) : undefined;
  try { await executeBatch(command, options, api); } finally { release?.(); }
}

async function executeBatch(command: string, options: Options, api: Client) {
  const accepted: Record<string, string[]> = {
    plan: ["manifest", "out", "page-namespace"],
    check: ["dir"], audit: ["dir"], publish: ["dir", "approve", "limit"],
  };
  if (!Object.hasOwn(accepted, command) || Object.keys(options).some((key) => key !== "json" && !accepted[command].includes(key))) {
    throw new Error("Неверные параметры партии. Справка: bun run wst --help");
  }
  if (command === "plan") {
    if (!options.manifest || !options.out) throw new Error("Укажите --manifest FILE и --out DIR");
    const dir = resolve(options.out);
    await makePlan(api, resolve(options.manifest), dir, options["page-namespace"] ?? BSE1.pageNamespace);
    const { plan, hash } = await load(dir);
    console.log(options.json ? JSON.stringify({ schemaVersion: 1, planSha256: hash, count: plan.operations.length })
      : `План: ${join(dir, "plan.json")} (${plan.operations.length})\nСледующий шаг: batch check --dir "${dir}"`);
    return;
  }
  if (!options.dir) throw new Error("Укажите --dir DIR");
  const dir = resolve(options.dir);
  const { plan, hash } = await load(dir);
  const receipts = await readReceipts(dir, hash, plan);
  const emit = (result: Result) => {
    console.log(options.json ? JSON.stringify({ schemaVersion: 1, planSha256: hash, ...result })
      : `${result.code}: ${result.page}${result.revid ? ` (#${result.revid})` : ""}${result.source ? ` — ${result.source}` : ""}`);
  };

  if (command === "publish") {
    const queueFile = Bun.file(join(dirname(dir), "queue.json"));
    if (await Bun.file(join(dir, "queue-member")).exists()) {
      if (!await queueFile.exists()) throw Error("Нет состояния очереди");
      const state = await queueFile.json();
      if (state.api !== API || state.version !== 1 || state.plans?.[state.current] !== hash
        || join(dirname(dir), String(state.current + 1).padStart(4, "0")) !== dir) {
        throw Error("Публиковать можно только текущую партию очереди");
      }
    }
    const limit = Number(options.limit);
    if (options.approve !== hash || !positiveInt(limit) || limit > 50) {
      throw new Error("Укажите --approve с SHA-256 проверенного плана и --limit от 1 до 50");
    }
    const user = process.env.WS_BOT_USER, pass = process.env.WS_BOT_PASS;
    if (!user || !pass) throw new Error("Не заданы WS_BOT_USER и WS_BOT_PASS");
    // Проверяем всю партию до первой записи, затем повторяем проверку перед каждой правкой.
    for (const op of plan.operations) {
      const { result } = await inspect(api, dir, op, receipts.get(op.page));
      if (!allowed(result)) { emit(result); throw new Error("Публикация остановлена"); }
    }
    await login(api, user, pass);
    const token = await csrfToken(api);
    let saved = 0;
    for (const op of plan.operations) {
      if (receipts.has(op.page)) continue;
      if (saved >= limit) break;
      if (saved && !localTestMode) await sleep(30_000);
      const { result, text } = await inspect(api, dir, op);
      if (result.code !== "ready") { emit(result); throw new Error("Публикация остановлена"); }
      const response = await api.call({ action: "edit", title: op.page, text, summary: op.summary, createonly: "1", assert: "user", token });
      const revid = response.edit?.newrevid;
      if (response.edit?.result !== "Success" || !positiveInt(revid)) throw new Error(`Правка «${op.page}»: ${response.error?.code ?? "unexpected_response"}`);
      const receipt: Receipt = { schemaVersion: 1, planSha256: hash, page: op.page, revid, at: new Date().toISOString() };
      await appendFile(join(dir, "journal.jsonl"), JSON.stringify(receipt) + "\n");
      saved++;
      const verified = await inspect(api, dir, op, revid);
      emit(verified.result);
      if (verified.result.code !== "verified") throw new Error("Опубликованная ревизия требует проверки");
    }
    return;
  }

  const rows: Array<Awaited<ReturnType<typeof inspect>> & { operation: Operation }> = [];
  for (const op of plan.operations) {
    const row = await inspect(api, dir, op, receipts.get(op.page), command === "audit");
    rows.push({ ...row, operation: op });
    emit(row.result);
  }
  const jsonl = rows.map(({ result }) => JSON.stringify({ schemaVersion: 1, planSha256: hash, ...result }) + "\n").join("");
  await Bun.write(join(dir, `${command}.jsonl`), jsonl);
  if (command === "check") {
    const csp = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:">';
    const sections = rows.map(({ result, text, preview, operation }) => {
      const links = operation.sources.map((source) => {
        const url = new URL("index.php", plan.api);
        url.search = new URLSearchParams({ title: source.page, oldid: String(source.revid) }).toString();
        return `<li><a href="${escape(url.href)}">${escape(source.page)} · #${source.revid}</a></li>`;
      }).join("");
      return `<section><h2>${escape(result.page)}</h2>
      ${operation.provenance ? "<h3>Источник и основание публикации</h3><pre>" + escape(JSON.stringify(operation.provenance, null, 2)) + "</pre>" : ""}
      <p>${escape(result.code)}${result.source ? ` — ${escape(result.source)}` : ""}</p>
      ${links ? `<ul>${links}</ul>` : ""}
      ${preview ? `<iframe title="Предпросмотр" sandbox srcdoc="${escape(csp + preview)}"></iframe>` : ""}
      <details><summary>Викитекст</summary><pre>${escape(text)}</pre></details></section>`;
    }).join("\n");
    await Bun.write(join(dir, "review.html"), `<!doctype html><html lang="ru"><meta charset="utf-8"><title>Проверка партии</title>
      <style>body{font:1rem system-ui;max-width:70rem;margin:2rem auto;padding:0 1rem}iframe{width:100%;height:22rem}pre{white-space:pre-wrap}code{overflow-wrap:anywhere}</style>
      <h1>Проверка партии</h1><p>${escape(plan.api)}</p><p>SHA-256 <code>${hash}</code></p>${sections}</html>`);
    if (!options.json) console.log(`Отчёт: ${join(dir, "review.html")}\nSHA-256 плана: ${hash}`);
  }
  if (!rows.every(({ result }) => allowed(result))) process.exitCode = 2;
}
