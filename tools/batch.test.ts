import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = "Страница:Пример.pdf/1";
const text = '<pages index="Пример.pdf" from=1 to=1 fromsection="пример" tosection="пример" />';
const preview = "<div><p>Проверенный текст.</p></div>";
let dir: string;
let server: ReturnType<typeof Bun.serve>;
let wiki: Map<string, { id: number; text: string }>;
let edits: Record<string, string>[];
let renderDraft: string;
let renderSaved: string;
let failOn: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "wst-batch-test-"));
  edits = [];
  failOn = "";
  renderDraft = renderSaved = preview;
  wiki = new Map([[source, { id: 8, text: "Текст источника" }]]);
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const p = Object.fromEntries(new URLSearchParams(await request.text()));
      if (p.action === "parse") return Response.json({ parse: p.oldid
        ? { text: renderSaved, revid: Number(p.oldid) } : { text: renderDraft } });
      if (p.action === "login") return Response.json({ login: { result: "Success" } });
      if (p.meta === "tokens") return Response.json({ query: { tokens: { logintoken: "login", csrftoken: "edit" } } });
      if (p.action === "query") return Response.json({ query: { pages: p.titles.split("|").map((title) => {
        const page = wiki.get(title);
        return page ? { title, revisions: [{ revid: page.id, slots: { main: { content: page.text } } }] } : { title, missing: true };
      }) } });
      if (p.action === "edit" && p.createonly === "1" && p.assert === "user") {
        edits.push(p);
        if (p.title === failOn) return Response.json({ error: { code: "abusefilter-disallowed" } });
        if (wiki.has(p.title)) return Response.json({ error: { code: "articleexists" } });
        const id = 100 + edits.length;
        wiki.set(p.title, { id, text: p.text });
        return Response.json({ edit: { result: "Success", newrevid: id } });
      }
      return Response.json({ error: { code: "unexpected" } });
    },
  });
  await Bun.write(join(dir, "wiki-pages", "1.wiki"), text);
  await Bun.write(join(dir, "wiki-pages", "2.wiki"), "Второй текст.");
  await Bun.write(join(dir, "manifest-pages.jsonl"), ["Пример", "Другое"].map((page, i) =>
    JSON.stringify({ title: page, page, file: `wiki-pages/${i + 1}.wiki`, summary: "Сверено" }) + "\n").join(""));
});

afterEach(async () => {
  server.stop(true);
  await rm(dir, { recursive: true, force: true });
});

const run = (...args: string[]) => cli("batch", ...args);
async function cli(...args: string[]) {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "wst.ts"), ...args, "--json"], {
    stdout: "pipe", stderr: "pipe",
    env: { ...process.env, WS_PUBLISH_LOCK: join(dir, "publish.lock"), WS_API: String(server.url), WS_TEST_MODE: "1", WS_RETRY_MS: "1", WS_BOT_USER: "u", WS_BOT_PASS: "p" },
  });
  const [out, stderr, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { status, stderr, rows: out.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) };
}

async function plan() {
  const result = await run("plan", "--manifest", join(dir, "manifest-pages.jsonl"), "--out", join(dir, "batch"));
  expect(result.status).toBe(0);
  return result.rows[0].planSha256 as string;
}

const inspect = (command: string) => run(command, "--dir", join(dir, "batch"));
const publish = (hash: string, limit = "2") => run("publish", "--dir", join(dir, "batch"), "--approve", hash, "--limit", limit);

test("batch: план фиксирует текст и источники, отчёт и JSONL содержат одинаковые решения", async () => {
  const hash = await plan();
  await Bun.write(join(dir, "wiki-pages", "1.wiki"), "Замена в рабочей папке.");
  const result = await inspect("check");
  expect(result.status).toBe(0);
  expect(result.rows.map((row) => row.code)).toEqual(["ready", "ready"]);
  const saved = await Bun.file(join(dir, "batch", "check.jsonl")).text();
  expect(saved.trim().split("\n").map((line) => JSON.parse(line))).toEqual(result.rows);
  const report = await Bun.file(join(dir, "batch", "review.html")).text();
  expect(report).toContain(hash);
  expect(report).toContain('sandbox srcdoc=');
  expect(report).toContain("Проверенный текст.");
  expect(await Bun.file(join(dir, "batch", "plan.json")).json()).toMatchObject({
    schemaVersion: 1, operations: [{ page: "Пример", sources: [{ page: source, revid: 8 }] }, { page: "Другое", sources: [] }],
  });
  expect(edits).toHaveLength(0);
});

test("batch: изменение исходной ревизии или одобренного файла блокирует всю публикацию", async () => {
  const hash = await plan();
  wiki.set(source, { id: 9, text: "Та же страница, новая ревизия." });
  expect((await inspect("check")).rows[0]).toMatchObject({ code: "source_changed", source });
  expect((await publish(hash)).status).toBe(1);
  wiki.set(source, { id: 8, text: "Текст источника" });
  const data = await Bun.file(join(dir, "batch", "plan.json")).json();
  await Bun.write(join(dir, "batch", "text", `${data.operations[1].sha256}.wiki`), "Изменённый текст.");
  const result = await publish(hash);
  expect(result.rows[0]).toMatchObject({ page: "Другое", code: "payload_changed" });
  expect(edits).toHaveLength(0);
});

test("batch: после отказа API аудит различает сохранённое и ожидающее, повторный запуск продолжает партию", async () => {
  const hash = await plan();
  expect((await publish("не тот хеш")).status).toBe(1);
  expect(edits).toHaveLength(0);
  failOn = "Другое";
  expect((await publish(hash)).stderr).toContain("abusefilter-disallowed");
  expect((await inspect("audit")).rows.map((row) => row.code)).toEqual(["verified", "pending"]);
  failOn = "";
  expect((await publish(hash, "1")).status).toBe(0);
  expect((await inspect("audit")).rows.map((row) => row.code)).toEqual(["verified", "verified"]);
  expect(edits.map((edit) => edit.title)).toEqual(["Пример", "Другое", "Другое"]);
});

test("batch: аудит обнаруживает изменение рендера записанной ревизии и совпадение без квитанции", async () => {
  const hash = await plan();
  renderSaved = "<p>Разметка изменилась.</p>";
  const result = await publish(hash, "1");
  expect(result.rows[0]).toMatchObject({ page: "Пример", code: "render_changed", revid: 101 });
  wiki.set("Другое", { id: 102, text: "Второй текст." });
  const audit = await inspect("audit");
  expect(audit.status).toBe(2);
  expect(audit.rows.map((row) => row.code)).toEqual(["render_changed", "matching_unrecorded"]);
});

const initialize = () => cli("queue", "init", "--manifest", join(dir, "manifest-pages.jsonl"), "--out", join(dir, "queue"), "--count", "1");
const queue = (cmd: string) => cli("queue", cmd, "--dir", join(dir, "queue"));
const send = (batch: { dir: string; planSha256: string }) =>
  run("publish", "--dir", batch.dir, "--approve", batch.planSha256, "--limit", "1");

test("очередь: повторный запуск, порядок, проверка ревизий и завершение", async () => {
  expect((await initialize()).rows[0]).toMatchObject({ batches: 2, articles: 2 });
  const first = (await queue("next")).rows[0].active;
  expect((await queue("next")).rows[0].active).toEqual(first);
  const second = (await queue("status")).rows[0].batches[1];
  expect((await send(second)).status).toBe(1);
  expect(edits).toHaveLength(0);
  expect((await send(first)).status).toBe(0);
  const saved = wiki.get("Пример")!;
  wiki.set("Пример", { ...saved, id: 999 });
  expect((await queue("next")).stderr).toContain("published_changed");
  wiki.set("Пример", saved);
  expect((await queue("next")).rows[0].active).toEqual(second);
  expect((await send(second)).status).toBe(0);
  expect((await queue("next")).rows[0]).toMatchObject({ closed: 2, active: null, remaining: 0 });
  expect((await queue("status")).rows[0]).toMatchObject({ total: 2, recorded: 2 });
});

test("очередь: пропускает пустые и существующие статьи", async () => {
  wiki.set("Пример", { id: 20, text: "Существует" });
  await Bun.write(join(dir, "wiki-pages", "2.wiki"), "  ");
  const info = (await initialize()).rows[0];
  expect(info.batches).toBe(0);
  expect(info.skipped.map((f: any) => f.reason)).toEqual(["empty", "existing"]);
  expect((await queue("next")).rows[0].active).toBeNull();
});

test("очередь: совпадения текста и названия требуют разбора", async () => {
  await Bun.write(join(dir, "wiki-pages", "2.wiki"), text);
  expect((await initialize()).rows[0].findings[0].reason).toBe("text");
  const file = join(dir, "manifest-pages.jsonl");
  await Bun.write(file, (await Bun.file(file).text()).replaceAll("Другое", "пример"));
  const result = await cli("queue", "duplicates", "--manifest", file);
  expect(result.status).toBe(2);
  expect(result.rows[0].findings[0].reason).toBe("title");
  expect(await Bun.file(join(dir, "queue", "queue.json")).exists()).toBe(false);
});

test("публикация: чужая блокировка не снимается, своя снимается после отказа", async () => {
  const hash = await plan();
  const file = join(dir, "publish.lock");
  await Bun.write(file, "other");
  expect((await publish(hash)).stderr).toContain("Блокировка занята");
  expect(await Bun.file(file).text()).toBe("other");
  expect(edits).toHaveLength(0);
  await rm(file);
  failOn = "Пример";
  expect((await publish(hash)).status).toBe(1);
  expect(await Bun.file(file).exists()).toBe(false);
});

test("архив: полный текст включения, ревизии, запрет перезаписи и порча файла", async () => {
  const hash = await plan();
  const dest = join(dir, "archive");
  const save = () => cli("archive", "export", "--dir", join(dir, "batch"), "--out", dest, "--edition", "Пример", "--volume", "1");
  const check = () => cli("archive", "verify", "--dir", dest);
  expect((await save()).status).toBe(1);
  expect((await publish(hash)).status).toBe(0);
  renderSaved = "<p>Замена</p>";
  expect((await save()).stderr).toContain("render_changed");
  renderSaved = preview;
  const exported = await save();
  expect(exported.stderr).toBe("");
  expect(exported.rows[0].verified).toBe(2);
  expect((await save()).status).toBe(1);
  expect((await check()).status).toBe(0);
  const entry = (await Bun.file(join(dest, "catalog.json")).json()).entries[0];
  expect(entry.sources).toEqual([{ page: source, revid: 8 }]);
  expect(entry.url).toContain("oldid=101");
  expect(await Bun.file(join(dest, entry.wiki)).text()).toBe(text);
  expect(await Bun.file(join(dest, entry.txt)).text()).toBe("Проверенный текст.\n");
  await Bun.write(join(dest, entry.txt), "Замена");
  expect((await check()).status).toBe(1);
});

test("отчёт очереди отражает журнал и обнаруживает изменение плана", async () => {
  await initialize();
  const status = (await queue("status")).rows[0];
  expect(status.remaining).toBe(2);
  expect(await Bun.file(join(dir, "queue", "status.md")).text()).toContain("| 1 | 1 | 0 | 1 | Текущая |");
  const path = join(status.active.dir, "plan.json");
  await Bun.write(path, (await Bun.file(path).text()) + " ");
  expect((await queue("next")).stderr).toContain("План изменён");
});

test("конфликт при подготовке второй партии не оставляет частичную очередь", async () => {
  await Bun.write(join(dir, "wiki-pages", "2.wiki"), "<noinclude>закрытый текст</noinclude>");
  expect((await initialize()).status).toBe(1);
  expect(await Bun.file(join(dir, "queue", "0001", "plan.json")).exists()).toBe(false);
  await Bun.write(join(dir, "wiki-pages", "2.wiki"), "Исправлено");
  expect((await initialize()).status).toBe(0);
});

test("архив отделяет ячейки, сохраняет буквы и исключает служебные элементы", async () => {
  const { plainText } = await import("./archive");
  const html = '<style>css</style><span class="pagenumber">17</span><p>В&#1123;ра &amp; труд</p>'
    + '<table><tr><td>А</td><td>600</td></tr><tr><td>Б</td><td>900</td></tr></table>';
  expect(await plainText(html)).toBe("Вѣра & труд\nА\t600\nБ\t900\n");
  await expect(plainText("<style>css</style>")).rejects.toThrow("самостоятельного текста");
});

test("издание: таблица CSV проверяется в предпросмотре, источник и автор попадают в архив", async () => {
  const input = join(import.meta.dir, "../examples/edition/project.json");
  const out = join(dir, "edition");
  const result = await cli("edition", "build", "--input", input, "--out", out);
  expect(result.rows[0]).toMatchObject({ ready: 1, held: [] });
  const create = () => run("plan", "--manifest", join(out, "manifest.jsonl"), "--out", join(dir, "batch"));
  const file = join(out, "wiki/0001.wiki");
  const original = await Bun.file(file).text();
  await Bun.write(file, original + "подмена");
  expect((await create()).stderr).toContain("изменён текст");
  await Bun.write(file, original);
  const html = '<table class="wikitable"><tr><th>Район</th><th>Мужчины</th><th>Женщины</th><th>Всего</th></tr>'
    + '<tr><td>Северный</td><td>120</td><td>130</td><td>250</td></tr>'
    + '<tr><td>Южный</td><td>90</td><td>110</td><td>200</td></tr>'
    + '<tr><td>Итого</td><td>210</td><td>240</td><td>450</td></tr></table>';
  renderDraft = html.replace("120", "130").replace("130</td><td>130", "130</td><td>120");
  expect((await create()).stderr).toContain("расходятся с CSV");
  renderDraft = renderSaved = html;
  const planned = await create();
  expect(planned.stderr).toBe("");
  expect((await publish(planned.rows[0].planSha256)).status).toBe(0);
  const dest = join(dir, "archive");
  const archive = await cli("archive", "export", "--dir", join(dir, "batch"), "--out", dest, "--edition", "Учебная перепись", "--volume", "01");
  expect(archive.status).toBe(0);
  const entry = (await Bun.file(join(dest, "catalog.json")).json()).entries[0];
  expect(entry.provenance).toMatchObject({ profile: "census1897", from: 2, to: 2,
    authors: [{ id: "editor", name: "Учебная редакция" }], approval: { status: "confirmed" } });
});
