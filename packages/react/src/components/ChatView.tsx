import { useEffect, useRef, useState } from "react";
import type { ConversationDetail } from "@asksafe/core/contracts";
import { ArrowUp, Square } from "lucide-react";
import { AnswerCard } from "./AnswerCard";
import { Button, cx } from "./ui";
import { useProduct } from "../lib/context";

export function ChatView({
  conversation,
  pending,
  onAsk,
  onStop,
  showSql,
  exportFormats,
}: {
  conversation?: ConversationDetail;
  pending?: { question: string; startedAt: number };
  onAsk: (q: string) => void;
  onStop: () => void;
  showSql?: boolean;
  exportFormats?: string[];
}) {
  const product = useProduct();
  const [text, setText] = useState("");
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const turns = conversation?.turns ?? [];
  const empty = turns.length === 0 && !pending;

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [turns.length, pending]);
  useEffect(() => {
    inputRef.current?.focus();
  }, [conversation?.id]);

  const submit = (q = text) => {
    const question = q.trim();
    if (!question || pending) return;
    onAsk(question);
    setText("");
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="scroll-thin flex-1 overflow-y-auto">
        <div className="mx-auto max-w-5xl space-y-5 px-6 py-6" data-testid="thread">
          {empty && (
            <div className="pt-[10vh] text-center">
              <h1 className="text-2xl font-semibold">{product.name}</h1>
              <p className="mt-1 text-slate-600 dark:text-slate-300">{product.tagline}</p>
              <p className="mt-2 text-slate-500">
                Plain questions are fine — no tables or SQL needed. Follow-up questions keep the context.
              </p>
              <div className="mx-auto mt-8 grid max-w-3xl grid-cols-2 gap-2 text-left">
                {product.starters.map((s) => (
                  <button
                    key={s}
                    onClick={() => submit(s)}
                    className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm hover:border-brand-500 hover:bg-brand-50 dark:border-slate-800 dark:bg-slate-900 dark:hover:bg-slate-800"
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}

          {turns.map((t) => (
            <div key={t.seq} className="space-y-3">
              <UserBubble text={t.question} />
              <AnswerCard response={t.response} seq={t.seq} showSql={showSql} exportFormats={exportFormats} />
            </div>
          ))}

          {pending && (
            <div className="space-y-3">
              <UserBubble text={pending.question} />
              <Thinking startedAt={pending.startedAt} onStop={onStop} />
            </div>
          )}
          <div ref={endRef} />
        </div>
      </div>

      <div className="border-t border-slate-200 bg-white/80 px-6 py-4 backdrop-blur dark:border-slate-800 dark:bg-slate-900/80">
        <div className="mx-auto flex max-w-5xl items-end gap-2">
          <textarea
            ref={inputRef}
            aria-label="Ask a question"
            data-testid="question-input"
            rows={1}
            value={text}
            placeholder={turns.length ? "Ask a follow-up question…" : "Ask a question about your business…"}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            className="scroll-thin max-h-40 min-h-11 flex-1 resize-none rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm outline-none focus:border-brand-500 focus:ring-2 focus:ring-brand-500/20 dark:border-slate-700 dark:bg-slate-950"
            style={{ height: Math.min(160, 44 + Math.max(0, text.split("\n").length - 1) * 20) }}
          />
          <Button
            variant="primary"
            className="h-11 w-11 rounded-xl p-0"
            aria-label="Ask"
            data-testid="ask-button"
            disabled={!text.trim() || !!pending}
            onClick={() => submit()}
          >
            <ArrowUp size={18} />
          </Button>
        </div>
        <p className="mx-auto mt-1.5 max-w-5xl text-[11px] text-slate-500">
          Answers come from read-only queries on approved data. Check important numbers before sharing.
        </p>
      </div>
    </div>
  );
}

function UserBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <div
        className="max-w-[75%] rounded-2xl rounded-br-sm bg-brand-600 px-4 py-2.5 whitespace-pre-wrap text-white"
        data-testid="user-question"
      >
        {text}
      </div>
    </div>
  );
}

function Thinking({ startedAt, onStop }: { startedAt: number; onStop: () => void }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);
  const s = Math.floor((now - startedAt) / 1000);
  const step =
    s < 4
      ? "Understanding the question…"
      : s < 10
        ? "Finding the right data…"
        : s < 25
          ? "Running the query…"
          : "Still working — complex questions can take a minute…";
  return (
    <div
      className="flex items-center gap-3 rounded-xl border border-slate-200 bg-white px-5 py-4 dark:border-slate-800 dark:bg-slate-900"
      data-testid="thinking"
    >
      <span className="relative flex h-3 w-3">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-brand-500 opacity-60" />
        <span className="relative inline-flex h-3 w-3 rounded-full bg-brand-600" />
      </span>
      <span className="text-sm">{step}</span>
      <span className={cx("text-xs text-slate-500 tabular-nums")}>{s}s</span>
      <Button size="sm" variant="ghost" className="ml-auto" onClick={onStop} data-testid="stop-button">
        <Square size={12} /> Stop
      </Button>
    </div>
  );
}
