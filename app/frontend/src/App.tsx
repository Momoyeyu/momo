import {getStage} from './stage/stage';
import {RoomLighting} from "./stage/RoomLighting";
import {desktopWindowAvailable,useDesktopWindowBridge,setDesktopMode} from './services/desktopWindow';
import './styles/desktop-pet.css';
import {registerPhoneApp} from './phone/registry';
import {builtinPhoneApps} from './phone/builtinApps';
import {qqPhoneApp} from './phone/qqApp';
import {musicDirector} from './audio/director';
import {useIntro} from './services/introClient';
import {bindScreenReaction} from './services/computerClient';
import {bindDesktopHandoff} from './services/desktopHandoff';
import {ambient} from './audio/ambient';
import DesktopStageMatte from "./components/DesktopStageMatte";
import WindowGrip from "./components/WindowGrip";
import AppPermissions from './components/AppPermissions';
import {useMeetingSession} from './shell/useMeetingSession';
import {MeetingGate} from './features/meeting/MeetingGate';
import {getChatEngine} from "./chat/engineInstance";
import {MeetingDraft} from "./chat/MeetingDraft";
import {useT} from "./i18n";
import TooltipLayer from "./ui/TooltipLayer";
import IntroGuide from "./components/IntroGuide";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import StageCanvas from "./stage/StageCanvas";
import {renderRoute} from './shell/renderRoute';
import GridBackdrop from "./components/GridBackdrop";
import ChatEntryTransition from "./components/ChatEntryTransition";
import GlassReturn from "./effects/GlassReturn";
import {paceSettingsBloom} from "./effects/settingsBloom";
import {captureStage,prepareTitle} from "./effects/captureStage";
import { blobForward, chatBurnClips } from "./lib/blobMask";
import { setRopeFrom } from "./lib/ropeAngle";
import { consumeBoot,currentRoute,navigate,useRoute, type Route } from "./router";
import { getSettings, subscribe } from "./lib/store";

// Boot uses ink/ASCII; chat's Home fractures the captured scene. Subpages keep RoPE.
const BLOOM_MS = 560; // RoPE 页之间的边缘漫开
const RIPPLE_MS = 1000; // 涟漪散尽（特效层生命周期）
// 每个页面一个坐标系角度（RoPE）。**按层级单调递增**：
//   title(根, 0) < chat(15) < settings(40) < backlog(110)
// 角度增大 = 层级变深；顺时针（角度+）是往深走，逆时针是往浅走。
// settings 内部 tab 再叠加 +70/tab（越往右越深）。
const ROUTE_ANGLE: Record<Route, number> = {
  title: 0,
  chat: 15,
  settings: 40,
  backlog: 110,
};

interface PageEntry {
  id: number;
  route: Route;
  leaving?: boolean;
  resumeChat?: boolean;
  titleEntry?: boolean;
}

export default function App({ready, onPrepared}: {ready: boolean; onPrepared: () => void}) {
  const route = useRoute();
  const desktopWindow=useDesktopWindowBridge();
  const general=useSyncExternalStore(subscribe,getSettings).general;
  useLayoutEffect(()=>{
    document.documentElement.classList.toggle('desktop-pet',desktopWindow.mode==='pet');
    document.documentElement.classList.toggle('desktop-shell',desktopWindowAvailable());
    document.documentElement.classList.toggle('desktop-fullscreen',desktopWindow.fullscreen===true);
    getStage().setCloseUp(desktopWindow.mode==='pet'?general.petCloseUp===true:general.chatCloseUp!==false);
    return()=>{document.documentElement.classList.remove('desktop-pet','desktop-shell','desktop-fullscreen');};
  },[desktopWindow.mode,desktopWindow.fullscreen,general.petCloseUp,general.chatCloseUp]);
  useLayoutEffect(()=>{
    const root=document.documentElement,panel=desktopWindow.panel;
    root.classList.toggle('pet-panel-open',desktopWindow.mode==='pet'&&!!panel&&panel.width>=220);
    root.style.setProperty('--pet-scene-width',panel?`${panel.petWidth}px`:'100vw');
    root.style.setProperty('--pet-panel-width',`${panel?.width??0}px`);
  },[desktopWindow.panel,desktopWindow.mode]);
  useEffect(()=>{if(desktopWindow.mode==='pet'&&route!=='chat')void setDesktopMode('chat').catch(()=>{});},[desktopWindow.mode,route]);
  const audioIntro=useIntro().data?.phase;
  const [accessReady,setAccessReady]=useState(!window.momoDesktop);
  const [desktopGuideVisible,setDesktopGuideVisible]=useState(false);
  useEffect(() => bindScreenReaction(generation => getChatEngine().sendScreenReaction(generation)), []);
  useEffect(() => bindDesktopHandoff(() => getChatEngine().handBackDesktop()), []);
  useEffect(()=>ambient.install(),[]);
  useEffect(()=>{
    const unregister = [...builtinPhoneApps, qqPhoneApp].map(registerPhoneApp);
    return () => unregister.forEach(remove => remove());
  },[]);
  useEffect(()=>{const sync=()=>ambient.configure(getSettings().general);sync();return subscribe(sync);},[]);
  useEffect(()=>{musicDirector.page(route,!!audioIntro&&['naming','memory','return_title','celebration'].includes(audioIntro));},[route,audioIntro]);
  const t = useT();
  const {meeting, activeLease, meetingReady, historyFailed, attentionFault, retry} =
    useMeetingSession(route, ready, desktopWindow.mode, audioIntro === 'completed');
  const showMeetingGate = route === 'chat' && (!meetingReady || historyFailed);
  const [sceneReady, setSceneReady] = useState(false);
  const scenePrepared = useCallback(() => setSceneReady(true), []);
  useEffect(() => {
    if (ready || !accessReady || (route === 'chat' && !sceneReady)) return;
    // Commit and paint the incoming scene under the opaque startup layer first.
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => { secondFrame = requestAnimationFrame(onPrepared); });
    const deadline = window.setTimeout(onPrepared, 120); // Background windows may pause RAF.
    return () => { cancelAnimationFrame(firstFrame); cancelAnimationFrame(secondFrame); clearTimeout(deadline); };
  }, [ready, accessReady, route, sceneReady, onPrepared]);
  // 页面栈：换页时旧页不立即卸载，而是留在栈里淡出后再移除——
  // 这样"化开"的是真正的旧页实例（状态也还在），不是重挂一份复制品。
  const [stack, setStack] = useState<PageEntry[]>([{ id: 0, route }]);
  // front = 新页正在从落点向外"漫开"（临时盖上不规则遮罩）。
  const [front, setFront] = useState(false);
  const transitionLayer = useRef<HTMLDivElement>(null);
  const settingsOpened = useRef(false);
  const frontId = front ? stack.at(-1)?.id : undefined;
  const returningToChat = front && stack.at(-1)?.resumeChat === true;
  // rev = 往回走（层级向上）：洞口收拢、涟漪向内
  const [rev, setRev] = useState(false);
  // booting = 标题页启动的入戏转场尚未完成。
  const [booting, setBooting] = useState(false);
  const [fx, setFx] = useState(false);
  const [entry, setEntry] = useState<number | null>(null);
  const [exitFrame,setExitFrame]=useState<HTMLCanvasElement|null>(null);
  const [exitScene,setExitScene]=useState<{seed:number;start:number}|null>(null);
  const [capturing,setCapturing]=useState(false);
  const stageRef=useRef<HTMLDivElement>(null),captureToken=useRef(0),capturePending=useRef(false);
  const curRef = useRef<Route>(route);
  const seq = useRef(1);
  // 访问历史：判断"这一次是往里走还是往回走"。返回目标若正好是上一页，
  // 就当作回退（洞口收拢）；否则当作深入（洞口长开）。
  // 层级本身：title 是根，chat / settings 挂在 title 下，
  // backlog 挂在 chat 下——回退按钮都指向各自父级，所以历史栈足够判定。
  const histRef = useRef<Route[]>([route]);

  useEffect(()=>()=>{captureToken.current++;},[]);
  useEffect(()=>()=>{if(exitFrame){exitFrame.width=0;exitFrame.height=0;}},[exitFrame]);
  // A newer hash is visible before hashchange updates React's committed route.
  const stillInChat = () => curRef.current === "chat" && currentRoute() === "chat";
  const home=async()=>{
    if(!stillInChat()||capturePending.current)return;
    if(matchMedia('(prefers-reduced-motion: reduce)').matches||document.hidden||!stageRef.current){navigate('title');return;}
    const token=++captureToken.current;capturePending.current=true;setCapturing(true);
    const seed = crypto.getRandomValues(new Uint32Array(1))[0];
    // Mount cancellation handlers immediately, also while WebKit prepares its frame.
    setExitScene({seed, start:performance.now()});
    const title=prepareTitle();
    const frame=await captureStage(stageRef.current);
    // Decoding is only a visual optimization; unavailable art cannot block Home.
    if(token===captureToken.current && stillInChat()){
      await Promise.race([title,new Promise(resolve=>setTimeout(resolve,120))]);
    }
    if(token!==captureToken.current || !stillInChat()){
      if(frame){frame.width=0;frame.height=0;}
      if(token===captureToken.current){
        capturePending.current=false;setCapturing(false);setExitScene(null);
      }
      return;
    }
    capturePending.current=false;
    setCapturing(false);
    setExitFrame(frame);
    if (!frame) setExitScene(null);
    // The native capture kept the overlay clear. Give it the full crack sequence.
    else if (window.momoDesktop?.snapshotStage) setExitScene({seed, start:performance.now()});
    navigate('title');
  };

  // 对话框不透明度 → CSS 变量，保存后即时生效。
  useEffect(() => {
    const apply = (): void => {
      document.documentElement.lang = getSettings().general.lang === "zh" ? "zh-CN" : getSettings().general.lang;
      document.documentElement.style.setProperty(
        "--dialog-alpha",
        String(getSettings().general.dialogOpacity / 100),
      );
    };
    apply();
    return subscribe(apply);
  }, []);

  useLayoutEffect(() => {
    if (route === curRef.current) return;
    const prevRoute = curRef.current;
    const titleEntry = consumeBoot() && prevRoute === "title" && route === "chat";
    const resumeChat = route === "chat" && !titleEntry;
    curRef.current = route;
    captureToken.current++;capturePending.current=false;setCapturing(false);
    if(route!=='title'){setExitFrame(null);setExitScene(null);}
    // 把被离开页的角度交给 ropeAngle 通道：新页挂载时从这里旋转过来
    setRopeFrom(ROUTE_ANGLE[prevRoute]);

    const hist = histRef.current;
    const back = hist.length > 1 && hist[hist.length - 2] === route;
    if (back) hist.pop();
    else hist.push(route);
    if (hist.length > 24) hist.splice(0, hist.length - 24);

    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setStack([{ id: seq.current++, route, resumeChat }]);
      setFront(false);
      setRev(false);
      setBooting(false);
      setFx(false);
      setEntry(null);
      setExitFrame(null);
      setExitScene(null);
      return;
    }
    const glassExit = prevRoute === 'chat' && route === 'title' && exitFrame !== null;
    setRev(back && !resumeChat);
    setFx(!titleEntry && !glassExit && !resumeChat);

    const t2 = window.setTimeout(() => setFx(false), RIPPLE_MS);

    // 同一路由只保留最新实例：来回切换时旧的那份直接丢弃，
    // 否则会出现两个同页 DOM 并存（定位器会匹配到多份）
    const withoutSame = (prev: PageEntry[]): PageEntry[] =>
      prev.filter((p) => p.route !== route);

    if(glassExit){
      setEntry(null);setBooting(false);setFront(false);
      setStack([{id:seq.current++,route}]);
    } else if (titleEntry) {
      // The ink plate releases the real scene; other routes keep their RoPE.
      setStack((prev) => [
        ...withoutSame(prev).map((p) => ({ ...p, leaving: true })),
        { id: seq.current++, route, titleEntry: true },
      ]);
      setBooting(true);
      setFront(false);
      setEntry(seq.current++);
    } else {
      setEntry(null);
      setBooting(false);
      // Chat burns through the page it is returning from. That page recedes
      // through the complementary edge while the dialogue is revealed in place.
      setStack((prev) => {
        const outgoing = withoutSame(prev);
        return [
          ...(resumeChat ? outgoing.slice(-1) : outgoing),
          { id: seq.current++, route, resumeChat },
        ];
      });
      setFront(true);
    }
    return () => window.clearTimeout(t2);
  }, [route]);

  useLayoutEffect(() => {
    if (frontId === undefined || !transitionLayer.current) return;
    const animations = transitionLayer.current.getAnimations().filter(animation =>
      animation instanceof CSSAnimation &&
      (animation.animationName === "page-bloom" || animation.animationName === "page-bloom-rev" ||
       animation.animationName === "page-chat-burn-in"));
    let stopBloom: (() => void) | undefined;
    if (!settingsOpened.current && curRef.current === "settings" && desktopWindowAvailable() &&
        navigator.platform.startsWith("Win")) {
      const mask = animations.find(a => a instanceof CSSAnimation && a.animationName === "page-bloom");
      if (mask) {
        settingsOpened.current = true;
        stopBloom = paceSettingsBloom(mask, stageRef.current?.querySelector(".tx-fx") ?? null, BLOOM_MS);
      }
    }
    let cancelled = false;
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      if (cancelled) return;
      setFront(false);
      setBooting(false);
      setStack(previous => previous.slice(-1));
    });
    return () => { cancelled = true; stopBloom?.(); };
  }, [frontId]);

  const stageStyle = {
    "--tx-bloom-ms": `${BLOOM_MS}ms`,
    "--tx-ms": `${RIPPLE_MS}ms`,
    "--blob-forward": blobForward,
    ...chatBurnClips,
  } as CSSProperties;

  // 全部内容锁在 16:9 舞台内（.app-stage）：窗口比例任意，画面比例恒定。
  return (<RoomLighting>
    {desktopWindowAvailable() && <DesktopStageMatte/>}
    <div className="desktop-window-titlebar" aria-hidden="true">
      <WindowGrip />
    </div>
    <div ref={stageRef} className={`app-stage${fx ? " tx-active" : ""}`} style={stageStyle} inert={capturing||exitFrame!==null} data-home-phase={capturing?'preparing':exitFrame?'shattering':undefined}>
      {/* 舞台级网格：常驻、不参与页面变换、随页面坐标系旋转（RoPE） */}
      {/* sweep 放长到 900ms：遮幕/漫开盖住的时段之外仍能看到旋转 */}
      <GridBackdrop angle={ROUTE_ANGLE[route]} sweepMs={900} />

      {/* 对话场景的房间底图 + 立绘：不随路由重挂载 */}
      <div className="chat-layer">
        <StageCanvas visible={route === 'chat'||route !== 'title'&&activeLease !== null}
          interactive={route === 'chat'&&curRef.current===route&&!front&&!booting&&ready&&meetingReady}
          onReady={scenePrepared} />
      </div>

      <MeetingDraft>{stack.map((p, i) => {
        const top = i === stack.length - 1;
        // On a return the previous sheet folds away above the new page.
        const moving = front && i === stack.length - (rev ? 2 : 1);
        let cls: string;
        if (p.leaving) {
          cls = " is-leaving";
        } else if (!top) {
          cls = returningToChat ? " is-back is-burning-away" : " is-back";
        } else if (front) {
          cls = " is-front";
        } else {
          cls = "";
        }
        if (moving && !returningToChat) cls += " is-bloom";
        if (top && p.route === "chat" && (booting || !ready || !meetingReady)) cls += " is-booting";
        if (p.titleEntry) cls += " is-chat-entry";
        return (
          <div
            key={p.id}
            ref={moving ? transitionLayer : undefined}
            className={`page-wrap${p.route === "chat" ? " is-chat" : ""}${cls}`}
            aria-hidden={top ? undefined : true}
            inert={!top || p.route !== route || front || booting || !ready || !meetingReady}
          >
            {renderRoute(p.route, top && p.route === route && !front && !booting && (!exitFrame||route==='chat') && ready && meetingReady,meeting,()=>void home())}
          </div>
        );
      })}</MeetingDraft>

      {entry !== null && <ChatEntryTransition key={entry} onComplete={() => {
        if(curRef.current !== "chat")return;
        setEntry(null);setBooting(false);setStack(previous => previous.slice(-1));
      }} />}

      {exitScene&&(route==='chat'||route==='title')&&<GlassReturn frame={exitFrame} seed={exitScene.seed} start={exitScene.start} onComplete={()=>{
        setExitFrame(null);setExitScene(null);
        if(capturePending.current){
          captureToken.current++;capturePending.current=false;setCapturing(false);
          if(stillInChat())navigate('title');
        }
      }}/>}

      {showMeetingGate &&
        <MeetingGate meeting={meeting} historyFailed={historyFailed} attentionFault={attentionFault} retry={retry} t={t}/>}
      <div id="desktop-controls-host"/>
      <TooltipLayer />
      <IntroGuide ready={ready && !desktopGuideVisible && !showMeetingGate} />
      <AppPermissions ready={ready} onChecked={setAccessReady} onGuideVisibility={setDesktopGuideVisible}/>

      {/* 换场特效：落点 + 水面光晕（涟漪环已删——正圆光环盖过不规则边缘） */}
      <div className="tx-fx" aria-hidden="true">
        <i className="tx-sheen" />
        <i className="tx-drop" />
      </div>
    </div>
  </RoomLighting>);
}
