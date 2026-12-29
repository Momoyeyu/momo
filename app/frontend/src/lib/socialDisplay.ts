import type {useT} from '../i18n';
import type {PhoneMessage} from '../services/phoneClient';

type Translate = ReturnType<typeof useT>;

/** Names come from the registered channel. Never use a provider as an arbitrary translation path. */
export function platformName(provider: string, t: Translate, name?: string) {
  if (provider === 'qq' || provider === 'feishu') return t('social.providers.' + provider);
  return name?.trim() || provider;
}

export function deliveryKey(status: string) {
  switch (status) {
    case 'pending': case 'queued': case 'dispatched': case 'completed':
    case 'failed': case 'closed_unknown': case 'pending_review': case 'confirmed':
    case 'observed': case 'cancelled': case 'accepted': case 'unsupported':
      return 'social.delivery.' + status;
    case 'delivered': return 'phone.delivered';
    case 'sending': return 'phone.sending';
    default: return 'social.delivery.unknown';
  }
}

/** Queue state on incoming messages and delivery evidence on replies are distinct. */
export function phoneStatusKey({direction, status}: Pick<PhoneMessage,'direction' | 'status'>) {
  if (direction === 'out') return deliveryKey(status);
  switch (status) {
    case 'processing': return 'phone.processing';
    case 'queued': case 'held_focus': case 'held_inactive': case 'held_paused': case 'held_interrupt':
      return 'phone.pending';
    case 'failed': case 'unsupported': case 'cancelled': return deliveryKey(status);
    default: return 'phone.received';
  }
}
