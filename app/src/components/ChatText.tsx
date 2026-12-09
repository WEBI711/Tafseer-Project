import { Fragment, type ReactNode } from "react";

type Props = {
  text: string;
  onCite: (ref: string) => void;
  onAsk?: (question: string) => void;
};

/**
 * Agent answer text: paragraphs, bullet and numbered lists, **bold** and
 * *italic*, with (surah:ayah) citations as links. A deliberately small subset
 * of Markdown — the agent writes nothing else, and no HTML is ever rendered.
 */
export default function ChatText({ text, onCite, onAsk }: Props) {
  const { body, next } = splitNext(text);
  return (
    <>
      {paragraphs(body).map((block, i) =>
        block.kind === "list" ? (
          block.ordered ? (
            <ol key={i}>{block.items.map((item, j) => <li key={j}>{inline(item, onCite)}</li>)}</ol>
          ) : (
            <ul key={i}>{block.items.map((item, j) => <li key={j}>{inline(item, onCite)}</li>)}</ul>
          )
        ) : (
          <p key={i}>{inline(block.text, onCite)}</p>
        ),
      )}
      {next.length > 0 && onAsk && (
        <div className="suggest">
          {next.map((q) => (
            <button key={q} onClick={() => onAsk(q)}>
              {q}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

// Helpers

const NEXT = /\n*\s*\**You could ask next:?\**\s*(.+)\s*$/i;

/** The agent's closing "You could ask next: a | b" line becomes question chips. */
function splitNext(text: string): { body: string; next: string[] } {
  const m = NEXT.exec(text);
  if (!m) return { body: text, next: [] };
  const next = m[1].split("|").map((q) => q.replace(/^[\s"“*]+|[\s"”*]+$/g, "")).filter(Boolean).slice(0, 3);
  return { body: text.slice(0, m.index), next };
}

type Block = { kind: "p"; text: string } | { kind: "list"; ordered: boolean; items: string[] };

const BULLET = /^\s*[-*•]\s+/;
const NUMBERED = /^\s*\d+[.)]\s+/;

function paragraphs(text: string): Block[] {
  const blocks: Block[] = [];
  for (const chunk of text.split(/\n\s*\n/)) {
    const lines = chunk.split("\n").filter((l) => l.trim());
    if (!lines.length) continue;
    let para: string[] = [];
    const flush = () => {
      if (para.length) blocks.push({ kind: "p", text: para.join(" ") });
      para = [];
    };
    for (const line of lines) {
      const ordered = NUMBERED.test(line);
      if (ordered || BULLET.test(line)) {
        flush();
        const item = line.replace(ordered ? NUMBERED : BULLET, "");
        const last = blocks[blocks.length - 1];
        if (last?.kind === "list" && last.ordered === ordered) last.items.push(item);
        else blocks.push({ kind: "list", ordered, items: [item] });
      } else {
        para.push(line.replace(/^#+\s*/, ""));
      }
    }
    flush();
  }
  return blocks;
}

const TOKEN = /(\*\*[^*]+\*\*|\*[^*\s][^*]*\*|\b\d{1,3}:\d{1,3}(?:\s*[-–]\s*\d{1,3})?\b)/g;

function inline(text: string, onCite: (ref: string) => void): ReactNode[] {
  return text.split(TOKEN).map((part, i) => {
    if (!part) return null;
    if (part.startsWith("**") && part.endsWith("**")) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) return <em key={i}>{part.slice(1, -1)}</em>;
    if (/^\d{1,3}:\d{1,3}/.test(part)) {
      return (
        <button key={i} className="cite-link" onClick={() => onCite(part.replace(/\s/g, ""))}>
          {part}
        </button>
      );
    }
    return <Fragment key={i}>{part}</Fragment>;
  });
}
