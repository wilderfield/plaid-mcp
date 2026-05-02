import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ToolContext } from "../context.js";
import { jsonResult, plaidError } from "../format.js";

interface CompactCreditLiability {
  item_id: string;
  account_id: string;
  is_overdue: boolean | null;
  last_payment_amount: number | null;
  last_payment_date: string | null;
  last_statement_balance: number | null;
  last_statement_issue_date: string | null;
  minimum_payment_amount: number | null;
  next_payment_due_date: string | null;
  aprs: Array<{
    apr_percentage: number;
    apr_type: string;
    balance_subject_to_apr: number | null;
    interest_charge_amount: number | null;
  }>;
}

interface CompactStudentLiability {
  item_id: string;
  account_id: string;
  account_number: string | null;
  expected_payoff_date: string | null;
  guarantor: string | null;
  interest_rate_percentage: number | null;
  is_overdue: boolean | null;
  last_payment_amount: number | null;
  last_payment_date: string | null;
  last_statement_balance: number | null;
  last_statement_issue_date: string | null;
  loan_name: string | null;
  loan_status: { type: string | null; end_date: string | null } | null;
  minimum_payment_amount: number | null;
  next_payment_due_date: string | null;
  origination_date: string | null;
  origination_principal_amount: number | null;
  outstanding_interest_amount: number | null;
  payment_reference_number: string | null;
  pslf_status: unknown | null;
  repayment_plan: { type: string | null; description: string | null } | null;
  sequence_number: string | null;
  servicer_address: unknown | null;
  ytd_interest_paid: number | null;
  ytd_principal_paid: number | null;
}

interface CompactMortgageLiability {
  item_id: string;
  account_id: string;
  account_number: string | null;
  current_late_fee: number | null;
  escrow_balance: number | null;
  has_pmi: boolean | null;
  has_prepayment_penalty: boolean | null;
  interest_rate: { percentage: number | null; type: string | null } | null;
  last_payment_amount: number | null;
  last_payment_date: string | null;
  loan_term: string | null;
  loan_type_description: string | null;
  maturity_date: string | null;
  next_monthly_payment: number | null;
  next_payment_due_date: string | null;
  origination_date: string | null;
  origination_principal_amount: number | null;
  past_due_amount: number | null;
  property_address: unknown | null;
  ytd_interest_paid: number | null;
  ytd_principal_paid: number | null;
}

/**
 * `get_liabilities` — combined credit / student / mortgage liabilities
 * across every linked institution that has the `liabilities` product.
 */
export function registerLiabilityTools(
  server: McpServer,
  ctx: ToolContext,
): void {
  server.registerTool(
    "get_liabilities",
    {
      title: "Get liabilities",
      description:
        "Returns credit-card APRs and statement balances, student loan terms and balances, and mortgage rate/payoff details for every linked institution that supports Plaid Liabilities. " +
        "Skips institutions that don't have the liabilities product enabled.",
      inputSchema: {
        account_ids: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe(
            "Subset of opaque account_ids; if omitted, returns liabilities for every account that has any.",
          ),
      },
    },
    async ({ account_ids }) => {
      const items = ctx.store.listItems();

      const credit: CompactCreditLiability[] = [];
      const student: CompactStudentLiability[] = [];
      const mortgage: CompactMortgageLiability[] = [];

      for (const item of items) {
        const accessToken = ctx.store.getAccessToken(item.itemId);
        if (!accessToken) continue;
        try {
          const resp = await ctx.plaid.liabilitiesGet({
            access_token: accessToken,
            ...(account_ids ? { options: { account_ids } } : {}),
          });
          const liab = resp.data.liabilities;

          for (const c of liab.credit ?? []) {
            credit.push({
              item_id: item.itemId,
              account_id: c.account_id ?? "",
              is_overdue: c.is_overdue ?? null,
              last_payment_amount: c.last_payment_amount ?? null,
              last_payment_date: c.last_payment_date ?? null,
              last_statement_balance: c.last_statement_balance ?? null,
              last_statement_issue_date: c.last_statement_issue_date ?? null,
              minimum_payment_amount: c.minimum_payment_amount ?? null,
              next_payment_due_date: c.next_payment_due_date ?? null,
              aprs: (c.aprs ?? []).map((a) => ({
                apr_percentage: a.apr_percentage,
                apr_type: a.apr_type,
                balance_subject_to_apr: a.balance_subject_to_apr ?? null,
                interest_charge_amount: a.interest_charge_amount ?? null,
              })),
            });
          }
          for (const s of liab.student ?? []) {
            student.push({
              item_id: item.itemId,
              account_id: s.account_id ?? "",
              account_number: s.account_number ?? null,
              expected_payoff_date: s.expected_payoff_date ?? null,
              guarantor: s.guarantor ?? null,
              interest_rate_percentage: s.interest_rate_percentage ?? null,
              is_overdue: s.is_overdue ?? null,
              last_payment_amount: s.last_payment_amount ?? null,
              last_payment_date: s.last_payment_date ?? null,
              last_statement_balance: s.last_statement_balance ?? null,
              last_statement_issue_date: s.last_statement_issue_date ?? null,
              loan_name: s.loan_name ?? null,
              loan_status: s.loan_status
                ? {
                    type: s.loan_status.type ?? null,
                    end_date: s.loan_status.end_date ?? null,
                  }
                : null,
              minimum_payment_amount: s.minimum_payment_amount ?? null,
              next_payment_due_date: s.next_payment_due_date ?? null,
              origination_date: s.origination_date ?? null,
              origination_principal_amount:
                s.origination_principal_amount ?? null,
              outstanding_interest_amount:
                s.outstanding_interest_amount ?? null,
              payment_reference_number: s.payment_reference_number ?? null,
              pslf_status: s.pslf_status ?? null,
              repayment_plan: s.repayment_plan
                ? {
                    type: s.repayment_plan.type ?? null,
                    description: s.repayment_plan.description ?? null,
                  }
                : null,
              sequence_number: s.sequence_number ?? null,
              servicer_address: s.servicer_address ?? null,
              ytd_interest_paid: s.ytd_interest_paid ?? null,
              ytd_principal_paid: s.ytd_principal_paid ?? null,
            });
          }
          for (const m of liab.mortgage ?? []) {
            mortgage.push({
              item_id: item.itemId,
              account_id: m.account_id ?? "",
              account_number: m.account_number ?? null,
              current_late_fee: m.current_late_fee ?? null,
              escrow_balance: m.escrow_balance ?? null,
              has_pmi: m.has_pmi ?? null,
              has_prepayment_penalty: m.has_prepayment_penalty ?? null,
              interest_rate: m.interest_rate
                ? {
                    percentage: m.interest_rate.percentage ?? null,
                    type: m.interest_rate.type ?? null,
                  }
                : null,
              last_payment_amount: m.last_payment_amount ?? null,
              last_payment_date: m.last_payment_date ?? null,
              loan_term: m.loan_term ?? null,
              loan_type_description: m.loan_type_description ?? null,
              maturity_date: m.maturity_date ?? null,
              next_monthly_payment: m.next_monthly_payment ?? null,
              next_payment_due_date: m.next_payment_due_date ?? null,
              origination_date: m.origination_date ?? null,
              origination_principal_amount:
                m.origination_principal_amount ?? null,
              past_due_amount: m.past_due_amount ?? null,
              property_address: m.property_address ?? null,
              ytd_interest_paid: m.ytd_interest_paid ?? null,
              ytd_principal_paid: m.ytd_principal_paid ?? null,
            });
          }
        } catch (err) {
          const code = (
            err as { response?: { data?: { error_code?: string } } }
          )?.response?.data?.error_code;
          // Items without Liabilities enabled return PRODUCTS_NOT_SUPPORTED
          // or NO_LIABILITY_ACCOUNTS — silently skip those Items rather
          // than failing the whole call.
          if (
            code === "PRODUCTS_NOT_SUPPORTED" ||
            code === "NO_LIABILITY_ACCOUNTS" ||
            code === "PRODUCT_NOT_READY"
          ) {
            continue;
          }
          return plaidError("get_liabilities", err, { item_id: item.itemId });
        }
      }

      return jsonResult({ credit, student, mortgage });
    },
  );
}
