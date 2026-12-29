import type {Page} from '@playwright/test';
import {defaults} from '../../src/lib/settingsSchema';
import type {Lang} from '../../src/lib/types';

const installed = [
  {id:'momo.qq', name:'QQ'},
  {id:'momo.feishu', name:'飞书', capabilities:['im']},
  {id:'test.text', name:'Text', capabilities:['im']},
];

/** Use a fresh context with serviceWorkers: 'block'. Install before navigation.
 * Page-level social/phone routes override these context-wide offline defaults. */
export async function installImOffline(page: Page, lang: Lang, mods: readonly {id:string; name:string}[] = installed) {
  const base = new URL(process.env.MOMO_E2E_BASE_URL!);
  if (base.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(base.hostname) || !base.port)
    throw new Error('IM preview requires an isolated loopback Vite server');

  const state = defaults();
  Object.assign(state.settings.general, {
    lang, phonePresentation:'closed', voiceMuted:true, voiceInput:false,
    microphoneEnabled:false, musicMuted:true, sfxMuted:true,
  });
  Object.assign(state.settings.llm, {url:'https://fixture.invalid', model:'mock'});
  let revision = 0;
  const attention = {activation:'active', focus:false, phonePaused:false, busy:false, activity:null, presentation:null};
  const lease = {...attention, leaseId:'im-offline', epoch:1, expiresIn:600};
  const responses: Record<string, unknown> = {
    'GET /api/intro': {phase:'completed', languageConfirmed:true, configurationValid:true},
    'GET /api/onboarding': {stage:'completed', busy:false, generation:0, configured:true},
    'GET /api/meeting': attention,
    'POST /api/meeting/enter': lease,
    'POST /api/meeting/heartbeat': lease,
    'GET /api/life/history': {messages:[], hasMore:false, nextBefore:null},
    'GET /api/tts/voices': {voices:[], portraits:{}},
    'GET /api/resources/status': {asr:{ready:true}, embedding:{state:'ready'}, index:{state:'ready'}},
    'GET /api/extensions/activities': {enabled:{computer:false, browser:false, minecraft:false}},
    'GET /api/computer/access': {available:false},
    'GET /api/computer/status': {desktopAllowed:false, desktopAccessGranted:false, proactive:false, reactions:false},
    'POST /api/vision/capability': {verified:false},
    'GET /api/minecraft/sessions': {sessions:[]},
    'GET /api/memories': [],
    'GET /api/checkpoints': [],
    'GET /api/mods': {mods:mods.map(mod => ({
      version:'1.0.0', kind:'integration', source:mod.id.startsWith('momo.') ? 'official' : 'local',
      platforms:['*'], enabled:true, resources:[], ...mod,
    }))},
    'GET /api/social/accounts/retired/records': {records:[]},
  };

  const context = page.context();
  await context.routeWebSocket('**/*', socket => socket.close());
  await context.route('**/*', route => {
    const request = route.request();
    const {origin, pathname} = new URL(request.url());
    if (origin !== base.origin || pathname.startsWith('/proxy')) return route.abort();
    if (!pathname.startsWith('/api')) return request.method() === 'GET' ? route.continue() : route.abort();
    const key = request.method() + ' ' + pathname;
    if (key === 'GET /api/state')
      return route.fulfill({json:state, headers:{'x-momo-settings-revision':String(revision)}});
    if (key === 'PATCH /api/state') {
      // Opening and closing the phone saves its presentation preference.
      Object.assign(state.settings.general, request.postDataJSON().general);
      return route.fulfill({status:204, headers:{'x-momo-settings-revision':String(++revision)}});
    }
    if (key === 'GET /api/phone/events' || key === 'POST /api/meeting/leave') return route.fulfill({status:204});
    if (key in responses) return route.fulfill({json:responses[key]});
    return route.fulfill({status:404, json:{detail:'Missing offline fixture'}});
  });
}
