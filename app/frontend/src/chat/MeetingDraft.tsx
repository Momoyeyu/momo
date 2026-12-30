import {createContext, useContext, useLayoutEffect, useState, type ReactNode} from "react";
import {meetingIdentity, meetingSnapshot, subscribeMeeting} from "../services/meetingClient";
import {DraftOwnership} from "./draftOwnership";
import {useImageDraft} from "./useImageDraft";

// The composer lives for a meeting, including visits to History and Settings.
// No text, attachment or send instruction is saved to browser storage.
function useEditor() {
  const [input, setInput] = useState("");
  const [imageSending, setImageSending] = useState(false);
  const drafts = useImageDraft();
  const [draftOwner] = useState(() => new DraftOwnership(meetingIdentity));
  const resetImages = drafts.reset;
  useLayoutEffect(() => {
    const sync = () => {
      const reset = meetingSnapshot().state === "idle" ? draftOwner.clear() : draftOwner.changed();
      if (!reset) return;
      setInput("");
      setImageSending(false);
      resetImages();
    };
    sync();
    const unsubscribe = subscribeMeeting(sync);
    return () => { unsubscribe(); draftOwner.retire(); };
  }, [draftOwner, resetImages]);
  return {input, setInput, drafts, imageSending, setImageSending, draftOwner};
}

const Editor = createContext<ReturnType<typeof useEditor> | null>(null);

export function MeetingDraft({children}: {children: ReactNode}) {
  const editor = useEditor();
  return <Editor.Provider value={editor}>{children}</Editor.Provider>;
}

export function useMeetingDraft() {
  const editor = useContext(Editor);
  if (!editor) throw Error("Chat must be inside the meeting editor");
  return editor;
}
