// Проверка локального реестра декретов и узаконений. Ничего не публикует.
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

type Status = "identified" | "ocr" | "proofread" | "ready" | "published";
type Act = {
  id: string; title: string; date: string; issuer?: string; collection: string;
  year: number; issue?: string; act_number?: string;
  pages?: { from: number; to: number };
  scan?: string; status: Status; wikisource_page?: string; index_page?: string;
  categories?: string[]; notes?: string[];
};
const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : process.argv[i + 1] ?? fallback;
};
const input = resolve(arg("input", "decrees/acts.jsonl"));
const out = resolve(arg("out", "decrees/reports/latest"));
const allowed = new Set<Status>(["identified", "ocr", "proofread", "ready", "published"]);
const norm = (s: string) => s.toLocaleLowerCase("ru").replace(/ё/g,"е").replace(/[^а-яa-z0-9]+/g," ").trim();
const rows = (await Bun.file(input).text()).split(/\r?\n/).filter(x=>x.trim());
const acts: Act[] = [];
const errors: string[] = [];
for (let i=0;i<rows.length;i++) {
  try { acts.push(JSON.parse(rows[i])); }
  catch { errors.push(`Строка ${i+1}: некорректный JSON`); }
}
const seen = new Map<string, number>();
const findings: {id:string; errors:string[]; warnings:string[]}[] = [];
for (let i=0;i<acts.length;i++) {
  const a=acts[i], e:string[]=[], w:string[]=[];
  const line=i+1;
  for (const k of ["id","title","date","collection","status"] as const)
    if (typeof a[k] !== "string" || !a[k].trim()) e.push(`нет обязательного поля ${k}`);
  if (a.id) {
    if (seen.has(a.id)) e.push(`повтор id (строка ${seen.get(a.id)})`);
    else seen.set(a.id,line);
  }
  if (a.date && !/^\d{4}-\d{2}-\d{2}$/.test(a.date)) e.push("date должен быть YYYY-MM-DD");
  if (a.date && a.year && Number(a.date.slice(0,4)) !== a.year) w.push("год не совпадает с датой");
  if (a.status && !allowed.has(a.status)) e.push("неизвестный status");
  if (a.pages && (!Number.isInteger(a.pages.from)||!Number.isInteger(a.pages.to)||a.pages.from<1||a.pages.to<a.pages.from)) e.push("неверный диапазон pages");
  if (["ready","published"].includes(a.status)) {
    for (const k of ["issuer","issue","act_number","scan","wikisource_page","index_page"] as const)
      if (!a[k]?.trim()) e.push(`для ${a.status} отсутствует ${k}`);
    if (!a.pages) e.push(`для ${a.status} отсутствует диапазон страниц`);
    if (!a.categories?.length) e.push(`для ${a.status} не указаны категории`);
    if (a.status==="ready" && !a.notes?.some(n=>/сверен|проверен/i.test(n))) w.push("добавьте в notes отметку о сверке со сканом");
  }
  if (a.status==="published" && !a.wikisource_page) e.push("для published нужна страница Викитеки");
  if (a.status==="identified" && !a.scan) w.push("скан пока не привязан");
  findings.push({id:a.id||`строка ${line}`,errors:e,warnings:w});
}
const keys = new Map<string, number[]>();
for (let i=0;i<acts.length;i++) {
  const a=acts[i];
  if (!a.title || !a.date) continue;
  const key=[norm(a.title),a.date,norm(a.issuer??""),norm(a.collection)].join("|");
  keys.set(key,[...(keys.get(key)??[]),i]);
}
const duplicates = [...keys.entries()].filter(([,v])=>v.length>1).map(([key,v])=>({key,records:v.map(i=>({line:i+1,id:acts[i].id,title:acts[i].title,date:acts[i].date,issuer:acts[i].issuer,issue:acts[i].issue,act_number:acts[i].act_number}))}));
const totalErrors=errors.length+findings.reduce((n,x)=>n+x.errors.length,0);
const md=[
"# Аудит реестра декретов и узаконений","",
`Записей: ${acts.length}. Ошибок: ${totalErrors}. Предупреждений: ${findings.reduce((n,x)=>n+x.warnings.length,0)}. Групп вероятных дубликатов: ${duplicates.length}.`,"",
"## Ошибки JSON",...(errors.length?errors.map(x=>`- ${x}`):["- нет"]),"",
"## Поактная проверка",
...findings.flatMap(x=>[`### ${x.id}`,...(x.errors.length?x.errors.map(y=>`- ОШИБКА: ${y}`):["- Ошибок нет"]),...x.warnings.map(y=>`- Предупреждение: ${y}`)]),"",
"## Вероятные дубликаты","",
...(duplicates.length?duplicates.map(d=>`- ${d.records.map(r=>`стр. ${r.line}: ${r.id} (${r.issue??"без выпуска"}, № ${r.act_number??"?"})`).join("; ")}`):["Нет точных совпадений по названию, дате, органу и собранию."]),
"","Дубликаты являются только кандидатами: объединяйте записи после сверки самого текста и библиографических реквизитов.",""
].join("\n");
await mkdir(out,{recursive:true});
await Bun.write(resolve(out,"audit.md"),md);
await Bun.write(resolve(out,"duplicate-candidates.json"),JSON.stringify(duplicates,null,2)+"\n");
console.log(md);
if (totalErrors) process.exitCode=1;
