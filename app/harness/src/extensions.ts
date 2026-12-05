import { ExtensionHooks } from "../vendor/pi/extension-hooks.ts";
import { wrapRegisteredTools } from "../vendor/pi/packages/coding-agent/src/core/extensions/wrapper.ts";
const supported = new Set([
  "session_start",
  "session_shutdown",
  "session_compact",
  "before_agent_start",
  "context",
  "agent_start",
  "agent_end",
  "agent_settled",
  "turn_start",
  "turn_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "tool_call",
  "tool_result",
]);

// Only the capability-bearing headless portion of ExtensionAPI is exposed.
// Factories are installed by the host, never loaded from message data.
export class ExtensionRunner extends ExtensionHooks {
  extensions = [];
  constructor(
    readonly context,
    readonly onError,
  ) {
    super();
  }
  attach(path, factory) {
    const extension = { path, handlers: new Map(), tools: new Map() };
    this.extensions.push(extension);

    const registerTool = (definition) => {
      if (!this.extensions.includes(extension)) throw new Error("Extension registration has been withdrawn");
      if (
        typeof definition?.name !== "string" ||
        !definition.name ||
        !definition.parameters ||
        typeof definition.parameters !== "object" ||
        Array.isArray(definition.parameters) ||
        typeof definition.execute !== "function" ||
        this.extensions.some((ext) => ext.tools.has(definition.name))
      ) {
        throw new Error("Invalid or duplicate extension tool");
      }
      extension.tools.set(definition.name, { definition, extensionPath: path });
    };
    const on = (event, handler) => {
      if (!supported.has(event) || typeof handler !== "function")
        throw new Error("Unsupported headless Pi event: " + event);
      const handlers = extension.handlers.get(event) ?? [];
      extension.handlers.set(event, handlers);
      handlers.push(handler);
      return () => {
        const index = handlers.indexOf(handler);
        if (index >= 0) handlers.splice(index, 1);
      };
    };
    try {
      factory({ registerTool, on });
    } catch (error) {
      this.extensions.pop();
      throw error;
    }
  }
  getTools() {
    return wrapRegisteredTools(
      this.extensions.flatMap((ext) => [...ext.tools.values()]),
      this,
    );
  }
  createContext() {
    return this.context();
  }
  createToolContext(parentToolCallId, signal) {
    const ctx = this.createContext();
    return {
      ...ctx,
      executeTool: (name, args, options = {}) =>
        ctx.executeNested(parentToolCallId, name, args, { ...options, signal: options.signal ?? signal }),
    };
  }
  async beforeStart(prompt, systemPrompt) {
    let changed = false;
    const messages = [];
    for (const ext of this.extensions) {
      for (const handler of [...(ext.handlers.get("before_agent_start") ?? [])]) {
        const ctx = { ...this.createContext(), getSystemPrompt: () => systemPrompt };
        const result = await handler(
          {
            type: "before_agent_start",
            messageType: "user",
            prompt,
            systemPrompt,
            systemPromptOptions: { forceSystemPrompt: systemPrompt },
          },
          ctx,
        );
        if (result?.systemPrompt !== undefined) {
          systemPrompt = result.systemPrompt;
          changed = true;
        }
        if (result?.message) messages.push({ ...result.message, role: "custom", timestamp: Date.now() });
      }
    }
    return { systemPrompt: changed ? systemPrompt : undefined, messages };
  }
  emitError(error) {
    this.onError(error);
  }
}

export function businessTools(pi, schemas, rpc, check) {
  const owned = new Set(schemas.map((t) => t.function.name));
  pi.on("tool_call", (event) => {
    if (owned.has(event.toolName)) check(event.toolName);
  });
  pi.on("tool_result", (event) => {
    if (!owned.has(event.toolName) || event.isError) return;
    const first = event.content?.[0];
    if (first?.type !== "text") return;
    try {
      const domainResult = JSON.parse(first.text);
      if (domainResult?.ok === false) return { isError: true };
    } catch {
      /* Many domain tools intentionally return plain text. */
    }
  });
  for (const { function: definition } of schemas) {
    pi.registerTool({
      name: definition.name,
      label: definition.name,
      description: definition.description ?? "",
      parameters: definition.parameters ?? { type: "object", properties: {} },
      async execute(id, args) {
        check(definition.name);
        const message = await rpc("tool", {
          call: {
            id,
            type: "function",
            function: {
              name: definition.name,
              arguments: JSON.stringify(args),
            },
          },
        });
        if (message?.role !== "tool" || message.tool_call_id !== id || typeof message.content !== "string")
          throw new Error("Invalid domain tool response");
        return { content: [{ type: "text", text: message.content }], details: {} };
      },
    });
  }
}
