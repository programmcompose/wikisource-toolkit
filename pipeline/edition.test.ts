import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildEdition } from "./edition";
import { parseTable, checkTable, renderTable } from "./tables";

test("CSV: кавычки, перевод строки, пустая ячейка и разметка", () => {
  const rows = parseTable('Имя;Число\r\n"Север; ""А""";0\r\n"Юг\nБ";\r\n');
  expect(rows[1]).toEqual(['Север; "А"', "0"]);
  expect(rows[2]).toEqual(["Юг\nБ", ""]);
  expect(renderTable(rows).wiki).toContain("<br />");
  expect(() => parseTable("a;b\n1;2;3")).toThrow();
  expect(() => parseTable('a;b\n1;"2')).toThrow();
});

test("суммы по строкам и столбцам, проценты, погрешность и неизвестные значения", () => {
  const rows = parseTable("А;Б;В\n0,1;0,2;0,3\n2;—;2\n2,1;;2,3");
  expect(checkTable(rows, [{ axis: "row", at: "all", parts: [1, 2], total: 3 }])).toHaveLength(2);
  expect(checkTable(rows, [{ axis: "column", at: 1, parts: [1, 2], total: 3 }])).toEqual([]);
  const percentages = parseTable("А;Б\n33,3%;66,6%");
  const rule = { axis: "row" as const, at: 1, parts: [1, 2], expected: "100" };
  expect(checkTable(percentages, [rule])).toHaveLength(1);
  expect(checkTable(percentages, [{ ...rule, tolerance: "0.1" }])).toEqual([]);
  expect(() => checkTable(rows, [{ axis: "row", at: 1, parts: [1, 1], total: 3 }])).toThrow();
});

async function fixture(fn: (path: string, dir: string, project: any) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "wst-edition-"));
  const path = join(dir, "project.json");
  const project = await Bun.file(join(import.meta.dir, "../examples/edition/project.json")).json();
  try { await fn(path, dir, project); } finally { await rm(dir, { recursive: true, force: true }); }
}

test("МСЭ1: неподтверждённые записи исключаются до открытия исходников", () => fixture(async (path, dir, p) => {
  p.profile = "mse1";
  p.items = ["pending", "blocked", "population", "missing"].map(id =>
    ({ id, authors: ["unknown"], title: id, from: 1, to: 2, wiki: "не существует.wiki" }));
  p.rights.blocked = { status: "blocked" };
  p.rights.pending = { status: "pending" };
  await Bun.write(path, JSON.stringify(p));
  const result = await buildEdition(path, dir);
  expect(result.held.map(x => x.reason)).toEqual(["unconfirmed", "blocked", "unknown_author", "unconfirmed"]);
  expect(await Bun.file(join(dir, "manifest.jsonl")).text()).toBe("");
}));

test("СУ: повтор номера в разных выпусках допустим, приложение отдельно, дубли запрещены", () => fixture(async (path, dir, p) => {
  p.profile = "su1919";
  p.prefix = "СУ/";
  p.items = [1, 2, 2].map((issue, i) => ({
    id: String(i), title: "Закон", from: 5, to: 6, authors: ["editor"], section: "закон",
    law: { year: 1919, issue, number: 7, appendix: i === 2 ? 1 : undefined },
  }));
  for (const item of p.items) p.rights[item.id] = p.rights.population;
  await Bun.write(path, JSON.stringify(p));
  expect((await buildEdition(path, dir)).ready).toBe(3);
  expect(await Bun.file(join(dir, "wiki/0001.wiki")).text()).toContain('from=5 to=6 fromsection="закон"');
  expect(await Bun.file(join(dir, "manifest.jsonl")).text()).toContain("СУ/1919/№ 2/Ст. 7/Приложение 1/Закон");
  delete p.items[2].law.appendix;
  await Bun.write(path, JSON.stringify(p));
  await expect(buildEdition(path, dir)).rejects.toThrow("Повтор документа");
}));

test("неверная сумма удерживает таблицу без исправления оригинала", () => fixture(async (path, dir, p) => {
  const csv = "А;Б;В;Итог\nСело;12;13;26";
  await Bun.write(join(dir, "population.csv"), csv);
  p.items[0].checks.pop();
  await Bun.write(path, JSON.stringify(p));
  const result = await buildEdition(path, dir);
  expect(result.ready).toBe(0);
  expect(result.held[0].reason).toContain("12 + 13 ≠ 26");
  expect(await Bun.file(join(dir, "population.csv")).text()).toBe(csv);
}));

test("готовая статья из файла получает префикс профиля", () => fixture(async (path, dir, p) => {
  delete p.prefix;
  p.profile = "sse";
  p.items = [{ id: "population", title: "Текст", authors: ["editor"], wiki: "article.wiki", from: 4, to: 4 }];
  await Bun.write(join(dir, "article.wiki"), "Текст статьи.");
  await Bun.write(path, JSON.stringify(p));
  await buildEdition(path, dir);
  expect((await Bun.file(join(dir, "manifest.jsonl")).json()).page).toBe("ССЭ/Текст");
}));
