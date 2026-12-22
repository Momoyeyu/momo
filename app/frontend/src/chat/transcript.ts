import type {ChatMessage, StoredMessage} from '../lib/types';

export function storedMessage(message: StoredMessage): ChatMessage {
  return {...message, id:message.eventId || (message.seq == null ? `legacy-${crypto.randomUUID()}` : `legacy-${message.seq}`)};
}
/** Avatar captions belong to local chat; remote replies remain in shared records. */
export function lastLocalAssistant(messages: readonly ChatMessage[]): ChatMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === 'assistant' && (message.source === 'meeting' || message.source === undefined)) return message;
  }
  return undefined;
}
/** Overlapping pages refer to the same event; repeated words may be separate events. */
export function mergeHistory(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const merged = new Map(existing.map(message => [message.eventId || message.id,message]));
  for (const message of incoming) {
    const id = message.eventId || message.id;
    const previous = merged.get(id);
    if (previous?.source === "qq" && message.source === "qq" &&
        previous.accountId === message.accountId && previous.peerId === message.peerId) {
      // A streaming update may overlap a stored page that already has QQ names.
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
    // Each local subtitle and each confirmed QQ tool send has its own identity.
    // Only contiguous fragments of the same remote reply are joined.
    const separate = message.role === 'assistant' &&
      (message.source !== 'qq' || message.displayParts || previous?.displayParts);
    if (!separate && last && previous && message.runId && previous.runId === message.runId &&
        previous.role === message.role && previous.source === message.source && previous.peerId === message.peerId &&
        previous.accountId === message.accountId && previous.senderId === message.senderId) {
      last.messages.push(message);
    } else {
      groups.push({id:message.id,messages:[message]});
    }
  }
  return groups;
}
