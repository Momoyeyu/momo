import {useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore} from 'react';
import {getChatEngine, loadTranscript} from '../chat/engineInstance';
import {synchronizeMeetingHistory, type MeetingHistoryProjection} from '../features/meeting/history';
import {openBookmarks} from '../features/meeting/bookmarks';
import {useMinecraftDecisions} from '../features/minecraft/useMinecraftDecisions';
import {desktopWindowAvailable, setDesktopMode, type DesktopWindowState} from '../services/desktopWindow';
import {useActivities} from '../services/extensionActivities';
import {historyPage} from '../services/lifeClient';
import {enterMeeting, leaveMeeting, meetingIdentity, meetingSnapshot, storedMeetingIdentity, subscribeMeeting, watchAttention} from '../services/meetingClient';
import {useMinecraftControlGeneration} from '../services/minecraftClient';
import type {Route} from '../router';

const historyProjection: MeetingHistoryProjection = {
  read: signal => historyPage(undefined, AbortSignal.any([signal, AbortSignal.timeout(5000)])),
  currentLease: () => meetingIdentity()?.leaseId,
  isIdle: () => getChatEngine().status === 'idle',
  present: loadTranscript,
};

function sendGameDecision(generation: number) {
  getChatEngine().sendGameDecision(generation);
}

export function useMeetingSession(route: Route, ready: boolean, desktopMode: DesktopWindowState['mode'], introComplete: boolean) {
  const meeting = useSyncExternalStore(subscribeMeeting,meetingSnapshot);
  const [syncedLease,setSyncedLease]=useState<string|null>(null);
  const [historyFailed,setHistoryFailed]=useState(false);
  const [historyRetry,setHistoryRetry]=useState(0);
  const activeLease=meeting.state === "active" ? meeting.lease?.leaseId ?? null : null;
  useLayoutEffect(() => activeLease ? openBookmarks() : undefined, [activeLease]);
  const historyReady=activeLease!==null && syncedLease===activeLease;
  const attentionFault=meeting.state==='active' && meeting.attention.activation==='fault';
  const meetingReady = route !== "chat" || meeting.state === "active" && historyReady && !attentionFault;
  // Chat owns its animated entry. A settings-only reload has no Chat instance
  // to suspend presentation, so the meeting owner also closes that view gate.
  useLayoutEffect(()=>{
    if(route!=='chat'||!ready||!meetingReady)getChatEngine().setSceneActive(false);
  },[route,ready,meetingReady]);
  const activities=useActivities();
  const gameGeneration=useMinecraftControlGeneration();
  const followedGame=useRef<number|null>(null);
  useEffect(()=>{
    if(route!=='chat'||!meetingReady||!activities.minecraft||!desktopWindowAvailable()||gameGeneration===null)return;
    if(followedGame.current===gameGeneration)return;
    followedGame.current=gameGeneration;
    if(desktopMode==='chat')void setDesktopMode('pet').catch(()=>{});
  },[route,meetingReady,activities.minecraft,gameGeneration,desktopMode]);
  useMinecraftDecisions(route!=='title'&&historyReady&&!attentionFault&&
    introComplete&&activities.minecraft, sendGameDecision);
  useEffect(()=>{
    if(!activeLease){setSyncedLease(null);setHistoryFailed(false);return;}
    const request=new AbortController();
    setHistoryFailed(false);
    void synchronizeMeetingHistory(activeLease, request.signal, historyProjection).then(current => {
      if (current && !request.signal.aborted) setSyncedLease(activeLease);
    }).catch(() => { if (!request.signal.aborted) setHistoryFailed(true); });
    return()=>request.abort();
  },[activeLease,historyRetry]);
  useEffect(() => {
    if (route === "title") {
      void leaveMeeting(getChatEngine().finishMeeting());
    } else if (meetingSnapshot().state !== "idle") {
      // A subpage never boots another meeting or masks an explicit recovery action.
    } else if (storedMeetingIdentity()) {
      void enterMeeting(true).then(() => {if (location.hash.replace(/^#\/?/,"") === "title") void leaveMeeting(getChatEngine().finishMeeting());}).catch(() => {});
    } else if (route === "chat") {
      location.replace('#/title');
    }
  },[route]);
  useEffect(() => activeLease ? watchAttention() : undefined, [activeLease]);
  useEffect(() => {
    if (meeting.state === "failed" || attentionFault) {getChatEngine().interrupt();getChatEngine().suspendMic();}
  },[meeting.state,attentionFault]);
  const retry = () => {
    if (historyFailed && meetingIdentity()) setHistoryRetry(value => value + 1);
    else void enterMeeting().catch(() => {});
  };
  return {meeting, activeLease, meetingReady, attentionFault, historyFailed, retry};
}
