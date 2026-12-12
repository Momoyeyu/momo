import { app, net, protocol } from "electron";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assetPath, contentSecurityPolicy } from "./security.ts";

export function registerProtocol(
  rendererRoot: string,
  connection: () => string,
) {
  let resolvedRoot: string | undefined;
  protocol.handle("momo", async (request) => {
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response(null, { status: 405 });
    try {
      const root = (resolvedRoot ??= await realpath(rendererRoot));
      const asset = assetPath(root, request.url);
      // Built-in audio keeps the renderer's WAV URLs. Mods use the runtime API.
      const packagedClip =
        app.isPackaged &&
        path.dirname(asset) === path.join(root, "audio") &&
        asset.endsWith(".wav");
      const file = await realpath(
        packagedClip ? asset.slice(0, -4) + ".flac" : asset,
      );
      if (!file.startsWith(root + path.sep))
        return new Response(null, { status: 403 });
      const result = await net.fetch(pathToFileURL(file).toString());
      const headers = new Headers(result.headers);
      headers.set(
        "Content-Security-Policy",
        contentSecurityPolicy(connection()),
      );
      headers.set("X-Content-Type-Options", "nosniff");
      return new Response(request.method === "HEAD" ? null : result.body, {
        status: result.status,
        headers,
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
}
