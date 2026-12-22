import {useLayoutEffect, useMemo, useRef, useState} from "react";
import {phoneSnapshot, type PhoneSnapshot} from "../services/phoneClient";
import {mergePhoneMessages, phoneIdentityChanged} from "./projection";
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
  }, [lease]);

  useLayoutEffect(() => {
    if (!active) return;
    feed.current = subscribeSnapshot({
      app, peer, open,
      update(snapshot) {
        const identity = JSON.stringify([app, snapshot.accountKey]);
        const changed = phoneIdentityChanged(account.current, identity);
        account.current = identity;
        setFailed(false);
        if (changed) {
          cancelPage();
          setPeer(undefined);
        }
        setView(previous => {
          if (changed || previous?.channel !== channel) return {channel, snapshot};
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
    if (failed || !latest) return null;
    if (selected) return selected.snapshot;
    if (view?.channel.app !== app) return null;
    // The conversation title and list are useful while a different peer's first page loads.
    return {...latest, conversationName: undefined, messages: [], operations: [], draft: null,
      hasMore: false, nextBefore: null};
  }, [app, failed, latest, selected, view]);

  async function earlier() {
    const cursor = selected?.cursor ?? data;
    const before = cursor?.nextBefore;
    if (!active || page.current || before == null || !data) return;
    const controller = new AbortController();
    page.current = controller;
    setLoading(true);
    try {
      const older = await phoneSnapshot(peer, before, controller.signal, app, cursor?.nextOutgoing);
      if (controller.signal.aborted || older.accountKey !== data.accountKey) return;
      setView(previous => {
        if (previous?.channel !== channel || previous.snapshot.accountKey !== older.accountKey) return previous;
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
    cursor: selected?.cursor?.nextBefore,
    messages: data?.messages ?? [],
    channelApps: latest?.apps ?? [],
  };
}
