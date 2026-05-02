import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { logger } from "../logger.js";
import { plaidErrorCode } from "../plaid-client.js";

/**
 * Standard JSON-shaped tool result. Every tool returns a single
 * `text` content item containing pretty-printed JSON so a model running
 * the tool can parse it deterministically. We intentionally do NOT use
 * `structuredContent` here because not every MCP client surfaces it yet,
 * and a JSON-in-text payload works everywhere.
 */
export function jsonResult(data: unknown): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

export function errorResult(message: string, extra?: Record<string, unknown>): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({ error: message, ...(extra ?? {}) }, null, 2),
      },
    ],
  };
}

/**
 * Standardize errors from the Plaid SDK + DB lookups into a tool-friendly
 * payload. Returns a `CallToolResult` with isError:true.
 */
export function plaidError(
  toolName: string,
  err: unknown,
  context?: Record<string, unknown>,
): CallToolResult {
  const code = plaidErrorCode(err);
  const message =
    err instanceof Error ? err.message : "unknown error from Plaid";
  logger.warn(
    { tool: toolName, plaidCode: code, ...(context ?? {}), err },
    "tool failed",
  );
  return errorResult(message, {
    plaid_error_code: code,
    ...(context ?? {}),
  });
}
