import { useEffect, useState, useSyncExternalStore } from "react";
import { useT } from "../i18n";
import { useScene } from "../portraits/useScene";
import {
  flags,
  stageSnapshot,
  subscribeStage,
  type ActivityKind,
  type Flag,
} from "../services/stageActivity";
import type { ChatStatus } from "../lib/types";
import "./tool-performance.css";

type Motif = ActivityKind | "journal";
const ink: Record<Motif, string> = {
  journal:
    "M3 5Q7 3 12 7Q17 3 21 5L21 19Q17 17 12 20Q7 17 3 19ZM12 7V20M7 9L9 10M15 10L18 9M7 13L9 14",
  recall:
    "M14 14L21 21M16.5 9.5A7 7 0 1 1 2.5 9.5A7 7 0 1 1 16.5 9.5ZM6 9Q7 6 10 6",
  note: "M5 4H13M3 5V21H19V14M9 16L10 12L19 3L22 6L13 15ZM16 6L19 9",
  clock: "M21 12A9 9 0 1 1 3 12A9 9 0 1 1 21 12ZM12 6V12L16 14",
  sight:
    "M2 12Q12-2 22 12Q12 26 2 12ZM15.6 12A3.6 3.6 0 1 1 8.4 12A3.6 3.6 0 1 1 15.6 12Z",
  tune: "M3 7H8M13 7H21M3 17H14M19 17H21M13 7A2.5 2.5 0 1 1 8 7A2.5 2.5 0 1 1 13 7M19 17A2.5 2.5 0 1 1 14 17A2.5 2.5 0 1 1 19 17",
  tools:
    "M9 14L15 8M6 11L4 13A4 4 0 0 0 11 20L14 17M11 6L14 3A4 4 0 0 1 21 10L18 13",
  play: "M6 7H18Q21 7 22 17Q22 21 18 19L15 16H9L6 19Q2 21 2 17Q3 7 6 7ZM6 12H10M8 10V14M16 13H16.1M18 11H18.1",
  letter: "M3 5H21V19H3ZM3 6L12 13L21 6M4 18L9 12M20 18L15 12",
};

const bunting: Record<Flag, string> = {
  journal: "translate(465 68) rotate(10)",
  tune: "translate(689 93) rotate(2)",
  sight: "translate(952 86) rotate(-5)",
  tools: "translate(1224 74) rotate(6)",
  play: "translate(1494 60) rotate(-10)",
};

function Print({ kind }: { kind: Motif }) {
  return (
    <path
      d={ink[kind]}
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      fill="none"
    />
  );
}

const useStage = () => useSyncExternalStore(subscribeStage, stageSnapshot);
const currentMarks = () => stageSnapshot().marks;
export const useRoomMarks = () =>
  useSyncExternalStore(subscribeStage, currentMarks);
const poseFor = (kind?: ActivityKind) => {
  switch (kind) {
    case "note":
    case "recall":
      return "writing";
    case "play":
      return "playing";
    case "letter":
      return "mail";
    default:
      return "attentive";
  }
};

/** A very short read needn't flip a full-size drawing. The result can still
 * reach the ticket. Dialogue faces and the player's open notebook have priority. */
function WorkingPose({ kind }: { kind: ActivityKind }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 180);
    return () => clearTimeout(timer);
  }, []);
  useScene(poseFor(kind), ready);
  return null;
}

export function ActivityLine({
  status,
  label,
  visible,
}: {
  status: ChatStatus;
  label: string;
  visible: boolean;
}) {
  const { activity, fresh } = useStage();
  const t = useT();
  const receipt = visible && status !== "listening" ? activity : null;
  const learned = visible && status !== "listening" ? fresh[0] : undefined;
  const phase = receipt?.phase;
  const working = phase === "started";
  const description = receipt
    ? working
      ? t("stage.working." + receipt.kind)
      : t("stage.result." + phase)
    : learned
      ? t("stage.first." + learned)
      : label;
  return (
    <div
      className={`chat-status status-${status}`}
      data-tool-phase={phase}
      data-first={learned}
      role={receipt || learned ? "status" : undefined}
      aria-atomic="true"
    >
      {receipt && working && (
        <WorkingPose key={receipt.kind} kind={receipt.kind} />
      )}
      {receipt || learned ? (
        <svg aria-hidden="true" viewBox="0 0 24 24" className="tool-glyph">
          <Print kind={receipt?.kind ?? learned!} />
        </svg>
      ) : (
        <span className="dot" />
      )}
      <span className="activity-label">{description}</span>
    </div>
  );
}

/** This small printed record says what happened here. It grants no access
 * and gives the reader no list of unearned items. */
export function SharedMoments() {
  const marks = useRoomMarks();
  const t = useT();
  if (!marks.length) return null;
  return (
    <section className="shared-moments">
      <h3>{t("stage.together")}</h3>
      <ul>
        {marks.map((mark) => (
          <li key={mark}>
            <svg aria-hidden="true" viewBox="0 0 32 32">
              <circle
                cx="16"
                cy="16"
                r="15"
                stroke="currentColor"
                fill="none"
                strokeDasharray="15 2 29 1"
              />
              <g transform="translate(4 4)">
                <Print kind={mark} />
              </g>
            </svg>
            {t("stage.first." + mark)}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Five stamps align with the five orange pennants in the original painting.
 * No panels, popovers, new pointer targets or additional frame loop. */
export function RoomPrints() {
  const { marks, fresh, activity } = useStage();
  const phase = activity?.phase;
  const kind = activity?.kind;
  const active = phase === "started";
  const uncertain = phase === "failed" || phase === "unconfirmed";
  const waiting = phase === "pending";
  if (!marks.length && !activity) return null;
  return (
    <svg
      aria-hidden="true"
      className="room-prints"
      viewBox="0 0 1672 941"
      preserveAspectRatio="xMidYMid slice"
    >
      {flags.map(
        (flag) =>
          marks.includes(flag) && (
            <g transform={bunting[flag]} key={flag}>
              <g
                className="flag-impression"
                data-flag={flag}
                data-fresh={fresh.includes(flag) || undefined}
              >
                <circle
                  className="flag-rim"
                  r="14.5"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeDasharray="19 3 47 1"
                  fill="none"
                />
                <g className="flag-print" transform="translate(-12 -12)">
                  <Print kind={flag} />
                </g>
                {fresh.includes(flag) && (
                  <path
                    className="flag-sparks"
                    d="M-25 7L-34 11M25 7L36 10M14 24L22 32M-13 25L-19 34M0 32V40"
                    fill="none"
                    stroke="var(--ink-pale)"
                    strokeWidth="3"
                    strokeLinecap="round"
                  />
                )}
              </g>
            </g>
          ),
      )}
      {kind && (
        <g className="tool-trip" data-tool={kind} data-phase={phase}>
          <path
            className="tool-thread"
            pathLength="1"
            d="M1367 105C1367 151 1297 128 1294 193C1292 226 1340 231 1337 194C1333 167 1260 204 1266 260"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
          />
          <g transform="translate(1268 292) rotate(-8)">
            <g className="tool-letter">
              <path
                d="M-48-31L47-32L48 38L-47 39Z"
                fill="var(--sky-shadow)"
                transform="translate(4 5)"
              />
              <path d="M-48-31L47-32L48 38L-47 39Z" fill="var(--ink-paper)" />
              <path
                d="M-47-28L-46 36L-12-4M46-28L46 35L12-4"
                fill="var(--ink-umber)"
                opacity=".12"
              />
              <path
                d="M-47-29L0 10L47-30V-32L-48-31Z"
                fill="var(--ink-umber)"
                opacity=".2"
              />
              <path d="M-47-31L0 5L47-32Z" fill="var(--ink-pale)" />
              <path
                d="M-47-31L0 5L47-32M-47 38L-13-5M47 38L13-5"
                stroke="var(--ink-umber)"
                opacity=".65"
                strokeWidth="1.6"
                fill="none"
              />
              <path
                d="M-43 34H40"
                stroke="var(--ink-umber)"
                opacity=".34"
                strokeWidth="1.5"
                strokeDasharray="4 3"
              />
              <g className="tool-seal">
                <circle
                  r="25"
                  fill="currentColor"
                  stroke="var(--ink-base)"
                  strokeWidth="1.5"
                />
                <g
                  style={{ color: "var(--ink-base)" }}
                  transform="scale(1.48) translate(-12 -12)"
                >
                  <Print kind={kind} />
                </g>
              </g>
              {active ? (
                <path
                  className="seal-press"
                  d="M-25 0A25 25 0 0 1 25 0"
                  stroke="var(--ink-base)"
                  strokeWidth="3.5"
                  strokeLinecap="round"
                  fill="none"
                />
              ) : (
                phase !== "checked" && (
                  <g className="tool-verdict" transform="translate(38 31)">
                    <circle r="14.5" fill="var(--ink-base)" />
                    <path
                      d={
                        uncertain
                          ? "M-5-5 5 5M5-5-5 5"
                          : phase === "empty"
                            ? "M-6 0H6"
                            : waiting
                              ? "M-7 0H-6M0 0H1M7 0H8"
                              : "M-7 0-2 5 7-5"
                      }
                      stroke="currentColor"
                      strokeWidth="3.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      fill="none"
                    />
                  </g>
                )
              )}
            </g>
          </g>
        </g>
      )}
    </svg>
  );
}
