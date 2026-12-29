import type {ChatMessage, StoredMessage} from '../lib/types';
import type {useT} from '../i18n';
import {platformName} from '../lib/socialDisplay';

export function storedMessage(message: StoredMessage): ChatMessage {
  return {...message, id:message.eventId || (message.seq == null ? `legacy-${crypto.randomUUID()}` : `legacy-${message.seq}`)};
}

/** Older local records have no source. A missing source alone cannot erase a remote identity. */
export function isLocalMessage(message: ChatMessage): boolean {
  return message.source === 'meeting' || (message.source === undefined &&
    !message.accountId && !message.tenantId && !message.peerId && !message.senderId &&
    !message.threadId && !message.conversationKind && !message.externalMessageId &&
    !message.speakerName && !message.conversationName && !message.displayParts?.length);
}

export function transcriptAttribution(message: ChatMessage, name: string, t: ReturnType<typeof useT>) {
  if (isLocalMessage(message)) return {
    speaker: message.role === 'user' ? t('chat.you') : name,
    origin: message.source === 'meeting' ? t('config.dialogue') : t('phone.unknown'),
  };
  const qq = message.source === 'qq';
  const group = message.conversationKind === 'group' ||
    (qq && !message.conversationKind && message.peerId?.startsWith('group:'));
  const conversation = message.conversationName?.trim();
  const speaker = message.speakerName?.trim() || (message.role === 'assistant' ? t('phone.self')
    : (!group && conversation) || t(qq ? 'phone.contact' : 'social.contact'));
  return {
    speaker: group ? `${speaker} · ${conversation || t('phone.group')}` : speaker,
    origin: message.source?.trim() ? platformName(message.source, t) : t('phone.unknown'),
  };
}

/** Avatar captions belong to local chat; remote replies remain in shared records. */
export function lastLocalAssistant(messages: readonly ChatMessage[]): ChatMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === 'assistant' && isLocalMessage(message)) return message;
  }
  return undefined;
}

function sameRemoteTurn(a: ChatMessage, b: ChatMessage) {
  return a.runId === b.runId && a.role === b.role && a.externalMessageId === b.externalMessageId &&
    !!a.source && a.source === b.source && !!a.accountId && a.accountId === b.accountId &&
    !!a.peerId && a.peerId === b.peerId && a.tenantId === b.tenantId &&
    a.threadId === b.threadId && a.conversationKind === b.conversationKind;
}

/** Overlapping pages refer to the same event; repeated words may be separate events. */
export function mergeHistory(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const merged = new Map(existing.map(message => [message.eventId || message.id,message]));
  for (const message of incoming) {
    const id = message.eventId || message.id;
    const previous = merged.get(id);
    if (previous && message.eventId && previous.eventId === message.eventId &&
        sameRemoteTurn(previous, message) &&
        (message.senderId === undefined || previous.senderId === message.senderId)) {
      // A live update can omit names present on a saved page. A UI id cannot authorize reuse.
      merged.set(id,{senderId:previous.senderId,speakerName:previous.speakerName,
        conversationName:previous.conversationName,
        ...(message.text === previous.text && previous.displayParts && {displayParts:previous.displayParts}),
        ...message});
    } else {
      merged.set(id,message);
    }
  }
  return [...merged.values()].sort((a,b) => (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER));
}
export function groupTranscript(messages: ChatMessage[]): {id:string;messages:ChatMessage[]}[] {
  const groups: {id:string;messages:ChatMessage[]}[] = [];
  for (const message of messages) {
    const last = groups.at(-1);
    const previous = last?.messages.at(-1);
    // Preserve QQ fragments while keeping confirmed tool sends and other providers' events distinct.
    if (last && previous && message.source === 'qq' && message.runId &&
        (message.role === 'user' || (!message.displayParts && !previous.displayParts)) &&
        previous.senderId === message.senderId && sameRemoteTurn(previous, message)) {
      last.messages.push(message);
    } else {
      groups.push({id:message.id,messages:[message]});
    }
  }
  return groups;
}
