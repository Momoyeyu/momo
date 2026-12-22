import type {PhoneMessage} from '../services/phoneClient';
/** App namespaces have independent identities; only a login change clears that view. */
export function phoneIdentityChanged(previous: string, next: string) {
  if (!previous) return false;
  const [oldApp, oldAccount] = JSON.parse(previous),
    [app, account] = JSON.parse(next);
  return oldApp === app && oldAccount !== account;
}
/** Merge receipts without dropping messages displaced from the latest page. */
export function mergePhoneMessages(previous: PhoneMessage[], next: PhoneMessage[]) {
  const merged = new Map(previous.map(m => [m.id, m]));
  for (const message of next) merged.set(message.id, message);
  // A late receipt can fall between messages already on screen. Preserve the
  // order of parts sharing a timestamp by relying on the stable array sort.
  return [...merged.values()].sort((a,b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
}
