import { useCallback, useEffect, useState } from "react";
import type { ConversationDetail, ConversationSummary } from "@asksafe/core/contracts";
import { Lock, ShieldCheck, User } from "lucide-react";
import { Sidebar } from "./components/Sidebar";
import { ChatView } from "./components/ChatView";
import { Dot } from "./components/ui";
import type { AskSafeClient, ServerInfo } from "./lib/client";
import { AskSafeProvider, DEFAULT_BRAND, useClient, type ProductInfo } from "./lib/context";

export interface AskSafeAppProps {
  client: AskSafeClient;
  /** Branding; name, tagline and starters default to what the server reports. */
  product?: Partial<ProductInfo>;
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("") || "AS";

const PRIVACY_TEXT = { full: "result rows", summary: "totals only", metadata: "column names only" } as const;

/** The complete chat app: sidebar with history, chat with answer cards, status bar. */
export function AskSafeApp({ client, product }: AskSafeAppProps) {
  const [info, setInfo] = useState<ServerInfo>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    client.info().then(setInfo, (e: Error) => setError(e.message));
  }, [client]);

  const name = product?.name ?? info?.product ?? "AskSafe";
  const merged: ProductInfo = {
    name,
    tagline: product?.tagline ?? info?.tagline ?? "Ask questions about your data in plain English.",
    logo: product?.logo ?? initials(name),
    starters: product?.starters ?? info?.starters ?? [],
    brand: { ...DEFAULT_BRAND, ...product?.brand },
  };

  useEffect(() => {
    for (const [k, v] of Object.entries(merged.brand))
      document.documentElement.style.setProperty(`--color-brand-${k}`, v);
    document.title = merged.name;
  }, [merged.name, JSON.stringify(merged.brand)]);

  return (
    <AskSafeProvider client={client} product={merged}>
      <Shell info={info} error={error} />
    </AskSafeProvider>
  );
}

function Shell({ info, error }: { info?: ServerInfo; error?: string }) {
  const api = useClient();
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [search, setSearch] = useState("");
  const [current, setCurrent] = useState<ConversationDetail>();
  const [pending, setPending] = useState<{ question: string; startedAt: number }>();
  const [view, setView] = useState<"chat" | "about">("chat");
  const [askError, setAskError] = useState<string>();

  const refreshList = useCallback(
    async (s = search) => {
      try {
        setConversations(await api.listConversations({ search: s || undefined }));
      } catch {
        setConversations([]);
      }
    },
    [api, search],
  );

  useEffect(() => {
    const t = setTimeout(() => void refreshList(search), 200);
    return () => clearTimeout(t);
  }, [search, refreshList]);

  const open = async (id: string) => {
    setView("chat");
    setCurrent(await api.getConversation(id));
  };

  const ask = async (question: string) => {
    setAskError(undefined);
    setPending({ question, startedAt: Date.now() });
    try {
      const res = await api.ask({ question, sessionId: current?.id });
      if (res.sessionId) setCurrent(await api.getConversation(res.sessionId));
    } catch (err) {
      if ((err as Error).name !== "AbortError") setAskError((err as Error).message);
    } finally {
      setPending(undefined);
      void refreshList();
    }
  };

  return (
    <div className="flex h-full flex-col">
      <div
        className="flex h-6 shrink-0 items-center justify-center gap-1.5 bg-brand-700 text-[11px] font-semibold tracking-wider text-white uppercase"
        data-testid="classification-banner"
      >
        <Lock size={11} /> {info?.classification ?? "Confidential"}
      </div>
      <div className="flex min-h-0 flex-1">
        <Sidebar
          conversations={conversations}
          currentId={current?.id}
          search={search}
          onSearch={setSearch}
          onNew={() => {
            setView("chat");
            setCurrent(undefined);
          }}
          onOpen={(id) => void open(id)}
          onRename={async (id, title) => {
            await api.renameConversation(id, title);
            if (current?.id === id) setCurrent(await api.getConversation(id));
            void refreshList();
          }}
          onPin={async (id, pinned) => {
            await api.pinConversation(id, pinned);
            void refreshList();
          }}
          onDelete={async (id) => {
            await api.deleteConversation(id);
            if (current?.id === id) setCurrent(undefined);
            void refreshList();
          }}
          onSettings={() => setView(view === "about" ? "chat" : "about")}
          settingsActive={view === "about"}
          settingsLabel="Access & security"
        />
        <main className="flex min-w-0 flex-1 flex-col">
          {view === "chat" && current && (
            <header className="flex h-12 shrink-0 items-center border-b border-slate-200 px-6 dark:border-slate-800">
              <h1 className="truncate font-semibold" data-testid="conversation-title">
                {current.title}
              </h1>
            </header>
          )}
          {askError && view === "chat" && (
            <div
              className="border-b border-red-200 bg-red-50 px-6 py-2 text-sm text-red-800"
              role="alert"
              data-testid="ask-error"
            >
              {askError}
            </div>
          )}
          {view === "chat" ? (
            <ChatView
              conversation={current}
              pending={pending}
              onAsk={(q) => void ask(q)}
              onStop={() => void api.cancel?.()}
              showSql={info?.showSql}
              exportFormats={info?.exportFormats}
            />
          ) : (
            <AboutView info={info} />
          )}
        </main>
      </div>
      <footer
        className="flex h-7 shrink-0 items-center gap-4 border-t border-slate-200 bg-white px-4 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400"
        data-testid="status-bar"
      >
        {error ? (
          <span className="flex items-center gap-1.5 text-red-600">
            <Dot ok={false} /> {error}
          </span>
        ) : !info ? (
          <span>Connecting…</span>
        ) : (
          <>
            <span className="flex items-center gap-1.5" data-testid="status-user" title="Signed-in user">
              <User size={12} /> {info.user}
            </span>
            <span className="flex items-center gap-1.5" title="Database">
              <Dot ok /> {info.dialect}
            </span>
            <span className="flex items-center gap-1.5" data-testid="status-access" title="What you may see">
              <Dot ok={info.access !== "none"} /> Access: {info.access}
            </span>
            <span
              className="ml-auto flex items-center gap-1.5"
              title="What the AI model may see of your data"
              data-testid="status-privacy"
            >
              <ShieldCheck size={12} /> AI sees: {PRIVACY_TEXT[info.privacy]}
            </span>
          </>
        )}
      </footer>
    </div>
  );
}

function AboutView({ info }: { info?: ServerInfo }) {
  const rows: [string, string][] = info
    ? [
        ["Signed in as", info.user],
        ["You may see", info.access],
        ["What the AI model sees", PRIVACY_TEXT[info.privacy]],
        ["Data classification", info.classification],
        ["SQL shown with answers", info.showSql ? "Yes" : "No"],
        ["Downloads", info.exportFormats.length ? info.exportFormats.join(", ") : "Turned off"],
        ["Database dialect", info.dialect],
      ]
    : [];
  return (
    <div className="mx-auto w-full max-w-2xl space-y-4 overflow-y-auto p-8" data-testid="about-view">
      <h1 className="text-xl font-semibold">Access & security</h1>
      <p className="text-sm text-slate-600 dark:text-slate-300">
        Every question is answered with read-only queries on approved tables. What you see is limited to your
        entitlements, and every question, query and download is recorded in a tamper-evident audit log. These
        settings are set by your administrator.
      </p>
      <dl className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white text-sm dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900">
        {rows.map(([k, v]) => (
          <div key={k} className="flex gap-4 px-4 py-2.5">
            <dt className="w-52 shrink-0 text-slate-500">{k}</dt>
            <dd className="font-medium">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
