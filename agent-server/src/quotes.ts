import { query } from "../../app/src/lib/db";

/**
 * Removes the quote marks from any quoted span that is not verbatim corpus
 * text, so the user never sees an invented quote (PLAN.md: every quote shown
 * must be retrievable verbatim). The words stay, now as a paraphrase.
 */
export async function guardQuotes(text: string): Promise<string> {
  const corpus = await corpusText();
  return text.replace(QUOTE, (match, lead: string, open: string, inner: string, close: string) => {
    const segments = inner
      .split(/\.\.\.|…/)
      .map((s) => normalise(s).replace(/^[\s,.;:-]+|[\s,.;:-]+$/g, ""))
      .filter((s) => s.length >= 12);
    if (!segments.length || segments.every((s) => corpus.includes(s))) return match;
    return `${lead}${inner}`;
  });
}

// Helpers

/** A quoted span of 20+ characters: straight, curly or guillemet quotes. */
const QUOTE = /(^|[\s(\[—–:*])(["“«])([^"“”«»\n]{20,600}?)(["”»])(?=[\s.,;:!?)\]—–*]|$)/g;

let cache: Promise<string> | null = null;

function corpusText(): Promise<string> {
  cache ??= query<{ t: string }>(
    `SELECT content AS t FROM commentary
     UNION ALL SELECT translation FROM ayah WHERE translation IS NOT NULL
     UNION ALL SELECT translation->>'text' FROM ayah_unit WHERE translation IS NOT NULL
     UNION ALL SELECT text FROM commentary_item
     UNION ALL SELECT arabic_lines::text FROM ayah_unit`,
  ).then((rows) => normalise(rows.map((r) => r.t).join("\n")));
  return cache;
}

function normalise(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/[˹˺]/g, "")
    .replace(/[‘’`´]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .toLowerCase();
}
