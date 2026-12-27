import { lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { API, Client } from "../pipeline/lib";
import { BSE1 } from "../pipeline/profile";
import { exclusive } from "../pipeline/lock";
import { inspect, load, lookup, makePlan, readManifest, readReceipts, sha, sourceText, type Options } from "./batch";

export async function newDirectory(dir: string, build: (stage: string) => Promise<void>) {
  const parent = dirname(dir);
  await mkdir(parent, { recursive: true });
  const done = exclusive(dir + ".lock");
  try {
    if (await lstat(dir).catch(e => { if (e.code !== "ENOENT") throw e; })) throw Error("Каталог уже существует: " + dir);
    const stage = await mkdtemp(join(parent, ".wst-"));
    try {
      await build(stage);
      await rename(stage, dir);
    } finally { await rm(stage, { recursive: true, force: true }); }
  } finally { done(); }
}

type Finding = { page: string; reason: "empty" | "existing" | "title" | "text"; other?: string; revid?: number };
const key = (s: string) => s.normalize("NFC").replace(/[\s_]+/g, " ").trim().toLowerCase();

async function scan(api: Client, manifest: string) {
  const rows = await readManifest(manifest);
  const parent = await realpath(dirname(manifest));
  const names = new Map<string, string>(), texts = new Map<string, string>();
  const findings: Finding[] = [];
  const candidates: typeof rows = [];
  for (const row of rows) {
    const { page } = row;
    const text = (await sourceText(parent, row)).trim();
    if (!text) { findings.push({ page, reason: "empty" }); continue; }
    const name = key(page), digest = sha(text.replace(/\s+/g, " "));
    if (names.has(name)) findings.push({ page, reason: "title", other: names.get(name) });
    else if (texts.has(digest)) findings.push({ page, reason: "text", other: texts.get(digest) });
    else candidates.push(row);
    names.set(name, page);
    texts.set(digest, page);
  }
  const live = await lookup(api, candidates.map(r => r.page));
  const ready = candidates.filter(({ page }) => {
    const found = live.get(page);
    if (found) findings.push({ page, reason: "existing", revid: found.revid });
    return !found;
  });
  return { ready, findings };
}

type State = { version: 1; api: string; plans: string[]; skipped: Finding[]; current: number };
const folder = (dir: string, i: number) => join(dir, String(i + 1).padStart(4, "0"));
const save = async (dir: string, state: State) => {
  const temp = join(dir, crypto.randomUUID() + ".tmp");
  await Bun.write(temp, JSON.stringify(state, null, 2) + "\n");
  await rename(temp, join(dir, "queue.json"));
};

export async function runQueue(command: string, options: Options & { count?: string }) {
  const api = new Client(undefined, console.error);
  const print = (value: unknown) => console.log(JSON.stringify(value, null, options.json ? 0 : 2));
  if (command === "init" || command === "duplicates") {
    if (!options.manifest) throw Error("Укажите --manifest");
    const count = Number(options.count ?? 20);
    if (command === "init" && (!options.out || !Number.isInteger(count) || count < 1 || count > 50)) {
      throw Error("Укажите --out и размер партии --count от 1 до 50");
    }
    const manifest = resolve(options.manifest);
    const { ready, findings } = await scan(api, manifest);
    const conflicts = findings.some(f => f.reason === "title" || f.reason === "text");
    if (command === "duplicates" || conflicts) {
      print({ candidates: ready.length, findings });
      if (conflicts) process.exitCode = 2;
      return;
    }
    const dir = resolve(options.out!);
    const state: State = { version: 1, api: API, plans: [], skipped: findings, current: 0 };
    await newDirectory(dir, async stage => {
      for (let i = 0; i < ready.length; i += count) {
        const batch = folder(stage, state.plans.length);
        await makePlan(api, manifest, batch, options["page-namespace"] ?? BSE1.pageNamespace, ready.slice(i, i + count));
        await Bun.write(join(batch, "queue-member"), "1\n");
        state.plans.push((await load(batch)).hash);
      }
      await save(stage, state);
    });
    print({ dir, batches: state.plans.length, articles: ready.length, skipped: findings });
    return;
  }
  if (!options.dir) throw Error("Укажите --dir");
  const dir = resolve(options.dir);
  const release = exclusive(join(dir, "queue.lock"));
  try {
    const state: State = await Bun.file(join(dir, "queue.json")).json();
    if (state.version !== 1 || state.api !== API || !Array.isArray(state.plans) || !Array.isArray(state.skipped)
      || !Number.isInteger(state.current) || state.current < 0 || state.current > state.plans.length) throw Error("Некорректная очередь или другой WS_API");
    const batches = [];
    let total = 0, recorded = 0;
    for (const [i, expected] of state.plans.entries()) {
      const path = folder(dir, i);
      const { plan, hash } = await load(path);
      if (hash !== expected) throw Error("План изменён: " + path);
      const receipts = await readReceipts(path, hash, plan);
      const size = plan.operations.length;
      if (i < state.current && receipts.size !== size) throw Error("Неполный журнал закрытой партии: " + path);
      if (command === "next" && i === state.current && receipts.size === size) {
        for (const op of plan.operations) {
          const { result } = await inspect(api, path, op, receipts.get(op.page), true);
          if (result.code !== "verified") throw Error(result.page + ": " + result.code);
        }
        state.current++;
        await save(dir, state);
      }
      total += size;
      recorded += receipts.size;
      batches.push({ dir: path, planSha256: hash, total: size, recorded: receipts.size, closed: i < state.current });
    }
    const report = { total, recorded, remaining: total - recorded, skipped: state.skipped.length,
      closed: state.current, active: batches[state.current] ?? null, batches };
    if (command === "status") {
      const lines = [
        "# Состояние очереди", "",
        "Статей в плане — " + total + ". Записей в журнале — " + recorded + ". Пропущено — " + state.skipped.length + ".", "",
        "| Партия | Статей | В журнале | Осталось | Состояние |", "|---|---:|---:|---:|---|",
        ...batches.map((b, i) => "| " + (i + 1) + " | " + b.total + " | " + b.recorded + " | " + (b.total - b.recorded)
          + " | " + (b.closed ? "Проверена при закрытии" : i === state.current ? "Текущая" : "Ожидает") + " |"),
      ];
      await Bun.write(join(dir, "status.md"), lines.join("\n") + "\n");
      print(report);
    } else print({ active: report.active, closed: report.closed, remaining: report.remaining });
  } finally { release(); }
}
