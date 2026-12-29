import ChannelView from './ChannelView';
import {qqDisplayName} from '../lib/qqDisplayName';
import {qqBubble, qqPreview} from '../lib/qqMessage';
import MessageMedia from '../components/MessageMedia';
import type {PhoneApp} from './registry';
// The official plugin supplies its tile and view, not the phone shell.
export const qqPhoneApp:PhoneApp={id:'momo-qq',source:'qq',followActivity:false,icon:<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M24 7c-8 0-12 7-11 17l-4 9 6-2 1 8 8-2 8 2 1-8 6 2-4-9C36 14 32 7 24 7Z" fill="currentColor"/><ellipse cx="24" cy="25" rx="8" ry="10" fill="var(--bg)"/><circle cx="21" cy="17" r="1.4" fill="var(--bg)"/><circle cx="27" cy="17" r="1.4" fill="var(--bg)"/></svg>,render:props=>
  <ChannelView {...props} provider="qq" contactKey="phone.contact" displayName={qqDisplayName}
    isGroup={id => id.startsWith('group:')}
    preview={(item,t) => qqPreview(item.preview, item.previewParts, t)}
    bubble={(message,t) => {
      const text = qqBubble(message,t);
      return <><MessageMedia voices={message.voices} images={message.images}/>{text&&<p>{text}</p>}</>;
    }}/>
};
