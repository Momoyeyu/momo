import {useLayoutEffect, useMemo, useRef, useState} from "react";
import {phoneSnapshot, type PhoneSnapshot} from "../services/phoneClient";
import {mergePhoneMessages, phoneIdentityChanged, samePhoneScope, visibleScope} from "./projection";
import {subscribeSnapshot} from "./subscribeSnapshot";

interface Channel {
  lease: string;
  app: string;
  peer?: string;
}

interface View {
  channel: Channel;
  snapshot: PhoneSnapshot;
  cursor?: Pick<PhoneSnapshot, "nextBefore" | "nextOutgoing">;
}

interface Options extends Channel {
  active: boolean;
  open: boolean;
  setPeer: (peer?: string) => void;
}

/** Keep the launcher warm across navigation. Drafts, history and receipts belong to one peer. */
export function usePhoneChannel({active, lease, open, app, peer, setPeer}: Options) {
  const channel = useMemo(() => ({lease, app, peer}), [lease, app, peer]);
  const [view, setView] = useState<View>();
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const account = useRef("");
  const [invalidated,setInvalidated] = useState(false);
  const page = useRef<AbortController | null>(null);
  const feed = useRef<ReturnType<typeof subscribeSnapshot> | null>(null);

  function cancelPage() {
    page.current?.abort();
    page.current = null;
    setLoading(false);
  }

  useLayoutEffect(() => {
    account.current = "";
    setView(undefined);
    setFailed(false);
    setInvalidated(false);
  }, [lease]);

  useLayoutEffect(() => {
    if (!active) {
      // Re-entering chat after editing grants must not expose a cached frame.
      setInvalidated(true);
      setView(undefined);
      return;
    }
    let reset = false;
    feed.current = subscribeSnapshot({
      app, peer, open,
      invalidate() {
        reset = true;
        cancelPage();
        setInvalidated(true);
      },
      update(snapshot) {
        const identity = JSON.stringify([app, snapshot.accountKey]);
        const changed = phoneIdentityChanged(account.current, identity);
        account.current = identity;
        const hidden = !visibleScope(snapshot, app, peer);
        // Account events are shared across all apps. With a scope revision we
        // can keep authorized pages after an unrelated account changes.
        const authoritative = (reset && snapshot.policyRevision === undefined)
          || hidden || changed || !snapshot.hasMore;
        reset = false;
        setFailed(false);
        setInvalidated(false);
        if (authoritative) cancelPage();
        if (changed || hidden) {
          if (peer) setPeer(undefined);
          // Keep the launcher, never the selected peer's previous page or draft.
          setView({channel,snapshot:{...snapshot,conversationName:undefined,messages:[],operations:[],
            draft:null,hasMore:false,nextBefore:null,conversations:visibleScope(snapshot,app) ? snapshot.conversations : []}});
          return;
        }
        setView(previous => {
          if (authoritative || previous?.channel !== channel || !samePhoneScope(previous.snapshot,snapshot))
            return {channel, snapshot};
          const messages = mergePhoneMessages(previous.snapshot.messages, snapshot.messages);
          return {...previous, snapshot: {...snapshot, messages}};
        });
      },
      unavailable() {
        cancelPage();
        setFailed(true);
      },
    });
    return () => {
      feed.current?.dispose();
      feed.current = null;
      cancelPage();
    };
  }, [active, channel, setPeer]);

  // Opening the phone should not tear down an existing subscription or fetch unchanged data.
  useLayoutEffect(() => feed.current?.setOpen(open), [open]);

  const latest = view?.channel.lease === lease ? view.snapshot : undefined;
  const selected = view?.channel === channel ? view : undefined;
  const data = useMemo(() => {
    if (invalidated || failed || !latest) return null;
    if (selected) return selected.snapshot;
    if (view?.channel.app !== app) return null;
    // The conversation title and list are useful while a different peer's first page loads.
    return {...latest, conversationName: undefined, messages: [], operations: [], draft: null,
      hasMore: false, nextBefore: null};
  }, [app, failed, invalidated, latest, selected, view]);

  async function earlier() {
    const cursor = selected?.cursor ?? data;
    const before = cursor?.nextBefore;
    if (!active || page.current || before == null || !data) return;
    const controller = new AbortController();
    page.current = controller;
    setLoading(true);
    try {
      const older = await phoneSnapshot(peer, before, controller.signal, app, cursor?.nextOutgoing, data.policyRevision);
      if (controller.signal.aborted) return;
      if (!samePhoneScope(data,older) || !visibleScope(older,app,peer)) {
        setInvalidated(true);
        setView(undefined);
        feed.current?.refresh();
        return;
      }
      setView(previous => {
        if (previous?.channel !== channel || !samePhoneScope(previous.snapshot,older)) return previous;
        const messages = mergePhoneMessages(older.messages, previous.snapshot.messages);
        return {channel, snapshot: {...previous.snapshot, messages},
          cursor: {nextBefore:older.nextBefore, nextOutgoing:older.nextOutgoing}};
      });
    } catch {
      if (!controller.signal.aborted) {
        setFailed(true);
        feed.current?.refresh();
      }
    } finally {
      if (page.current === controller) {
        page.current = null;
        setLoading(false);
      }
    }
  }

  return {
    data, failed, loading, earlier,
    cursor: data ? selected?.cursor?.nextBefore : undefined,
    messages: data?.messages ?? [],
    channelApps: latest?.apps ?? [],
  };
}
