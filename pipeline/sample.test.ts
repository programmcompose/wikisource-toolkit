import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint, fetchScan, resumeSample, saveJsonl } from "./sample";

const scan = await Bun.file(join(import.meta.dir, "../examples/scans/1.jpg")).bytes();
const wait = async () => {};

test("повторяет загрузку при обрыве, HTTP 503 и неполном JPEG", async () => {
  let n = 0;
  const result = await fetchScan("test", async () => {
    n++;
    if (n === 1) throw Error("offline");
    if (n === 2) return new Response(null, { status: 503 });
    return new Response(n === 3 ? scan.slice(0, -2) : scan);
  }, wait);
  expect(n).toBe(4);
  expect(result?.length).toBe(scan.length);
});

test("не сохраняет HTML как скан и останавливается по требованию сервера", async () => {
  expect(await fetchScan("test", async () => new Response("<html>"), wait)).toBeUndefined();
  await expect(fetchScan("test", async () => new Response(null, { status: 429 }), wait)).rejects.toThrow("приостановить");
});

test("продолжение учитывает исключения, дубли, источник и целостность файлов", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wst-sample-"));
  try {
    const row = { fingerprint: fingerprint("gold", "ocr", scan), id: "07-0001", vol: "07", n: 1, file: "F.pdf", user: "A", level: 3, goldRev: 2, ocrRev: 1, ocrUser: "B" };
    const { checkpoint } = await resumeSample(dir, 1, [row]);
    await saveJsonl(checkpoint, [row, row]);
    const resume = async () => (await resumeSample(dir, 1, [row])).picked;
    expect(await resume()).toEqual([]);
    for (const d of ["gold", "ocr"]) await Bun.write(join(dir, d, row.id + ".txt"), d);
    const path = join(dir, "scans", row.id + ".jpg");
    await Bun.write(path, scan);
    expect(await resume()).toEqual([row]);
    expect((await resumeSample(dir, 1, [row], checkpoint)).picked).toEqual([]);
    expect((await resumeSample(dir, 1, [{ ...row, file: "other.pdf" }])).picked).toEqual([]);
    await Bun.write(join(dir, "ocr", row.id + ".txt"), "changed");
    expect(await resume()).toEqual([]);
    await Bun.write(join(dir, "ocr", row.id + ".txt"), "ocr");
    await Bun.write(path, scan.slice(0, -1));
    expect(await resume()).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI возобновляет неполную выборку без повторных запросов", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wst-cli-"));
  const text = (level: number) => '<noinclude><pagequality level="' + level + '" user="Editor"/></noinclude>' + "текст ".repeat(310) + level;
  const revision = (level: number) => ({ revid: level, user: "Editor", slots: { main: { content: text(level) } } });
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      calls++;
      if (new URL(req.url).pathname === "/scan") return new Response(scan);
      const page = { revisions: [revision(1), revision(3)], imageinfo: [{ thumburl: new URL("/scan", req.url).href }] };
      return Response.json({ query: { pages: [page] } });
    },
  });
  const run = async (n: number) => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "eval.ts"), "sample", "--n", String(n)], {
      env: { ...process.env, WS_VOLS: join(dir, "vols"), WS_EVAL: dir, WS_TEST_MODE: "1", WS_API: server.url.href },
      stdout: "pipe", stderr: "pipe",
    });
    return { code: await proc.exited, error: await new Response(proc.stderr).text() };
  };
  try {
    await Bun.write(join(dir, "vols", "07", "pages.json"), JSON.stringify([{ file: "F.pdf", n: 1, content: text(3) }]));
    const out = Bun.file(join(dir, "sample.jsonl"));
    await Bun.write(out, "previous");
    expect((await run(2)).error).toContain("Недостаточно страниц");
    expect(await out.text()).toBe("previous");
    expect(calls).toBe(3);
    expect(await run(1)).toEqual({ code: 0, error: "" });
    expect(calls).toBe(3);
    expect(await out.json()).toMatchObject({ id: "07-0001", goldRev: 3, ocrRev: 1 });
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});
