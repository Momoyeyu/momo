import {createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode} from "react";
import {activeResource, observeMods, subscribeMods} from "../services/mods";
import {readModAsset} from "../services/resourceClient";
import {roomImages, roomPhase, type RoomPhase} from "./roomTime";

const backgroundUrl = () => activeResource("background");
type Lighting = {phase: RoomPhase; artwork: string | null};
const Room = createContext<Lighting>({phase:"day", artwork:null});

export const useRoomLighting = () => useContext(Room);

/** The stage and the dialogue sample share one decoded scene, even through a
 * costume change. Never publish a mod URL before a successful local decode. */
function useRoomArtwork(source: string | null) {
  const [ready, setReady] = useState<{source:string; url:string} | null>(null);
  useEffect(() => {
    setReady(null);
    if (!source) return;
    const request = new AbortController();
    const {signal} = request;
    let url: string | undefined;
    const release = () => {
      if (url) URL.revokeObjectURL(url);
      url = undefined;
    };
    async function decode(path: string) {
      const response = await readModAsset(path, signal);
      const blob = await response.blob();
      if (signal.aborted) return;
      const image = new Image();
      url = URL.createObjectURL(blob);
      image.src = url;
      await image.decode();
      if (!signal.aborted) setReady({source:path, url});
    }
    void decode(source).catch(release);
    return () => {request.abort();release();};
  }, [source]);
  return ready?.source === source ? ready.url : null;
}

function useDaylight() {
  const [phase, setPhase] = useState<RoomPhase>("day");
  useEffect(() => {
    let current: RoomPhase = "day";
    let pending: RoomPhase | undefined;
    let revision = 0;
    const sync = () => {
      if (document.hidden) return;
      const next = roomPhase(new Date().getHours());
      if (next === pending) return;
      const version = ++revision;
      pending = undefined;
      if (next === current) return;
      pending = next;
      const image = new Image();
      image.src = roomImages[next];
      void image.decode().then(() => {
        if (version !== revision) return;
        current = next;
        pending = undefined;
        setPhase(next);
      }, () => {
        if (version === revision) pending = undefined;
      });
    };
    sync();
    const timer = window.setInterval(sync, 60_000);
    document.addEventListener("visibilitychange",sync);
    window.addEventListener("focus",sync);
    return () => {
      revision++;
      clearInterval(timer);
      document.removeEventListener("visibilitychange",sync);
      window.removeEventListener("focus",sync);
    };
  }, []);
  return phase;
}

export function RoomLighting({children}: {children:ReactNode}) {
  const source = useSyncExternalStore(subscribeMods, backgroundUrl);
  useEffect(observeMods,[]);
  const phase = useDaylight();
  const artwork = useRoomArtwork(source);
  const lighting = useMemo(()=>({phase, artwork}),[phase,artwork]);
  return <Room value={lighting}>{children}</Room>;
}
