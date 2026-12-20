// 置顶保护记忆，momo 仍按需查找。所有记忆按创建时间显示在同一列表中。

import {useIntro,refreshIntro} from "../../services/introClient";
import { useEffect, useMemo, useState } from "react";
import type { Memory } from "../../lib/types";
import {
  addMemory as apiAdd,
  deleteMemory as apiDelete,
  editMemory as apiEdit,
  setMemoryPinned as apiSetPinned,
  listMemories,
} from "../../services/memoryClient";
import { clampPage } from "../../lib/paging";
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

  const [memories, setMemories] = useState<Memory[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  // 「+ 添加」弹窗：内容草稿 + 是否 PIN。
  const [adding, setAdding] = useState(false);
  const [addPinned, setAddPinned] = useState(false);
  // 卡片点开的详情弹窗（只读全文）。
  const [detail, setDetail] = useState<Memory | null>(null);

  const refresh = async (): Promise<void> => {
    try {
      setMemories(await listMemories());
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    }
  };

  useEffect(() => {
    void refresh();
    if(intro.data?.phase==='memory'){const timer=setInterval(()=>void refresh(),1000);return()=>clearInterval(timer);}
  }, [intro.data?.memoryId,intro.data?.phase]);

  // 检索 + 按创建时间倒序（命中集分页，越界钳回末页）
  const shown = useMemo<Memory[]>(() => {
    const q = query.trim().toLowerCase();
    return memories
      .filter((m) => !q || m.content.toLowerCase().includes(q))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [memories, query]);
  const pg = clampPage(page, shown.length, PAGE_SIZE);
  const shownSlice = shown.slice(
    pg.page * PAGE_SIZE,
    (pg.page + 1) * PAGE_SIZE,
  );

  const startEdit = (m: Memory): void => {
    setEditingId(m.id);
    setEditDraft(m.content);
  };

  const cancelEdit = (): void => {
    setEditingId(null);
    setEditDraft("");
  };

  const commitEdit = async (): Promise<void> => {
    const id = editingId;
    cancelEdit();
    if (!id) return;
    try {
      await apiEdit(id, editDraft.trim());
      await refresh();
    } catch {
      setLoadFailed(true);
    }
  };

  /** 弹窗保存：内容与 PIN 由 ui/AddItemModal 收集后回调传入。 */
  const commitAdd = async (content: string, pinned: boolean): Promise<void> => {
    setAdding(false);
    setAddPinned(false);
    try {
      await apiAdd(content, pinned);
      await refresh();
    } catch {
      setLoadFailed(true);
    }
  };

  const togglePin = async (m: Memory): Promise<void> => {
    try {
      await apiSetPinned(m.id, !m.pinned);
      await refreshIntro();
      await refresh();
    } catch {
      setLoadFailed(true);
    }
  };

  const remove = async (id: string): Promise<void> => {
    try {
      await apiDelete(id);
      await refresh();
    } catch {
      setLoadFailed(true);
    }
  };

  /** 非编辑态卡片可点开详情弹窗（操作钮 stopPropagation 不触发）。 */
  const memCard = (m: Memory) => (
    <div key={m.id} className="memory-leaf" data-pinned={m.pinned} data-intro-memory={m.id===guidedName?"name":undefined}><EditableItem
      key={m.id}
      editing={editingId === m.id}
      onOpen={() => setDetail(m)}
      onStartEdit={() => startEdit(m)}
      onDelete={() => void remove(m.id)}
      deleteConfirm={t("memory.confirmDelete")}
      // 图钉与编辑/删除同列：都是右侧图标操作，垂直居中对齐
      actions={
        <Button
          aria-label={t("memory.pin")}
          data-tip={m.id === guidedName ? undefined : t("memory.pinTip")}
          data-intro={m.id===guidedName?"name-pin":undefined}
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
            value={editDraft}
            onChange={(e) => setEditDraft(e.target.value)}
          />
          <div className="row">
            <Button size="sm" disabled={!editDraft.trim()} onClick={() => void commitEdit()}>
              {t("common.save")}
            </Button>
            <Button variant="ghost" size="sm" onClick={cancelEdit}>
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
          className="list-search"
          type="search" aria-label={t("memory.searchPh")}
          placeholder={t("memory.searchPh")}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(0);
          }}
        />
        <IconButton
          icon="plus"
          label={t("memory.newTitle")} tip={t("memory.newTitle")}
          onClick={() => setAdding(true)}
          disabled={editingId !== null}
        />
      </div>
      <div className="col-grow">
        {loadFailed && <p className="muted">{t("memory.loadFailed")}</p>}
        {!loadFailed && shown.length === 0 && (
          <p className="muted">{t("memory.empty")}</p>
        )}
        {shownSlice.map(memCard)}
      </div>
      {pg.pages > 1 && <div className="list-foot">
        <Pager page={pg.page} pages={pg.pages} onChange={setPage} />
      </div>}

      {/* 添加记忆弹窗：内容 + PIN 选项 */}
      {/* 添加走弹窗：与工具栏的「+」软绑定（见 ui/AddItemModal 顶部注释） */}
      {adding && (
        <AddItemModal
          title={t("memory.newTitle")}
          onSave={(text) => void commitAdd(text, addPinned)}
          onCancel={() => {
            setAdding(false);
            setAddPinned(false);
          }}
          extra={
            <div className="mem-pinopt">
              {/* 与记忆卡片同款图钉：pinned=实心金 / unpinned=金色描边 */}
              <Button
                className={`mem-pinicon${addPinned ? " on" : ""}`}
                aria-label={t("memory.pin")}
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
              <Hint text={t("memory.pinTip")} />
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
