import { runtimeFetch } from "./runtime";
import type { Address } from "../../../contracts/commands";

class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export async function apiFetch(
  path: Address,
  init?: RequestInit,
): Promise<Response> {
  const res = await runtimeFetch(path, init);
  if (!res.ok) {
    // Discard the unread response, including native producers awaiting more credit.
    void res.body?.cancel().catch(() => {});
    throw new ApiError(res.status, `HTTP ${res.status}`);
  }
  return res;
}

export async function apiJson<T>(
  path: Address,
  init?: RequestInit,
): Promise<T> {
  return (await apiFetch(path, init)).json() as Promise<T>;
}

export function jsonBody(body: unknown): RequestInit {
  return {
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}
