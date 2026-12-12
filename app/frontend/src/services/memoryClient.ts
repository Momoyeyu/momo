import { command } from "../../../contracts/commands";
// 记忆客户端：/api/memories CRUD（含 pinned 初始记忆，momo.db 持久化）。

import { apiFetch, apiJson, jsonBody } from "./http";
import type { Memory } from "../lib/types";
import type { MemoryCreated } from "../api/types";

export function listMemories(signal?: AbortSignal): Promise<Memory[]> {
  return apiJson<Memory[]>(command("memory.list"), { signal });
}

/** pinned=true 即初始记忆：常驻注入 system prompt（删除与普通记忆同走 DELETE）。 */
export async function addMemory(
  content: string,
  pinned = false,
): Promise<string> {
  const res = await apiJson<MemoryCreated>(
    command("memory.add"),
    jsonBody({ content, pinned }),
  );
  return res.id;
}

export function editMemory(id: string, content: string): Promise<Memory> {
  return apiJson<Memory>(command("memory.update", id), jsonBody({ content }));
}

export function setMemoryPinned(id: string, pinned: boolean): Promise<Memory> {
  return apiJson<Memory>(command("memory.update", id), jsonBody({ pinned }));
}

export async function deleteMemory(id: string): Promise<void> {
  await apiFetch(command("memory.delete", id));
}
