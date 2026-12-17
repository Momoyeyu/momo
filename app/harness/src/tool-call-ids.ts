/**
 * Providers sometimes restart at call_0 on every step. Pi, the tool result
 * journal and one-use image projections all need a stable key per invocation.
 * Keep valid provider IDs unchanged and reserve historical ones across folds.
 */
export class ToolCallIds {
  private readonly used = new Set<string>();
  private sequence = 0;

  constructor(messages) {
    for (const message of messages) {
      if (message.role === "tool") this.used.add(message.tool_call_id);
      if (message.role === "assistant")
        for (const call of message.tool_calls ?? []) this.used.add(call.id);
    }
  }

  claim(id: string) {
    if (!id || this.used.has(id)) {
      do id = "call_momo_" + ++this.sequence;
      while (this.used.has(id));
    }
    this.used.add(id);
    return id;
  }

  /** One decoder per provider stream. Fragments for one index share one ID.
   * Apply before pi-ai groups fragments, including a collision in one batch.
   */
  stream() {
    const byIndex = new Map<number, string>();
    const byProvider = new Map<string, string | null>();
    return (chunk) => {
      for (const choice of chunk?.choices ?? []) {
        if (choice.index > 0) continue;
        for (const call of choice.delta?.tool_calls ?? []) {
          const original = call.id;
          const indexed = Number.isSafeInteger(call.index);
          let assigned = indexed ? byIndex.get(call.index) : byProvider.get(original);
          if (assigned === null) throw new Error("Ambiguous tool call fragment");
          if (!assigned) {
            if (!indexed && !original) throw new Error("Unidentified tool call fragment");
            assigned = this.claim(original);
            if (indexed) byIndex.set(call.index, assigned);
          }
          if (original) {
            const previous = byProvider.get(original);
            byProvider.set(original, previous === undefined || previous === assigned ? assigned : null);
          }
          call.id = assigned;
        }
      }
    };
  }
}
