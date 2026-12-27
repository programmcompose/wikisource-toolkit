import { rename, rm } from "node:fs/promises";
import type { Eligible, Sample } from "./eval";
import { sleep, USER_AGENT } from "./lib";

export const sampleId = (e: Eligible) => e.vol + "-" + String(e.n).padStart(4, "0");
const jpeg = (b: Uint8Array) => b.length > 4 && b[0] === 255 && b[1] === 216 && b[2] === 255
  && b.at(-2) === 255 && b.at(-1) === 217;

class PauseRequested extends Error {}

export async function fetchScan(
  url: string,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
  wait: (ms: number) => Promise<unknown> = sleep,
) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const r = await request(url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(45000) });
      if (r.ok) {
        const bytes = new Uint8Array(await r.arrayBuffer());
        if (jpeg(bytes)) return bytes;
      } else {
        await r.body?.cancel();
        if (r.status === 429 || r.headers.has("retry-after")) throw new PauseRequested("Сервер просит приостановить загрузку");
        if (r.status < 500) break;
      }
    } catch (error) {
      if (error instanceof PauseRequested) throw error;
    }
    if (attempt < 4) await wait(3000 * attempt);
  }
}

export async function saveJsonl(path: string, rows: Sample[]) {
  const temp = path + "." + crypto.randomUUID() + ".tmp";
  try {
    await Bun.write(temp, rows.map(row => JSON.stringify(row) + "\n").join(""));
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

type SavedSample = Sample & { fingerprint: string };

export function fingerprint(gold: string, ocr: string, scan: Uint8Array) {
  const hash = new Bun.CryptoHasher("sha256");
  return hash.update(JSON.stringify([gold, ocr])).update(scan).digest("hex");
}

export async function resumeSample(dir: string, seed: number, order: Eligible[], exclude?: string) {
  const checkpoint = dir + "/sample-" + seed + ".partial";
  const load = async (path: string): Promise<SavedSample[]> =>
    (await Bun.file(path).text()).split("\n").filter(s => s.trim()).map(s => JSON.parse(s));
  const omitted = new Set(exclude ? (await load(exclude)).map(p => p.id) : []);
  const candidates = new Map(order.map(e => [sampleId(e), e]));
  const picked: SavedSample[] = [];
  const seen = new Set(omitted);
  const prior = await Bun.file(checkpoint).exists() ? await load(checkpoint) : [];
  for (const p of prior) {
    const e = candidates.get(p.id);
    if (!e || e.file !== p.file || e.n !== p.n || seen.has(p.id)) continue;
    const files = ["gold/", "ocr/"].map(prefix => Bun.file(dir + "/" + prefix + p.id + ".txt"));
    const scan = Bun.file(dir + "/scans/" + p.id + ".jpg");
    if (files.some(f => !f.size) || !await scan.exists()) continue;
    const bytes = await scan.bytes();
    if (!jpeg(bytes) || p.fingerprint !== fingerprint(await files[0].text(), await files[1].text(), bytes)) continue;
    picked.push(p);
    seen.add(p.id);
  }
  return { checkpoint, picked, seen };
}
