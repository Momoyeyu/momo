import {command, withQuery, type Address} from '../../../contracts/commands';
import type {IMAccount, IMCode, IMConfigure, IMCredentials, IMGroup, IMProvider, IMRecord,
  IMReconcile, IMRegistration, IMSelection} from '../../../contracts/im';
import {jsonBody} from './http';
import {runtimeFetch} from './runtime';
import {zh} from '../i18n/zh';
import {registrationHint} from '../lib/socialDisplay';

type ObjectValue = Record<string,unknown>;
const object = (value: unknown): value is ObjectValue =>
  !!value && typeof value === 'object' && !Array.isArray(value);
export const validId = (value: unknown): value is string =>
  typeof value === 'string' && !!value && value.trim() === value && value.length <= 200 &&
  !/[\x00-\x1f\x7f]/.test(value);
const slot = (account: IMSelection): IMSelection => ({
  accountId:account.accountId, policyRevision:account.policyRevision,
});

const knownFields:Record<IMProvider['fields'][number],true> = {
  appId:true, tenantId:true, selfId:true, ownerPeerId:true,
};

/** No endpoint, script, translated HTML or arbitrary form controls come from a mod. */
export function botProvider(providers: unknown[], modId: string): IMProvider | undefined {
  const matches = providers.filter(value => object(value) && value.modId === modId);
  const provider = matches[0];
  if (matches.length !== 1 || !object(provider) || provider.kind !== 'bot' || provider.version !== 1
      || !validId(provider.id) || !/^[\w.-]+$/.test(provider.id) || ['.', '..', 'retired', 'qq'].includes(provider.id)
      || !validId(provider.name) || !validId(provider.pluginId)
      || !Array.isArray(provider.fields) || provider.fields.some(key => typeof key !== 'string' || !Object.hasOwn(knownFields,key))
      || new Set(provider.fields).size !== provider.fields.length
      || (provider.auth !== 'appSecret' && provider.auth !== 'none')
      || (provider.auth === 'appSecret' && (!provider.fields.includes('appId') || !provider.fields.includes('tenantId')))
      || !object(provider.capabilities) || provider.capabilities.receive !== true || provider.capabilities.reply !== true
      || providers.some(p => p !== provider && object(p) && p.id === provider.id)) return undefined;
  return provider as unknown as IMProvider;
}

export function supportsGroups(provider: IMProvider) {
  return provider.capabilities.groups === true && provider.capabilities.directMention === true;
}

function checkedGroups(groups: IMGroup[]): IMGroup[] {
  return groups.map(({peerId,label,memberIds}) => ({peerId,label,memberIds:[...memberIds]}));
}

// Only the server's masked hints belong in a public model. A malformed response must
// never silently move the editor or its record list to a different local account.
export function readBotAccount(value: unknown, provider: string, selection?: IMSelection): IMAccount {
  if (!object(value) || value.provider !== provider || !validId(value.accountId)
      || typeof value.policyRevision !== 'number' || !Number.isSafeInteger(value.policyRevision)
      || value.policyRevision < 0 || !object(value.permissions) || !Array.isArray(value.groupAllowlist)
      || (selection && (value.accountId !== selection.accountId || value.policyRevision < selection.policyRevision))) {
    throw new IMError('STALE_CONFIG');
  }
  const account = value as unknown as IMAccount;
  const {id,accountId,policyRevision,name,status,code,permissions} = account;
  return {
    provider,id,accountId,name,policyRevision,status,code,
    slotNumber:account.slotNumber, accountLabel:registrationHint(account.accountLabel),
    configured:account.configured === true, enabled:account.enabled === true,
    hasCredential:account.hasCredential === true, appIdHint:registrationHint(account.appIdHint),
    tenantIdHint:registrationHint(account.tenantIdHint), selfIdHint:registrationHint(account.selfIdHint), ownerPeerIdHint:registrationHint(account.ownerPeerIdHint),
    permissions:{receive:permissions.receive === true,reply:permissions.reply === true,groups:permissions.groups === true},
    groupAllowlist:checkedGroups(account.groupAllowlist),
  };
}

export class IMError extends Error {
  constructor(readonly code?: IMCode) { super('Messaging action failed'); }
}

export function imErrorKey(code?: string): string {
  return code && /^[A-Z_]{1,30}$/.test(code) && Object.hasOwn(errors,code)
    ? 'im.errors.' + code : 'social.actionError';
}

// The dictionary is also the closed list of safe status codes.
const errors = zh.im.errors satisfies Record<IMCode, string>;

async function request(target: Address, init: RequestInit): Promise<unknown> {
  const response = await runtimeFetch(target, {...init,cache:'no-store'});
  if (response.ok) return response.json();
  const error:unknown = await response.json().catch(() => null);
  const detail = object(error) && object(error.detail) ? error.detail : error;
  const code = object(detail) && typeof detail.code === 'string' && Object.hasOwn(errors,detail.code)
    ? detail.code as IMCode : undefined;
  throw new IMError(code ?? (response.status === 409 ? 'STALE_CONFIG' : undefined));
}

type Registration = Omit<IMRegistration,keyof IMSelection>;
export type IMChange =
  | {action:'register'; values:Registration}
  | {action:'clear' | 'connect' | 'disconnect'}
  | {action:'configure'; patch:Omit<IMConfigure,keyof IMSelection>};

export async function changeBot(provider: IMProvider, account: IMAccount | undefined,
    change: IMChange): Promise<IMAccount> {
  if (account && account.provider !== provider.id) throw new IMError('STALE_CONFIG');
  const selection = account && slot(account);
  const submit = async (operation: Address, body: IMCredentials | IMConfigure | IMSelection) =>
    readBotAccount(await request(operation,jsonBody(body)),provider.id,selection);
  if (change.action === 'register') {
    const {appId, tenantId, selfId, appSecret} = change.values;
    for (const field of provider.fields) {
      if (field === 'ownerPeerId' || (field === 'selfId' && !selfId && provider.auth === 'appSecret')) continue;
      if (!validId(change.values[field])) throw new IMError('CONFIG');
    }
    if (provider.auth === 'appSecret' && (!appSecret?.trim() || appSecret.length > 4096)) throw new IMError('CONFIG');
    const values: IMCredentials = {
      ...(selection ?? {policyRevision:0}),
      ...(provider.fields.includes('appId') && {appId}),
      ...(provider.fields.includes('tenantId') && {tenantId}),
      ...(selfId && provider.fields.includes('selfId') && {selfId}),
      ...(provider.auth === 'appSecret' && {appSecret}),
    };
    return submit(command('social.credentials',provider.id),values);
  }
  if (!selection) throw new IMError('CONFIG');
  if (change.action === 'clear') return submit(command('social.credentials',provider.id),{...selection,clear:true});
  if (change.action === 'configure') {
    const {ownerPeerId,permissions,groupAllowlist} = change.patch;
    if ((permissions || groupAllowlist) && !supportsGroups(provider)) throw new IMError('UNSUPPORTED');
    if (ownerPeerId !== undefined && !provider.fields.includes('ownerPeerId')) throw new IMError('UNSUPPORTED');
    if (ownerPeerId != null && !validId(ownerPeerId)) throw new IMError('CONFIG');
    const values:IMConfigure = {...selection, ownerPeerId,
      permissions:permissions && {groups:permissions.groups},
      groupAllowlist:groupAllowlist && checkedGroups(groupAllowlist)};
    return submit(command('social.configure',provider.id),values);
  }
  return submit(command(change.action === 'connect' ? 'social.connect' : 'social.disconnect',provider.id),selection);
}

export async function botRecords(provider: string, accountId: string, signal: AbortSignal): Promise<IMRecord[]> {
  const target = withQuery(command('social.records',provider),new URLSearchParams({accountId}));
  const result = await request(target,{signal});
  if (!object(result) || !Array.isArray(result.records) || result.records.some(row =>
      !object(row) || row.accountId !== accountId || !validId(row.commandId))) throw new IMError('STALE_CONFIG');
  return result.records;
}

export async function closeUnknown(account: IMAccount, record: IMRecord) {
  if (record.accountId !== account.accountId || record.status !== 'unknown' || record.executorQuiescent !== true)
    throw new IMError('OUTCOME_UNKNOWN');
  const values:IMReconcile = {...slot(account),commandId:record.commandId,outcome:'closed_unknown'};
  await request(command('social.reconcile',account.provider),jsonBody(values));
}
