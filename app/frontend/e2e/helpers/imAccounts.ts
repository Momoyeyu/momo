import {readFileSync} from 'node:fs';
import type {Page} from '@playwright/test';
import type {IMAccount, IMGroup, IMProvider, IMRecord} from '../../../contracts/im';

type Call = {method:string; provider:string; action:string; accountId?:string};
type Fields = Record<string, unknown>;
const object = (v:unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (v:Fields, ...keys:string[]) => Object.keys(v).every(k => keys.includes(k));
const id = (v:unknown) => typeof v === 'string' && v.length > 0 && v.length <= 200 &&
  v.trim() === v && !/[\x00-\x1f\x7f]/.test(v);

function groups(value:unknown): value is IMGroup[] {
  if (!Array.isArray(value) || value.length > 100) return false;
  let members = 0;
  const peers = new Set<unknown>();
  for (const group of value) {
    if (!object(group) || !only(group,'peerId','label','memberIds') || !id(group.peerId) || peers.has(group.peerId)) return false;
    peers.add(group.peerId);
    const {label, memberIds} = group;
    if (label !== undefined && (typeof label !== 'string' || label.length > 80 || /[\x00-\x1f\x7f]/.test(label))) return false;
    if (!Array.isArray(memberIds) || !memberIds.length || memberIds.length > 200 ||
      !memberIds.every(id) || new Set(memberIds).size !== memberIds.length) return false;
    members += memberIds.length;
  }
  return members <= 1000;
}

/** Frontend-only fixture. Keep write-only identifiers and credentials out of snapshots and call logs. */
export async function installImAccounts(page:Page, {configured=true, multiple=false}={}) {
  const {social, records:{records}}: {
    social:{providers:IMProvider[]; accounts:IMAccount[]}; records:{records:IMRecord[]};
  } = JSON.parse(readFileSync(new URL('../../../contracts/im.mock.json', import.meta.url),'utf8'));
  const {providers, accounts} = social;
  const sample = structuredClone(accounts[0]);
  providers.push({...providers[0], id:'text', name:'Text', modId:'test.text', pluginId:'test-text',
    auth:'none', fields:['selfId','ownerPeerId'], capabilities:{receive:true, reply:true}});
  if (!configured) accounts.length = records.length = 0;
  else if (multiple) accounts.push({...structuredClone(sample), accountId:'app2', slotNumber:2,accountLabel:'••••2',appIdHint:'••••2',
    status:'disconnected', enabled:false, permissions:{...sample.permissions, groups:false}, groupAllowlist:[]});
  let nextSlot = accounts.length + 1;
  const calls: Call[] = [];
  const origin = new URL(process.env.MOMO_E2E_BASE_URL!).origin;
  const path = /^\/api\/social\/accounts(?:\/([\w-]+)(?:\/([\w-]+))?)?$/;
  await page.route(url => url.origin === origin && path.test(url.pathname), route => {
    const request = route.request(), method = request.method(), url = new URL(request.url());
    const [,provider='',tail] = path.exec(url.pathname)!;
    const reject = (status=422, code='CONFIG') => route.fulfill({status, json:{code}});
    if (!provider && method === 'GET') {
      calls.push({method, provider, action:'accounts'});
      return url.search ? reject() : route.fulfill({json:social});
    }
    const spec = providers.find(p => p.id === provider);
    const action = tail ?? 'configure';
    const expected = !tail ? 'PUT' : tail === 'records' ? 'GET' :
      ['credentials','connect','disconnect','reconcile'].includes(tail) ? 'POST' : undefined;
    if (!spec || method !== expected) return route.fallback();
    let body:unknown = {};
    try { if (method !== 'GET') body = request.postDataJSON(); } catch { return reject(); }
    if (!object(body)) return reject();
    const slot = action === 'records' ? url.searchParams.get('accountId') : body.accountId;
    let account = accounts.find(a => a.provider === provider && a.accountId === slot);
    calls.push({method, provider, action, ...(account && {accountId:account.accountId})});
    const history = () => records.filter(row => row.accountId === account?.accountId);
    if (action === 'records') return account && url.searchParams.size === 1
      ? route.fulfill({json:{records:history()}}) : reject();
    const first = action === 'credentials' && !('accountId' in body);
    if (url.search) return reject();
    if (first ? body.policyRevision !== 0 : !account || body.policyRevision !== account.policyRevision)
      return reject(409,'STALE_CONFIG');
    const selection = ['accountId','policyRevision'];
    if (action === 'credentials') {
      const clear = body.clear === true;
      if (clear) {
        if (!account || !only(body,...selection,'clear')) return reject();
      } else if (!only(body,...selection,'appId','tenantId','selfId','appSecret') ||
        ['appId','tenantId','selfId'].some(key => !spec.fields.some(field => field === key) ? key in body :
            key === 'selfId' && spec.auth === 'appSecret' && !(key in body) ? false : !id(body[key])) ||
        (spec.auth === 'none' ? 'appSecret' in body :
          typeof body.appSecret !== 'string' || !body.appSecret.trim() || body.appSecret.length > 4096)) return reject();
      if (!account) {
        while (accounts.some(a => a.accountId === 'app'+nextSlot)) nextSlot++;
        account = {...structuredClone(sample), id:provider, provider, name:spec.name,
          slotNumber:nextSlot,accountId:'app'+nextSlot++, policyRevision:0};
        accounts.push(account);
      }
      Object.assign(account, {configured:!clear, hasCredential:!clear && spec.auth === 'appSecret',
        enabled:false, status:'disconnected', groupAllowlist:[], ownerPeerIdHint:undefined, code:undefined,
        accountLabel:clear ? undefined : spec.auth === 'none' ? sample.selfIdHint : sample.appIdHint,
        appIdHint:!clear && spec.fields.includes('appId') ? sample.appIdHint : undefined,
        tenantIdHint:!clear && spec.fields.includes('tenantId') ? sample.tenantIdHint : undefined,
        selfIdHint:!clear && spec.fields.includes('selfId') ? sample.selfIdHint : undefined});
      account.permissions.groups = false;
    } else if (!account) return reject();
    else if (action === 'reconcile') {
      const record = history().find(row => row.commandId === body.commandId);
      if (!only(body,...selection,'commandId','outcome') || body.outcome !== 'closed_unknown') return reject();
      if (record?.status !== 'unknown' || !record.executorQuiescent) return reject(409,'OUTCOME_UNKNOWN');
      record.status = 'closed_unknown';
      return route.fulfill({json:{records:history()}});
    } else if (action === 'configure') {
      const {ownerPeerId, permissions, groupAllowlist} = body;
      if (!account.configured || !only(body,...selection,'ownerPeerId','permissions','groupAllowlist')) return reject();
      if (ownerPeerId !== undefined && ownerPeerId !== null && !id(ownerPeerId)) return reject();
      if ((permissions || groupAllowlist) && !(spec.capabilities.groups && spec.capabilities.directMention)) return reject();
      if (permissions !== undefined && (!object(permissions) || !only(permissions,'groups') || typeof permissions.groups !== 'boolean')) return reject();
      if (groupAllowlist !== undefined && !groups(groupAllowlist)) return reject();
      if (ownerPeerId !== undefined) account.ownerPeerIdHint = ownerPeerId === null ? undefined : sample.ownerPeerIdHint;
      if (permissions) account.permissions.groups = permissions.groups === true;
      if (groupAllowlist) account.groupAllowlist = structuredClone(groupAllowlist);
    } else {
      if (!only(body,...selection)) return reject();
      const connect = action === 'connect';
      if (connect && (!account.configured || !account.ownerPeerIdHint || (spec.auth === 'appSecret' && !account.hasCredential)))
        return reject(409,'PERMISSION_DENIED');
      account.enabled = connect;
      account.status = connect ? 'connected' : 'disconnected';
    }
    account.policyRevision++;
    return route.fulfill({json:account});
  });
  return {accounts, calls, records, providers};
}
