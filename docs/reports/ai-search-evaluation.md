# AI search — test results and improvement plan

Date: 2026-12-09. Target: the live deploy on the VPS (commit `d7c3ae7`) and its database.

## 1. Blockers found during the test

| # | Problem | Evidence |
|---|---|---|
| B1 | The LLM key is not valid. All AI search fails. | `/api/search` returns HTTP 500. The embedding call gets `401 User not found`. The keys in `app/.env.local` and `ingestion/.env` fail the same way. |
| B2 | The public URL does not reach the app. | `https://tafseer.31.97.109.76.sslip.io` returns `no available server` from Traefik. The TLS certificate also does not verify. |

Sections 2–3 used the production database directly, before a new key was available.
Section 3A has the live results. They ran the app code on a Mac with the new local key,
against the production database through an SSH tunnel. Coolify still has the old key.

## 2. Corpus facts

- 114 surahs, 3,786 ayah rows (the Quran has 6,236), 9,886 commentary chunks.
- 1,027 chunks are shorter than 40 characters (mostly headings and quotes).
- Surah-level notes have an average of 1,287 characters. The largest chunk has 14,045 characters.
- 164 chunk texts occur more than one time, because a multi-ayah unit copies its notes to each ayah.
- Only 4 ayah rows have Arabic text. Only `commentary` is searchable. `ayah.translation` has no embedding and no `tsvector`.

## 3. Test findings

**F1 — Keyword search fails on natural questions.** `plainto_tsquery` joins every word with AND.

| Query | Keyword matches |
|---|---|
| What does the Quran say about fasting in Ramadan? | 1 |
| riba interest usury | 0 |
| Prophet Moses Pharaoh | 2 |
| الصبر (Arabic) | 0 |

**F2 — The keyword score almost never affects the order.** The fusion is
`GREATEST(cosine, ts_rank_cd * 3)`. Cosine values are 0.45–0.70. Keyword values are
usually 0.00–0.15. Thus the result is vector-only in most cases.

**F3 — Names have two spellings in the corpus.** A query with one spelling misses the other.

| Pair | Commentary hits | Translation hits |
|---|---|---|
| musa / moses | 202 / 9 | 22 / 49 |
| yusuf / joseph | 79 / 9 | 1 / 30 |
| ibrahim / abraham | 126 / 11 | 11 / 31 |
| riba / usury | 27 / 3 | 0 / 0 |

**F4 — Ayah 2:255 (Ayat al-Kursi) has no row.** Its commentary is attached to 2:254. The
source writes `(255)` inside a heading, not as a translation line. A citation for Ayat
al-Kursi therefore shows `2:254`. Al-Baqarah has 116 of 286 ayat in the search layer.

**F5 — Short chunks fill the top results.** For a query about intoxicants, 6 of the top 12
hits are headings of 24–86 characters, for example `Prohibition of Gambling:`. A heading
alone gives the agent no content to cite. Chunks have no surah or ayah context in the
embedded text.

**F6 — The agent cannot read long surahs.** `get_surah` stops at 15,000 characters.
42 of 114 surahs are longer. Surah 2 has 79,078 characters, so the agent sees about
the first fifth. No tool reads one ayah by reference.

**F7 — Reference queries have no direct path.** `2:255` and `Baqarah 255` go through the
embedding like any other text.

**F8 — No monitoring caught B1.** The health check (`/health`) does not call the LLM gateway.

## 3A. Live results (new key, 2026-12-09)

### Retrieval — `retrieve()` and `search()`, 30 golden queries

- **hit@12 = 27/30, MRR@12 = 0.69.** Topic, question, spelling and Arabic queries all found an expected ayah.
- **All 3 failures are reference queries:** `Ayat al-Kursi`, `2:255`, `Baqarah 286`.
  2:286 exists as a row, but the embedding of `Baqarah 286` does not find it.
- **Precision of the response document is low.** For example, `patience in hardship` shows
  3 expected ayat out of 14. `how to perform ablution` shows 2 out of 14. (The expected lists are not complete.)
- **Out-of-corpus queries still render ayat.** `how to make biryani` renders 9 ayat (top score 0.32).
  The `MIN_AYAT = 6` fill and the 0.2 floor cause this.
- About 4 of the top 12 hits are shorter than 60 characters. This confirms F5.
- One `retrieve()` call takes 1.3–6.3 s through the tunnel (embedding call plus a full table scan).

### Agent — 12 conversations, 13 turns, model `glm-5.3-flash`

| Check | Result |
|---|---|
| Tool choice | Good. It searched for every corpus question, used no tools for small talk and biryani, and used a surah filter on the follow-up. |
| Render choice | Good in most turns. It rendered for passage requests and topics. It did not render for single explanations. |
| Verbatim quotes | About 140 quotes, 2 violations: a changed diacritic in the Arabic of 2:255, and one invented quote (`urging one another to remain steadfast`). |
| Citation format | **Fails in one answer.** The Joseph answer cites `(S:4)`, `(S:9)` — it copied the letter `S` from the prompt text `(S:A)`. |
| False claim | **Fails.** For `Surah 2, ayat 255 to 257` it said "the reader pane now shows the three ayat". The render had 1 ayah (2:256), because 2:255 and 2:257 have no rows. |
| Wrong citation shown | Ayat al-Kursi content is cited as `(2:254)` in the walkthrough. This is F4. |
| General knowledge | The Fajr answer adds "traditionally prayed before the fard". The source quote does not say this. |
| Latency | 2–92 s per turn. Long-surah and narrative questions take 85–92 s with 7–10 tool calls, because `get_surah` cuts at 15,000 chars (F6). |

**F9 — The chat stream loses text in every turn.** Compared with the durable transcript, the SSE
stream dropped 22–426 characters per turn. It drops the text before the first tool call (for example
"The Quran's main treatment of inheritance is in Surah An-Nisa. Let me pull those…") and the last
30–280 characters. Cause in `agent-server/src/index.ts`: the first event batch arrives before
`stream.start()`, and the fixed `sleep(300)` before `done` is too short for the last batch.

**F10 — The chat panel shows raw text.** `ChatPanel.tsx` prints `m.text` in a `<p>`. The agent
writes `**bold**` and `(2:255)`. The user sees the asterisks, and the citations are not links.

## 4. Improvement strategies

Priority: P0 = do first, P1 = biggest quality gain, P2 = agent quality, P3 = scale and ops.

### P0 — Restore and measure

1. **Replace the LLM key** in Coolify, `app/.env.local`, and `ingestion/.env`. Fix the Traefik route.
1a. **Fix the stream loss (F9).** Start the event stream before `submit()`, or replay the
    transcript tail after the submission settles. Close the response on the final settle event,
    not after a fixed `sleep(300)`.
1b. **Fix the prompt citation format.** Write `(2:255)` as the example, not `(S:A)`. Tell the
    agent to read the render result and describe only the ayat that it rendered.
1c. **Remove the `MIN_AYAT` fill when the top score is low.** Below a threshold (about 0.45),
    show "no strong match" and render nothing.
2. **Build a golden evaluation set** of 40–60 queries, each with the expected ayat.
   Measure recall@10 and MRR for every change. Include the query types from section 5.
   Without this set, no change below can be measured.
3. **Add a gateway check** to the health endpoint: embed one short string. Log the
   zero-result rate of each query.

### P1 — Retrieval quality

4. **Embed chunks with context.** Prefix each chunk before embedding:
   `Surah 5 Al-Ma'idah, ayah 90–91. Section: <title>. Ayah: <translation>. Note: <chunk>`.
   Keep the stored `content` verbatim; only the embedded text changes. This fixes F5.
5. **Fix chunk sizes.** Merge each heading into the chunk that follows it. Merge chunks under
   40 characters. Split chunks over about 2,000 characters on paragraph limits.
6. **Make ayah translations searchable.** Add embedding and `tsvector` columns to `ayah`,
   or add translation rows to the search table with `kind = 'translation'`.
7. **Use real hybrid fusion.** Get the top 50 by vector and the top 50 by keyword, then join
   them with Reciprocal Rank Fusion (`1 / (60 + rank)`). Use `websearch_to_tsquery` with OR
   between terms, not `plainto_tsquery`. This fixes F1 and F2.
8. **Add a synonym table.** Expand queries with name and term pairs: Musa/Moses,
   Yusuf/Joseph, Ibrahim/Abraham, Isa/Jesus, riba/usury/interest, salah/prayer,
   sabr/patience, Ayat al-Kursi → 2:255. This fixes F3.
9. **Parse references first.** Detect `S:A`, `S:A-B`, surah names with an ayah number, and
   named ayat. Look them up directly and put them at rank 1. This fixes F7.
10. **Add a reranker.** Rerank the top 50 fused hits with a cross-encoder (for example
    Cohere Rerank or bge-reranker). Keep the top 12.
11. **Remove duplicates.** Group hits with the same text and show the ayah range once.
12. **Support Arabic queries.** Translate an Arabic query to English with the LLM before
    search, or add a `simple` text-search column over normalized Arabic text.

### P1 — Data fixes (ingestion)

13. **Split units on inline ayah markers.** When a heading or note starts a new `(NNN)`
    reference, start a new unit for that ayah. Audit which missing ayat appear inline. This fixes F4.
14. **Store the work name.** Map `source_file` to a work title for attribution in answers.

### P2 — Agent quality

15. **Add `get_ayah(surah, from, to)`.** Return translation, section title, and full
    commentary for a range. Let `get_surah` accept an ayah range or page. This fixes F6.
16. **Let `search_corpus` accept several queries** in one call. Tell the agent to send the
    user's words plus one or two rewrites with synonyms.
17. **Add a `kind` filter** (`hadith`, `lesson`, `cross_ref`) to `search_corpus`.
18. **Validate citations after each answer.** Check that each `(S:A)` came from a tool result
    in this turn. Check that each quoted string exists verbatim in the database. Mark or remove failures.
19. **Compare chat models on the golden set.** `glm-5.3-flash` runs with `reasoning: false`.
    Test two or three stronger tool-calling models, then choose by score, speed, and cost.

### P2 — Chat UI

19a. **Render a safe Markdown subset** in the chat bubble (bold, lists, paragraphs).
19b. **Make `(S:A)` citations links** that open the ayah in the reader.

### P3 — Scale and operations

20. **The HNSW index is not used.** `ORDER BY GREATEST(...)` causes a full table scan. This is
    fast at 10k rows. At larger size, get the vector top-k in a subquery with `ORDER BY embedding <=> $1`.
21. **Cache query embeddings** for repeated and suggested queries.

## 5. Seed queries for the golden set

| Type | Query | Expected |
|---|---|---|
| Topic | inheritance laws | 4:11–12, 4:176 |
| Topic | prohibition of alcohol | 2:219, 4:43, 5:90–91 |
| Question | What does the Quran say about fasting in Ramadan? | 2:183–187 |
| Named ayah | Ayat al-Kursi | 2:255 |
| Reference | 2:255 | 2:255 |
| Name spelling | story of Moses and Pharaoh | Surah 7, 20, 28 |
| Term | riba | 2:275–280, 3:130 |
| Arabic | الصبر | patience passages |
| Narrow | divorce waiting period | 2:228, 2:234, 65:4 |
| Out of corpus | how to make biryani | no answer, no render |

## 6. Improvement loop (2026-12-09)

Ten rounds of measure → change → measure, on a local copy of the production database
(`tafseer_v2`). Harness: `evals/` (see `evals/README.md`). Judge `anthropic/claude-sonnet-5.5`
unless noted; 20 scenarios, up to 3 turns each; scores 1-10. Judge noise is about ±0.2.

| Round | Change | Overall | Acc | Help | Ease | Goal met | Quotes ok | Unsup. cites | Lost text | Mean s |
|---|---|---|---|---|---|---|---|---|---|---|
| r00 | baseline | 5.50 | 6.00 | 6.28 | 4.22 | 3/18 | 0.91 | 62 | 52 | 30.7 |
| r01 | stream relay, grounded prompt, ref lookup, ranged get_surah, no-match gate, chat Markdown + citation links | 6.35 | 6.22 | 6.61 | 6.22 | 7/18 | 0.93 | 18 | 5 | 32.0 |
| r02 | search layer rebuild: inline ayah markers, contextual embeddings, folded headings, translation rows | 6.81 | 7.00 | 7.06 | 6.39 | 8/18 | 0.94 | 30 | 8 | 31.0 |
| r03 | final-answer event, full renders (14-ayah cap removed), surah-scoped passage reads | 7.02 | 6.60 | 7.30 | 7.15 | 13/20 | 0.90 | 16 | 0 | 23.1 |
| r04 | model test: claude-haiku-5.5 / deepseek-v4.1-flash (not kept) | 6.97 / 6.80 | 7.00 / 6.35 | 6.80 / 7.10 | 7.10 / 6.95 | 8 / 11 of 20 | | | | 12.7 / 21.7 |
| r05 | quote guard on the shown answer, `surah_overview` tool | **7.23** | 7.15 | 7.30 | 7.25 | 12/20 | 0.92 | 10 | 0 | 24.0 |
| r06 | reader-claim guard, Arabic style rule | 6.87 | 6.85 | 7.05 | 6.70 | 12/20 | 0.89 | 12 | 0 | 29.0 |
| r07 | `check_answer` tool (full draft) + conversation evidence | 6.97 | 7.20 | 7.00 | 6.70 | 11/20 | 1.00 | 1 | 0 | 37.9 |
| r08 | corpus map in the prompt, follow-up chips, light `check_answer` | 7.20 | **7.25** | 7.30 | 7.05 | **13/20** | 1.00 | 8 | 0 | 35.5 |
| r09 | model test: claude-haiku-5.5 on the full stack (not kept) | 6.75 | 7.10 | 6.45 | 6.70 | 5/20 | 1.00 | 8 | 0 | 12.6 |
| r10 | drop tool narration from the answer, one list item per line (judge: haiku-5.5; r08 re-judged by haiku = 6.48 / 5.80 / 7.00 / 6.65, 9/20) | 6.82* | 6.25* | 7.25* | 6.95* | 10/20* | 1.00 | 5 | 0 | 42.6 |

\* Judged by `anthropic/claude-haiku-5.5` to save credits; compare with the r08 re-judge, not with the Sonnet rows.

Retrieval (30 golden queries): hit@12 27/30 → 30/30, MRR 0.69 → 0.90, response-document precision
0.35 → 0.49, out-of-corpus query renders 9 → 0 ayat. Reciprocal Rank Fusion with OR keywords and
synonyms was tried and dropped (MRR 0.81; weighted 0.90 — no gain over the current fusion).

### What still limits the score

- **Latency.** glm-5.3-flash needs 24-38 s per turn with the check step. Haiku is 3× faster but less
  helpful (fewer, shallower answers). A faster model with glm's thoroughness is the next lever.
- **Synthesis presented as commentary.** The model still states its own conclusions as the author's
  view in some turns. Prompt rules reduced it; a grounding check by a second model is the next step.
- **Corpus gaps.** Some ayat have no entry (2:257, 2:49-61, 2:72). The agent now says so, but users
  asking for those passages stay partly unserved.

### To ship

1. Deploy the branch (`feat/ai-search-loop`): app + agent server.
2. Rebuild the production search layer with the new `build_search.py` (re-embeds ~10k rows, ~$0.05):
   `cd ingestion && python -m tafseer_ingest.build_search` with `DATABASE_URL` set to production.
3. Keep `TAFSEER_CHAT_MODEL=glm-5.3-flash`.
