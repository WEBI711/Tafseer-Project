/** An ayah range a query names directly: "2:255", "Baqarah 286", "Ayat al-Kursi". */
export type AyahRange = { surah: number; from: number; to: number };

/**
 * Ayah references named in a query. `surahNames` maps surah number to its
 * corpus name (e.g. "AL BAQARA (THE COW)"); common spellings are added here.
 */
export function parseRefs(text: string, surahNames: Map<number, string>): AyahRange[] {
  const q = ` ${text.toLowerCase().replace(/[’'`\-_]/g, " ").replace(/\s+/g, " ")} `;
  const found: AyahRange[] = [];

  for (const m of text.matchAll(/(?<![\d.])(\d{1,3})\s*:\s*(\d{1,3})(?:\s*[-–]\s*(\d{1,3}))?(?![\d])/g)) {
    push(found, Number(m[1]), Number(m[2]), Number(m[3] ?? m[2]));
  }
  for (const [pattern, range] of NAMED_AYAT) if (pattern.test(q)) found.push(range);

  for (const [surah, aliases] of surahAliases(surahNames)) {
    for (const alias of aliases) {
      const m = new RegExp(`(?:surah?\\s+)?\\b${alias}\\b[\\s,]*(?:ayah|ayat|aya|verse|verses|v\\.?)?\\s*(\\d{1,3})(?:\\s*(?:-|to|and)\\s*(\\d{1,3}))?`).exec(q);
      if (m) push(found, surah, Number(m[1]), Number(m[2] ?? m[1]));
    }
  }
  const surahAyah = /\bsurah?\s+(\d{1,3})\s*,?\s*(?:ayah|ayat|aya|verse|verses)\s*(\d{1,3})(?:\s*(?:-|to|and)\s*(\d{1,3}))?/.exec(q);
  if (surahAyah) push(found, Number(surahAyah[1]), Number(surahAyah[2]), Number(surahAyah[3] ?? surahAyah[2]));

  const seen = new Set<string>();
  return found.filter((r) => {
    const key = `${r.surah}:${r.from}-${r.to}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Helpers

const NAMED_AYAT: [RegExp, AyahRange][] = [
  [/\b(ayat|ayatul|ayah|ayat ul|ayat al|ayatal) ?(al |ul )?kursi\b|\bthrone verse\b|\bverse of the throne\b/, { surah: 2, from: 255, to: 255 }],
  [/\blast (two|2) (ayat|ayahs|verses) of (surah )?(al )?baqara/, { surah: 2, from: 285, to: 286 }],
  [/\bamana ?r ?rasul/, { surah: 2, from: 285, to: 286 }],
  [/\b(ayat|verse) (an |al )?nur\b|\bverse of light\b|\blight verse\b/, { surah: 24, from: 35, to: 35 }],
];

/** Extra spellings people use for surahs whose corpus name differs. */
const EXTRA_ALIASES: Record<number, string[]> = {
  1: ["fatiha", "fatihah"], 2: ["baqarah", "baqara", "bakara"], 3: ["imran", "al imran", "aal imran"],
  4: ["nisa", "nisaa"], 5: ["maidah", "maida"], 6: ["anam"], 7: ["araf", "a raf"], 9: ["tawbah", "taubah", "tauba"],
  18: ["kahf"], 19: ["maryam", "mariam"], 36: ["yasin", "ya sin", "yaseen"], 55: ["rahman"], 67: ["mulk"],
};

let aliasCache: Map<number, string[]> | null = null;

function surahAliases(names: Map<number, string>): Map<number, string[]> {
  if (aliasCache && aliasCache.size) return aliasCache;
  aliasCache = new Map();
  for (const [n, name] of names) {
    const lower = name.toLowerCase().replace(/[’'`\-_]/g, " ");
    const base = lower.replace(/\(.*\)/, "").replace(/^(al|an|at|as|ash|ad|az|ar|aal)\s+/, "").trim();
    const aliases = new Set([base, ...(EXTRA_ALIASES[n] ?? [])].filter((a) => a.length >= 3));
    aliasCache.set(n, [...aliases].map(escape));
  }
  return aliasCache;
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
}

function push(found: AyahRange[], surah: number, from: number, to: number) {
  if (surah < 1 || surah > 114 || from < 1) return;
  found.push({ surah, from, to: Math.max(from, Math.min(to, from + 20)) });
}
