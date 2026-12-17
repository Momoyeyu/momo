import type { FaceIn, PresentationIn } from "../api/types";

export interface ExpressionRequest { name: string; intensity: number; duration?: number }
export interface PerformanceCue {
  id: string;
  offset: number;
  music?: "next" | "auto" | "title" | "connection" | "daily" | "night" | "uplift" | "comfort";
  mood?: "neutral" | "bright" | "quiet" | "comfort";
  expression?: ExpressionRequest | null;
  motion?: string;
}

export interface PresentationSnapshot extends PresentationIn {
  expressionState: Required<FaceIn>;
}
