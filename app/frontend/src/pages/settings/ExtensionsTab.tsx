// MCP connections use a single registry, regardless of transport.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import BlankPage from "../../art/BlankPage";
import { useT } from "../../i18n";
import { MCP_PAGE_SIZE, clampPage } from "../../lib/paging";
import { getState, subscribe, update } from "../../lib/store";
import type { McpExtension } from "../../lib/types";
import { probeExtension } from "../../services/extClient";
import type { ExtProbeResult } from "../../services/extClient";
import Hint from "../../ui/Hint";
import Icon from "../../ui/Icon";
import Button from "../../ui/Button";
import IconButton from "../../ui/IconButton";
import Confirm from "../../ui/Confirm";
import Pager from "../../ui/Pager";
import Switch from "../../ui/Switch";
import ExtConfigModal from "./ExtConfigModal";

type Editor = {mode:'add'|'import'} | {mode:'edit'; original:McpExtension};

function connectionIndex(list: McpExtension[], original: McpExtension): number {
  const unchanged = list.indexOf(original);
  if (unchanged >= 0) return unchanged;
  const matches = list.flatMap((item, index) =>
    item.name === original.name && item.transport === original.transport &&
    (item.transport === "stdio" ? item.command === original.command : item.endpoint === original.endpoint)
      ? [index] : []);
  return matches.length === 1 ? matches[0] : -1;
}

export default function McpSettings() {
  const t = useT();
  const settings = useSyncExternalStore(subscribe, getState).settings;
  const panel = useRef<HTMLDivElement>(null);
  const [viewed, setViewed] = useState(false);
  const [editor, setEditor] = useState<Editor|null>(null);
  const [removing, setRemoving] = useState<McpExtension|null>(null);
  const [extQuery, setExtQuery] = useState("");
  const [extPage, setExtPage] = useState(0);
  // 连接状态点：下标 → 探测结果（"running" = 进行中）。
  const [extProbes, setExtProbes] = useState<
    Record<number, ExtProbeResult | "running">
  >({});

  const patchExtensions = (list: McpExtension[]): void => {
    update({ settings: { ...getState().settings, extensions: list } });
  };

  useEffect(() => {
    if (!panel.current) return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      setViewed(true);
      observer.disconnect();
    });
    observer.observe(panel.current);
    return () => observer.disconnect();
  }, []);

  // 连接状态：清单变化时对 enabled 记录各探测一次，结果只影响状态点、失败不阻塞 UI。
  useEffect(() => {
    if (!viewed) return;
    let alive = true;
    setExtProbes({});
    settings.extensions.forEach((ext, i) => {
      if (!ext.enabled) return;
      setExtProbes((p) => ({ ...p, [i]: "running" }));
      void probeExtension(ext).then((r) => {
        if (alive) setExtProbes((p) => ({ ...p, [i]: r }));
      });
    });
    return () => {
      alive = false;
    };
  }, [settings.extensions, viewed]);

  // Preserve source indices while paging through filtered connections.
  const canSearch = settings.extensions.length > MCP_PAGE_SIZE || !!extQuery;
  const extHits = settings.extensions
    .map((ext, i) => ({ ext, i }))
    .filter(({ ext }) =>
      (ext.name || "").toLowerCase().includes(extQuery.trim().toLowerCase()),
    );
  const extPg = clampPage(extPage, extHits.length, MCP_PAGE_SIZE);
  const extSlice = extHits.slice(
    extPg.page * MCP_PAGE_SIZE,
    (extPg.page + 1) * MCP_PAGE_SIZE,
  );

  const blankExt = (): McpExtension => ({
    name: "",
    transport: "http",
    enabled: true,
    command: "",
    args: [],
    env: {},
    endpoint: "",
    headers: {},
  });

  const saveExt = (ext: McpExtension): void => {
    if (!editor) return;
    const list = [...getState().settings.extensions];
    if (editor.mode==='edit') {
      const index = connectionIndex(list, editor.original);
      const current=list[index];
      if (!current) return;
      list[index] = {...ext, enabled:current.enabled};
    }
    else list.push(ext);
    patchExtensions(list);
    setEditor(null);
  };

  /** JSON 多条导入：逐条追加进列表（弹窗内草稿随之丢弃）。 */
  const importExts = (exts: McpExtension[]): void => {
    patchExtensions([...getState().settings.extensions, ...exts]);
    setEditor(null);
  };

  function statusLabel(i: number, ext: McpExtension) {
    const probe = extProbes[i];
    if (!ext.enabled) return t("settings.extStOff");
    if (!probe || probe === "running") return t("settings.extStRun");
    return probe.ok ? t("settings.extStOk", { n: String(probe.tools) })
      : probe.error || t("settings.extStFail");
  }
  function probeFailed(i: number) {
    const probe = extProbes[i];
    return !!probe && probe !== "running" && !probe.ok;
  }
  const empty = !settings.extensions.length;
  const actions = [
    { mode: "import", icon: "load", label: t("settings.extJsonBtn") },
    { mode: "add", icon: "plus", label: t("settings.extAdd") },
  ] as const;
  const buttons = actions.map(({mode, icon, label}) => empty
    ? <Button key={mode} size="sm" variant="ghost" aria-label={label} onClick={() => setEditor({mode})}>
        <Icon name={icon} size={16}/>{mode === "add" ? t("settings.extAddShort") : label}
      </Button>
    : <IconButton key={mode} icon={icon} label={label} tip={label} onClick={() => setEditor({mode})}/>);
  const editIndex = editor?.mode === "edit" ? connectionIndex(settings.extensions, editor.original) : -1;

  return (
    <div className="extension-settings" ref={panel}>
      <section className="ext-panel mcp-section">
        <header className="mcp-heading">
          <h3>{t("settings.extConnections")}</h3>
          <Hint text={t("settings.extHint")} side="down" />
          {canSearch && <div className="mcp-search">
            <Icon name="search" size={14}/>
            <input className="list-search" type="search" aria-label={t("settings.extSearchPh")}
              placeholder={t("settings.extSearch")} value={extQuery}
              onChange={e => { setExtQuery(e.target.value); setExtPage(0); }} />
          </div>}
          {!empty && <div className="mcp-actions">{buttons}</div>}
        </header>
        <div className="mcp-items">
          {empty ? <div className="mcp-empty">
            <BlankPage kind="tools" title={t("settings.extInvite")}
              action={<div className="mcp-actions">{buttons}</div>}/>
          </div> : !extSlice.length && <BlankPage kind="search" title={t("settings.extEmpty")}
            action={<Button size="sm" variant="ghost" onClick={()=>{setExtQuery("");setExtPage(0);}}>{t("common.clearSearch")}</Button>}/>}
          {extSlice.map(({ ext, i }) => (
            <div className="mcp-row ext-row" key={i}>
              <span className="mcp-identity">
                <strong className="ext-name">{ext.name || t("settings.extUnnamed")}</strong>
                <small data-enabled={ext.enabled || undefined} data-error={ext.enabled && probeFailed(i) || undefined}>
                  {ext.enabled && probeFailed(i)
                    ? t("settings.extStFail") : statusLabel(i, ext)}
                </small>
              </span>
              <Switch title={ext.name || t("settings.extUnnamed")} on={ext.enabled}
                onChange={enabled => patchExtensions(settings.extensions.map((item, index) =>
                  index === i ? { ...item, enabled } : item))} />
              <IconButton icon="edit" size="sm" label={t("common.edit")} tip={t("common.edit")}
                onClick={() => setEditor({mode:'edit',original:ext})} />
              <IconButton icon="trash" size="sm" danger label={t("common.del")} tip={t("common.del")}
                onClick={() => setRemoving(ext)} />
            </div>
          ))}
        </div>
        {extPg.pages > 1 && <Pager page={extPg.page} pages={extPg.pages} onChange={setExtPage} />}
      </section>
      {editor && (
        <ExtConfigModal
          mode={editor.mode}
          initial={editor.mode==='edit' ? editor.original : blankExt()}
          status={editIndex >= 0 ? statusLabel(editIndex, settings.extensions[editIndex]) : undefined}
          onSave={saveExt}
          onImport={importExts}
          onClose={() => setEditor(null)}
        />
      )}
      {removing && <Confirm title={t("common.del")}
        subject={removing.name} message={t("settings.extRemoveConfirm")}
        confirmLabel={t("common.del")} danger onCancel={()=>setRemoving(null)} onConfirm={()=>{
          const list=getState().settings.extensions;
          const index=connectionIndex(list, removing);
          if (index>=0) patchExtensions(list.filter((_, i)=>i!==index));
          setRemoving(null);
        }}/>}
    </div>
  );
}
