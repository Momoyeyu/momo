import type {useT} from '../i18n';
import type {PhoneMessage, PhoneTile} from '../services/phoneClient';

type Translate = ReturnType<typeof useT>;

/** Names come from the registered channel. Never use a provider as an arbitrary translation path. */
export function platformName(provider: string, t: Translate, name?: string) {
  if (provider === 'qq' || provider === 'feishu') return t('social.providers.' + provider);
  return name?.trim() || provider;
}

/** A provider can have multiple slots. Only the public label or its visible ordinal
 * is displayed. App, account and conversation IDs are routing keys. */
export function channelName(tile: PhoneTile, channels: PhoneTile[], t: Translate) {
  const label = (channel:PhoneTile) => {
    const platform = platformName(channel.provider,t,channel.name);
    if (channel.name && channel.name !== channel.accountId && channel.name !== channel.id) {
      const [prefix, ...parts] = channel.name.split(' · ');
      if (parts.length && [channel.provider,platform,'飞书','飛書','Feishu'].includes(prefix))
        return [platform,...parts].join(' · ');
    }
    return platform;
  };
  const name = label(tile);
  const same = channels.filter(row => row.enabled && row.provider === tile.provider && label(row) === name);
  return same.length > 1 ? name + ' · ' + (same.findIndex(row => row.id === tile.id)+1) : name;
}

export function contentLabel(contentType: string | undefined, t: Translate) {
  const key = 'messageKind.' + contentType;
  return contentType && /^[a-z_]+$/.test(contentType) && t(key) !== key ? t(key) : t('messageKind.unknown');
}

export function connectionKey(status: string) {
  switch (status) {
    case 'connected': case 'connecting': case 'disconnected': case 'paused': return 'social.status.' + status;
    case 'identity_mismatch': case 'attention_required': return 'im.' + status;
    default: return 'social.status.unavailable';
  }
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
    case 'interrupted': return 'im.interrupted';
    case 'queued': case 'held_focus': case 'held_inactive': case 'held_paused': case 'held_interrupt':
      return 'phone.pending';
    case 'failed': case 'unsupported': case 'cancelled': return deliveryKey(status);
    default: return 'phone.received';
  }
}
