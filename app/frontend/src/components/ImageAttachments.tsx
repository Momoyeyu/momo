import {Button as UiButton} from "@momoyeyu/momo-ui";
import { useEffect, useState } from "react";
import { useT } from "../i18n";
import type { ImageRef } from "../lib/types";
import { deleteImage, observeImage } from "../services/visionClient";
import Icon from "../ui/Icon";
import Modal from "../ui/Modal";
import "../styles/images.css";

function ImageAttachment({ image }: { image: ImageRef }) {
  const t = useT();
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(Boolean(image.unavailable));
  const [expanded, setExpanded] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    setUrl(null);
    setExpanded(false);
    setFailed(Boolean(image.unavailable));
    if (image.unavailable) return;
    return observeImage(image.id, (source) => {
      setUrl(source);
      setFailed(!source);
      if (!source) setExpanded(false);
    });
  }, [image.id, image.unavailable]);

  async function forget() {
    if (deleting || !window.confirm(t("vision.deleteConfirm"))) return;
    setDeleting(true);
    try {
      // A confirmed deletion invalidates every mounted copy through observeImage.
      await deleteImage(image.id, true);
    } catch {
      window.alert(t("vision.unavailable"));
    } finally {
      setDeleting(false);
    }
  }

  if (!url)
    return (
      <span className="image-attachment muted">
        {t(failed ? "vision.unavailable" : "vision.loading")}
      </span>
    );
  return (
    <>
      <UiButton variant="bare"
        className="image-attachment"
        aria-label={t("vision.preview")}
        onClick={() => setExpanded(true)}
      >
        <img
          src={url}
          alt={t("vision.image")}
          width={image.width}
          height={image.height}
        />
      </UiButton>
      {expanded && (
        <Modal
          className="image-lightbox"
          label={t("vision.preview")}
          onClose={() => setExpanded(false)}
        >
          <UiButton variant="bare"
            data-dialog-focus=""
            aria-label={t("vision.close")}
            onClick={() => setExpanded(false)}
          >
            ×
          </UiButton>
          <UiButton variant="bare"
            className="image-forget"
            aria-label={t("vision.delete")}
            disabled={deleting}
            onClick={forget}
          >
            <Icon name="trash" />
          </UiButton>
          <img src={url} alt={t("vision.image")} />
        </Modal>
      )}
    </>
  );
}

export default function ImageAttachments({ images }: { images?: ImageRef[] }) {
  if (!images?.length) return null;
  return (
    <div className="image-attachments">
      {images.map((image) => (
        <ImageAttachment key={image.id} image={image} />
      ))}
    </div>
  );
}
