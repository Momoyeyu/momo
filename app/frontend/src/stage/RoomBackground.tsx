import {useEffect, useSyncExternalStore} from "react";
import {roomImages, type RoomPhase} from "./roomTime";
import {useRoomLighting} from "./RoomLighting";
import {activeResource, subscribeMods} from "../services/mods";
import RoomAir from "../art/RoomAir";
import {musicDirector} from "../audio/director";
import {ambient} from "../audio/ambient";

const musicUrl = () => activeResource("bgm");

/** Keep the four registered plates mounted for the existing time-of-day fade. */
export default function RoomBackground({active}: {active:boolean}) {
  const {phase, artwork} = useRoomLighting();
  const music = useSyncExternalStore(subscribeMods, musicUrl);
  useEffect(() => { ambient.dailyTrack(music); }, [music]);
  useEffect(() => { musicDirector.syncRoom(!!music); }, [music, phase]);
  return <div className="room-background" data-room-phase={phase} aria-hidden="true">
    {(Object.keys(roomImages) as RoomPhase[]).map(key=>
      <div key={key} className="room-lighting" style={{backgroundImage:`url(${roomImages[key]})`, opacity:key===phase?1:0}}/>
    )}
    {artwork
      ? <div className="room-lighting" data-mod-background="" style={{backgroundImage:`url(${artwork})`}}/>
      : <RoomAir active={active} phase={phase}/>}
  </div>;
}
