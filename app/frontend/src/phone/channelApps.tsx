import type {PhoneSnapshot} from '../services/phoneClient';
import type {PhoneApp} from './registry';
import Icon from '../ui/Icon';
import ChannelView from './ChannelView';

const channelIcons = new Map([
  ['feishu', <svg viewBox="0 0 40 40" aria-hidden="true" fill="none" stroke="currentColor"
  strokeWidth="2" strokeLinejoin="round" strokeLinecap="round">
  <path d="M4 16 35 6 24 35l-6-12z" />
  <path d="m18 23 17-17M14 21l-2 9 8-3" />
</svg>],
]);

/** Only local code can supply a custom renderer. A registered text IM needs no client plugin. */
export function visibleApps(registered: PhoneApp[], channels: PhoneSnapshot['apps']) {
  const apps = registered.filter(app => app.labelKey);
  const used = new Set(apps.map(app => app.id));
  for (const tile of channels) {
    const {id, provider, enabled} = tile;
    if (!enabled || !id || !provider || used.has(id)) continue;
    used.add(id);
    const local = registered.find(app => app.id === id);
    if (local && local.source !== provider) continue;
    apps.push(local ?? {
      id, source: provider, icon: channelIcons.get(provider) ?? <Icon name="message"/>, followActivity: false,
      render: props => <ChannelView {...props} key={id} provider={provider} tile={tile} channels={channels}/>,
    });
  }
  return apps;
}
