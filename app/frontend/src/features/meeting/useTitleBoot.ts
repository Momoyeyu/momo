import {introSnapshot,verifyIntro} from "../../services/introClient";
import {useLayoutEffect,useRef,useState} from "react";
import {enterMeeting,leaveMeeting,meetingSnapshot} from "../../services/meetingClient";
import {warmVoice} from "../../services/ttsWarmup";
import {getChatEngine} from "../../chat/engineInstance";
import {currentRoute, navigate} from '../../router';

export function useTitleBoot(active: boolean) {
  const [starting,setStarting]=useState(false);
  const [failed,setFailed]=useState(false);
  const bootAttempt = useRef<{cancelled:boolean;entering:boolean}|null>(null);
  useLayoutEffect(() => {
    if (!active) return;
    return () => {
      const attempt = bootAttempt.current;
      if (!attempt) return;
      attempt.cancelled = true;
      // The meeting client releases a superseded lease when Enter responds.
      if (attempt.entering) void leaveMeeting();
    };
  }, [active]);
  const boot = async () => {
    if (!active || bootAttempt.current || currentRoute() !== 'title') return;
    const attempt = {cancelled:false,entering:false};
    bootAttempt.current = attempt;
    const stillOnTitle = () => !attempt.cancelled && currentRoute() === 'title';
    setStarting(true);
    setFailed(false);
    try {
      if (introSnapshot().data?.phase !== 'completed') await verifyIntro();
      if (!stillOnTitle()) return;
      await leaveMeeting(getChatEngine().finishMeeting());
      if (!stillOnTitle()) return;
      attempt.entering = true;
      const lease = await enterMeeting();
      if (!stillOnTitle()) {
        if (meetingSnapshot().lease?.leaseId === lease.leaseId) await leaveMeeting();
        return;
      }
      if (!getChatEngine().muted) warmVoice();
      navigate('chat','boot');
    } catch {
      // During setup the guide already shows which check failed and how to retry.
      if (stillOnTitle() && !introSnapshot().error) setFailed(true);
    } finally {
      bootAttempt.current = null;
      setStarting(false);
    }
  };
  const error = failed ? (meetingSnapshot().reason === 'owned' ? 'meeting.ownerUnavailable' : 'meeting.unavailable') : null;
  return {starting, boot, error};
}
