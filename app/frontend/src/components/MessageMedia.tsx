import { useEffect, useState } from "react";
import type { ImageRef } from "../lib/types";
import { observeVoice, webVoiceSource } from "../services/visionClient";
import ImageAttachments from "./ImageAttachments";

function VoiceClip({ id }: { id: string }) {
  const path = webVoiceSource(id);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (path !== null) return;
    setUrl(null);
    return observeVoice(id, setUrl);
  }, [id, path]);
  const src = path ?? url;
  return src ? (
    <audio controls preload="none" src={src} style={{ maxWidth: "100%" }} />
  ) : null;
}

export default function MessageMedia({
  images,
  voices,
}: {
  images?: ImageRef[];
  voices?: string[];
}) {
  return (
    <>
      <ImageAttachments images={images} />
      {voices?.map((id) => (
        <VoiceClip key={id} id={id} />
      ))}
    </>
  );
}
