import type { DeviceConnectorSpec } from "@lobu/connector-sdk";

export const sqliteFileDeviceConnector: DeviceConnectorSpec = {
  key: "sqlite.file",
  version: "1.0.0",
  name: "SQLite file",
  description: "Read a SQLite database file selected by the device owner.",
  requiredCapability: "sqlite.read",
  runtime: { platforms: ["headless", "macos"] },
  optionsSchema: {
    type: "object",
    required: ["path"],
    additionalProperties: false,
    properties: {
      path: {
        type: "string",
        minLength: 1,
        description: "Canonical absolute path on this device.",
      },
    },
  },
  queryAction: "query",
  actions: {
    query: {
      key: "query",
      name: "Query SQLite",
      description:
        "Execute one read-only SQLite statement with positional parameters.",
      kind: "read",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["sql"],
        properties: {
          sql: { type: "string", minLength: 1, maxLength: 20_000 },
          params: {
            type: "array",
            maxItems: 100,
            items: {
              anyOf: [{ type: "string" }, { type: "number" }, { type: "null" }],
            },
          },
          max_rows: {
            type: "integer",
            minimum: 1,
            maximum: 5000,
            default: 1000,
          },
          timeout_ms: {
            type: "integer",
            minimum: 100,
            maximum: 25_000,
            default: 10_000,
          },
        },
      },
      outputSchema: {
        type: "object",
        required: ["columns", "rows", "truncated", "elapsed_ms"],
        properties: {
          columns: { type: "array", items: { type: "string" } },
          rows: { type: "array", items: { type: "array" } },
          truncated: { type: "boolean" },
          truncated_reason: { enum: ["max_rows", "max_bytes"] },
          elapsed_ms: { type: "integer", minimum: 0 },
        },
      },
    },
  },
};
