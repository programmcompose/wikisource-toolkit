import { decodeEntities } from "./entities";

// Первая строка содержит заголовки. Номера строк и столбцов в правилах начинаются с 1.
export type SumRule = {
  axis: "row" | "column";
  at: number | "all";
  parts: number[];
  total?: number;
  expected?: string;
  tolerance?: string;
};

export function parseTable(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false, closed = false;
  const input = csv.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/\n$/, "");
  for (let i = 0; i <= input.length; i++) {
    const ch = input[i] ?? "\n";
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (input[i + 1] === '"') { cell += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (ch === ";" || ch === "\n") {
      row.push(cell);
      cell = "";
      closed = false;
      if (ch === "\n") { rows.push(row); row = []; }
    } else if (closed || (ch === '"' && cell)) throw Error("Неверные кавычки CSV");
    else if (ch === '"') quoted = true;
    else cell += ch;
  }
  if (quoted || rows.length < 2 || rows[0].length < 2 || rows.some(r => r.length !== rows[0].length)) {
    throw Error("Нужны заголовки и прямоугольная таблица CSV с разделителем ;");
  }
  return rows;
}

// Фиксированная точность до девяти десятичных знаков без округления исходных чисел.
function units(value: string) {
  const match = typeof value === "string" && /^([+−-]?)(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:[,.](\d{1,9}))?%?$/.exec(value.trim());
  if (!match) throw Error("Неоднозначное число «" + value + "»");
  return (match[1] === "+" || !match[1] ? 1n : -1n) *
    BigInt(match[2].replace(/\s/g, "") + (match[3] ?? "").padEnd(9, "0"));
}

export function checkTable(rows: string[][], rules: SumRule[]) {
  const errors: string[] = [];
  if (!Array.isArray(rules)) throw Error("Ожидается массив проверок таблицы");
  for (const rule of rules) {
    if (!rule || Object.keys(rule).some(k => !["axis", "at", "parts", "total", "expected", "tolerance"].includes(k))) {
      throw Error("Неизвестный параметр проверки таблицы");
    }
    const data = rows.slice(1);
    const lines = rule.axis === "row" ? data : rows[0].map((_, i) => data.map(r => r[i]));
    const valid = (i: number, max: number) => Number.isSafeInteger(i) && i > 0 && i <= max;
    if (!["row", "column"].includes(rule.axis) || (rule.at !== "all" && !valid(rule.at, lines.length))
      || !Array.isArray(rule.parts) || !rule.parts.length || new Set(rule.parts).size !== rule.parts.length
      || rule.parts.some(i => !valid(i, lines[0].length)) || (rule.total === undefined) === (rule.expected === undefined)
      || (rule.total !== undefined && (!valid(rule.total, lines[0].length) || rule.parts.includes(rule.total)))) {
      throw Error("Некорректное правило суммирования");
    }
    const tolerance = units(rule.tolerance ?? "0");
    if (tolerance < 0n) throw Error("Отрицательная погрешность");
    for (const [i, line] of lines.entries()) {
      if (rule.at !== "all" && rule.at !== i + 1) continue;
      const label = (rule.axis === "row" ? "Строка " : "Столбец ") + (i + 1);
      const parts = rule.parts.map(n => line[n - 1]);
      const target = rule.total ? line[rule.total - 1] : rule.expected!;
      try {
        const delta = parts.reduce((sum, p) => sum + units(p), 0n) - units(target);
        if (delta < -tolerance || delta > tolerance) errors.push(label + ": " + parts.join(" + ") + " ≠ " + target);
      } catch (e) { errors.push(label + ": " + (e as Error).message); }
    }
  }
  return errors;
}

export function renderTable(rows: string[][]) {
  const cell = (s: string) => s.split("\n").map(line => "<nowiki>" + line.replace(/</g, "&lt;") + "</nowiki>").join("<br />");
  return {
    wiki: ['{| class="wikitable"', ...rows.flatMap((r, i) =>
      [...(i ? ["|-"] : []), ...r.map(s => (i ? "| " : "! ") + cell(s))]), "|}"].join("\n") + "\n",
    text: rows.map(r => r.map(s => s.replace(/[\t\n]/g, " ")).join("\t")).join("\n") + "\n",
  };
}

export function tableDigest(rows: string[][]) {
  const values = rows.map(r => r.map(v => v.replace(/\s+/g, " ").trim()));
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(values)).digest("hex");
}

// Заголовки, пустые ячейки и границы строк тоже участвуют в сравнении.
export async function renderedDigest(html: string) {
  const rows: string[][] = [];
  let tables = 0;
  await new HTMLRewriter()
    .on("table.wikitable", { element() { tables++; } })
    .on("table.wikitable tr", { element() { rows.push([]); } })
    .on("table.wikitable th, table.wikitable td", {
      element() { rows.at(-1)!.push(""); },
      text(chunk) {
        const row = rows.at(-1)!;
        row[row.length - 1] += chunk.text;
      },
    })
    .on("table.wikitable br", { element() {
      const row = rows.at(-1)!;
      row[row.length - 1] += " ";
    } })
    .transform(new Response(html)).text();
  if (tables !== 1 || !rows.length) throw Error("Ожидалась одна таблица wikitable");
  return tableDigest(rows.map(row => row.map(decodeEntities)));
}
