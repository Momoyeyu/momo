import {Button as UiButton} from '@momoyeyu/momo-ui';
import {useEffect, useLayoutEffect, useRef, useState, type ReactNode} from 'react';
import {useT} from '../i18n';
import {phoneStatusKey, platformName} from '../lib/socialDisplay';
import type {PhoneMessage, PhoneSnapshot} from '../services/phoneClient';
import Button from '../ui/Button';
import Icon from '../ui/Icon';
import type {PhoneViewProps} from './registry';
import {usePhoneTyping} from './usePhoneTyping';

type Translate = ReturnType<typeof useT>;
type Conversation = PhoneSnapshot['conversations'][number];

interface ChannelProps extends PhoneViewProps {
  provider: string;
  name?: string;
  contactKey?: string;
  displayName?: (id?: string, ...names: (string | undefined)[]) => string | undefined;
  isGroup?: (id: string) => boolean;
  preview?: (conversation: Conversation, t: Translate) => string;
  bubble?: (message: PhoneMessage, t: Translate) => ReactNode;
}

function person(id?: string, ...names: (string | undefined)[]) {
  return names.find(name => name?.trim() && name !== id);
}

export default function ChannelView({
  data, peer, setPeer, setApp, choosePeer, messages, loading, cursor, earlier,
  provider, name, contactKey = 'social.contact', displayName = person, isGroup,
  preview = item => item.preview, bubble = message => message.text && <p>{message.text}</p>,
}: ChannelProps) {
  const t = useT();
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const anchor = useRef({height:0, top:0});
  const identity = JSON.stringify([provider, data?.streamId, data?.accountKey, data?.policyRevision, peer]);
  const conversation = data?.conversations.find(row => row.id === peer);
  const peerName = displayName(peer, data?.conversationName, conversation?.name);
  const contact = t(contactKey);
  const group = conversation ? conversation.kind === 'group' : peer && isGroup?.(peer);
  const platform = platformName(provider, t, name);
  const title = peer ? peerName || (group ? t('phone.group') : contact) : platform;
  const ownName = displayName(data?.accountKey, data?.selfNickname) || t('phone.self');
  const incoming = group ? contact : peerName || contact;
  const draft = peer && data?.draft && !messages.some(message => message.id === data.draft?.segmentId)
    ? data.draft : null;
  const typing = usePhoneTyping(draft, identity);
  const composer = useRef<HTMLDivElement>(null);
  const [lastDraft, setLastDraft] = useState<{identity:string;runId:string} | null>(null);
  useEffect(() => {
    if (draft) setLastDraft({identity, runId:draft.runId});
  }, [identity, draft?.runId]);
  const operation = lastDraft?.identity === identity
    ? data?.operations.find(item => item.runId === lastDraft.runId)?.status : undefined;
  const failed = operation === 'failed';
  const uncertain = operation === 'unknown' || operation === 'closed_unknown';
  const announcement = draft ? t(draft.phase === 'sending' ? 'phone.sending' : 'phone.typing')
    : failed ? t('phone.sendFailed') : uncertain ? t('phone.sendUnknown') : '';
  useLayoutEffect(() => {
    if (composer.current) composer.current.scrollTop = composer.current.scrollHeight;
  }, [typing]);
  useLayoutEffect(() => {
    follow.current = true;
    anchor.current.height = 0;
  }, [identity]);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el) return;
    if (!peer) return;
    if (follow.current) el.scrollTop = el.scrollHeight;
    else if (!loading && anchor.current.height) {
      el.scrollTop = anchor.current.top + el.scrollHeight - anchor.current.height;
      anchor.current.height = 0;
    }
  }, [messages, typing, peer, loading]);
  return <>
    <header className="phone-app-header">
      <Button variant="ghost" className="phone-nav tip" data-tip={t('phone.back')}
        onClick={() => peer ? setPeer(undefined) : setApp(null)} aria-label={t('phone.back')}>
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
          strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m14 6-6 6 6 6"/>
        </svg>
      </Button>
      <div className="phone-channel-heading">
        {peer && <small>{platform}</small>}
        <span className="phone-app-title" title={title}>{title}</span>
      </div>
    </header>
    <div key={identity} className="phone-scroll" ref={scroll} onScroll={event => {
      const el = event.currentTarget;
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
    }}>
      {!peer ? data?.conversations.map(item =>
        <UiButton variant="bare" className="phone-conversation" key={item.id} onClick={() => choosePeer(item.id)}>
          <strong>{displayName(item.id, item.name) || (item.kind === 'group' ? t('phone.group') : contact)}
            {item.pending > 0 && <i className="phone-dot"/>}
          </strong>
          <span>{preview(item,t)}</span>
        </UiButton>
      ) : <>
        {(cursor === undefined ? data?.hasMore : cursor !== null) &&
          <Button size="sm" className="phone-earlier tip" aria-label={t('phone.earlier')}
            data-tip={t('phone.earlier')} disabled={loading} onClick={() => {
              const el = scroll.current;
              if (el) anchor.current = {height:el.scrollHeight, top:el.scrollTop};
              void earlier();
            }}>
            <Icon name="send"/>
          </Button>}
        {messages.map(message => {
          const outgoing = message.direction === 'out';
          const speaker = displayName(outgoing ? data?.accountKey : message.speaker, message.speakerName);
          return <div key={message.id} className={'phone-message ' + message.direction}>
            <small><span>{speaker || (outgoing ? ownName : incoming)}</span> · {t(phoneStatusKey(message))}</small>
            {bubble(message,t)}
          </div>;
        })}
      </>}
      {!peer && data && !data.conversations.length && <p className="phone-empty">{t('phone.noMessages')}</p>}
    </div>
    {peer && <footer className="phone-composer" data-mode={draft?.phase ?? (failed || uncertain ? 'error' : 'idle')}>
      <div className="phone-composer-field" ref={composer} role="textbox" aria-readonly="true"
        aria-multiline="true" aria-label={t('phone.composer')}>
        {typing}{draft && <i className="phone-composer-caret" aria-hidden="true"/>}
      </div>
      {!draft && (failed || uncertain) && <span className="phone-composer-error" aria-hidden="true">{announcement}</span>}
      <span className="phone-composer-status" role="status">{announcement}</span>
    </footer>}
  </>;
}
