import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ToolContext } from "../context.js";
import { jsonResult, plaidError, errorResult } from "../format.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

interface CompactHolding {
  item_id: string;
  account_id: string;
  security_id: string;
  ticker_symbol: string | null;
  name: string | null;
  type: string | null;
  quantity: number;
  institution_value: number;
  institution_price: number;
  cost_basis: number | null;
  iso_currency_code: string | null;
}

interface CompactInvestmentTxn {
  item_id: string;
  account_id: string;
  investment_transaction_id: string;
  security_id: string | null;
  ticker_symbol: string | null;
  security_name: string | null;
  date: string;
  type: string | null;
  subtype: string | null;
  quantity: number;
  price: number;
  amount: number;
  fees: number | null;
  iso_currency_code: string | null;
}

/**
 * Investment tools — holdings (a snapshot) and investment transactions
 * (buys, sells, dividends, etc.).
 */
export function registerInvestmentTools(
  server: McpServer,
  ctx: ToolContext,
): void {
  server.registerTool(
    "get_investment_holdings",
    {
      title: "Get investment holdings",
      description:
        "Snapshot of all positions across investment accounts. Each position includes ticker, share count, market value, and (when Plaid has it) cost basis. " +
        "Pass `account_ids` to limit to specific brokerage accounts.",
      inputSchema: {
        account_ids: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe(
            "Subset of opaque account_ids; the server figures out which Item each one belongs to.",
          ),
      },
    },
    async ({ account_ids }) => {
      const items = ctx.store.listItems();
      const out: CompactHolding[] = [];
      for (const item of items) {
        const accessToken = ctx.store.getAccessToken(item.itemId);
        if (!accessToken) continue;
        try {
          const resp = await ctx.plaid.investmentsHoldingsGet({
            access_token: accessToken,
            ...(account_ids ? { options: { account_ids } } : {}),
          });
          // Build a security_id -> security map so each holding row is
          // self-contained and the agent doesn't have to cross-join.
          const securities = new Map(
            resp.data.securities.map((s) => [s.security_id, s]),
          );
          for (const h of resp.data.holdings) {
            const sec = securities.get(h.security_id);
            out.push({
              item_id: item.itemId,
              account_id: h.account_id,
              security_id: h.security_id,
              ticker_symbol: sec?.ticker_symbol ?? null,
              name: sec?.name ?? null,
              type: sec?.type ?? null,
              quantity: h.quantity,
              institution_value: h.institution_value,
              institution_price: h.institution_price,
              cost_basis: h.cost_basis ?? null,
              iso_currency_code: h.iso_currency_code ?? null,
            });
          }
        } catch (err) {
          // Items without the `investments` product return PRODUCT_NOT_READY
          // or NO_INVESTMENT_ACCOUNTS — skip those rather than failing.
          const code = (err as { response?: { data?: { error_code?: string } } })
            ?.response?.data?.error_code;
          if (
            code === "NO_INVESTMENT_ACCOUNTS" ||
            code === "PRODUCT_NOT_READY" ||
            code === "ADDITIONAL_CONSENT_REQUIRED" ||
            code === "ITEM_LOGIN_REQUIRED"
          ) {
            continue;
          }
          return plaidError("get_investment_holdings", err, {
            item_id: item.itemId,
          });
        }
      }
      return jsonResult({ holdings: out });
    },
  );

  server.registerTool(
    "get_investment_transactions",
    {
      title: "Get investment transactions",
      description:
        "Buy/sell/dividend/transfer activity in investment accounts within a date range. Returns one row per transaction. Date arguments are inclusive YYYY-MM-DD.",
      inputSchema: {
        start_date: z
          .string()
          .regex(DATE_RE, "must be YYYY-MM-DD")
          .describe("Inclusive start date, YYYY-MM-DD"),
        end_date: z
          .string()
          .regex(DATE_RE, "must be YYYY-MM-DD")
          .describe("Inclusive end date, YYYY-MM-DD"),
        account_ids: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe("Subset of opaque account_ids."),
      },
    },
    async ({ start_date, end_date, account_ids }) => {
      if (start_date > end_date) {
        return errorResult("start_date must be <= end_date");
      }
      const items = ctx.store.listItems();
      const out: CompactInvestmentTxn[] = [];

      for (const item of items) {
        const accessToken = ctx.store.getAccessToken(item.itemId);
        if (!accessToken) continue;
        let offset = 0;
        // Plaid caps investmentsTransactionsGet at 500 per call.
        while (true) {
          try {
            const resp = await ctx.plaid.investmentsTransactionsGet({
              access_token: accessToken,
              start_date,
              end_date,
              options: {
                count: 500,
                offset,
                ...(account_ids ? { account_ids } : {}),
              },
            });
            const securities = new Map(
              resp.data.securities.map((s) => [s.security_id, s]),
            );
            for (const t of resp.data.investment_transactions) {
              const sec = t.security_id
                ? securities.get(t.security_id)
                : undefined;
              out.push({
                item_id: item.itemId,
                account_id: t.account_id,
                investment_transaction_id: t.investment_transaction_id,
                security_id: t.security_id ?? null,
                ticker_symbol: sec?.ticker_symbol ?? null,
                security_name: sec?.name ?? null,
                date: t.date,
                type: t.type ?? null,
                subtype: t.subtype ?? null,
                quantity: t.quantity,
                price: t.price,
                amount: t.amount,
                fees: t.fees ?? null,
                iso_currency_code: t.iso_currency_code ?? null,
              });
            }
            offset += resp.data.investment_transactions.length;
            if (offset >= resp.data.total_investment_transactions) break;
            if (resp.data.investment_transactions.length === 0) break;
          } catch (err) {
            const code = (
              err as { response?: { data?: { error_code?: string } } }
            )?.response?.data?.error_code;
            if (
              code === "NO_INVESTMENT_ACCOUNTS" ||
              code === "PRODUCT_NOT_READY" ||
              code === "ADDITIONAL_CONSENT_REQUIRED" ||
              code === "ITEM_LOGIN_REQUIRED"
            ) {
              break;
            }
            return plaidError("get_investment_transactions", err, {
              item_id: item.itemId,
            });
          }
        }
      }
      return jsonResult({ investment_transactions: out });
    },
  );
}
