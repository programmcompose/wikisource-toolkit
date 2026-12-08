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
let renderSaved: string;
let failOn: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "wst-batch-test-"));
  edits = [];
  failOn = "";
  renderSaved = preview;
  wiki = new Map([[source, { id: 8, text: "Текст источника" }]]);
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const p = Object.fromEntries(new URLSearchParams(await request.text()));
      if (p.action === "parse") return Response.json({ parse: p.oldid
        ? { text: renderSaved, revid: Number(p.oldid) } : { text: preview } });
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

async function run(...args: string[]) {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "wst.ts"), "batch", ...args, "--json"], {
    stdout: "pipe", stderr: "pipe",
    env: { ...process.env, WS_API: String(server.url), WS_TEST_MODE: "1", WS_RETRY_MS: "1", WS_BOT_USER: "u", WS_BOT_PASS: "p" },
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
