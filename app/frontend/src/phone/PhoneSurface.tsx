import {Button as UiButton} from "@momoyeyu/momo-ui";
import {Grid} from '@momoyeyu/momo-ui';
import {getSettings, updateGeneral} from '../lib/store';
import {ambient} from '../audio/ambient';
import {createPortal} from 'react-dom';
import {useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore} from 'react';
import type {PhoneSnapshot} from '../services/phoneClient';
import {phoneApps, phoneRevision, subscribePhoneApps} from './registry';
import {visibleApps} from './channelApps';
import {channelName, connectionKey, registrationHint} from '../lib/socialDisplay';
import PhoneField from './PhoneField';
import BlurPresence from '../effects/BlurPresence';
import {usePhoneChannel} from './usePhoneChannel';
import {autoPhone} from './visibility';
import type {AttentionState} from '../services/meetingClient';
import {currentLang, useT} from '../i18n';
import {formatPhoneTime, usePhoneNow, usePhoneTimeZone} from './phoneTime';
import Button from '../ui/Button';
import Icon from '../ui/Icon';
import '../styles/phone.css';
// Navigation is ephemeral; only explicit visibility choices survive a new Boot.
const preference = () => getSettings().general.phonePresentation ?? 'auto';
let session: {lease: string; open: boolean; suppressed: boolean; app: string | null; peer?: string} = {
  lease: '',
  open: preference() === 'open',
  suppressed: preference() === 'closed',
  app: null,
};
export default function PhoneSurface({
  active,
  attention,
  leaseId: lease,
  onVisibilityChange,
  closeSignal = 0,
}: {
  active: boolean;
  attention: AttentionState;
  leaseId: string;
  onVisibilityChange?: (open: boolean) => void;
  closeSignal?: number;
}) {
  const t = useT();
  useSyncExternalStore(subscribePhoneApps, phoneRevision);
  const [open, setOpen] = useState(session.open),
    [app, setApp] = useState<string | null>(session.app),
    [peer, setPeer] = useState<string | undefined>(session.peer);
  const now = usePhoneNow(active && open, !app || app === 'clock' || app === 'notebook');
  const zone = usePhoneTimeZone();
  useEffect(() => {
    if (closeSignal) {
      session.open = false;
      session.suppressed = true;
      setOpen(false);
    }
  }, [closeSignal]);
  useEffect(() => {
    if (active && preference() === 'open') {
      session.open = true;
      setOpen(true);
    }
  }, [active]);
  // Focus follows keyboard navigation only. Automated activity must never
  // take it from the player, including when the clock or inbox refreshes.
  const surface = useRef<HTMLElement>(null);
  const focusNext = useRef<string | null>(null);
  useLayoutEffect(() => {
    const target = focusNext.current;
    focusNext.current = null;
    if (!target || !active || !open || !surface.current) return;
    const destination = surface.current.querySelector<HTMLElement>(target)
      ?? surface.current.querySelector<HTMLElement>('.phone-close');
    destination?.focus({preventScroll: true});
  }, [app, open, active]);

  const changeApp = (value: string | null) => {
    if (value !== app) setPeer(undefined);
    setApp(value);
  };
  const registered = phoneApps();
  const builtin = Boolean(registered.find((a) => a.id === app)?.labelKey);
  const {data, failed, channelApps, messages, loading, cursor, earlier} = usePhoneChannel({
    active,
    lease,
    open,
    setPeer,
    app: builtin || !app ? '' : app,
    peer: builtin ? undefined : peer,
  });
  const apps = visibleApps(registered, channelApps);
  const phoneAppFor = (activity: PhoneSnapshot['activity']) =>
    apps.find(a => {
      if (!a.source || a.source !== (activity?.toolSource ?? activity?.source)) return false;
      const tile = channelApps.find(item => item.id === a.id);
      return !tile?.accountId || tile.accountId === activity?.accountId;
    });
  // The fast attention feed must not be hidden by a slower, idle phone snapshot.
  const activity = phoneAppFor(attention.activity) ? attention.activity : data?.activity;
  const busyApp = phoneAppFor(activity ?? null);
  const lastActivity = data?.lastActivity;
  const lastApp = phoneAppFor(lastActivity ?? null);
  const seenActivity = useRef('');
  const pendingSound = useRef<number | null>(null);
  const lastNotify = useRef(-Infinity);
  useEffect(() => {
    if (data) {
      if (
        active &&
        pendingSound.current !== null &&
        data.pending > pendingSound.current &&
        performance.now() - lastNotify.current > 5000
      ) {
        ambient.sound('notify');
        lastNotify.current = performance.now();
      }
      pendingSound.current = data.pending;
    }
  }, [data?.pending, active]);
  useEffect(() => {
    if (session.lease !== lease) {
      session = {lease, open: preference() === 'open', suppressed: preference() === 'closed', app: null};
      seenActivity.current = '';
      pendingSound.current = null;
      setOpen(session.open);
      setApp(null);
      setPeer(undefined);
    }
  }, [lease]);
  useEffect(() => {
    if (!active) return;
    const event = lastActivity?.eventId ?? '';
    const fresh = !!event && seenActivity.current !== event;
    if (event) seenActivity.current = event;
    const target = busyApp ?? (fresh ? lastApp : undefined);
    const next = autoPhone(
      session.open,
      session.suppressed,
      !!target && target.followActivity !== false,
      attention.focus,
    );
    if (next && !session.open) {
      session.open = true;
      setOpen(true);
      changeApp(target?.id ?? null);
      const peerId = busyApp ? activity?.peerId : lastActivity?.peerId;
      if (peerId) setPeer(peerId);
    }
  }, [active, busyApp?.id, attention.focus, lastActivity?.eventId, lastApp?.id]);
  // Activity changes may select a channel, but never replace an open built-in.
  useEffect(() => {
    if (active && open && !builtin && busyApp && busyApp.followActivity !== false) {
      changeApp(busyApp.id);
      if (activity?.peerId) setPeer(activity.peerId);
    }
  }, [active, open, activity?.runId, activity?.peerId, busyApp?.id]);
  useEffect(() => {
    if (session.lease === lease) {
      session.app = app;
      session.peer = peer;
    }
  }, [lease, app, peer]);
  const present = (value: boolean) => {
    onVisibilityChange?.(value);
    document.querySelector('.app-stage')?.setAttribute('data-phone-present', String(value));
  };
  const soundOpen = useRef(open);
  useEffect(() => {
    if (soundOpen.current !== open) {
      if (active) ambient.sound(open ? 'phone-in' : 'phone-out');
      soundOpen.current = open;
    }
  }, [open, active]);
  const toggle = () => {
    session.open = !open;
    session.suppressed = !session.open;
    updateGeneral({phonePresentation: session.open ? 'open' : 'closed'});
    setOpen(session.open);
  };
  const current = apps.find((a) => a.id === app);
  const pageControl = '.phone-app-header .phone-nav, .phone-app';
  const goHome = () => {
    if (app && document.activeElement?.matches('.phone-nav:focus-visible, .phone-home-bar:focus-visible')) {
      focusNext.current = '[data-app="' + CSS.escape(app) + '"]';
    }
    changeApp(null);
  };
  const appMissing = !!app && !!data && !current;
  useEffect(() => {
    if (appMissing) changeApp(null);
  }, [appMissing]);

  return (
    <>
      {createPortal(
        <section
          ref={surface}
          className={`phone-surface ${open ? 'is-open' : 'is-closed'}${active ? '' : ' is-suspended'}`}
          inert={!open || !active}
          aria-hidden={!open || !active}
          aria-label={t('phone.title')}
        >
          <BlurPresence visible={open} initialVisible={session.open} animate={active} onTargetChange={present}>
            <div className="phone-glass">
              <div className="phone-top">
                <time className="phone-status-time" dateTime={now.toISOString()}>
                  {formatPhoneTime(now, currentLang(), zone)}
                </time>
                <span
                  className={`phone-activity tip${busyApp ? ' is-busy' : ''}`}
                  role="img"
                  aria-label={
                    attention.focus ? t('phone.focus') : busyApp ? t('phone.processing') : t('phone.standby')
                  }
                  data-tip={
                    attention.focus ? t('phone.focus') : busyApp ? t('phone.processing') : t('phone.standby')
                  }
                >
                  <Icon name={attention.focus ? 'focus' : busyApp ? 'phone' : 'message'} size={14} />
                </span>
                <Button
                  variant="ghost"
                  className="phone-nav phone-close tip"
                  data-tip={t('phone.close')}
                  sound={false}
                  onClick={event => {
                    if (event.detail === 0) document.querySelector<HTMLElement>('.chat-page .phone-toggle')?.focus({preventScroll: true});
                    toggle();
                  }}
                  aria-label={t('phone.close')}
                >
                  <svg
                    viewBox="0 0 24 24"
                    width="15"
                    height="15"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    aria-hidden="true"
                  >
                    <path d="m7 7 10 10M17 7 7 17" />
                  </svg>
                </Button>
              </div>
              {failed && app && !builtin ? (
                <div className="phone-empty" role="status">
                  {t('phone.unavailable')}
                </div>
              ) : current?.render ? (
                open &&
                active &&
                current.render({
                  now,
                  data,
                  peer,
                  setPeer,
                  setApp: value => value === null ? goHome() : changeApp(value),
                  choosePeer: setPeer,
                  messages,
                  loading,
                  cursor,
                  earlier,
                })
              ) : (
                <div className="phone-home">
                  <div className="phone-wallpaper" aria-hidden="true">
                    <PhoneField />
                  </div>
                  <Grid className="phone-apps" columns={3} align="start">
                    {apps.map((a) => {
                      const channel = channelApps.find(p => p.enabled && p.id === a.id && p.provider === a.source);
                      const label = a.labelKey ? t(a.labelKey) : channel && channelName(channel,channelApps,t);
                      const hint = channel?.slotNumber && registrationHint(channel.accountLabel);
                      const split = label && hint && label.endsWith(' · ' + hint);
                      const attention = channel?.status && channel.status !== 'connected'
                        ? t(connectionKey(channel.status)) : undefined;
                      return (
                        <UiButton variant="bare"
                          className="phone-app"
                          data-app={a.id}
                          data-source={a.source}
                          aria-label={label}
                          aria-description={attention}
                          title={attention ? label + ' · ' + attention : label}
                          key={a.id}
                          onClick={event => {
                            if (event.detail === 0) focusNext.current = pageControl;
                            changeApp(a.id);
                          }}
                        >
                          <span className="phone-app-icon">
                            {a.icon}
                            {(channel?.pending ?? 0) > 0 && <i className="phone-dot" />}
                            {attention && <i className="phone-connection-warning" aria-hidden="true">!</i>}
                          </span>
                          {split ? <span className="phone-slot">
                            <span>{label.slice(0,-hint.length-3)}</span>
                            <span className="phone-slot-separator"> · </span>
                            <bdi dir="ltr">{hint}</bdi>
                          </span> : <span>{label}</span>}
                        </UiButton>
                      );
                    })}
                  </Grid>
                  <p className="phone-empty">
                    {current ? t('phone.standby') : apps.length ? '' : t('phone.empty')}
                  </p>
                </div>
              )}
              <UiButton variant="bare"
                className="phone-home-bar"
                aria-label={t('phone.home')}
                onClick={goHome}
              />
            </div>
          </BlurPresence>
        </section>,
        document.querySelector('.app-stage') ?? document.body,
      )}
      <Button
        className={`tb phone-toggle tip${open ? ' is-active' : ''}`}
        data-tip={t('phone.title')}
        sound={false}
        onClick={event => {
          if (!open && event.detail === 0) focusNext.current = pageControl;
          toggle();
        }}
        aria-label={t('phone.title')}
        aria-expanded={open}
      >
        <Icon name="phone" />
        {(data?.pending ?? 0) > 0 && <i className="phone-dot" />}
      </Button>
    </>
  );
}
