import fs from "node:fs";
import path from "node:path";

/**
 * Lightweight `.env` loader. process.env always wins so that container
 * runtimes (and `MCP_BEARER_TOKEN=... node dist/index.js`) can override.
 */
function readEnvFile(): Record<string, string> {
  const envPath = path.resolve(process.cwd(), ".env");
  const result: Record<string, string> = {};
  try {
    const lines = fs.readFileSync(envPath, "utf-8").split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim();
      result[key] = value;
    }
  } catch {
    // .env is optional
  }
  return result;
}

const fileEnv = readEnvFile();

function raw(key: string): string | undefined {
  const v = process.env[key] ?? fileEnv[key];
  if (v === undefined) return undefined;
  if (v === "") return undefined;
  return v;
}

function required(key: string): string {
  const v = raw(key);
  if (v === undefined) {
    throw new Error(`Missing required env var: ${key}`);
  }
  return v;
}

function optional(key: string, fallback: string): string {
  return raw(key) ?? fallback;
}

function intEnv(key: string, fallback: number): number {
  const v = raw(key);
  if (v === undefined) return fallback;
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) {
    throw new Error(`Env var ${key} must be an integer, got ${JSON.stringify(v)}`);
  }
  return n;
}

function listEnv(key: string, fallback: string[]): string[] {
  const v = raw(key);
  if (v === undefined) return fallback;
  return v
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export type PlaidEnvName = "sandbox" | "development" | "production";
export type McpTransport = "stdio" | "http";

function parsePlaidEnv(v: string): PlaidEnvName {
  if (v === "sandbox" || v === "development" || v === "production") return v;
  throw new Error(
    `PLAID_ENV must be one of sandbox|development|production, got ${JSON.stringify(v)}`,
  );
}

function parseTransport(v: string): McpTransport {
  if (v === "stdio" || v === "http") return v;
  throw new Error(
    `MCP_TRANSPORT must be one of stdio|http, got ${JSON.stringify(v)}`,
  );
}

function parseHexKey(key: string, value: string, expectedBytes: number): Buffer {
  const trimmed = value.trim();
  if (!/^[0-9a-fA-F]+$/.test(trimmed)) {
    throw new Error(`${key} must be hex-encoded`);
  }
  if (trimmed.length !== expectedBytes * 2) {
    throw new Error(
      `${key} must be ${expectedBytes} bytes (${expectedBytes * 2} hex chars), got ${trimmed.length}`,
    );
  }
  return Buffer.from(trimmed, "hex");
}

export interface AppConfig {
  plaid: {
    clientId: string;
    secret: string;
    env: PlaidEnvName;
    apiVersion: string;
    products: string[];
    countryCodes: string[];
    userId: string;
  };
  /** AES-256-GCM key (32 raw bytes). Never log this. */
  encryptionKey: Buffer;
  /** HMAC secret used to sign link sessions (raw bytes). */
  linkSessionSecret: Buffer;
  linkSessionTtlSeconds: number;
  linkBaseUrl: string;
  port: number;
  adminToken?: string;
  mcp: {
    transport: McpTransport;
    bearerToken?: string;
  };
  dbPath: string;
  logLevel: string;
}

let cached: AppConfig | null = null;

export function loadConfig(): AppConfig {
  if (cached) return cached;

  const transport = parseTransport(optional("MCP_TRANSPORT", "http"));

  // PLAID_ENCRYPTION_KEY: 32 bytes hex (AES-256).
  const encryptionKey = parseHexKey(
    "PLAID_ENCRYPTION_KEY",
    required("PLAID_ENCRYPTION_KEY"),
    32,
  );

  // LINK_SESSION_SECRET: any random hex string of >= 32 bytes.
  const linkSessionSecretHex = required("LINK_SESSION_SECRET");
  if (!/^[0-9a-fA-F]+$/.test(linkSessionSecretHex.trim())) {
    throw new Error("LINK_SESSION_SECRET must be hex-encoded");
  }
  if (linkSessionSecretHex.length < 64) {
    throw new Error("LINK_SESSION_SECRET must be at least 32 bytes (64 hex chars)");
  }
  const linkSessionSecret = Buffer.from(linkSessionSecretHex.trim(), "hex");

  // Bearer token is required when running MCP over HTTP — otherwise the
  // Plaid data is exposed to anyone who can reach the port.
  const bearerToken = raw("MCP_BEARER_TOKEN");
  if (transport === "http" && !bearerToken) {
    throw new Error(
      "MCP_BEARER_TOKEN is required when MCP_TRANSPORT=http (HTTP transport must be authenticated).",
    );
  }

  cached = {
    plaid: {
      clientId: required("PLAID_CLIENT_ID"),
      secret: required("PLAID_SECRET"),
      env: parsePlaidEnv(optional("PLAID_ENV", "sandbox")),
      apiVersion: optional("PLAID_API_VERSION", "2020-09-14"),
      products: listEnv("PLAID_PRODUCTS", ["transactions"]),
      countryCodes: listEnv("PLAID_COUNTRY_CODES", ["US"]),
      userId: optional("PLAID_USER_ID", "family-default"),
    },
    encryptionKey,
    linkSessionSecret,
    linkSessionTtlSeconds: intEnv("LINK_SESSION_TTL_SECONDS", 900),
    linkBaseUrl: required("LINK_BASE_URL").replace(/\/+$/, ""),
    port: intEnv("PORT", 3333),
    adminToken: raw("ADMIN_TOKEN"),
    mcp: {
      transport,
      bearerToken,
    },
    dbPath: optional("DB_PATH", "./data/plaid-mcp.sqlite"),
    logLevel: optional("LOG_LEVEL", "info"),
  };
  return cached;
}
