import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolContext } from "./context.js";
import { registerInstitutionTools } from "./tools/institutions.js";
import { registerAccountTools } from "./tools/accounts.js";
import { registerTransactionTools } from "./tools/transactions.js";
import { registerInvestmentTools } from "./tools/investments.js";
import { registerLiabilityTools } from "./tools/liabilities.js";
import { registerLinkTools } from "./tools/link.js";

/**
 * Builds the McpServer, registers every tool, and returns it. Transport
 * (stdio / HTTP) is wired up by the caller — the server itself is transport
 * agnostic.
 */
export function buildMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer(
    {
      name: "plaid-mcp",
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: {},
      },
      instructions:
        "Persistent Plaid MCP server. Use these tools to read a family's " +
        "linked bank, brokerage, credit-card, and loan accounts. The user " +
        "must complete the browser-based `initiate_link` flow once per " +
        "institution before any data tools will return rows for it. " +
        "Account/item identifiers (account_id, item_id) are opaque — pass " +
        "them around as-is; never try to parse them.",
    },
  );

  registerInstitutionTools(server, ctx);
  registerAccountTools(server, ctx);
  registerTransactionTools(server, ctx);
  registerInvestmentTools(server, ctx);
  registerLiabilityTools(server, ctx);
  registerLinkTools(server, ctx);

  return server;
}
