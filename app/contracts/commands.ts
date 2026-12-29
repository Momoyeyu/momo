/** Public application operations. The web adapter uses the associated route.
 * The desktop adapter sends only a named operation and its parameters.
 * Private worker calls (e.g. settings.commit) are deliberately unreachable here.
 */
export const routes = {
  "runtime.health": "GET /api/health",
  "runtime.resources": "GET /api/resources/status",
  "settings.read": "GET /api/state",
  "settings.replace": "PUT /api/state",
  "settings.apply": "PATCH /api/state",
  "session.snapshot": "GET /api/meeting",
  "session.enter": "POST /api/meeting/enter",
  "session.heartbeat": "POST /api/meeting/heartbeat",
  "session.leave": "POST /api/meeting/leave",
  "session.control": "POST /api/meeting/control",
  "session.presentation": "POST /api/meeting/presentation",
  "session.replay": "POST /api/meeting/replay",
  "conversation.send": "POST /api/chat",
  "conversation.interrupt": "POST /api/chat/interrupt",
  "conversation.screenReaction": "POST /api/chat/screen-reaction",
  "conversation.gameDecision": "POST /api/chat/minecraft-decision",
  "conversation.voice": "GET /api/chat/voice/:clip",
  "conversation.history": "GET /api/life/history",
  "conversation.live": "GET /api/life/live",
  "conversation.ack": "POST /api/life/ack",
  "memory.list": "GET /api/memories",
  "memory.add": "POST /api/memories",
  "memory.update": "PATCH /api/memories/:memory",
  "memory.delete": "DELETE /api/memories/:memory",
  "archive.export": "GET /api/data/export",
  "archive.validate": "POST /api/data/validate",
  "archive.import": "POST /api/data/import",
  "archive.slots": "GET /api/checkpoints",
  "archive.live": "GET /api/checkpoints/live",
  "archive.read": "GET /api/checkpoints/:slot",
  "onboarding.snapshot": "GET /api/onboarding",
  "onboarding.opening": "POST /api/onboarding/opening",
  "intro.snapshot": "GET /api/intro",
  "intro.language": "POST /api/intro/language",
  "intro.verify": "POST /api/intro/verify",
  "intro.memory": "POST /api/intro/memory",
  "intro.finish": "POST /api/intro/finish",
  "intro.acknowledge": "POST /api/intro/acknowledge",
  "intro.speech": "POST /api/intro/tts",
  "model.probe": "POST /api/probe/llm",
  "speech.voices": "GET /api/tts/voices",
  "speech.sample": "GET /api/tts/voices/:id",
  "speech.status": "GET /api/tts/status",
  "speech.reference": "POST /api/tts/ref",
  "speech.synthesize": "POST /api/tts/speech",
  "recognition.status": "GET /api/asr/status",
  "vision.status": "GET /api/vision/status",
  "vision.capability": "POST /api/vision/capability",
  "vision.probe": "POST /api/vision/probe",
  "vision.store": "POST /api/vision/images",
  "vision.read": "GET /api/vision/images/:image",
  "vision.delete": "DELETE /api/vision/images/:image",
  "phone.snapshot": "GET /api/phone",
  "phone.friend": "GET /api/phone/qq/friends/:peer",
  "social.accounts": "GET /api/social/accounts",
  "social.retired": "GET /api/social/accounts/retired/records",
  "social.endWait": "POST /api/social/accounts/retired/end-wait",
  "social.configure": "PUT /api/social/accounts/:provider",
  "social.credentials": "POST /api/social/accounts/:provider/credentials",
  "social.connect": "POST /api/social/accounts/:provider/connect",
  "social.disconnect": "POST /api/social/accounts/:provider/disconnect",
  "social.resume": "POST /api/social/accounts/:provider/resume",
  "social.records": "GET /api/social/accounts/:provider/records",
  "social.reconcile": "POST /api/social/accounts/:provider/reconcile",
  "social.owner": "PUT /api/social/accounts/:provider/owner",
  "social.names": "POST /api/social/accounts/:provider/names",
  "social.status": "GET /api/social/accounts/:provider/runtime",
  "social.begin": "POST /api/social/accounts/:provider/runtime/begin",
  "social.cancel": "POST /api/social/accounts/:provider/runtime/cancel",
  "social.forget": "POST /api/social/accounts/:provider/runtime/forget",
  "social.refresh": "POST /api/social/accounts/:provider/runtime/refresh",
  "social.stop": "POST /api/social/accounts/:provider/runtime/stop",
  "qq.media": "GET /api/social/accounts/qq/media",
  "qq.addMedia": "POST /api/social/accounts/qq/media",
  "qq.removeMedia": "DELETE /api/social/accounts/qq/media/:media",
  "mods.list": "GET /api/mods",
  "mods.install": "POST /api/mods",
  "mods.catalog": "GET /api/mods/official",
  "mods.installOfficial": "POST /api/mods/official/:mod",
  "mods.configure": "PATCH /api/mods/:mod",
  "mods.remove": "DELETE /api/mods/:mod",
  "mods.asset": "GET /api/mods/:mod/assets/*path",
  "extensions.probe": "POST /api/extensions/probe",
  "extensions.activities": "GET /api/extensions/activities",
  "extensions.configure": "PATCH /api/extensions/activities",
  "computer.status": "GET /api/computer/status",
  "computer.start": "POST /api/computer/start",
  "computer.stop": "POST /api/computer/stop",
  "computer.configure": "PATCH /api/computer/settings",
  "computer.frames": "POST /api/computer/frames",
  "computer.access": "GET /api/computer/access",
  "computer.consent": "PUT /api/computer/access/consent",
  "computer.blocklist": "PUT /api/computer/access/blocklist",
  "computer.precheck": "POST /api/computer/access/precheck",
  "computer.permissions": "GET /api/computer/access/system",
  "computer.requestPermission": "POST /api/computer/access/system/:kind",
  "desktop.presence": "POST /api/computer/desktop/presence",
  "desktop.frame": "POST /api/computer/desktop/frame",
  "desktop.observation": "POST /api/computer/desktop/observation",
  "desktop.configure": "PATCH /api/computer/desktop/observation",
  "native.status": "GET /api/computer/native/status",
  "native.targets": "POST /api/computer/native/targets",
  "native.start": "POST /api/computer/native/start",
  "native.stop": "POST /api/computer/native/stop",
  "native.frame": "POST /api/computer/native/frame",
  "browser.status": "GET /api/browser/status",
  "browser.start": "POST /api/browser/start",
  "browser.stop": "POST /api/browser/stop",
  "browser.open": "POST /api/browser/open",
  "browser.actions": "POST /api/browser/actions",
  "minecraft.status": "GET /api/minecraft/status",
  "minecraft.sessions": "GET /api/minecraft/sessions",
  "minecraft.attach": "POST /api/minecraft/attach",
  "minecraft.connect": "POST /api/minecraft/connect",
  "minecraft.stop": "POST /api/minecraft/stop",
  "minecraft.install": "POST /api/minecraft/install",
  "minecraft.actions": "POST /api/minecraft/actions",
  "minecraft.tasks": "POST /api/minecraft/tasks",
} as const;

export type Command = keyof typeof routes;
export type Address = { command: Command; args: string[]; query: string };

const fixed = new Map<string, Command>();
const dynamic: { command: Command; pattern: RegExp }[] = [];
for (const command of Object.keys(routes) as Command[]) {
  const route = routes[command];
  if (!route.includes(":")) fixed.set(route, command);
  else
    dynamic.push({
      command,
      pattern: new RegExp(
        "^" +
          route.replace(/:\w+/g, "([^/]+)").replace(/\*path$/, "(.+)") +
          "$",
      ),
    });
}

export function address(method: string, url: string): Address {
  const separator = url.indexOf("?");
  const query = separator < 0 ? "" : url.slice(separator + 1);
  const key = method + " " + (separator < 0 ? url : url.slice(0, separator));
  const command = fixed.get(key);
  if (command) return { command, args: [], query };
  for (const route of dynamic) {
    const match = route.pattern.exec(key);
    if (match)
      return {
        command: route.command,
        args: match.slice(1).map(decodeURIComponent),
        query,
      };
  }
  throw Error("Unknown application operation");
}

export function resolveAddress({ command, args, query }: Address) {
  if (
    typeof command !== "string" ||
    !Object.hasOwn(routes, command) ||
    !Array.isArray(args) ||
    typeof query !== "string" ||
    query.length > 8192 ||
    /[\u0000-\u001F#]/.test(query)
  )
    throw Error("Invalid operation");
  let index = 0;
  const [method, template] = routes[command].split(" ");
  const path = template.replace(/:\w+|\*path/g, (key) => {
    const value = args[index++];
    if (
      typeof value !== "string" ||
      value.length > 4096 ||
      /[\\\u0000-\u001F?#]/.test(value) ||
      (key !== "*path" && value.includes("/")) ||
      value.split("/").some((part) => !part || part === "." || part === "..")
    )
      throw Error("Invalid operation argument");
    return value;
  });
  if (index !== args.length) throw Error("Unexpected operation arguments");
  return { method, path, query };
}

type Route<C extends Command> = (typeof routes)[C];
type ArgumentsFor<Path extends string> =
  Path extends `${string}/:${string}/${infer Tail}`
    ? [string, ...ArgumentsFor<`/${Tail}`>]
    : Path extends `${string}/:${string}` | `${string}/*path`
      ? [string]
      : [];

/** UI code names an operation. Only the standalone adapter formats an HTTP address. */
export function command<C extends Command>(
  name: C,
  ...args: ArgumentsFor<Route<C>>
): Address {
  return { command: name, args, query: "" };
}

export function withQuery(
  operation: Address,
  params: URLSearchParams,
): Address {
  return { ...operation, query: params.toString() };
}

export function webRequest(target: Address) {
  const { method, path, query } = resolveAddress(target);
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  return { method, path: query ? encoded + "?" + query : encoded };
}
