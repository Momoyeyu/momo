import {useEffect, useRef, useState, useSyncExternalStore} from "react";
import {useT} from "../../i18n";
import {getAvatarId, getSettings, subscribe, update} from "../../lib/store";
import type {Settings, TtsConfig} from "../../lib/types";
import {presetFor, voiceChoice, voices} from "../../lib/voices";
import {auditionPreset, invalidateWarmup} from "../../services/ttsWarmup";
import FieldRow from "../../ui/FieldRow";
import IconButton from "../../ui/IconButton";
import Select from "../../ui/Select";
import "../../styles/voice-picker.css";

// A build without a catalog keeps the original import form. A saved preset
// that disappeared must still require an explicit switch back to the import.
function hasPicker(tts: TtsConfig) {
  return voices().voices.length > 0 || (tts.voiceChoice !== undefined && voiceChoice(tts) !== "custom");
}

export function usesCustomReference(tts: TtsConfig) {
  return !hasPicker(tts) || voiceChoice(tts) === "custom";
}

export function previewCancelled(error: unknown) {
  return error instanceof DOMException && error.name === "AbortError";
}

type PreviewProps = {onStart?: () => void; otherPlaying?: boolean};

function SampleButton({id, muted, onStart, otherPlaying}: PreviewProps & {id: string; muted: boolean}) {
  const t = useT();
  const request = useRef<AbortController | null>(null);
  const [status, setStatus] = useState<"idle" | "playing" | "failed">("idle");
  const playing = status === "playing";
  const label = t(playing ? "settings.voiceSampleStop" : "settings.voiceSamplePlay");
  const failure = status === "failed" ? t("settings.audioPreviewError") : undefined;

  useEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, []);
  useEffect(() => {
    if (muted || otherPlaying) request.current?.abort();
  }, [muted, otherPlaying]);

  async function toggle() {
    if (request.current) {
      request.current.abort();
      request.current = null;
      setStatus("idle");
      return;
    }
    onStart?.();
    const controller = new AbortController();
    request.current = controller;
    setStatus("playing");
    let failed = false;
    try {
      failed = !(await auditionPreset(id, controller.signal)).ok;
    } catch (error) {
      failed = !previewCancelled(error);
    } finally {
      if (request.current === controller) {
        request.current = null;
        setStatus(failed && !controller.signal.aborted ? "failed" : "idle");
      }
    }
  }

  return <>
    <IconButton icon={playing ? "stop" : failure ? "close" : "play"}
      label={label} disabled={muted} onClick={() => void toggle()}
      className={failure ? "audio-preview-failed" : undefined}
      tip={muted ? t("settings.voiceSampleMuted") : failure ?? label}/>
    <span className="probe-announcement" role="status">{failure}</span>
  </>;
}

export default function VoicePicker({general, tts, ...preview}: Pick<Settings, "general" | "tts"> & PreviewProps) {
  const t = useT();
  const portrait = useSyncExternalStore(subscribe, getAvatarId);
  if (!hasPicker(tts)) return null;

  const catalog = voices();
  const choice = voiceChoice(tts);
  const preset = presetFor(tts, portrait);
  const missing = choice !== "custom" && !preset;
  const recommendation = catalog.voices.find(v => v.id === catalog.portraits[portrait]);
  const options = catalog.voices.map(v => ({value: v.id, label: v.names[general.lang]}));
  if (recommendation) options.unshift({
    value: "follow", label: t("settings.voiceFollow", {name: recommendation.names[general.lang]}),
  });
  options.push({value: "custom", label: t("settings.voiceCustom")});

  function select(value: string) {
    if (choice === value) return;
    invalidateWarmup();
    const settings = getSettings();
    update({settings: {...settings, tts: {...settings.tts, voiceChoice: value}}});
  }

  return <FieldRow label={t("settings.voice")} hint={t("settings.voiceHint")}>
    <div className="voice-picker">
      <Select label={t("settings.voice")} options={options} onChange={select}
        value={missing ? t("settings.voiceUnavailable") : choice}/>
      {preset && <SampleButton key={choice + "/" + preset.id} id={preset.id}
        muted={!!general.voiceMuted || general.voiceVolume === 0} {...preview}/>}
      {missing && <span role="status" className="voice-missing">{t("settings.voiceReselect")}</span>}
    </div>
  </FieldRow>;
}
