import {ambient} from "../audio/ambient";
import {PaperBookmark} from "@momoyeyu/momo-ui";
import {useEffect, useState} from "react";
import {type Bookmark, meetingBookmarks} from "../features/meeting/bookmarks";
import {useT} from "../i18n";
import {useScene} from "../portraits/useScene";
import "./bookmark.css";

export default function MemoryBookmark() {
  const t = useT();
  const [mark, setMark] = useState<Bookmark | null>(null);
  useEffect(() => meetingBookmarks()?.watch(setMark), []);
  useEffect(() => {
    if (!mark) return;
    ambient.sound(mark === "saved" ? "memory-save" : "memory-recall");
    const timer = window.setTimeout(() => setMark(null), 4000);
    return () => window.clearTimeout(timer);
  }, [mark]);
  // Only a confirmed retrieval, on the first visible character of the reply.
  // No note text or identifier leaves the meeting.
  useScene("recall", mark === "found");
  if (!mark) return null;
  return <PaperBookmark key={mark} className="memory-bookmark" data-bookmark={mark}
    label={t(mark === "saved" ? "memory.bookmarkSaved" : "memory.bookmarkFound")}/>;
}
