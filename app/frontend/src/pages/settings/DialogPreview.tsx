// 设置页的对话框实时预览：多句循环，逐字上屏 + 按切句速度换句。
// 切句用本文件旁边的 dialogPreviewSplit —— 真实对话的切句在后端。
import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { SentenceSplitter } from "../dialogPreviewSplit";
import { charsPerSec, dwellMs, sentencePauseMs } from "../../chat/pacing";
import { useT } from "../../i18n";
import DialogBox from "../../components/DialogBox";
import PortraitImage from "../../portraits/PortraitImage";
import { useRoomLighting } from "../../stage/RoomLighting";
import { roomImages } from "../../stage/roomTime";
import { getStage } from "../../stage/stage";

// Use the portrait that has actually reached the stage. A pending selection,
// failed swap, or late mod update must not make this sample misrepresent it.
const PortraitStamp = memo(function PortraitStamp() {
  const stage = getStage();
  const { id } = useSyncExternalStore(stage.observeDisplay, stage.getDisplay);
  if (!id) return null;
  return <span className="preview-stamp" aria-hidden="true" data-portrait={id}>
    <PortraitImage portrait={id} plate="thumb" alt="" decoding="async" draggable={false}
      onLoad={e => { e.currentTarget.hidden = false; }}
      onError={e => { e.currentTarget.hidden = true; }}/>
  </span>;
});

/**
 * 对话框预览：与 chat 同一套节奏换算——按文字速度逐字上屏、
 * 按切句速度驻留+停顿，多句循环播放（预览无 TTS，走驻留路径）。
 */
export default function DialogPreview({
  name,
  sample,
  opacity,
  textSpeed,
  sentenceSpeed,
  showStatus,
  lang,
}: {
  name: string;
  sample: string;
  opacity: number;
  textSpeed: number;
  sentenceSpeed: number;
  /** 预览也要跟着「显示对话状态」开关（状态条已是对话框本体的一部分）。 */
  showStatus: boolean;
  lang?: string;
}) {
  const t = useT();
  const {phase, artwork} = useRoomLighting();
  const [text, setText] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(false);

  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setActive(entry.isIntersecting));
    if (root.current) observer.observe(root.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const splitter = new SentenceSplitter();
    const sentences = splitter.push(sample);
    const tail = splitter.flush();
    if (tail) sentences.push(tail);
    if (!sentences.length) return;
    if (!active) {
      setText(sentences[0]);
      return;
    }
    // Sleep through the dwell and pause. Each tick uses elapsed time so a
    // slow frame cannot stretch the player's chosen reading speed.
    const rate = charsPerSec(textSpeed);
    let timer: number;
    function show(index: number) {
      const sentence = sentences[index];
      const start = performance.now();
      function reveal() {
        const elapsed = performance.now() - start;
        const count = rate === Infinity ? sentence.length : Math.floor(elapsed * rate / 1000);
        if (count > 0) setText(sentence.slice(0, count));
        if (count < sentence.length) {
          timer = window.setTimeout(reveal, 40);
          return;
        }
        const delay = dwellMs(sentenceSpeed, sentence.length) + sentencePauseMs(sentenceSpeed);
        timer = window.setTimeout(() => show((index + 1) % sentences.length), delay);
      }
      reveal();
    }
    show(0);
    return () => clearTimeout(timer);
  }, [active, sample, textSpeed, sentenceSpeed]);

  return (
    <div
      ref={root} className="dialog-preview"
      data-room-phase={phase}
      style={{
        "--dialog-alpha": opacity / 100,
        "--preview-room": `url("${artwork ?? roomImages[phase]}")`,
      } as React.CSSProperties}
    >
      <PortraitStamp/>
      <DialogBox
        lang={lang}
        name={name}
        text={text}
        status={
          showStatus ? (
            <div className="chat-status status-idle">
              <span className="dot" />
              {t("chat.idle")}
            </div>
          ) : undefined
        }
      />
    </div>
  );
}
