import type {PhoneMessage, PhoneSnapshot} from '../services/phoneClient';
/** App namespaces have independent identities; only a login change clears that view. */
export function phoneIdentityChanged(previous: string, next: string) {
  if (!previous) return false;
  const [oldApp, oldAccount] = JSON.parse(previous),
    [app, account] = JSON.parse(next);
  return oldApp === app && oldAccount !== account;
}
/** A delivery revision advances on each message. A policy revision invalidates every page. */
export function samePhoneScope(a:PhoneSnapshot, b:PhoneSnapshot) {
  return a.accountKey === b.accountKey && a.policyRevision === b.policyRevision && a.streamId === b.streamId;
}

export function visibleScope(snapshot:PhoneSnapshot, app:string, peer?:string) {
  if (!app) return true;
  const tile = snapshot.apps.find(row => row.id === app && row.enabled);
  if (!tile || (tile.accountId !== undefined && tile.accountId !== snapshot.accountKey)
      || (tile.policyRevision !== undefined && tile.policyRevision !== snapshot.policyRevision)) return false;
  return !peer || snapshot.conversations.some(row => row.id === peer);
}

/** Merge receipts without dropping messages displaced from the latest page. */
export function mergePhoneMessages(previous: PhoneMessage[], next: PhoneMessage[]) {
  const merged = new Map(previous.map(m => [m.id, m]));
  for (const message of next) merged.set(message.id, message);
  // A late receipt can fall between messages already on screen. Preserve the
  // order of parts sharing a timestamp by relying on the stable array sort.
  return [...merged.values()].sort((a,b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
}
