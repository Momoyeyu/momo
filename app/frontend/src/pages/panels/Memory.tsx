// 置顶保护记忆，momo 仍按需查找。所有记忆按创建时间显示在同一列表中。

import {useIntro,refreshIntro} from "../../services/introClient";
import { useMemo, useRef, useState } from "react";
import type { Memory } from "../../lib/types";
import {
  addMemory as apiAdd,
  deleteMemory as apiDelete,
  editMemory as apiEdit,
  setMemoryPinned as apiSetPinned,
} from "../../services/memoryClient";
import { clampPage } from "../../lib/paging";
import BlankPage from "../../art/BlankPage";
import {useMemories} from "./useMemories";
import Pager from "../../ui/Pager";
import DetailModal from "../../components/DetailModal";
import EditableItem from "../../ui/EditableItem";
import IconButton from "../../ui/IconButton";
import Button from "../../ui/Button";
import AddItemModal from "../../ui/AddItemModal";
import Hint from "../../ui/Hint";
import { useT, currentLang } from "../../i18n";
import "../../styles/persona.css";
import "../../styles/settings.css";
import "../../styles/controls.css";

const LOCALE = { zh: "zh-CN", ja: "ja-JP", en: "en-US" } as const;
const PAGE_SIZE = 5;

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(LOCALE[currentLang()] ?? "zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function MemoryPanel() {
  const t = useT();
  const intro=useIntro();
  const guidedName = intro.data?.phase === "memory" ? intro.data.memoryId : undefined;

  const {items: memories, status, refresh} = useMemories(intro.data?.phase === "memory", guidedName);
  const search = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [failedPin, setFailedPin] = useState<Pick<Memory, "id" | "pinned"> | null>(null);
  const locked = useRef(false);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  // 「+ 添加」弹窗：内容草稿 + 是否 PIN。
  const [adding, setAdding] = useState(false);
  const [addPinned, setAddPinned] = useState(false);
  // 卡片点开的详情弹窗（只读全文）。
  const [detail, setDetail] = useState<Memory | null>(null);

  const resetSearch = () => {
    setQuery("");
    setPage(0);
    search.current?.focus();
  };

  // Writes are never retried automatically. A failed draft stays editable.
  const save = async (write: () => Promise<unknown>, complete?: () => void) => {
    if (locked.current) return;
    locked.current = true;
    setPending(true);
    setWriteError(null);
    try {
      await write();
      await refresh();
      complete?.();
    } catch (error) {
      const duplicate = error instanceof Error && "status" in error && error.status === 409;
      setWriteError(t(duplicate ? "memory.duplicate" : "memory.loadFailed"));
    } finally {
      locked.current = false;
      setPending(false);
    }
  };

  // 检索 + 按创建时间倒序（命中集分页，越界钳回末页）
  const shown = useMemo<Memory[]>(() => {
    // The first-run focus trap only allows this note's pin. It must stay
    // reachable even if another entry sorts first in a restored notebook.
    if (guidedName) return memories.filter(item => item.id === guidedName);
    const q = query.trim().toLowerCase();
    return memories
      .filter((m) => !q || m.content.toLowerCase().includes(q))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [memories, query, guidedName]);
  const pg = clampPage(page, shown.length, PAGE_SIZE);
  const shownSlice = shown.slice(
    pg.page * PAGE_SIZE,
    (pg.page + 1) * PAGE_SIZE,
  );

  const startEdit = (m: Memory): void => {
    if (pending || editingId) return;
    setWriteError(null);
    setEditingId(m.id);
    setEditDraft(m.content);
  };

  const cancelEdit = (): void => {
    setWriteError(null);
    setEditingId(null);
    setEditDraft("");
  };

  const commitEdit = () => {
    if (editingId && editDraft.trim()) {
      void save(() => apiEdit(editingId, editDraft.trim()), cancelEdit);
    }
  };

  const closeAdd = () => {
    setAdding(false);
    setAddPinned(false);
    setWriteError(null);
  };

  const commitAdd = (content: string) => save(() => apiAdd(content, addPinned), () => {
    closeAdd();
    setPage(0);
    setQuery("");
  });

  const togglePin = (item: Memory) => save(async () => {
    setFailedPin(null);
    try {
      await apiSetPinned(item.id, !item.pinned);
    } catch (error) {
      if (item.id !== guidedName) throw error;
      // The guide hides the general error banner. Re-read the pin before
      // asking for another click in case only the receipt was lost.
      setFailedPin({id: item.id, pinned: item.pinned});
    }
    await refreshIntro();
  });

  /** 非编辑态卡片可点开详情弹窗（操作钮 stopPropagation 不触发）。 */
  const memCard = (m: Memory) => (
    <div key={m.id} className="memory-leaf" data-pinned={m.pinned} data-intro-memory={m.id===guidedName?"name":undefined}><EditableItem
      key={m.id}
      editing={editingId === m.id}
      onOpen={() => setDetail(m)}
      onStartEdit={() => startEdit(m)}
      onDelete={() => void save(() => apiDelete(m.id))}
      disabled={pending || !!editingId}
      deleteConfirm={t("memory.confirmDelete")}
      // 图钉与编辑/删除同列：都是右侧图标操作，垂直居中对齐
      actions={
        <Button
          aria-label={t("memory.pin")}
          aria-description={m.id === guidedName ? m.content : undefined}
          data-tip={m.id === guidedName ? undefined : t("memory.pinTip")}
          data-intro={m.id===guidedName?"name-pin":undefined}
          data-pin-error={m.id===guidedName && failedPin?.id===m.id && failedPin.pinned===m.pinned && !pending ? true : undefined}
          disabled={pending || !!editingId}
          aria-pressed={m.pinned}
          className={`mem-pinicon${m.pinned ? " on" : ""}`}
          onClick={(e) => {
            e.stopPropagation();
            void togglePin(m);
          }}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="M9 4h6l-1.2 6.2L17 13.4V15H7v-1.6l3.2-3.2L9 4z"
              fill={m.pinned ? "currentColor" : "none"}
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinejoin="round"
            />
            <path
              d="M12 15v5"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </svg>
        </Button>
      }
      head={<span className="muted">{formatTime(m.createdAt)}</span>}
      edit={
        <div className="list-edit">
          <textarea
            rows={3}
            aria-label={t("common.edit")}
            autoFocus
            readOnly={pending}
            value={editDraft}
            onChange={(e) => setEditDraft(e.target.value)}
          />
          {writeError && <p role="alert" className="memory-error">{writeError}</p>}
          <div className="row">
            <Button size="sm" disabled={pending || !editDraft.trim()} onClick={commitEdit}>
              {t("common.save")}
            </Button>
            <Button variant="ghost" size="sm" disabled={pending} onClick={cancelEdit}>
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      }
    >
      {m.content}
    </EditableItem></div>
  );

  return (
    <section className="panel panel-stack mem-panel">
      <div className="list-toolbar">
        <input
          className="list-search" ref={search} disabled={!!editingId}
          type="search" aria-label={t("memory.searchPh")}
          placeholder={t("memory.searchPh")}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(0);
          }}
        />
        <IconButton
          icon="plus" className="memory-add"
          label={t("memory.newTitle")} tip={t("memory.newTitle")}
          onClick={() => {setWriteError(null);setAdding(true);}}
          disabled={(!adding && pending) || editingId !== null}
        />
      </div>
      <div className="col-grow" aria-busy={pending || status === "loading"}>
        {writeError && !adding && !editingId && <p className="memory-error" role="alert">{writeError}</p>}
        {(status === "failed" || (guidedName && !shown.length && status === "ready"))
          ? <BlankPage kind="error" title={t("memory.readFailed")}
              action={<Button size="sm" variant="ghost" data-intro={guidedName ? "name-reload" : undefined}
                onClick={() => {
                  if (guidedName) void refreshIntro();
                  void refresh();
                }}>{t("meeting.reload")}</Button>}/>
          : status === "loading" ? <p className="muted" role="status">{t("config.loading")}</p>
          : !shown.length && (query.trim()
            ? <BlankPage kind="search" title={t("memory.empty")}
                action={<Button size="sm" variant="ghost" onClick={resetSearch}>{t("common.clearSearch")}</Button>}/>
            : <BlankPage kind="memory" title={t("memory.first")}>{t("memory.firstHint")}</BlankPage>)}
        {!(guidedName && status === "failed") && shownSlice.map(memCard)}
      </div>
      {pg.pages > 1 && <div className="list-foot" inert={!!editingId}>
        <Pager page={pg.page} pages={pg.pages} onChange={setPage} />
      </div>}

      {/* 添加记忆弹窗：内容 + PIN 选项 */}
      {/* 添加走弹窗：与工具栏的「+」软绑定（见 ui/AddItemModal 顶部注释） */}
      {adding && (
        <AddItemModal
          title={t("memory.newTitle")}
          busy={pending} error={writeError ?? undefined}
          onSave={commitAdd}
          onCancel={closeAdd}
          extra={
            <div className="mem-pinopt">
              {/* 与记忆卡片同款图钉：pinned=实心金 / unpinned=金色描边 */}
              <Button
                className={`mem-pinicon${addPinned ? " on" : ""}`}
                aria-label={t("memory.pin")}
                disabled={pending}
                aria-pressed={addPinned}
                onClick={() => setAddPinned((v) => !v)}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    d="M9 4h6l-1.2 6.2L17 13.4V15H7v-1.6l3.2-3.2L9 4z"
                    fill={addPinned ? "currentColor" : "none"}
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M12 15v5"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                  />
                </svg>
              </Button>
              <span>{t("memory.pin")}</span>
              {/* 说明挂在问号上：图钉本身悬停不弹东西 */}
              <Hint label={t("memory.pin")} text={t("memory.pinTip")} />
            </div>
          }
        />
      )}

      {detail && (
        <DetailModal
          meta={formatTime(detail.createdAt)}
          text={detail.content}
          onClose={() => setDetail(null)}
        />
      )}
    </section>
  );
}
