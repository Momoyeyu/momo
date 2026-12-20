import { command } from "../../../contracts/commands";
import type { LlmConfig, TtsConfig } from "../lib/types";
import { ttsEndpoint } from "../lib/asr";
import { apiJson, jsonBody } from "./http";

export interface ProbeResult {
  ok: boolean;
  detail: string;
}

export async function probeLlm(
  cfg: LlmConfig,
  signal?: AbortSignal,
): Promise<ProbeResult> {
  if (!cfg.url) return { ok: false, detail: "unconfigured" };
  try {
    return await apiJson<ProbeResult>(command("model.probe"), {
      ...jsonBody(cfg),
      signal,
    });
  } catch {
    return { ok: false, detail: "backend unreachable" };
  }
}

export async function probeTts(cfg: TtsConfig, signal?: AbortSignal): Promise<ProbeResult & {resident?: boolean}> {
  if (!ttsEndpoint(cfg).url) return { ok: false, detail: "unconfigured" };
  try {
    const s = await apiJson<{
      configured: boolean;
      reachable: boolean;
      resident?: boolean;
      detail: string;
    }>(command("speech.status"), {signal});
    if (s.configured && s.reachable) return { ok: true, detail: "", resident: s.resident };
    return { ok: false, detail: s.detail || "未就绪" };
  } catch {
    return { ok: false, detail: "backend unreachable" };
  }
}
