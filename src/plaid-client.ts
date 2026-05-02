import {
  Configuration,
  CountryCode,
  PlaidApi,
  PlaidEnvironments,
  Products,
} from "plaid";
import type { AppConfig } from "./config.js";
import { logger } from "./logger.js";

/**
 * Thin wrapper that owns the singleton PlaidApi client.
 *
 * Plaid's generated SDK takes the client_id / secret in baseOptions headers
 * (apiKey / username / password fields don't apply for Plaid). All HTTP calls
 * return AxiosResponse — callers should consume `.data`.
 *
 * The `Plaid-Version` header pins the API surface so that newer Plaid versions
 * adding/renaming fields don't silently break our parsing code.
 */
export function createPlaidClient(cfg: AppConfig): PlaidApi {
  const basePath = PlaidEnvironments[cfg.plaid.env];
  if (!basePath) {
    throw new Error(`Unknown Plaid environment: ${cfg.plaid.env}`);
  }
  const configuration = new Configuration({
    basePath,
    baseOptions: {
      headers: {
        "PLAID-CLIENT-ID": cfg.plaid.clientId,
        "PLAID-SECRET": cfg.plaid.secret,
        "Plaid-Version": cfg.plaid.apiVersion,
      },
    },
  });
  logger.info(
    {
      plaidEnv: cfg.plaid.env,
      products: cfg.plaid.products,
      countries: cfg.plaid.countryCodes,
      apiVersion: cfg.plaid.apiVersion,
    },
    "Plaid client initialized",
  );
  return new PlaidApi(configuration);
}

/** Map our string list to Plaid's `Products` enum, surfacing typos loudly. */
export function resolveProducts(values: string[]): Products[] {
  const all = Object.values(Products) as string[];
  return values.map((v) => {
    if (!all.includes(v)) {
      throw new Error(
        `Unknown Plaid product: ${JSON.stringify(v)}. Valid: ${all.join(", ")}`,
      );
    }
    return v as Products;
  });
}

/** Map our string list to Plaid's `CountryCode` enum. */
export function resolveCountryCodes(values: string[]): CountryCode[] {
  const all = Object.values(CountryCode) as string[];
  return values.map((v) => {
    if (!all.includes(v)) {
      throw new Error(
        `Unknown Plaid country code: ${JSON.stringify(v)}. Valid: ${all.join(", ")}`,
      );
    }
    return v as CountryCode;
  });
}

/**
 * Pull the Plaid `error_code` out of an axios error from the Plaid SDK.
 * The Plaid SDK throws AxiosError with `response.data.error_code`.
 */
export function plaidErrorCode(err: unknown): string | undefined {
  const e = err as
    | { response?: { data?: { error_code?: unknown } } }
    | undefined;
  const code = e?.response?.data?.error_code;
  return typeof code === "string" ? code : undefined;
}

/**
 * "needs_relink" Plaid error codes — when one of these comes back on a
 * data-fetch endpoint, the user must run the Link flow again in update
 * mode. We don't auto-trigger that; we just surface the state.
 */
export const RELINK_ERROR_CODES = new Set<string>([
  "ITEM_LOGIN_REQUIRED",
  "PENDING_DISCONNECT",
  "PENDING_EXPIRATION",
  "ACCESS_NOT_GRANTED",
  "INSUFFICIENT_CREDENTIALS",
  "INVALID_CREDENTIALS",
  "INVALID_MFA",
  "INVALID_UPDATED_USERNAME",
  "MFA_NOT_SUPPORTED",
  "NO_ACCOUNTS",
  "USER_PERMISSION_REVOKED",
  "USER_SETUP_REQUIRED",
]);
