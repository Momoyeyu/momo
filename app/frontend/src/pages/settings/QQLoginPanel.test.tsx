import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it,vi} from 'vitest';
import {zh} from '../../i18n/zh';
import type {QQRuntimeState} from '../../services/qqRuntimeClient';
vi.mock('../../i18n',()=>({useT:()=> (key:string)=>key.split('.').reduce<unknown>((value,part)=>(value as Record<string,unknown>)?.[part],zh)??key}));
import QQLoginPanel from './QQLoginPanel';
const idle:QQRuntimeState={provider:'qq',status:'idle',running:false,connected:false,actualSelfId:null,attemptId:null,error:null,executorQuiescent:true,qr:null};
const render=(runtime:QQRuntimeState|null,busy=false,messagingPaused=false,selfNickname?:string)=>renderToStaticMarkup(createElement(QQLoginPanel,{runtime,error:null,busy,pendingAction:null,messagingPaused,selfNickname,onLogin:()=>{},onLogout:()=>{}}));
describe('QQ login exposes only the current lifecycle operation',()=>{
  it('keeps the login action in place and disabled until a reliable status arrives',()=>{
    const html=render(null);expect(html).toMatch(/<button[^>]*disabled=""[^>]*>登录 QQ<\/button>/);expect(html).not.toContain('>退出登录</button>');
  });
  it('offers generic Login for cached idle, without Logout or QR maintenance controls',()=>{
    const html=render(idle);expect(html).toContain('>登录 QQ</button>');
    for(const label of ['退出登录','刷新二维码','重新扫码','取消登录','保存并启用'])expect(html).not.toContain(`>${label}`);
  });
  it('offers only Logout after native login, without an extra confirmation or enable action',()=>{
    const html=render({...idle,status:'connected',running:true,connected:true,actualSelfId:'123456',executorQuiescent:false});
    expect(html).toContain('>退出登录</button>');expect(html).not.toContain('>登录 QQ</button>');expect(html).not.toContain('qq-login-forget-confirm');expect(html).not.toContain('保存并启用');
  });
  it('shows the authenticated QQ nickname as the account name',()=>{
    const connected={...idle,status:'connected' as const,running:true,connected:true,actualSelfId:'123456',executorQuiescent:false};
    expect(render(connected,false,false,'月桃')).toContain('>月桃<');
    expect(render(connected)).not.toContain('123456');
    expect(render(connected,false,false,'123456')).not.toContain('123456');
    expect(render(connected,false,false,'520')).toContain('>520<');
  });
  it('explains how to resume an authenticated account with messaging paused',()=>{
    const html=render({...idle,status:'connected',running:true,connected:true,actualSelfId:'123456',executorQuiescent:false},false,true);
    expect(html).toContain('QQ 已登录，收发暂停');
    expect(html).toContain('退出并重新登录 QQ');
    expect(html).not.toContain('role="switch"');
  });
  it('keeps pending login observable without refresh, cancel or an enabled duplicate login',()=>{
    const html=render({...idle,status:'verifying',running:true,executorQuiescent:false,attemptId:'attempt-1'});
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>正在登录…<\/button>/);
    for(const label of ['退出登录','刷新二维码','重新扫码','取消登录'])expect(html).not.toContain(`>${label}`);
  });
});
