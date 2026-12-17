import { useEffect } from "react";
import { getStage } from "../stage/stage";
import type { SceneEvent } from "../stage/actor";

/** No prompt, tool call, private text or listening request crosses this boundary. */
export function useScene(event: SceneEvent, active: boolean) {
  useEffect(() => {
    if (!active) return;
    const stage = getStage();
    stage.setScene(event, true);
    return () => stage.setScene(event, false);
  }, [event, active]);
}
