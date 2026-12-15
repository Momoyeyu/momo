// A stable viewport for the selected portrait or Cubism model. Subpages cover
// the scene without unmounting the active actor.

import RoomBackground from "./RoomBackground";
import {roomPhase,roomImages} from "./roomTime";
import { useEffect, useRef } from "react";
import { getAvatarId, subscribe } from "../lib/store";
import { getStage } from "./stage";

export default function StageCanvas({ visible, interactive, onReady }: { visible: boolean; interactive:boolean; onReady: () => void }) {
  const homeRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const home = homeRef.current;
    if (!home) return;
    let cancelled = false;
    const prepared = () => { if (!cancelled) { clearTimeout(deadline); onReady(); } };
    // Imported / unavailable models must not leave startup covering usable UI forever.
    const deadline = window.setTimeout(prepared, 3000);
    const room = new Image();
    room.src = roomImages[roomPhase(new Date().getHours())];
    const roomReady = room.decode().catch(() => {});
    const stage = getStage();
    stage.setChatHost(home);
    // 加载当前形象并订阅切换（设置页换模型即时生效；
    // 同模型重复调用在 stage 内去重，导入失败内部回退内置）。
    let lastId: string | null = null;
    const load = (): Promise<void> => {
      const id = getAvatarId();
      if (id === lastId) return Promise.resolve();
      lastId = id;
      return stage.loadAvatar().catch(() => {});
    };
    void Promise.all([roomReady, load()]).then(prepared);
    const unsubscribe = subscribe(() => { void load(); });
    return () => { cancelled = true; clearTimeout(deadline); unsubscribe(); };
    // 不随组件卸载 dispose：舞台是应用级常驻单例。
  }, [onReady]);

  useEffect(() => { getStage().setChatVisible(visible,interactive); }, [visible,interactive]);

  return (
    <div className="stage-scene"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 0,
        backgroundImage: "url(/stage/stage-room.jpg)",
        backgroundSize: "cover",
        backgroundPosition: "center",
      }}
    >
      <RoomBackground active={interactive} />
      <div className="scene-ambient" aria-hidden="true" />
      <div ref={homeRef} className="live2d-home" style={{ position: "absolute", inset: 0 }} />
      <div className="scene-reading-shade" aria-hidden="true" />
    </div>
  );
}
