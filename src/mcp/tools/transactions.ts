import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ToolContext } from "../context.js";
import { jsonResult, plaidError, errorResult } from "../format.js";

/**
 * Transaction-related MCP tools: paginated fetch, server-side search, and
 * monthly aggregation. The aggregation tool is what keeps an LLM's context
 * window from drowning in raw rows when the user asks "how much did we
 * spend on groceries last month" — it does the math here.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;

// Plaid caps each /transactions/get call at 500. We expose 250 to keep
// individual MCP responses small enough to fit in typical context windows.
const PAGE_SIZE = 250;
// Hard ceiling on rows search/summary will scan. Avoids runaway costs if
// somebody asks search across a 5-year window with no filter.
const SEARCH_HARD_CAP = 5000;

interface CompactTxn {
  item_id: string;
  account_id: string;
  transaction_id: string;
  date: string;
  authorized_date: string | null;
  amount: number;
  iso_currency_code: string | null;
  name: string;
  merchant_name: string | null;
  category: string[] | null;
  personal_finance_category: {
    primary: string | null;
    detailed: string | null;
  } | null;
  pending: boolean;
  payment_channel: string | null;
}

export function registerTransactionTools(
  server: McpServer,
  ctx: ToolContext,
): void {
  server.registerTool(
    "get_transactions",
    {
      title: "Get transactions (paginated)",
      description:
        "Fetch transactions in a date range across one or all linked institutions. " +
        "Returns at most ~250 rows per call; use the returned `next_cursor` to fetch the next page. " +
        "Dates are inclusive, formatted YYYY-MM-DD.",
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
          .describe(
            "Optional subset of opaque account_ids to filter by. Filtering happens client-side after the Plaid call.",
          ),
        cursor: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Opaque pagination cursor returned by a previous call. Omit for the first page.",
          ),
      },
    },
    async ({ start_date, end_date, account_ids, cursor }) => {
      if (start_date > end_date) {
        return errorResult("start_date must be <= end_date");
      }
      const items = ctx.store.listItems();
      if (items.length === 0) return jsonResult({ transactions: [], next_cursor: null });

      const start = decodeCursor(cursor);
      if (start === "invalid") return errorResult("invalid cursor");

      const transactions: CompactTxn[] = [];
      let itemIdx = start.itemIdx;
      let offset = start.offset;

      while (itemIdx < items.length && transactions.length < PAGE_SIZE) {
        const item = items[itemIdx]!;
        const accessToken = ctx.store.getAccessToken(item.itemId);
        if (!accessToken) {
          itemIdx += 1;
          offset = 0;
          continue;
        }
        const remaining = PAGE_SIZE - transactions.length;
        const count = Math.min(500, remaining);
        try {
          const resp = await ctx.plaid.transactionsGet({
            access_token: accessToken,
            start_date,
            end_date,
            options: {
              count,
              offset,
              ...(account_ids ? { account_ids } : {}),
            },
          });
          for (const t of resp.data.transactions) {
            transactions.push(compactTxn(item.itemId, t));
          }
          const seenForItem = offset + resp.data.transactions.length;
          if (seenForItem >= resp.data.total_transactions) {
            itemIdx += 1;
            offset = 0;
          } else {
            offset = seenForItem;
            // Page boundary: if we've filled the page but this item has more
            // to give, the cursor stays on this item at the new offset.
            if (transactions.length >= PAGE_SIZE) break;
          }
        } catch (err) {
          // PRODUCT_NOT_READY: Plaid is still seeding the initial fetch
          // (typically a few minutes after first link). Surface explicitly so
          // the agent can tell the user "try again in a minute".
          return plaidError("get_transactions", err, { item_id: item.itemId });
        }
      }

      const done = itemIdx >= items.length;
      return jsonResult({
        transactions,
        next_cursor: done ? null : encodeCursor({ itemIdx, offset }),
      });
    },
  );

  server.registerTool(
    "search_transactions",
    {
      title: "Search transactions",
      description:
        "Server-side filtered transaction search. Returns compact rows matching `query` (case-insensitive substring match against name/merchant_name) within the date window, optionally bounded by amount and category. " +
        `Scans up to ${SEARCH_HARD_CAP} transactions before bailing out — narrow the window if you need more.`,
      inputSchema: {
        query: z
          .string()
          .min(1)
          .describe(
            "Substring (case-insensitive) matched against transaction name and merchant_name.",
          ),
        since: z
          .string()
          .regex(DATE_RE)
          .optional()
          .describe("YYYY-MM-DD; defaults to 90 days before `until`."),
        until: z
          .string()
          .regex(DATE_RE)
          .optional()
          .describe("YYYY-MM-DD; defaults to today."),
        min_amount: z
          .number()
          .optional()
          .describe(
            "Minimum amount (Plaid convention: positive = money out, negative = money in).",
          ),
        max_amount: z.number().optional().describe("Maximum amount."),
        category: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Match if Plaid's personal_finance_category.primary or any legacy category[] entry matches (case-insensitive substring).",
          ),
      },
    },
    async ({ query, since, until, min_amount, max_amount, category }) => {
      const range = defaultDateRange(since, until);
      if (range.start > range.end) {
        return errorResult("since must be <= until");
      }
      const lowQuery = query.toLowerCase();
      const lowCategory = category?.toLowerCase();

      const matches: CompactTxn[] = [];
      let scanned = 0;
      const stop = await scanTransactions(
        ctx,
        range.start,
        range.end,
        SEARCH_HARD_CAP,
        (t) => {
          scanned += 1;
          if (!matchesText(t, lowQuery)) return;
          if (typeof min_amount === "number" && t.amount < min_amount) return;
          if (typeof max_amount === "number" && t.amount > max_amount) return;
          if (lowCategory && !matchesCategory(t, lowCategory)) return;
          matches.push(t);
        },
      );
      if (stop.kind === "error") {
        return plaidError("search_transactions", stop.err, stop.context);
      }
      return jsonResult({
        matches,
        scanned,
        truncated: stop.truncated,
        window: { since: range.start, until: range.end },
      });
    },
  );

  server.registerTool(
    "get_monthly_summary",
    {
      title: "Monthly spend summary",
      description:
        "Pre-aggregated spending for one calendar month, grouped by category or merchant. " +
        "Returns totals + counts per group plus an overall total — perfect for high-level monthly questions without sending the LLM raw rows.",
      inputSchema: {
        month: z
          .string()
          .regex(MONTH_RE, "must be YYYY-MM")
          .describe("Calendar month, YYYY-MM (e.g. 2026-04)."),
        group_by: z
          .enum(["category", "merchant"])
          .default("category")
          .optional()
          .describe(
            "How to group spending. `category` uses Plaid's personal_finance_category.primary; `merchant` uses merchant_name (falling back to transaction name).",
          ),
        include_pending: z
          .boolean()
          .default(false)
          .optional()
          .describe(
            "Include transactions that are still pending. Default false (pending txns can be re-stated later).",
          ),
      },
    },
    async ({ month, group_by, include_pending }) => {
      const groupBy = group_by ?? "category";
      const includePending = include_pending ?? false;
      const { start, end } = monthBounds(month);

      const totals = new Map<
        string,
        { group: string; count: number; total_out: number; total_in: number }
      >();
      let scanned = 0;
      let totalOut = 0;
      let totalIn = 0;

      const stop = await scanTransactions(
        ctx,
        start,
        end,
        SEARCH_HARD_CAP,
        (t) => {
          if (!includePending && t.pending) return;
          scanned += 1;
          if (t.amount > 0) totalOut += t.amount;
          else totalIn += -t.amount;
          const key = pickGroup(t, groupBy);
          const cur =
            totals.get(key) ??
            { group: key, count: 0, total_out: 0, total_in: 0 };
          cur.count += 1;
          if (t.amount > 0) cur.total_out += t.amount;
          else cur.total_in += -t.amount;
          totals.set(key, cur);
        },
      );

      if (stop.kind === "error") {
        return plaidError("get_monthly_summary", stop.err, stop.context);
      }

      const groups = [...totals.values()].sort(
        (a, b) => b.total_out - a.total_out,
      );

      return jsonResult({
        month,
        group_by: groupBy,
        include_pending: includePending,
        scanned,
        truncated: stop.truncated,
        totals: {
          total_spent: round2(totalOut),
          total_received: round2(totalIn),
        },
        groups: groups.map((g) => ({
          group: g.group,
          count: g.count,
          total_spent: round2(g.total_out),
          total_received: round2(g.total_in),
        })),
      });
    },
  );
}

// --- shared helpers -----------------------------------------------------

interface CursorState {
  itemIdx: number;
  offset: number;
}

function encodeCursor(c: CursorState): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

function decodeCursor(s: string | undefined): CursorState | "invalid" {
  if (!s) return { itemIdx: 0, offset: 0 };
  try {
    const j = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
    if (
      typeof j === "object" &&
      j !== null &&
      typeof (j as { itemIdx?: unknown }).itemIdx === "number" &&
      typeof (j as { offset?: unknown }).offset === "number"
    ) {
      return j as CursorState;
    }
    return "invalid";
  } catch {
    return "invalid";
  }
}

type ScanStop =
  | { kind: "ok"; truncated: boolean }
  | {
      kind: "error";
      err: unknown;
      context: Record<string, unknown>;
      truncated: boolean;
    };

/**
 * Walks every linked Item, paging Plaid in 500-row chunks, and feeds each
 * compact transaction into `visit()`. Stops early when `cap` rows have been
 * pulled (signaled by `truncated:true`) or when an item raises an error.
 */
async function scanTransactions(
  ctx: ToolContext,
  startDate: string,
  endDate: string,
  cap: number,
  visit: (t: CompactTxn) => void,
): Promise<ScanStop> {
  let pulled = 0;
  for (const item of ctx.store.listItems()) {
    const accessToken = ctx.store.getAccessToken(item.itemId);
    if (!accessToken) continue;
    let offset = 0;
    while (true) {
      const remaining = cap - pulled;
      if (remaining <= 0) return { kind: "ok", truncated: true };
      const count = Math.min(500, remaining);
      try {
        const resp = await ctx.plaid.transactionsGet({
          access_token: accessToken,
          start_date: startDate,
          end_date: endDate,
          options: { count, offset },
        });
        for (const t of resp.data.transactions) {
          visit(compactTxn(item.itemId, t));
          pulled += 1;
        }
        offset += resp.data.transactions.length;
        if (offset >= resp.data.total_transactions) break;
        if (resp.data.transactions.length === 0) break;
      } catch (err) {
        return {
          kind: "error",
          err,
          context: { item_id: item.itemId },
          truncated: false,
        };
      }
    }
  }
  return { kind: "ok", truncated: false };
}

function compactTxn(
  itemId: string,
  t: {
    transaction_id: string;
    account_id: string;
    amount: number;
    iso_currency_code?: string | null;
    date: string;
    authorized_date?: string | null;
    name: string;
    merchant_name?: string | null;
    category?: string[] | null;
    personal_finance_category?: {
      primary?: string | null;
      detailed?: string | null;
    } | null;
    pending: boolean;
    payment_channel?: string | null;
  },
): CompactTxn {
  return {
    item_id: itemId,
    account_id: t.account_id,
    transaction_id: t.transaction_id,
    date: t.date,
    authorized_date: t.authorized_date ?? null,
    amount: t.amount,
    iso_currency_code: t.iso_currency_code ?? null,
    name: t.name,
    merchant_name: t.merchant_name ?? null,
    category: t.category ?? null,
    personal_finance_category: t.personal_finance_category
      ? {
          primary: t.personal_finance_category.primary ?? null,
          detailed: t.personal_finance_category.detailed ?? null,
        }
      : null,
    pending: t.pending,
    payment_channel: t.payment_channel ?? null,
  };
}

function matchesText(t: CompactTxn, lowQuery: string): boolean {
  if (t.name.toLowerCase().includes(lowQuery)) return true;
  if (t.merchant_name && t.merchant_name.toLowerCase().includes(lowQuery)) {
    return true;
  }
  return false;
}

function matchesCategory(t: CompactTxn, lowCategory: string): boolean {
  const pfc = t.personal_finance_category?.primary?.toLowerCase();
  if (pfc && pfc.includes(lowCategory)) return true;
  const detailed = t.personal_finance_category?.detailed?.toLowerCase();
  if (detailed && detailed.includes(lowCategory)) return true;
  if (t.category) {
    for (const c of t.category) {
      if (c.toLowerCase().includes(lowCategory)) return true;
    }
  }
  return false;
}

function pickGroup(t: CompactTxn, groupBy: "category" | "merchant"): string {
  if (groupBy === "merchant") {
    return t.merchant_name ?? t.name ?? "(unknown merchant)";
  }
  return (
    t.personal_finance_category?.primary ??
    t.category?.[0] ??
    "(uncategorized)"
  );
}

function defaultDateRange(
  since: string | undefined,
  until: string | undefined,
): { start: string; end: string } {
  const today = new Date();
  const end = until ?? formatDate(today);
  let start = since;
  if (!start) {
    const d = new Date(`${end}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 90);
    start = formatDate(d);
  }
  return { start, end };
}

function monthBounds(month: string): { start: string; end: string } {
  const yr = parseInt(month.slice(0, 4), 10);
  const mo = parseInt(month.slice(5, 7), 10);
  const start = new Date(Date.UTC(yr, mo - 1, 1));
  const endDay = new Date(Date.UTC(yr, mo, 0)); // last day of month
  return { start: formatDate(start), end: formatDate(endDay) };
}

function formatDate(d: Date): string {
  const yr = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const da = String(d.getUTCDate()).padStart(2, "0");
  return `${yr}-${mo}-${da}`;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
