import {useId, useLayoutEffect, useRef, useState, type FormEvent} from 'react';
import type {IMAccount, IMGroup, IMProvider} from '../../../../../contracts/im';
import {useT} from '../../../i18n';
import {clampPage} from '../../../lib/paging';
import {supportsGroups, validId} from '../../../services/imClient';
import Button from '../../../ui/Button';
import Confirm from '../../../ui/Confirm';
import FieldRow from '../../../ui/FieldRow';
import IconButton from '../../../ui/IconButton';
import Modal from '../../../ui/Modal';
import ScopePager from './ScopePager';
import Switch from '../../../ui/Switch';
import type {ApplyChange} from './BotAccount';

type Props = {provider: IMProvider; account: IMAccount; apply: ApplyChange; busy:boolean};

function Owner({provider, account, apply, busy}: Props) {
  const t = useT();
  const id = useId();
  const [editing,setEditing] = useState(false);
  const [remove,setRemove] = useState(false);
  const configured = !!account.ownerPeerIdHint;
  const label = t('im.ownerPeerId');
  const hint = t(provider.id === 'feishu' ? 'im.openIdHint' : 'im.ownerHint');
  const link = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const target = event.currentTarget.querySelector('input')!;
    const ownerPeerId = target.value.trim();
    target.value = '';
    void apply({action:'configure',patch:{ownerPeerId}});
  };
  return <section className="im-owner">
    <h3>{t('im.private')}</h3>
    {configured && !editing ? <FieldRow label={label} hint={hint}>
      <span className="im-bound">{account.ownerPeerIdHint}</span>
      <IconButton label={t('common.edit')} tip={t('common.edit')} icon="edit" disabled={busy} onClick={() => setEditing(true)}/>
      <IconButton label={t('im.unlink')} tip={t('im.unlink')} icon="trash" disabled={busy} danger onClick={() => setRemove(true)}/>
    </FieldRow> : <form onSubmit={link} autoComplete="off">
      <FieldRow htmlFor={id} label={label} hint={hint}>
        <input id={id} required maxLength={200} type="text" autoFocus={editing} spellCheck={false}
          autoCapitalize="off" autoComplete="off" disabled={busy}/>
        {editing && <IconButton icon="close" label={t('common.cancel')} tip={t('common.cancel')} disabled={busy} onClick={() => setEditing(false)}/>}
        <Button type="submit" size="sm" disabled={busy}>{t(editing ? 'common.save' : 'im.link')}</Button>
      </FieldRow>
    </form>}
    {remove && <Confirm title={t('im.unlink')} message={t('im.unlinkConfirm')} danger busy={busy}
      confirmLabel={t('im.unlink')} onCancel={() => setRemove(false)}
      onConfirm={() => void apply({action:'configure',patch:{ownerPeerId:null}}).then(() => setRemove(false))}/>}
  </section>;
}

function GroupEditor({groups, original, busy, onClose, save, provider}: {
  provider: IMProvider;
  groups:IMGroup[]; original?:IMGroup; busy:boolean; onClose:()=>void; save:(next:IMGroup[])=>Promise<boolean>;
}) {
  const id = useId();
  const t = useT();
  const [error,setError] = useState('');
  const feishu = provider.id === 'feishu';
  const title = t(original ? 'im.editGroup' : 'im.addGroup');
  const submit = (event:FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const peerId = String(form.get('peerId')).trim();
    const label = String(form.get('label')).trim();
    const memberIds = String(form.get('members')).split(/\r?\n/u).map(value => value.trim()).filter(Boolean);
    if (!validId(peerId) || !memberIds.length || !memberIds.every(validId)
        || new Set(memberIds).size !== memberIds.length
        || groups.some(item => item !== original && item.peerId === peerId)) {
      setError('im.groupError');return;
    }
    const group = {peerId,label,memberIds};
    const next = original ? groups.map(item => item === original ? group : item) : [...groups,group];
    if (memberIds.length > 200 || next.length > 100 || next.reduce((sum,item) => sum + item.memberIds.length,0) > 1000) {
      setError('im.limit');return;
    }
    void save(next).then(done => { if (!done) setError('social.saveError'); });
  };
  return <Modal onClose={() => { if (!busy) onClose(); }} label={title} className="im-editor">
    <form onSubmit={submit} autoComplete="off" onChange={() => setError('')}>
      <h3>{title}</h3>
      <FieldRow label={t('im.groupId')} htmlFor={id+'group'} hint={feishu ? t('im.groupHint') : undefined}>
        <input id={id+'group'} name="peerId" data-dialog-focus="" required defaultValue={original?.peerId}
          maxLength={200} spellCheck={false} disabled={busy} autoCapitalize="off"/>
      </FieldRow>
      <FieldRow label={t('im.groupLabel')} htmlFor={id+'label'}>
        <input id={id+'label'} name="label" defaultValue={original?.label} maxLength={80} disabled={busy}/>
      </FieldRow>
      <FieldRow label={t('im.members')} htmlFor={id+'members'} hint={t(feishu ? 'im.openIds' : 'im.membersHint')} top>
        <textarea id={id+'members'} name="members" required defaultValue={original?.memberIds.join('\n')}
          rows={4} spellCheck={false} autoCapitalize="off" disabled={busy}/>
      </FieldRow>
      {error && <p role="alert" className="social-error">{t(error)}</p>}
      <div className="im-actions">
        <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>{t('common.cancel')}</Button>
        <Button type="submit" size="sm" disabled={busy}>{t('common.save')}</Button>
      </div>
    </form>
  </Modal>;
}

const pageSize = 5;
function Groups({provider, account, apply, busy}:Props) {
  const t = useT();
  const groups = account.groupAllowlist;
  const [dialog,setDialog] = useState<{revision:number; action:'edit'|'remove'; peer?:string}>();
  const current = dialog?.revision === account.policyRevision ? dialog : undefined;
  const selected = groups.find(group => group.peerId === current?.peer);
  const open = (action:'edit'|'remove', peer?:string) =>
    setDialog({action,peer,revision:account.policyRevision});
  const close = () => setDialog(undefined);
  const list = useRef<HTMLUListElement>(null);
  const focus = useRef<number | null>(null);
  const [index,setIndex] = useState(0);
  const {page,pages} = clampPage(index,groups.length,pageSize);
  useLayoutEffect(() => {
    if (dialog && !current) close();
    if (focus.current === null || current || busy) return;
    const target = list.current?.children[focus.current % pageSize]?.querySelector('button')
      ?? list.current?.parentElement?.querySelector<HTMLButtonElement>('.im-section-heading button');
    focus.current = null;
    target?.focus();
  },[current,dialog,busy,page,groups]);
  const save = async (groupAllowlist:IMGroup[]) => {
    const position = selected ? groups.indexOf(selected) : groupAllowlist.length - 1;
    const done = await apply({action:'configure',patch:{
      groupAllowlist,...(!groupAllowlist.length && {permissions:{groups:false}}),
    }});
    if (done) {
      const index = Math.max(0, Math.min(position, groupAllowlist.length - 1));
      focus.current = index;
      setIndex(Math.floor(index / pageSize));
      close();
    }
    return done;
  };
  return <section>
    <FieldRow label={t('im.directOnly')} hint={t('im.directHint')}>
      <Switch title={t('im.directOnly')} on={account.permissions.groups}
        disabled={busy || (!account.permissions.groups && !groups.length)}
        onChange={value => void apply({action:'configure',patch:{permissions:{groups:value}}})}/>
    </FieldRow>
    <div className="im-section-heading">
      <h3>{t('im.groupTitle')}</h3>
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => open('edit')}>{t('im.addGroup')}</Button>
    </div>
    {!groups.length && <p className="im-empty">{t('im.emptyGroups')}</p>}
    <ul ref={list} className="im-groups">
      {groups.slice(page*pageSize,(page+1)*pageSize).map(group =>
        <li key={group.peerId}>
          <bdi>{group.label || group.peerId}</bdi>
          <span>{t('im.membersCount',{n:String(group.memberIds.length)})}</span>
          <IconButton icon="edit" disabled={busy} label={t('im.editGroup')+' · '+(group.label || group.peerId)}
            tip={t('im.editGroup')} onClick={() => open('edit',group.peerId)}/>
          <IconButton icon="trash" disabled={busy} danger label={t('im.removeGroup')+' · '+(group.label || group.peerId)}
            tip={t('im.removeGroup')} onClick={() => open('remove',group.peerId)}/>
        </li>
      )}
    </ul>
    <ScopePager label={t('im.groupTitle')} page={page} pages={pages} onChange={setIndex}/>
    {current?.action === 'edit' && <GroupEditor provider={provider} groups={groups} busy={busy} original={selected}
      onClose={close} save={save}/>}
    {current?.action === 'remove' && selected && <Confirm title={t('im.removeGroup')}
      subject={selected.label || selected.peerId} danger message={t('im.removeConfirm')} busy={busy}
      confirmLabel={t('im.removeGroup')} onCancel={close}
      onConfirm={() => void save(groups.filter(group => group.peerId !== selected.peerId)).then(close)}/>}
  </section>;
}

export default function BotPermissions(props:Props) {
  return <div className="im-permissions">
    {props.provider.fields.includes('ownerPeerId') && <Owner key={props.account.policyRevision} {...props}/>}
    {supportsGroups(props.provider) && <Groups {...props}/>}
  </div>;
}
