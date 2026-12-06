import { useMemo, useState } from "react";
import type { ConversationSummary } from "@asksafe/core/contracts";
import { MessageSquarePlus, Pencil, Pin, PinOff, Search, Settings, Trash2 } from "lucide-react";
import { dayGroup } from "../lib/format";
import { Button, Modal, cx, inputClass } from "./ui";
import { useProduct } from "../lib/context";

interface Props {
  conversations: ConversationSummary[];
  currentId?: string;
  search: string;
  onSearch: (s: string) => void;
  onNew: () => void;
  onOpen: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onPin: (id: string, pinned: boolean) => void;
  onDelete: (id: string) => void;
  onSettings?: () => void;
  settingsActive?: boolean;
  /** Label of the button at the bottom (default "Settings"). */
  settingsLabel?: string;
}

export function Sidebar(p: Props) {
  const product = useProduct();
  const [renaming, setRenaming] = useState<ConversationSummary>();
  const [renameText, setRenameText] = useState("");
  const [deleting, setDeleting] = useState<ConversationSummary>();

  const groups = useMemo(() => {
    const out: { label: string; items: ConversationSummary[] }[] = [];
    const add = (label: string, c: ConversationSummary) => {
      let g = out.find((x) => x.label === label);
      if (!g) out.push((g = { label, items: [] }));
      g.items.push(c);
    };
    for (const c of p.conversations) add(c.pinned ? "Pinned" : dayGroup(c.updatedAt), c);
    return out;
  }, [p.conversations]);

  return (
    <aside className="flex w-72 shrink-0 flex-col border-r border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
      <div className="space-y-2 p-3">
        <div className="flex items-center gap-2 px-1 pb-1" data-testid="product-name">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-600 text-xs font-bold text-white">
            {product.logo}
          </span>
          <span className="truncate text-sm font-semibold">{product.name}</span>
        </div>
        <Button variant="primary" className="w-full" onClick={p.onNew} data-testid="new-chat">
          <MessageSquarePlus size={16} /> New chat
        </Button>
        <div className="relative">
          <Search size={14} className="pointer-events-none absolute top-2.5 left-2.5 text-slate-400" />
          <input
            aria-label="Search conversations"
            placeholder="Search conversations"
            value={p.search}
            onChange={(e) => p.onSearch(e.target.value)}
            className={cx(inputClass, "pl-8")}
          />
        </div>
      </div>

      <nav
        aria-label="Conversations"
        className="scroll-thin flex-1 overflow-y-auto px-2 pb-3"
        data-testid="conversation-list"
      >
        {p.conversations.length === 0 && (
          <p className="px-3 py-6 text-center text-xs text-slate-500">
            {p.search ? "No conversations match your search." : "Your conversations will appear here."}
          </p>
        )}
        {groups.map((g) => (
          <div key={g.label} className="mb-2">
            <div className="px-2 pt-3 pb-1 text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
              {g.label}
            </div>
            {g.items.map((c) => (
              <div
                key={c.id}
                className={cx(
                  "group flex items-center rounded-lg",
                  c.id === p.currentId && !p.settingsActive
                    ? "bg-brand-50 text-brand-700 dark:bg-slate-800 dark:text-white"
                    : "hover:bg-slate-100 dark:hover:bg-slate-800/60",
                )}
              >
                <button
                  className="min-w-0 flex-1 truncate px-2.5 py-2 text-left text-sm"
                  title={c.title}
                  onClick={() => p.onOpen(c.id)}
                  data-testid="conversation-item"
                >
                  {c.title}
                </button>
                <div className="mr-1 hidden shrink-0 items-center group-hover:flex group-focus-within:flex">
                  <IconBtn label={c.pinned ? "Unpin" : "Pin"} onClick={() => p.onPin(c.id, !c.pinned)}>
                    {c.pinned ? <PinOff size={13} /> : <Pin size={13} />}
                  </IconBtn>
                  <IconBtn
                    label="Rename"
                    onClick={() => {
                      setRenaming(c);
                      setRenameText(c.title);
                    }}
                  >
                    <Pencil size={13} />
                  </IconBtn>
                  <IconBtn label="Delete" onClick={() => setDeleting(c)}>
                    <Trash2 size={13} />
                  </IconBtn>
                </div>
              </div>
            ))}
          </div>
        ))}
      </nav>

      {p.onSettings && (
        <div className="border-t border-slate-200 p-2 dark:border-slate-800">
          <button
            onClick={p.onSettings}
            className={cx(
              "flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm",
              p.settingsActive
                ? "bg-slate-100 dark:bg-slate-800"
                : "hover:bg-slate-100 dark:hover:bg-slate-800/60",
            )}
            data-testid="open-settings"
          >
            <Settings size={16} /> {p.settingsLabel ?? "Settings"}
          </button>
        </div>
      )}

      {renaming && (
        <Modal
          title="Rename conversation"
          onClose={() => setRenaming(undefined)}
          footer={
            <>
              <Button onClick={() => setRenaming(undefined)}>Cancel</Button>
              <Button
                variant="primary"
                disabled={!renameText.trim()}
                onClick={() => {
                  p.onRename(renaming.id, renameText.trim());
                  setRenaming(undefined);
                }}
              >
                Save
              </Button>
            </>
          }
        >
          <input
            autoFocus
            aria-label="Conversation title"
            className={inputClass}
            value={renameText}
            maxLength={120}
            onChange={(e) => setRenameText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && renameText.trim()) {
                p.onRename(renaming.id, renameText.trim());
                setRenaming(undefined);
              }
            }}
          />
        </Modal>
      )}

      {deleting && (
        <Modal
          title="Delete conversation?"
          onClose={() => setDeleting(undefined)}
          footer={
            <>
              <Button onClick={() => setDeleting(undefined)}>Cancel</Button>
              <Button
                variant="danger"
                onClick={() => {
                  p.onDelete(deleting.id);
                  setDeleting(undefined);
                }}
                data-testid="confirm-delete"
              >
                Delete
              </Button>
            </>
          }
        >
          <p className="text-sm">
            “{deleting.title}” and its {deleting.turnCount} question{deleting.turnCount === 1 ? "" : "s"} will
            be deleted. This cannot be undone.
          </p>
        </Modal>
      )}
    </aside>
  );
}

function IconBtn({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      aria-label={label}
      title={label}
      onClick={onClick}
      className="rounded p-1.5 text-slate-500 hover:bg-slate-200 hover:text-slate-800 dark:hover:bg-slate-700 dark:hover:text-white"
    >
      {children}
    </button>
  );
}
