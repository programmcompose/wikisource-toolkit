import { parseArgs } from "node:util";
import { API } from "../pipeline/lib";
import { runQueue } from "./queue";
import { runArchive } from "./archive";
import { runBatch } from "./batch";

const help = `Wikisource Toolkit
  bun run wst doctor [--json]
  bun run wst batch plan --manifest FILE --out DIR [--page-namespace NAME] [--json]
  bun run wst batch check --dir DIR [--json]
  bun run wst batch publish --dir DIR --approve SHA256 --limit N [--json]
  bun run wst batch audit --dir DIR [--json]

  bun run wst queue duplicates --manifest FILE [--json]
  bun run wst queue init --manifest FILE --out DIR [--count N] [--page-namespace NAME] [--json]
  bun run wst queue next --dir DIR [--json]
  bun run wst queue status --dir DIR [--json]
  bun run wst archive export --dir BATCH --out DIR --edition NAME --volume VOL [--json]
  bun run wst archive verify --dir DIR [--json]

WS_API задаёт адрес целевой вики. check и audit обращаются к API без записи.
doctor проверяет локальную конфигурацию без запросов к API.`;

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      json: { type: "boolean" },
      manifest: { type: "string" },
      out: { type: "string" },
      dir: { type: "string" },
      count: { type: "string" },
      edition: { type: "string" },
      volume: { type: "string" },
      approve: { type: "string" },
      limit: { type: "string" },
      "page-namespace": { type: "string" },
    },
  });
  const [command, subcommand] = positionals;
  if ((!command || values.help) && !values.json) {
    console.log(help);
  } else if (command === "doctor" && positionals.length === 1 && Object.keys(values).every((key) => key === "json")) {
    const info = { schemaVersion: 1, api: API, bun: Bun.version, platform: process.platform };
    console.log(values.json ? JSON.stringify(info) : `Bun ${info.bun} (${info.platform}) · ${info.api}`);
  } else if (command === "batch" && positionals.length === 2) {
    await runBatch(subcommand, values);
  } else if ((command === "queue" || command === "archive") && positionals.length === 2) {
    const commands: Record<string, string[]> = {
      "queue duplicates": ["manifest"], "queue init": ["manifest", "out", "count", "page-namespace"],
      "queue next": ["dir"], "queue status": ["dir"],
      "archive export": ["dir", "out", "edition", "volume"], "archive verify": ["dir"],
    };
    const accepted = commands[command + " " + subcommand];
    if (!accepted || Object.keys(values).some(key => key !== "json" && !accepted.includes(key))) {
      throw Error("Неверные параметры. Справка: bun run wst --help");
    }
    if (command === "queue") await runQueue(subcommand, values);
    else await runArchive(subcommand, values);
  } else {
    throw new Error("Неизвестная команда. Справка: bun run wst --help");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
