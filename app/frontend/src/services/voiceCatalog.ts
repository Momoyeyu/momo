import {command} from "../../../contracts/commands";
import {installVoices, type VoiceCatalog} from "../lib/voices";
import {apiFetch, apiJson} from "./http";

export async function loadVoices() {
  try {
    installVoices(await apiJson<VoiceCatalog>(command("speech.voices"), {signal: AbortSignal.timeout(1800)}));
  } catch {
    // Older standalone servers support only the original import slot.
  }
}

export async function fetchVoiceSample(id: string, signal: AbortSignal) {
  const response = await apiFetch(command("speech.sample", id), {signal});
  const rate = Number(response.headers.get("x-sample-rate"));
  if (!Number.isInteger(rate) || rate < 16_000 || rate > 48_000
      || response.headers.get("content-type")?.split(";")[0] !== "audio/pcm") {
    void response.body?.cancel().catch(() => {});
    throw new Error("Invalid sample format");
  }
  const pcm = new Uint8Array(await response.arrayBuffer());
  if (pcm.byteLength % 2 || pcm.byteLength < rate * 6 || pcm.byteLength > rate * 20) {
    throw new Error("Invalid sample duration");
  }
  return {rate, pcm};
}
