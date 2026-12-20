import {useEffect, useState} from 'react';
import {qqDisplayName} from '../../lib/qqDisplayName';
import {qqNames, type SocialAccount} from '../../services/socialClient';

type Labels = ReadonlyMap<string, string>;
const empty: Labels = new Map();

/** Only resolve the visible page. An empty label distinguishes an unanswered name from a pending query. */
export function useQQNames(account: SocialAccount, ids: readonly string[]): Labels {
  const selfId = account.expectedSelfId;
  const keys = [...new Set(ids.filter(id => /^(?:group:)?[1-9][0-9]{0,19}$/.test(id)))].join(',');
  const scope = JSON.stringify([account.accountId, selfId, account.policyRevision, keys]);
  const [result, setResult] = useState<{scope: string; labels: Labels}>();
  useEffect(() => {
    if (!account.enabled || !selfId || !keys) return;
    const controller = new AbortController();
    const peers = keys.split(',');
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      if (!document.hidden) {
        const response = await qqNames(selfId, peers, controller.signal).catch(() => null);
        if (controller.signal.aborted) return;
        if (response?.selfId === selfId && Array.isArray(response.conversations)) {
          const labels = new Map(peers.map(id => [id, '']));
          for (const row of response.conversations) {
            const id = row.peerId;
            if (!labels.has(id)) continue;
            const name = id.startsWith('group:') ? qqDisplayName(id, row.groupName)
              : qqDisplayName(id, row.remark, row.nickname);
            if (name) labels.set(id, name);
          }
          setResult({scope, labels});
        }
      }
      timer = setTimeout(refresh, 30000);
    };
    void refresh();
    return () => {controller.abort(); clearTimeout(timer);};
  }, [account.enabled, keys, selfId, scope]);
  return account.enabled && result?.scope === scope ? result.labels : empty;
}
