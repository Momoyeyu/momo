import {Button} from '@momoyeyu/momo-ui';
import {useRef, type KeyboardEvent, type ReactNode} from 'react';
import {useT} from '../../../i18n';

const tabs = ['account', 'permissions', 'records'] as const;
export type SocialTab = typeof tabs[number];

export default function SocialTabs({tab, select, panes, accountClass = ''}: {
  tab: SocialTab;
  select: (tab: SocialTab) => void;
  panes: Record<SocialTab, ReactNode>;
  accountClass?: string;
}) {
  const t = useT();
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const available = tabs.filter(key => panes[key] !== null);
  const current = available.includes(tab) ? tab : 'account';
  const navigate = (event: KeyboardEvent, index: number) => {
    const count = available.length;
    let next: number;
    switch (event.key) {
      case 'ArrowRight': next = (index + 1) % count; break;
      case 'ArrowLeft': next = (index + count - 1) % count; break;
      case 'Home': next = 0; break;
      case 'End': next = count - 1; break;
      default: return;
    }
    event.preventDefault();
    select(available[next]);
    buttons.current[next]?.focus();
  };
  return <>
    <nav className="settings-view-tabs social-tabs" role="tablist" aria-label={t('social.accountSettings')}>
      {available.map((id, i) =>
        <Button key={id} ref={el => {buttons.current[i] = el;}} variant="bare" type="button"
          role="tab" id={'social-tab-' + id} aria-selected={id === current} aria-controls={'social-panel-' + id}
          tabIndex={id === current ? 0 : -1} onKeyDown={event => navigate(event,i)}
          onClick={() => select(id)}>{t('social.tabs.' + id)}</Button>
      )}
    </nav>
    <div className="social-viewport">
      <div className="social-track" style={{transform:'translateX(' + (-available.indexOf(current)*100) + '%)'}}>
        {available.map(id =>
          <section key={id} role="tabpanel" id={'social-panel-' + id} aria-labelledby={'social-tab-' + id}
            tabIndex={id === 'records' ? 0 : undefined} aria-hidden={id !== current} inert={id !== current}
            className={id === 'account' ? 'social-pane ' + accountClass : 'social-pane'}>
            {panes[id]}
          </section>
        )}
      </div>
    </div>
  </>;
}
