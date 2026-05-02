import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ToolContext } from "../context.js";
import { jsonResult, plaidError, errorResult } from "../format.js";

interface CompactAccount {
  item_id: string;
  account_id: string;
  name: string | null;
  official_name: string | null;
  mask: string | null;
  type: string | null;
  subtype: string | null;
  iso_currency_code: string | null;
  balances: {
    available: number | null;
    current: number | null;
    limit: number | null;
    iso_currency_code: string | null;
  };
}

/**
 * `list_accounts` and `get_balances` tools. Both walk one or all linked
 * Items; `get_balances` uses Plaid's real-time `accountsBalanceGet`,
 * `list_accounts` uses the cheaper cached `accountsGet`.
 */
export function registerAccountTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "list_accounts",
    {
      title: "List accounts",
      description:
        "List every account (checking/savings/credit/loan/investment) for one or all linked institutions. " +
        "Balances returned here are cached by Plaid and may be up to ~24h stale. " +
        "Call `get_balances` if you need real-time balance values.",
      inputSchema: {
        item_id: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Restrict to one institution. Omit to list accounts across every linked institution.",
          ),
      },
    },
    async ({ item_id }) => {
      const items = pickItems(ctx, item_id);
      if (typeof items === "string") return errorResult(items);

      const accounts: CompactAccount[] = [];
      for (const item of items) {
        const accessToken = ctx.store.getAccessToken(item.itemId);
        if (!accessToken) continue;
        try {
          const resp = await ctx.plaid.accountsGet({ access_token: accessToken });
          for (const a of resp.data.accounts) {
            accounts.push(compactAccount(item.itemId, a));
          }
        } catch (err) {
          return plaidError("list_accounts", err, { item_id: item.itemId });
        }
      }
      return jsonResult({ accounts });
    },
  );

  server.registerTool(
    "get_balances",
    {
      title: "Get real-time balances",
      description:
        "Fetches fresh balance data via Plaid `/accounts/balance/get`. This is a paid endpoint " +
        "(billed by Plaid per call) and can take 10s+ for slow institutions. " +
        "Pass `account_ids` to limit which accounts are queried; otherwise all accounts at all linked institutions are queried.",
      inputSchema: {
        account_ids: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe(
            "Subset of opaque Plaid account_ids. The server figures out which Item each one belongs to.",
          ),
      },
    },
    async ({ account_ids }) => {
      const items = ctx.store.listItems();
      if (items.length === 0) {
        return jsonResult({ accounts: [] });
      }

      const accounts: CompactAccount[] = [];
      for (const item of items) {
        const accessToken = ctx.store.getAccessToken(item.itemId);
        if (!accessToken) continue;

        // accountsBalanceGet supports `options.account_ids` to scope a single
        // call to a subset; if the caller asked for ids that don't belong to
        // this item, Plaid will return INVALID_ACCOUNT_ID, so we instead
        // first call accountsGet to learn which ids are at this Item.
        let scopedIds: string[] | undefined;
        if (account_ids) {
          try {
            const inv = await ctx.plaid.accountsGet({
              access_token: accessToken,
            });
            const owned = new Set(inv.data.accounts.map((a) => a.account_id));
            scopedIds = account_ids.filter((id) => owned.has(id));
            if (scopedIds.length === 0) continue;
          } catch (err) {
            return plaidError("get_balances", err, { item_id: item.itemId });
          }
        }

        try {
          const resp = await ctx.plaid.accountsBalanceGet({
            access_token: accessToken,
            ...(scopedIds ? { options: { account_ids: scopedIds } } : {}),
          });
          for (const a of resp.data.accounts) {
            accounts.push(compactAccount(item.itemId, a));
          }
        } catch (err) {
          return plaidError("get_balances", err, { item_id: item.itemId });
        }
      }
      return jsonResult({ accounts });
    },
  );
}

function pickItems(
  ctx: ToolContext,
  itemId: string | undefined,
): { itemId: string }[] | string {
  if (itemId) {
    const item = ctx.store.getItem(itemId);
    if (!item) return `No linked institution with item_id=${itemId}`;
    return [{ itemId: item.itemId }];
  }
  return ctx.store.listItems().map((it) => ({ itemId: it.itemId }));
}

function compactAccount(
  itemId: string,
  // Plaid's account shape is wide; we only extract the fields callers need.
  a: {
    account_id: string;
    name?: string | null;
    official_name?: string | null;
    mask?: string | null;
    type?: string | null;
    subtype?: string | null;
    balances: {
      available?: number | null;
      current?: number | null;
      limit?: number | null;
      iso_currency_code?: string | null;
    };
  },
): CompactAccount {
  return {
    item_id: itemId,
    account_id: a.account_id,
    name: a.name ?? null,
    official_name: a.official_name ?? null,
    mask: a.mask ?? null,
    type: a.type ?? null,
    subtype: a.subtype ?? null,
    iso_currency_code: a.balances.iso_currency_code ?? null,
    balances: {
      available: a.balances.available ?? null,
      current: a.balances.current ?? null,
      limit: a.balances.limit ?? null,
      iso_currency_code: a.balances.iso_currency_code ?? null,
    },
  };
}
