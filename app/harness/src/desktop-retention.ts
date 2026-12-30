// Native window observations are actionable only in the live request. Persist a
// call/result pair for compaction without saving replayable input or UI data.
const windows = new Set(["computer_targets", "computer_request", "computer_observe",
  "computer_action", "computer_release", "screen_observe"]);
const actions = new Set(["click", "scroll", "type", "key", "focus", "press", "set_checked",
  "point", "guide", "double_click", "right_click", "hover", "drag", "select_text", "game"]);
const views = new Set(["window", "overview", "changes", "status", "control", "locate", "region"]);
const reviews = new Set(["REVIEW_SEND", "REVIEW_DELETE", "REVIEW_PAYMENT"]);

function facts(value: unknown): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return result;
  const row = value as Record<string, unknown>;
  for (const key of ["ok", "active", "executed", "verified", "indicated", "changed",
                     "releaseAtEnd", "handedBack"]) {
    if (typeof row[key] === "boolean") result[key] = row[key];
  }
  if (row.verified === true && typeof row.checked === "boolean") result.checked = row.checked;
  if (typeof row.view === "string" && views.has(row.view)) result.view = row.view;
  if (row.readback === "unavailable") result.readback = "unavailable";
  if (typeof row.code === "string" && reviews.has(row.code)) result.handedBack = true;
  return result;
}

function windowFacts(message: any) {
  if (message.isError) return {ok:false};
  try { return facts(JSON.parse(message.content[0].text)); }
  catch { return {}; } // No raw diagnostics, malformed data or partial JSON.
}

export function markWindowResult(message: any) {
  if (message.role !== "toolResult" || !windows.has(message.toolName)) return message;
  // The existing run-local flag follows pages and their context edits. The
  // tiny receipt survives an in-memory page replacement for the summarizer.
  return {...message, momoRunLocal:true, momoWindowFacts:windowFacts(message)};
}

export function durableWindowEntry(value: any) {
  if (value.type === "toolCall" && windows.has(value.name)) {
    const action = value.arguments?.action;
    const args = value.name === "computer_action" && actions.has(action) ? {action} : {};
    return {type:"toolCall", id:value.id, name:value.name, arguments:args};
  }
  if (value.role === "toolResult" && windows.has(value.toolName)) {
    const receipt = value.momoWindowFacts === undefined ? windowFacts(value) : facts(value.momoWindowFacts);
    return {role:"toolResult", toolCallId:value.toolCallId, toolName:value.toolName,
      isError:value.isError === true, content:[{type:"text", text:JSON.stringify(receipt)}],
      ...(typeof value.timestamp === "number" && {timestamp:value.timestamp})};
  }
}
