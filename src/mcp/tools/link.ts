import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ToolContext } from "../context.js";
import { jsonResult, plaidError, errorResult } from "../format.js";
import { resolveCountryCodes, resolveProducts } from "../../plaid-client.js";
import { buildLinkUrl, newSessionId, buildOAuthReturnUrl } from "../../session.js";
import { logger } from "../../logger.js";

/**
 * Tools that drive the one-time browser link flow:
 *
 *   - initiate_link: mints a Plaid link_token + signs a session URL.
 *   - link_status:   the agent polls until succeeded/failed/expired.
 */
export function registerLinkTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "initiate_link",
    {
      title: "Start the bank-link flow",
      description:
        "Creates a one-time browser URL the user opens to link a new bank/brokerage. " +
        "Returns `{ url, session_id, expires_at }`. Send the URL to the user; poll `link_status(session_id)` to know when they finished. " +
        "Each call mints a fresh URL — don't reuse old ones.",
      inputSchema: {
        institution_hint: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional human-readable bank name to display on the link page (e.g. 'Chase'). Does not pre-select the institution in Plaid Link.",
          ),
        products: z
          .string()
          .optional()
          .describe(
            "Comma-separated Plaid products to request for this link session (e.g. 'transactions' for checking/savings, 'transactions,liabilities' for credit cards). Overrides the server default.",
          ),
      },
    },
    async ({ institution_hint, products: productsOverride }) => {
      const sessionId = newSessionId();
      const expiresAt =
        Math.floor(Date.now() / 1000) + ctx.cfg.linkSessionTtlSeconds;
      try {
        const productsArray = productsOverride
          ? productsOverride.split(',').map((p) => p.trim()).filter(Boolean)
          : ctx.cfg.plaid.products;
        const products = resolveProducts(productsArray);
        const countryCodes = resolveCountryCodes(ctx.cfg.plaid.countryCodes);
        const redirectUri = buildOAuthReturnUrl(ctx.cfg.linkBaseUrl);
        const resp = await ctx.plaid.linkTokenCreate({
          client_name: "BrAIn Plaid MCP",
          language: "en",
          country_codes: countryCodes,
          user: { client_user_id: ctx.cfg.plaid.userId },
          products,
          redirect_uri: redirectUri,
        });
        const linkToken = resp.data.link_token;
        ctx.store.createLinkSession({
          id: sessionId,
          linkToken,
          expiresAt,
          institutionHint: institution_hint ?? null,
        });
        const url = buildLinkUrl(
          ctx.cfg.linkBaseUrl,
          sessionId,
          ctx.cfg.linkSessionSecret,
        );
        logger.info(
          { sessionId, hint: institution_hint ?? null },
          "minted link session",
        );
        return jsonResult({
          url,
          session_id: sessionId,
          expires_at: new Date(expiresAt * 1000).toISOString(),
          ttl_seconds: ctx.cfg.linkSessionTtlSeconds,
        });
      } catch (err) {
        return plaidError("initiate_link", err, { sessionId });
      }
    },
  );

  server.registerTool(
    "link_status",
    {
      title: "Poll link session status",
      description:
        "Check whether the user has finished the browser link flow. " +
        "Returns one of `pending` | `succeeded` | `failed` | `expired`. " +
        "On success, also returns the new `item_id`. Safe to poll every few seconds.",
      inputSchema: {
        session_id: z
          .string()
          .min(1)
          .describe("The session_id returned by initiate_link."),
      },
    },
    async ({ session_id }) => {
      const session = ctx.store.getLinkSession(session_id);
      if (!session) {
        return errorResult(`unknown session_id=${session_id}`);
      }
      return jsonResult({
        session_id: session.id,
        status: session.status,
        item_id: session.itemId,
        error_message: session.errorMessage,
        institution_hint: session.institutionHint,
        created_at: new Date(session.createdAt * 1000).toISOString(),
        expires_at: new Date(session.expiresAt * 1000).toISOString(),
      });
    },
  );
}
