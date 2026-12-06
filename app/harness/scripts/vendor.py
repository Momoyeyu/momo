"""Refresh the headless source subset from the reviewed Pi Git object."""
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "vendor/pi"
SHA = "1f6f319bb28992a40b99c147fffb23b65a23129d"
checkout = Path(sys.argv[1])


def source(name):
    return subprocess.check_output(["git", "-C", str(checkout), "show", f"{SHA}:{name}"]).decode()


def emit(name, data):
    target = OUTPUT / name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(data)


def copy(path):
    emit(path, source(path))


def section(raw, start, end):
    a = raw.index(start)
    return raw[a:raw.index(end, a)]


def method(raw, start):
    a = raw.index(start)
    return raw[a:raw.index("\n\t}", a) + 3]


copy("LICENSE")
copy("packages/schema/THIRD_PARTY_NOTICES/typebox-LICENSE")
files = subprocess.check_output(["git", "-C", str(checkout), "ls-tree", "-r", "--name-only", SHA, "packages/schema/src"]).decode().splitlines()
for path in files:
    copy(path)
for name in ["agent", "agent-loop", "stream-fn", "types"]:
    copy(f"packages/agent/src/{name}.ts")
for name in ["types", "api/openai-completions", "api/simple-options", "api/constrained-sampling", "api/github-copilot-headers", "api/openai-prompt-cache", "api/transform-messages",
             "utils/error-body", "utils/event-stream", "utils/hash", "utils/headers", "utils/identity", "utils/openrouter-cost", "utils/provider-env", "utils/provider-retry", "utils/sanitize-unicode", "utils/streaming-json", "utils/text", "utils/transcript", "utils/validation", "utils/version", "utils/estimate", "utils/retry", "utils/sleep","utils/uuid","utils/json-parse"]:
    copy(f"packages/ai/src/{name}.ts")
models = source("packages/ai/src/models.ts")
emit("packages/ai/src/models.ts", models[models.index("export function calculateCost("):models.index("\n}", models.index("export function clampThinkingLevel"))+2] + "\n")
copy("packages/coding-agent/src/core/messages.ts")
copy("packages/coding-agent/src/core/nested-tool-calls.ts")
copy("packages/coding-agent/src/core/usage-totals.ts")
copy("packages/coding-agent/src/core/tools/tool-definition-wrapper.ts")
copy("packages/coding-agent/src/core/extensions/wrapper.ts")
raw = source("packages/coding-agent/src/core/session-manager.ts")
emit("projection.ts", 'import {createCustomMessage,createBranchSummaryMessage,createCompactionSummaryMessage} from "./packages/coding-agent/src/core/messages.ts";\n' + section(raw, "function buildEntryIndex", "/**\n * Compute the default session directory"))
raw = source("packages/coding-agent/src/core/extensions/runner.ts")
emit("extension-hooks.ts", 'import {getCurrentSystemMessage} from "./packages/ai/src/utils/transcript.ts";\n'
     + section(raw,"function snapshotEventHandlers", "export async function emitProjectTrustEvent")
     + "export class ExtensionHooks {\n"
     + "\n".join(method(raw,"\t"+start) for start in ("hasHandlers(eventType:", "private isSessionBeforeEvent(", "async emit<TEvent", "async emitContext(", "async emitMessageEnd(", "async emitToolResult(event:", "async emitToolCall(event:")) + "\n}\n")
raw = source("packages/coding-agent/src/core/agent-session.ts")
emit("session-hooks.ts", 'import {runToolCall} from "./packages/agent/src/agent-loop.ts";\nimport {NestedToolCallRunner} from "./packages/coding-agent/src/core/nested-tool-calls.ts";\nexport class SessionHooks {\n' + "\n".join(method(raw,"\t"+start) for start in ("private _installAgentToolHooks():", "private async _beforeToolCall(", "private async _afterToolCall(", "private async _executeNestedToolCall(", "private _findLastAssistantMessage()", "private _replaceMessageInPlace(", "private async _emitExtensionEvent(")).replace(
    "await normalizeToolResultImages(content, {\n\t\t\tautoResizeImages: this.settingsManager.getImageAutoResize(),\n\t\t\t...(resizeOptions ? { resizeOptions } : {}),\n\t\t})", "await this.normalizeToolImages(content, resizeOptions)") + "\n}\n")
