export interface StageFrame {
  width: number;
  height: number;
  closeUp: boolean;
  pet: boolean;
}

export type SceneEvent = "notebook" | "listening" | "game" | "welcome" | "recall" | "mail" | "attentive" | "writing" | "playing";
