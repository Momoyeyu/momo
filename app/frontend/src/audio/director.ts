import {roomPhase} from "../stage/roomTime";
import {ambient, type Music} from "./ambient";
import {tempo} from "./ambientAssets";

export type Mood = "neutral" | "bright" | "quiet" | "comfort";
const tracks = Object.keys(tempo) as Music[];

function isMood(value: unknown): value is Mood {
  return value === "bright" || value === "quiet" || value === "comfort" || value === "neutral";
}

/** Only confirmed local stage events reach this director. No raw chat text. */
export class MusicDirector {
  private route = "title";
  private intro = false;
  private current: Music = "title";
  private changed = 0;
  private manual = false;
  private commandTurn = "";
  private turn = "";
  private candidate?: Mood;
  private count = 0;
  private followsRoom = false;
  private custom = false;
  private returning = false;
  private visits = 0;
  private playingMood?: Mood;
  private brightScenes = 0;

  constructor(
    private readonly choose: (id: Music) => void,
    private readonly now = () => performance.now(),
    private readonly hour = () => new Date().getHours(),
  ) {}

  private get inChat() {
    return this.route === "chat" && !this.intro;
  }

  private normal(): Music {
    const light = roomPhase(this.hour());
    // Alternate the arrangement across visits. Keep this stable on
    // settings, history, focus changes and room lighting updates.
    if (this.custom && light !== "night") return "daily";
    if (this.returning) {
      if (light === "day") return "summer";
      if (light === "night") return "lamp";
      return "window";
    }
    return light === "day" ? "daily" : light;
  }

  private select(id: Music, followsRoom = false) {
    this.followsRoom = followsRoom;
    if (this.current === id) return;
    this.current = id;
    this.changed = this.now();
    this.choose(id);
  }

  /** Share the room's existing focus and minute checks. No extra timer. */
  syncRoom(hasMod = this.custom) {
    this.custom = hasMod;
    if (this.inChat && this.followsRoom && !this.manual) this.select(this.normal(), true);
  }

  private resetMood() {
    this.candidate = undefined;
    this.count = 0;
  }

  page(route: string, intro: boolean) {
    const entering = route === "chat" && !intro && (this.route === "title" || this.intro);
    if (entering) {
      this.returning = this.visits++ % 2 === 1;
      this.playingMood = undefined;
    }
    this.route = route;
    this.intro = intro;
    if (route === "title") {
      this.manual = false;
      this.commandTurn = this.turn = "";
      this.resetMood();
      this.select(intro ? "connection" : "title");
    } else if (route === "chat") {
      if (intro) this.select("connection");
      else if (!this.manual && (entering || this.current === "connection" || this.current === "title")) {
        this.select(this.normal(), true);
      } else {
        this.syncRoom();
      }
    }
  }

  command(value: unknown, turn: string) {
    if (!this.inChat || turn === this.commandTurn || typeof value !== "string") return;
    if (value !== "next" && value !== "auto" && !tracks.includes(value as Music)) return;
    this.commandTurn = this.turn = turn;
    this.resetMood();
    this.manual = value !== "auto";
    this.playingMood = undefined;
    if (!this.manual) this.select(this.normal(), true);
    else if (value === "next") this.select(tracks[(tracks.indexOf(this.current) + 1) % tracks.length]);
    else this.select(value as Music);
  }

  cue(value: unknown, turn: string) {
    if (this.manual || !this.inChat || !isMood(value) || turn === this.turn) return;
    this.turn = turn;
    this.count = this.candidate === value ? this.count + 1 : 1;
    this.candidate = value;
    // Comfort takes priority over an energetic song immediately.
    if (value === "comfort") {
      this.playingMood = value;
      return this.select("comfort");
    }
    if (this.count < 2 || this.now() - this.changed < 60_000 || this.playingMood === value) return;
    this.playingMood = value;
    if (value === "neutral") this.select(this.normal(), true);
    else if (value === "bright") this.select(this.brightScenes++ % 2 ? "early" : "uplift");
    else this.select(this.current === "night" || this.returning ? "lamp" : "night");
  }
}

export const musicDirector = new MusicDirector(id => ambient.scene(id));
