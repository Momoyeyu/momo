const tool = {
  name: "harness_result_read",
  description: "Read a page of a compacted tool result using the entryId supplied by this run.",
  parameters: {
    type: "object",
    properties: {
      entryId: { type: "string" },
      offset: { type: "integer", minimum: 0 },
      limit: { type: "integer", minimum: 1, maximum: 4000 },
    },
    required: ["entryId"],
    additionalProperties: false,
  },
};

export const sessionResults = {
  id: "momo.session-results",
  offer: (context) => (context.hasOffloadedResult ? [{ type: "function", function: tool }] : []),
  create: (host) => (pi) => {
    for (const { function: definition } of host.schemas) {
      pi.registerTool({
        ...definition,
        label: "Read tool result",
        async execute(_id, args, signal) {
          host.check(definition.name);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  await host.readResult(definition.name, args.entryId, args.offset, args.limit, signal),
                ),
              },
            ],
            details: {},
          };
        },
      });
    }
  },
};
