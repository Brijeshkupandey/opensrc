/**
 * Interactive chat with conversation history — a terminal version of a chat app:
 * conversations are saved automatically, can be listed, reopened, renamed, pinned, searched,
 * exported and deleted, and follow-up questions keep the context of the conversation.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createInterface, type Interface } from "node:readline";
import { stdin, stdout } from "node:process";
import {
  bold,
  cyan,
  DataAgent,
  describeColumns,
  dim,
  exportReport,
  fileNameFor,
  fromResponse,
  green,
  red,
  relativeTime,
  renderResponse,
  yellow,
  type AgentConfig,
  type AgentPack,
  type AgentResponse,
  type ConversationDetail,
  type ConversationSummary,
  type ReportFileFormat,
} from "@asksafe/core";

/** Where /export writes files: AGENT_EXPORT_DIR, or "exports" in the project's data folder. */
const exportDir = (config: Pick<AgentConfig, "dataDir">) =>
  process.env.AGENT_EXPORT_DIR
    ? path.resolve(process.env.AGENT_EXPORT_DIR)
    : path.join(config.dataDir, "exports");

const CHAT_HELP = `${bold("Chat commands")}
  ${cyan("/new")}                     start a new conversation
  ${cyan("/history")} [search]        list saved conversations (optionally search)
  ${cyan("/open")} <number|id>        reopen a conversation and continue it
  ${cyan("/show")}                    show the full transcript of this conversation
  ${cyan("/rename")} <title>          rename this conversation
  ${cyan("/pin")} · ${cyan("/unpin")}             pin this conversation to the top of the history
  ${cyan("/delete")} [number]         delete this (or a listed) conversation
  ${cyan("/export")} csv|xlsx|html [all]  export the last answer (all = re-run for every row)
  ${cyan("/sql")}                     toggle showing SQL
  ${cyan("/exit")}                    quit (the conversation is saved)`;

/** Line reader that never drops input (works for typing and for piped/scripted input). */
class LineReader {
  private readonly queue: string[] = [];
  private waiting?: (line: string | undefined) => void;
  private closed = false;
  constructor(private readonly rl: Interface) {
    rl.on("line", (l) => {
      if (this.waiting) {
        const w = this.waiting;
        this.waiting = undefined;
        if (!stdin.isTTY) stdout.write(`${l}\n`);
        w(l);
      } else this.queue.push(l);
    });
    rl.on("close", () => {
      this.closed = true;
      this.waiting?.(undefined);
    });
  }
  ask(prompt: string): Promise<string | undefined> {
    stdout.write(prompt);
    const next = this.queue.shift();
    if (next !== undefined) {
      if (!stdin.isTTY) stdout.write(`${next}\n`);
      return Promise.resolve(next);
    }
    if (this.closed) return Promise.resolve(undefined);
    return new Promise((r) => (this.waiting = r));
  }
}

export function renderHistory(list: ConversationSummary[], currentId?: string): string {
  if (list.length === 0) return dim("No saved conversations yet.");
  return list
    .map((c, i) => {
      const marker = c.id === currentId ? green("●") : " ";
      const pin = c.pinned ? yellow("★ ") : "";
      const n = String(i + 1).padStart(2);
      return `${marker} ${n}. ${pin}${bold(c.title)}  ${dim(`${c.turnCount} question${c.turnCount === 1 ? "" : "s"} · ${relativeTime(c.updatedAt)}`)}`;
    })
    .join("\n");
}

export function renderTranscript(conv: ConversationDetail, showSql = false): string {
  const out = [
    bold(conv.title),
    dim(`Started ${conv.createdAt.slice(0, 16).replace("T", " ")} · ${conv.turns.length} questions`),
    "",
  ];
  for (const t of conv.turns) {
    out.push(cyan(`You › ${t.question}`), "");
    out.push(renderResponse(t.response, { showSql }), "");
  }
  return out.join("\n");
}

export async function chat(opts: {
  pack?: AgentPack;
  config?: Partial<AgentConfig>;
  sessionId?: string;
  userId?: string;
  showSql?: boolean;
  resume?: boolean;
}): Promise<number> {
  const agent = await DataAgent.create({ pack: opts.pack, config: opts.config });
  const user = opts.userId;
  const rl = createInterface({
    input: stdin,
    terminal: !!stdin.isTTY,
    output: stdin.isTTY ? stdout : undefined,
  });
  const reader = new LineReader(rl);
  let current: ConversationDetail | undefined;
  let lastList: ConversationSummary[] = [];
  let lastResponse: AgentResponse | undefined;
  let showSql = !!opts.showSql;

  const open = async (id: string) => {
    const c = await agent.getConversation(id, user);
    if (!c) {
      console.log(red("Conversation not found."));
      return;
    }
    current = c;
    lastResponse = c.turns.at(-1)?.response;
    console.log(
      green(`Opened "${c.title}" (${c.turns.length} questions). Continue asking — the context is kept.`),
    );
    for (const t of c.turns.slice(-2))
      console.log(
        dim(
          `  You › ${t.question}\n  ${t.response.summary.slice(0, 160)}${t.response.summary.length > 160 ? "…" : ""}`,
        ),
      );
  };

  const pick = (arg: string): string | undefined => {
    const n = Number(arg);
    if (Number.isInteger(n) && n >= 1 && n <= lastList.length) return lastList[n - 1]!.id;
    return arg || undefined;
  };

  console.log(
    `${bold(opts.pack?.productName ?? "Data Agent")} ${dim(`· ${agent.ds.description} · model ${agent.providerName}`)}`,
  );
  if (opts.sessionId) await open(opts.sessionId);
  else if (opts.resume) {
    const [latest] = await agent.listConversations({ userId: opts.userId, limit: 1 });
    if (latest) await open(latest.id);
  }
  if (!current) {
    lastList = await agent.listConversations({ userId: opts.userId, limit: 5 });
    if (lastList.length)
      console.log(
        dim("\nRecent conversations (/open <number> to continue):"),
        `\n${renderHistory(lastList)}`,
      );
  }
  console.log(dim("\nAsk a business question, or /help for commands.\n"));

  try {
    for (;;) {
      const label = current ? dim(`[${current.title.slice(0, 30)}] `) : "";
      const raw = await reader.ask(`${label}${cyan("You › ")}`);
      if (raw === undefined) break; // input closed (Ctrl+D)
      const line = raw.trim();
      if (!line) continue;

      if (line.startsWith("/")) {
        const [cmd, ...restParts] = line.slice(1).split(/\s+/);
        const rest = restParts.join(" ").trim();
        const handled = await command(cmd ?? "", rest);
        if (handled === "exit") break;
        continue;
      }

      console.log(dim("Thinking…"));
      const res = await agent.ask({ question: line, sessionId: current?.id, userId: opts.userId });
      lastResponse = res;
      current = await agent.getConversation(res.sessionId, user);
      console.log(`\n${renderResponse(res, { showSql })}\n`);
    }
  } finally {
    rl.close();
    await agent.close();
  }
  return 0;

  async function command(cmd: string, rest: string): Promise<"exit" | void> {
    switch (cmd) {
      case "exit":
      case "quit":
        return "exit";
      case "help":
        console.log(CHAT_HELP);
        return;
      case "sql":
        showSql = !showSql;
        console.log(dim(`SQL display ${showSql ? "on" : "off"}`));
        return;
      case "new":
        current = undefined;
        lastResponse = undefined;
        console.log(green("Started a new conversation."));
        return;
      case "history":
      case "list":
        lastList = await agent.listConversations({
          userId: opts.userId,
          search: rest || undefined,
          limit: 30,
        });
        console.log(rest ? dim(`Conversations matching "${rest}":`) : dim("Your conversations:"));
        console.log(renderHistory(lastList, current?.id));
        return;
      case "open": {
        const id = pick(rest);
        if (!id) console.log(yellow("Usage: /open <number from /history or id>"));
        else await open(id);
        return;
      }
      case "show":
        if (!current) console.log(yellow("No conversation open."));
        else
          console.log(renderTranscript((await agent.getConversation(current.id, user)) ?? current, showSql));
        return;
      case "rename":
        if (!current || !rest)
          console.log(yellow(current ? "Usage: /rename <new title>" : "Ask a question first."));
        else if (await agent.renameConversation(current.id, rest, user)) {
          current = await agent.getConversation(current.id, user);
          console.log(green(`Renamed to "${current?.title}".`));
        }
        return;
      case "pin":
      case "unpin":
        if (!current) console.log(yellow("No conversation open."));
        else {
          await agent.pinConversation(current.id, cmd === "pin", user);
          console.log(green(cmd === "pin" ? "Pinned." : "Unpinned."));
        }
        return;
      case "delete": {
        const id = rest ? pick(rest) : current?.id;
        if (!id) {
          console.log(yellow("Usage: /delete [number from /history]"));
          return;
        }
        const target = lastList.find((c) => c.id === id) ?? (current?.id === id ? current : undefined);
        const ok = await confirm(reader, `Delete "${target?.title ?? id}"? This cannot be undone. (y/N) `);
        if (!ok) return;
        await agent.deleteConversation(id, user);
        if (current?.id === id) {
          current = undefined;
          lastResponse = undefined;
        }
        lastList = lastList.filter((c) => c.id !== id);
        console.log(green("Deleted."));
        return;
      }
      case "export": {
        const [fmtRaw, mode] = rest.split(/\s+/);
        const fmt = (fmtRaw || "xlsx").toLowerCase() as ReportFileFormat;
        if (!["csv", "xlsx", "html"].includes(fmt)) {
          console.log(yellow("Usage: /export csv|xlsx|html [all]"));
          return;
        }
        if (!lastResponse || lastResponse.status !== "answered" || !lastResponse.rows.length) {
          console.log(yellow("No answer with data to export yet."));
          return;
        }
        const input = {
          ...fromResponse(lastResponse),
          classification: agent.config.policy.classification,
          csvLabelLine: agent.config.policy.csvLabelLine,
          product: opts.pack?.productName,
          preparedBy: user,
        };
        if (!agent.config.policy.exportFormats.includes(fmt)) {
          console.log(yellow(`Downloads as ${fmt} are disabled by the security policy.`));
          return;
        }
        if (mode === "all" && lastResponse.sql) {
          const r = await agent.rerun(lastResponse.sql, { userId: user, sessionId: lastResponse.sessionId });
          input.rows = r.rows;
          input.columns = describeColumns(r.columns, r.rows, agent.model);
        }
        const dir = exportDir(agent.config);
        mkdirSync(dir, { recursive: true });
        const file = path.join(dir, fileNameFor(input, fmt));
        await exportReport(input, fmt, file);
        await agent.recordExport({
          sessionId: lastResponse.sessionId,
          userId: user,
          format: fmt,
          rowCount: input.rows.length,
          file,
          sql: lastResponse.sql,
        });
        console.log(green(`Saved ${input.rows.length} rows to ${file}`));
        return;
      }
      default:
        console.log(yellow(`Unknown command /${cmd}. Type /help.`));
    }
  }
}

async function confirm(reader: LineReader, prompt: string): Promise<boolean> {
  const a = ((await reader.ask(prompt)) ?? "").trim().toLowerCase();
  return a === "y" || a === "yes";
}
