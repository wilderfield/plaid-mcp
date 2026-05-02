import type { PlaidApi } from "plaid";
import type { AppConfig } from "../config.js";
import type { TokenStore } from "../db.js";

/**
 * Shared dependencies handed to every MCP tool registrar. Keeping this in
 * one place means each tool module can import a single type instead of a
 * pile of unrelated bindings.
 */
export interface ToolContext {
  cfg: AppConfig;
  store: TokenStore;
  plaid: PlaidApi;
}
