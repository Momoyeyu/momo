import {useEffect, useState} from "react";
import {type Bookmark, meetingBookmarks} from "../features/meeting/bookmarks";
import {useT} from "../i18n";
import "./bookmark.css";

export default function MemoryBookmark() {
  const t = useT();
  const [mark, setMark] = useState<Bookmark | null>(null);
  useEffect(() => meetingBookmarks()?.watch(setMark), []);
  useEffect(() => {
    if (!mark) return;
    const timer = window.setTimeout(() => setMark(null), 4000);
    return () => window.clearTimeout(timer);
  }, [mark]);
  if (!mark) return null;
  return <span key={mark} role="img" className="memory-bookmark" data-bookmark={mark}
    aria-label={t(mark === "saved" ? "memory.bookmarkSaved" : "memory.bookmarkFound")}/>;
}
