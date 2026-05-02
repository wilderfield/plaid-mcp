import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ToolContext } from "../context.js";
import { logger } from "../../logger.js";
import { jsonResult, plaidError, errorResult } from "../format.js";
import { plaidErrorCode, RELINK_ERROR_CODES } from "../../plaid-client.js";

/**
 * Tools dealing with the set of linked Plaid Items themselves
 * (institutions and removal).
 */
export function registerInstitutionTools(
  server: McpServer,
  ctx: ToolContext,
): void {
  server.registerTool(
    "list_linked_institutions",
    {
      title: "List linked institutions",
      description:
        "Returns every bank/brokerage currently linked, including a `needs_relink` flag so the assistant can prompt the user to re-authenticate when Plaid has asked us to. " +
        "This call refreshes each Item's status by calling Plaid `/item/get`, so it costs one Plaid request per linked institution.",
      inputSchema: {},
    },
    async () => {
      const items = ctx.store.listItems();
      const out: Array<{
        item_id: string;
        institution_id: string | null;
        institution_name: string | null;
        linked_at: string;
        last_status: string;
        needs_relink: boolean;
        consent_expiration: string | null;
        last_error_code?: string;
      }> = [];
      for (const item of items) {
        const accessToken = ctx.store.getAccessToken(item.itemId);
        if (!accessToken) {
          out.push(toRow(item, true, "ACCESS_TOKEN_MISSING"));
          continue;
        }
        try {
          const resp = await ctx.plaid.itemGet({ access_token: accessToken });
          const errCode = resp.data.item.error?.error_code ?? null;
          const needsRelink = errCode
            ? RELINK_ERROR_CODES.has(errCode)
            : false;
          ctx.store.setItemStatus(
            item.itemId,
            needsRelink ? "needs_relink" : "healthy",
          );
          out.push({
            ...toRow(item, needsRelink),
            ...(errCode ? { last_error_code: errCode } : {}),
          });
        } catch (err) {
          const code = plaidErrorCode(err);
          const needsRelink = code ? RELINK_ERROR_CODES.has(code) : false;
          ctx.store.setItemStatus(
            item.itemId,
            needsRelink ? "needs_relink" : "unknown",
          );
          logger.warn(
            { itemId: item.itemId, code, err },
            "itemGet failed during list_linked_institutions",
          );
          out.push({
            ...toRow(item, needsRelink),
            ...(code ? { last_error_code: code } : {}),
          });
        }
      }
      return jsonResult({ institutions: out });
    },
  );

  server.registerTool(
    "remove_institution",
    {
      title: "Remove a linked institution",
      description:
        "Revokes the access token at Plaid and deletes the local record. " +
        "After this call the institution's data is no longer reachable; the user " +
        "would need to re-link the bank to use it again.",
      inputSchema: {
        item_id: z
          .string()
          .min(1)
          .describe("The opaque Plaid item_id returned by list_linked_institutions"),
      },
    },
    async ({ item_id }) => {
      const accessToken = ctx.store.getAccessToken(item_id);
      if (!accessToken) {
        return errorResult(`No linked institution with item_id=${item_id}`);
      }
      try {
        await ctx.plaid.itemRemove({ access_token: accessToken });
      } catch (err) {
        // If Plaid says the item is already gone, treat that as success.
        const code = plaidErrorCode(err);
        if (code !== "ITEM_NOT_FOUND" && code !== "INVALID_ACCESS_TOKEN") {
          return plaidError("remove_institution", err, { item_id });
        }
        logger.info(
          { itemId: item_id, code },
          "Plaid reports item already gone; removing local record",
        );
      }
      ctx.store.deleteItem(item_id);
      return jsonResult({ removed: true, item_id });
    },
  );
}

function toRow(
  item: { itemId: string; institutionId: string | null; institutionName: string | null; createdAt: number; consentExpiration: number | null; lastStatus: string },
  needsRelink: boolean,
  override?: string,
): {
  item_id: string;
  institution_id: string | null;
  institution_name: string | null;
  linked_at: string;
  last_status: string;
  needs_relink: boolean;
  consent_expiration: string | null;
  last_error_code?: string;
} {
  return {
    item_id: item.itemId,
    institution_id: item.institutionId,
    institution_name: item.institutionName,
    linked_at: new Date(item.createdAt * 1000).toISOString(),
    last_status: needsRelink ? "needs_relink" : item.lastStatus,
    needs_relink: needsRelink,
    consent_expiration: item.consentExpiration
      ? new Date(item.consentExpiration * 1000).toISOString()
      : null,
    ...(override ? { last_error_code: override } : {}),
  };
}
