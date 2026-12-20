import { useEffect, useRef } from "react";
import type { MeetingSnapshot } from "../../services/meetingClient";
import { navigate } from "../../router";
import Button from "../../ui/Button";

interface Props {
  meeting: MeetingSnapshot;
  historyFailed: boolean;
  attentionFault: boolean;
  retry(): void;
  t(key: string): string;
}

function gateMessage({ meeting, historyFailed, attentionFault }: Props) {
  if (attentionFault) return "attentionFault";
  if (meeting.state === "failed") {
    return meeting.reason === "owned"
      ? "ownerUnavailable"
      : (meeting.reason ?? "unavailable");
  }
  if (historyFailed) return "historyFailed";
  return meeting.state === "active" ? "reading" : "entering";
}

export function MeetingGate(props: Props) {
  const { retry, t } = props;
  const message = gateMessage(props);
  const waiting = message === "entering" || message === "reading";
  const reconnect = message === "expired" || message === "disconnected";
  const action =
    message === "attentionFault"
      ? "settings.title"
      : message === "historyFailed"
        ? "meeting.reload"
        : reconnect
          ? "meeting.reconnect"
          : "meeting.retry";
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!waiting) panel.current?.querySelector("button")?.focus();
  }, [waiting]);

  return (
    <div className="meeting-gate" data-state={message}>
      <div className="meeting-gate-panel" ref={panel}>
        <svg
          className="meeting-thread"
          aria-hidden="true"
          viewBox="0 0 96 24"
          fill="none"
          strokeWidth="1.7"
          strokeLinecap="round"
        >
          <path
            stroke="var(--sky-player)"
            d="M3 13Q22 1 35 12T47 12Q46 3 35 12"
          />
          <path
            stroke="var(--sky-reply)"
            d="M93 11Q74 23 61 12T49 12Q50 21 61 12"
          />
        </svg>
        <p role={waiting ? "status" : "alert"}>{t("meeting." + message)}</p>
        {!waiting && (
          <div className="meeting-gate-actions">
            <Button
              size="sm"
              onClick={
                message === "attentionFault"
                  ? () => navigate("settings")
                  : retry
              }
            >
              {t(action)}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => navigate("title")}>
              {t("common.backTitle")}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
