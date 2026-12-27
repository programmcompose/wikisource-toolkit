const entities = new Map(Object.entries({
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", thinsp: " ", shy: "",
  ndash: "–", mdash: "—", laquo: "«", raquo: "»", hellip: "…", minus: "−", times: "×",
}));

export function decodeEntities(text: string) {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (raw, name: string) => {
    if (!name.startsWith("#")) return entities.get(name) ?? raw;
    const value = Number(name.slice(1).replace(/^x/i, "0x"));
    return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : raw;
  });
}
