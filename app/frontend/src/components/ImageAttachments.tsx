import {Button as UiButton} from "@momoyeyu/momo-ui";
import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import type { ImageRef } from "../lib/types";
import { deleteImage, observeImage } from "../services/visionClient";
import Icon from "../ui/Icon";
import Modal from "../ui/Modal";
import Confirm from "../ui/Confirm";
import "../styles/images.css";

function ImageAttachment({ image }: { image: ImageRef }) {
  const t = useT();
  const [url, setUrl] = useState<string | null>(null);
  const focusAfterDelete = useRef(false);
  const [failed, setFailed] = useState(Boolean(image.unavailable));
  const [view, setView] = useState<"closed" | "preview" | "confirm" | "deleting" | "failed">("closed");

  useEffect(() => {
    setUrl(null);
    setView("closed");
    setFailed(Boolean(image.unavailable));
    if (image.unavailable) return;
    return observeImage(image.id, (source) => {
      setUrl(source);
      setFailed(!source);
      if (!source) setView("closed");
    });
  }, [image.id, image.unavailable]);

  async function forget() {
    if (view === "deleting") return;
    focusAfterDelete.current = true;
    setView("deleting");
    try {
      // A confirmed deletion invalidates every mounted copy through observeImage.
      await deleteImage(image.id, true);
    } catch {
      focusAfterDelete.current = false;
      setView(current => current === "deleting" ? "failed" : current);
    }
  }

  if (!url)
    return (
      <span className="image-attachment muted" tabIndex={-1} ref={node => {
        if (node && focusAfterDelete.current) {
          focusAfterDelete.current = false;
          node.focus({preventScroll: true});
        }
      }}>
        {t(failed ? "vision.unavailable" : "vision.loading")}
      </span>
    );
  return (
    <>
      <UiButton variant="bare"
        className="image-attachment"
        aria-label={t("vision.preview")}
        onClick={() => setView("preview")}
      >
        <img
          src={url}
          alt={t("vision.image")}
          width={image.width}
          height={image.height}
        />
      </UiButton>
      {view !== "closed" && (
        <Modal
          className="image-lightbox"
          label={t("vision.preview")}
          onClose={() => setView("closed")}
        >
          <div className="image-lightbox-actions">
            <UiButton
              variant="bare"
              className="image-forget"
              aria-label={t("vision.delete")}
              disabled={view === "deleting"}
              onClick={() => setView("confirm")}
            >
              <Icon name="trash" />
            </UiButton>
            <UiButton
              variant="bare"
              data-dialog-focus=""
              aria-label={t("vision.close")}
              onClick={() => setView("closed")}
            >
              <Icon name="close" />
            </UiButton>
          </div>
          <img src={url} alt={t("vision.image")} />
        </Modal>
      )}
      {view !== "closed" && view !== "preview" && (
        <Confirm
          title={t("vision.delete")}
          message={t("vision.deleteConfirm")}
          confirmLabel={t("common.del")}
          danger
          busy={view === "deleting"}
          error={view === "failed" ? t("vision.deleteFailed") : undefined}
          onCancel={() => setView("preview")}
          onConfirm={() => void forget()}
        />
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
