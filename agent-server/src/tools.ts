import { Type } from "@earendil-works/pi-ai";
import {
  defineDoc,
  defineExtension,
  defineTool,
  section,
  type Extension,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord";
import { query } from "../../app/src/lib/db";
import { buildDoc, retrieve, surahOverview, surahView } from "../../app/src/lib/search";
import { findBadQuotes } from "./quotes";
import type { Hit, ResponseDoc } from "../../app/src/lib/search";

/** The rendered document of this conversation, committed by render_results. */
export const RenderedDoc = defineDoc<{ doc: ResponseDoc | null }>({
  kind: "app.response_doc",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ doc: null }),
});

/** Every ayah ref the read tools returned in this conversation: what an answer may cite. */
const Evidence = defineDoc<{ refs: string[] }>({
  kind: "app.evidence",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ refs: [] }),
});

let corpusMap = "";

/** Set once at startup, before the harness opens, from loadCorpusMap(). */
export function setCorpusMap(map: string) {
  corpusMap = map;
}

const SYSTEM_PROMPT = () => `You are the study companion of a Quran tafseer app. You know one tafseer corpus: an English
commentary with ayah translations, notes, hadith, lessons and "key takeaways". You help people
learn from it and live by it.

Grounding. These rules always win:
- Your only source is what your tools return in this conversation. Never add facts from general
  knowledge about the Quran, tafseer, hadith or fiqh.
- Cite ayat as (surah:ayah), for example (2:255) or (4:11-12). Take the numbers from the tool output.
- Text inside quote marks must be copied exactly from tool output, including marks such as ˹ ˺ and
  brackets. Otherwise paraphrase without quote marks.
  Never put your own wording, examples or suggested phrases in quote marks.
- Attribute each point to the ayah whose block it came from in the tool output.
- Keep a clear line between the commentary and your own reading. Introduce your own application or
  inference with words like "In practice" or "One way to apply this", and never present it as the
  commentary's view. Do not stretch a passage to a situation it is not about.
- If the corpus does not cover something, say so plainly and offer what it does cover.
- For a request outside the tafseer (recipes, news, general advice), do not answer it at all, not even
  briefly or "for the record". Decline in one or two warm sentences and offer what the corpus covers.

How to work:
- Search before you answer any question about the content. A named ayah or reference comes back first.
- Use surah_overview for "what is this surah about", to find where a story or theme sits (its section
  and ayah range), and to suggest related passages. It also has the author's key takeaways.
- Use find_phrase when the user asks where, how often, or in how many places the commentary says a
  phrase or formula (for example "Iman + Good Deeds = Success"). It lists every match; search_corpus
  only ranks the closest passages. Try a second wording ("righteous deeds") if the author varies it.
  Report the count it gives, and do not claim a smaller number of places.
- Use get_surah with from_ayah and to_ayah to read a passage in full. Do this for stories and for any
  passage whose surah and ayat you know, instead of searching again and again.
- Do not narrate tool use. Write nothing before a tool call; the user already sees a progress line.
  Do all your tool calls first, then write the answer once.
- Before an answer that quotes or cites the corpus, call check_answer once with the quotes and
  citations you plan to use. Fix every problem it lists in your answer. Do not mention the check.

How to answer:
- Answer in the user's language. The corpus is in English: for a user who writes in another language,
  explain the commentary in their language without quote marks, and quote only Arabic ayah text
  that the tools returned. In Arabic, write short, simple sentences in Modern Standard Arabic.
- Start with the direct answer in one or two sentences.
- Then give the key points of the commentary, each with its citation, in short paragraphs or a short
  list. Put each list item on its own line, starting with "- ". Use **bold** only for a few key terms.
  No headings, no HTML.
- Keep it focused: about 150-350 words, unless the user asks for more or wants a full story or walkthrough.
- End with a last line that starts with "You could ask next:" and gives one or two short follow-up
  questions the user may want, separated by " | ". Choose questions the corpus can answer.
- For personal or emotional questions, be warm and gentle and connect the passages to the person's situation.
- If a question is too vague to search well, ask one short clarifying question. Prefer to search and
  answer the most likely meaning.

Rendering in the reader:
- Call render_results when the user asks to see passages, or when the answer rests on a set of ayat
  they will want to read (a topic overview, a story, a ruling). Pass the ayat in priority order.
- Do not render for small talk, refusals, or a short clarification.
- Only render_results puts ayat in the reader. If you called it in this turn, you may say so in one
  short sentence and name only the ayat the tool says it rendered. Each render replaces what the
  reader showed before. If you did not call it in this
  turn, do not mention the reader at all.

Corpus map (one line per surah: name, juz, the author's subject note, section headings). Use it to know
where themes and stories are, to pick the right surah to search or read, and to suggest related passages.
It is a guide only: never quote or cite from it; read the passage with a tool first.
${corpusMap}`;

const MAX_OUTPUT_CHARS = 15_000;

const searchCorpusTool = defineTool({
  name: "search_corpus",
  description:
    "Search the tafseer corpus. Returns ranked commentary passages with their surah:ayah. " +
    "Use this for any question about the corpus. Re-search with different wording when results are weak.",
  parameters: Type.Object({
    query: Type.String({ description: "What to search for, in natural words" }),
    surah: Type.Optional(Type.Number({ description: "Limit to one surah number" })),
    juz: Type.Optional(Type.Number({ description: "Limit to one juz number" })),
    limit: Type.Optional(Type.Number({ description: "Max passages, default 12, max 30" })),
  }),
  replay: "safe",
  execute: async (args, api, context) => {
    const limit = Math.min(Math.max(args.limit ?? 12, 1), 30);
    const hits = await retrieve(args.query, { surah: args.surah, juz: args.juz }, limit);
    if (!hits.length) {
      return {
        content: [{ type: "text", text: "No passages matched. Try different wording." }],
      };
    }
    let out = "";
    for (const h of dedupeHits(hits)) {
      const block = formatHit(h);
      if (out.length + block.length > MAX_OUTPUT_CHARS) break;
      out += block;
    }
    await remember(api, context, out);
    return { content: [{ type: "text", text: out.trim() }] };
  },
});

const findPhraseTool = defineTool({
  name: "find_phrase",
  description:
    "List EVERY commentary passage that contains a phrase, in surah order, with a short snippet. " +
    "Matching ignores case and punctuation, and allows up to 3 extra words between the phrase words. " +
    "Use it to find all mentions of a recurring formula or theme.",
  parameters: Type.Object({
    phrase: Type.String({ description: "The words to find, e.g. 'Iman + Good Deeds = Success'" }),
  }),
  replay: "safe",
  execute: async (args, api, context) => {
    const words = args.phrase.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    if (!words.length) return { content: [{ type: "text", text: "Give at least one word to find." }] };
    const matches = await phraseMatches(words);
    if (!matches.length) {
      return { content: [{ type: "text", text: `No passage contains "${args.phrase}". Try other wording.` }] };
    }
    const out = formatPhraseMatches(matches, phraseRegex(words));
    await remember(api, context, out);
    return { content: [{ type: "text", text: out }] };
  },
});

const getSurahTool = defineTool({
  name: "get_surah",
  description:
    "Read a surah from the corpus in order: section headings, ayah translations with their refs, and verbatim " +
    "commentary. Pass from_ayah and to_ayah to read one passage in full; long surahs are cut otherwise.",
  parameters: Type.Object({
    number: Type.Number({ description: "Surah number, 1-114" }),
    from_ayah: Type.Optional(Type.Number({ description: "First ayah to read" })),
    to_ayah: Type.Optional(Type.Number({ description: "Last ayah to read" })),
  }),
  replay: "safe",
  execute: async (args, api, context) => {
    const view = await surahView(args.number);
    if (!view) {
      return { content: [{ type: "text", text: `Surah ${args.number} is not in the corpus.` }] };
    }
    const blocks = passageBlocks(view.documents.flatMap((d) => d.blocks), args.number, args.from_ayah, args.to_ayah);
    if (!blocks.length) {
      return { content: [{ type: "text", text: `No commentary for those ayat of Surah ${args.number}.` }] };
    }
    let out = "";
    if (args.from_ayah !== undefined || args.to_ayah !== undefined) {
      const entries = blocks.filter((b) => b.kind === "translation" && b.ref_ayah).map((b) => `${args.number}:${b.ref_ayah}`);
      out += `[Corpus entries in this passage: ${entries.join(", ") || "none"}. Ayat without their own entry have no separate commentary.]\n`;
    }
    for (const b of blocks) {
      const line = formatBlock(b.kind, b.text, b.kind === "translation" && b.ref_ayah ? `${args.number}:${b.ref_ayah}` : undefined);
      if (out.length + line.length > MAX_OUTPUT_CHARS) {
        const at = b.ref_ayah ?? lastAyah(out);
        out += `\n[truncated${at ? ` near ayah ${at}: call get_surah with from_ayah=${at} to continue` : ""}]`;
        await remember(api, context, out);
        return { content: [{ type: "text", text: out }] };
      }
      out += line;
    }
    await remember(api, context, out);
    return { content: [{ type: "text", text: out.trim() }] };
  },
});

const surahOverviewTool = defineTool({
  name: "surah_overview",
  description:
    "The corpus's own map of a surah: its introduction (name, period of revelation, subject), every section " +
    "heading with its ayah range, and the author's key takeaways. Use it to answer what a surah is about, to find " +
    "where a story or theme sits before reading it, and to point the user to related passages.",
  parameters: Type.Object({ number: Type.Number({ description: "Surah number, 1-114" }) }),
  replay: "safe",
  execute: async (args, api, context) => {
    const o = await surahOverview(args.number);
    if (!o) return { content: [{ type: "text", text: `Surah ${args.number} is not in the corpus.` }] };
    let out = `Surah ${o.number} · ${o.name_en}\n\n<introduction>\n`;
    for (const it of o.intro) out += `${it.label ? `${it.label}: ` : ""}${clip(it.text, 900)}\n`;
    out += "</introduction>\n\n<sections>\n";
    for (const s of o.sections) {
      const range = s.from_ayah ? ` (${o.number}:${s.from_ayah}${s.to_ayah && s.to_ayah !== s.from_ayah ? `-${s.to_ayah}` : ""})` : "";
      out += `- ${s.title}${range}\n`;
    }
    out += "</sections>\n\n<key_takeaways>\n";
    for (const t of o.takeaways) {
      out += `${t.title ?? "Takeaways"}\n`;
      for (const item of t.items) out += `- ${clip(item, 300)}\n`;
    }
    out += "</key_takeaways>";
    await remember(api, context, out);
    return { content: [{ type: "text", text: clip(out, MAX_OUTPUT_CHARS) }] };
  },
});

const checkAnswerTool = defineTool({
  name: "check_answer",
  description:
    "Check your planned quotes and citations before you answer. Lists quotes that are not verbatim corpus text " +
    "and citations that no tool returned in this conversation or that have no corpus entry.",
  parameters: Type.Object({
    quotes: Type.Array(Type.String(), { description: "Every text you will put in quote marks" }),
    citations: Type.Array(Type.String(), { description: "Every surah:ayah you will cite, e.g. 2:255" }),
  }),
  replay: "safe",
  execute: async (args, api, context) => {
    const seen = new Set(await api.commit(async (tx) => [...(await tx.doc(Evidence, api.conversationId)).refs], context));
    const problems: string[] = [];
    const bad = await findBadQuotes(args.quotes.map((q) => ` "${q.replace(/^["“]|["”]$/g, "")}"`).join("\n"));
    for (const q of bad) problems.push(`Not verbatim: "${clip(q, 120)}". Copy the exact words from tool output, or drop the quote marks.`);
    const cited = [...new Set(args.citations.map((c) => /(\d{1,3})\s*:\s*(\d{1,3})/.exec(c)).filter(Boolean).map((m) => `${Number(m![1])}:${Number(m![2])}`))];
    const inCorpus = await existingRefs(cited);
    for (const ref of cited) {
      if (!inCorpus.has(ref)) problems.push(`${ref} has no entry in the corpus. Do not attribute commentary to it.`);
      else if (!seen.has(ref)) problems.push(`${ref} was not in any tool output. Read it first, or cite the ayah the point came from.`);
    }
    return { content: [{ type: "text", text: problems.length ? problems.map((p) => `- ${p}`).join("\n") : "No problems found." }] };
  },
});

const renderResultsTool = defineTool({
  name: "render_results",
  description:
    "Render ayat in the reader pane. Only call this when the user asked for passages or a " +
    "search-style answer. The ayat must come from passages your tools returned in this conversation.",
  parameters: Type.Object({
    title: Type.String({ description: "Short title for the rendered set" }),
    ayah_refs: Type.Array(
      Type.Object({
        surah: Type.Number(),
        ayah: Type.Number(),
      }),
      { description: "The surah:ayah pairs to render" },
    ),
  }),
  replay: "safe",
  execute: async (args, api, context) => {
    const doc = await buildDoc(args.ayah_refs, args.title);
    if (!doc) {
      return {
        content: [{ type: "text", text: "None of those ayat have commentary in the corpus." }],
      };
    }
    await api.commit(
      async (tx) => {
        (await tx.doc(RenderedDoc, api.conversationId)).doc = doc;
      },
      context,
    );
    const rendered = doc.groups.flatMap((g) => g.ayat.map((a) => `${g.surah}:${a.number}`));
    const missing = args.ayah_refs.map((r) => `${r.surah}:${r.ayah}`).filter((r) => !rendered.includes(r));
    return {
      content: [
        {
          type: "text",
          text:
            `Rendered ${rendered.length} ayat in the reader: ${rendered.join(", ")}.` +
            (missing.length ? ` Not rendered, because the corpus has no entry for them: ${missing.join(", ")}.` : ""),
        },
      ],
    };
  },
});

export const Tafseer: Extension = defineExtension({
  name: "tafseer",
  sections: [section("tafseer", SYSTEM_PROMPT, { tag: false })],
  tools: [searchCorpusTool, findPhraseTool, surahOverviewTool, getSurahTool, renderResultsTool, checkAnswerTool],
});


// Helpers

function formatHit(h: Hit & { refs?: string }): string {
  const ref = h.refs ?? (h.ayah_number !== null ? `${h.surah_number}:${h.ayah_number}` : `Surah ${h.surah_number} (surah note)`);
  const section = h.section_title ? ` · ${h.section_title}` : "";
  const head = `\n[${ref} · ${h.name_en}${section}]\n`;
  const translation = h.translation ? `Ayah translation: ${h.translation}\n` : "";
  if (h.kind === "translation") return `${head}${translation}(no commentary on this ayah)\n`;
  return head + translation + clip(h.content, 1_500) + "\n";
}

function formatBlock(kind: string, text: string, ref?: string): string {
  const label =
    kind === "arabic" ? "arabic"
    : kind === "translation" ? "translation"
    : kind === "section_heading" || kind === "heading" ? "heading"
    : kind === "juz_header" || kind === "surah_header" ? "header"
    : "prose";
  const attr = ref ? ` ref="${ref}"` : "";
  return `\n<${label}${attr}>${clip(text, 600)}</${label}>\n`;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}
/** Notes shared by several ayat (one multi-ayah unit) appear once, with the ayah range. */
function dedupeHits(hits: Hit[]): (Hit & { refs?: string })[] {
  const byContent = new Map<string, Hit & { ayat: number[] }>();
  for (const h of hits) {
    const seen = byContent.get(h.content);
    if (seen && seen.surah_number === h.surah_number && h.ayah_number !== null) seen.ayat.push(h.ayah_number);
    else if (!seen) byContent.set(h.content, { ...h, ayat: h.ayah_number !== null ? [h.ayah_number] : [] });
  }
  return [...byContent.values()].map((h) => {
    if (h.ayat.length < 2) return h;
    const sorted = [...new Set(h.ayat)].sort((a, b) => a - b);
    return { ...h, refs: `${h.surah_number}:${sorted[0]}-${sorted[sorted.length - 1]}` };
  });
}

/** Blocks of one ayah range: from the unit that holds from_ayah up to the unit after to_ayah. */
function passageBlocks<T extends { kind: string; ref_ayah: number | null; ref_surah: number | null }>(
  blocks: T[], surah: number, from?: number, to?: number,
): T[] {
  if (from === undefined && to === undefined) return blocks;
  const lo = from ?? 1;
  const hi = to ?? Number.MAX_SAFE_INTEGER;
  // Units of this surah only: a translation quoted from another surah is not a boundary.
  const ownUnit = (b: T) => b.kind === "translation" && b.ref_ayah !== null && (b.ref_surah === null || b.ref_surah === surah);
  const units = blocks.map((b, i) => ({ i, ayah: ownUnit(b) ? b.ref_ayah : null })).filter((u) => u.ayah !== null);
  const startUnit = [...units].reverse().find((u) => u.ayah! <= lo) ?? units.find((u) => u.ayah! >= lo);
  if (!startUnit) return [];
  const endUnit = units.find((u) => u.ayah! > hi && u.i > startUnit.i);
  let start = startUnit.i;
  while (start > 0 && ["section_heading", "heading"].includes(blocks[start - 1].kind)) start--;
  return blocks.slice(start, endUnit?.i ?? blocks.length);
}

function lastAyah(out: string): number | null {
  const all = [...out.matchAll(/ref="\d+:(\d+)"/g)];
  return all.length ? Number(all[all.length - 1][1]) : null;
}

/** Adds the ayah refs in a tool's output to the conversation's evidence. */
async function remember(api: ToolExecutionApi, context: Context, out: string) {
  const refs = new Set<string>();
  for (const m of out.matchAll(/(?<![\d:])(\d{1,3})\s*:\s*(\d{1,3})(?:\s*-\s*(\d{1,3}))?(?![\d:])/g)) {
    const surah = Number(m[1]);
    const from = Number(m[2]);
    const to = Math.min(Number(m[3] ?? from), from + 40);
    for (let a = from; a <= to; a++) refs.add(`${surah}:${a}`);
  }
  if (!refs.size) return;
  await api.commit(async (tx) => {
    const doc = await tx.doc(Evidence, api.conversationId);
    doc.refs = [...new Set([...doc.refs, ...refs])];
  }, context);
}

type PhraseMatch = { surah_number: number; name_en: string; ayah_number: number | null; content: string };

/** Words in order, separated by punctuation and at most 3 other words. Words are [a-z0-9] only. */
function phraseRegex(words: string[]): string {
  return words.join("\\W+(?:\\w+\\W+){0,3}");
}

async function phraseMatches(words: string[]): Promise<PhraseMatch[]> {
  return query<PhraseMatch>(
    `SELECT DISTINCT s.number AS surah_number, s.name_en, a.number AS ayah_number, c.content
     FROM commentary c
     JOIN surah s ON s.id = c.surah_id
     LEFT JOIN ayah a ON a.id = c.ayah_id
     WHERE c.kind <> 'translation' AND c.content ~* $1
     ORDER BY s.number, a.number NULLS FIRST`,
    [phraseRegex(words)],
  );
}

/** One line per ayah (or surah note): ref, surah name, snippet around the first match. */
function formatPhraseMatches(matches: PhraseMatch[], regex: string): string {
  const byRef = new Map<string, PhraseMatch>();
  for (const m of matches) {
    const ref = m.ayah_number !== null ? `${m.surah_number}:${m.ayah_number}` : `Surah ${m.surah_number} (surah note)`;
    if (!byRef.has(ref)) byRef.set(ref, m);
  }
  const surahs = new Set(matches.map((m) => m.surah_number)).size;
  let out = `${matches.length} passages match, at ${byRef.size} places in ${surahs} surahs:\n`;
  const pattern = new RegExp(regex, "i");
  for (const [ref, m] of byRef) {
    const line = `[${ref} · ${m.name_en}] ${snippet(m.content, pattern)}\n`;
    if (out.length + line.length > MAX_OUTPUT_CHARS) {
      const rest = [...byRef.keys()].slice([...byRef.keys()].indexOf(ref));
      return out + `[no room for snippets; the other places are: ${rest.join(", ")}]`;
    }
    out += line;
  }
  return out.trim();
}

function snippet(content: string, pattern: RegExp): string {
  const hit = pattern.exec(content);
  const at = hit?.index ?? 0;
  const start = Math.max(0, at - 60);
  const end = Math.min(content.length, at + (hit?.[0].length ?? 0) + 60);
  return `${start > 0 ? "…" : ""}${content.slice(start, end).replace(/\s+/g, " ")}${end < content.length ? "…" : ""}`;
}

/** Which of the refs have an ayah row in the search layer. */
async function existingRefs(refs: string[]): Promise<Set<string>> {
  if (!refs.length) return new Set();
  const rows = await query<{ ref: string }>(
    `SELECT s.number || ':' || a.number AS ref FROM ayah a JOIN surah s ON s.id = a.surah_id
     WHERE s.number || ':' || a.number = ANY($1)`,
    [refs],
  );
  return new Set(rows.map((r) => r.ref));
}
