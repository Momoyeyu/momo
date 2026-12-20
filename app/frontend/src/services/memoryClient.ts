import { command } from "../../../contracts/commands";
// 记忆客户端：/api/memories CRUD（含 pinned 初始记忆，momo.db 持久化）。

import { apiFetch, apiJson, jsonBody } from "./http";
import type { Memory } from "../lib/types";
import type { MemoryCreated } from "../api/types";
import { meetingBookmarks } from "../features/meeting/bookmarks";

export function listMemories(signal?: AbortSignal): Promise<Memory[]> {
  return apiJson<Memory[]>(command("memory.list"), { signal });
}

/** Mark a pin only after the storage service has confirmed it. */
export async function addMemory(
  content: string,
  pinned = false,
): Promise<string> {
  const bookmarks = meetingBookmarks();
  const res = await apiJson<MemoryCreated>(
    command("memory.add"),
    jsonBody({ content, pinned }),
  );
  if (pinned && res.pinned === true && res.id) bookmarks?.saved(res.id);
  return res.id;
}

export function editMemory(id: string, content: string): Promise<Memory> {
  return apiJson<Memory>(command("memory.update", id), jsonBody({ content }));
}

export async function setMemoryPinned(id: string, pinned: boolean): Promise<Memory> {
  const bookmarks = meetingBookmarks();
  const saved = await apiJson<Memory>(command("memory.update", id), jsonBody({ pinned }));
  if (saved.id === id && saved.pinned === pinned) {
    if (pinned) bookmarks?.saved(id);
    else bookmarks?.removed(id);
  }
  return saved;
}

export async function deleteMemory(id: string): Promise<void> {
  const bookmarks = meetingBookmarks();
  await apiFetch(command("memory.delete", id));
  bookmarks?.removed(id);
}
