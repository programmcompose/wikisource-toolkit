import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export function exclusive(file: string) {
  const marker = JSON.stringify({ pid: process.pid, started: new Date().toISOString(), id: crypto.randomUUID() });
  try {
    writeFileSync(file, marker, { flag: "wx", mode: 0o600 });
  } catch (error: any) {
    if (error.code === "EEXIST") throw Error("Блокировка занята: " + file);
    throw error;
  }
  function release() {
    process.off("exit", release);
    try {
      if (readFileSync(file, "utf8") === marker) unlinkSync(file);
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  process.once("exit", release);
  return release;
}

const owners = new WeakMap<object, () => void>();

// Повторный вход одного клиента сохраняет исходную блокировку.
export function lockPublisher(api: string, client: object) {
  const previous = owners.get(client);
  if (previous) return previous;
  const key = new Bun.CryptoHasher("sha256").update(new URL(api).origin).digest("hex");
  const release = exclusive(resolve(process.env.WS_PUBLISH_LOCK || join(tmpdir(), "wst-" + key + ".lock")));
  const done = () => { owners.delete(client); release(); };
  owners.set(client, done);
  return done;
}
