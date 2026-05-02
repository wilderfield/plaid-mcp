import { randomUUID } from "node:crypto";
import { signHmac, verifyHmac } from "./crypto.js";

/**
 * Browser-facing link URLs carry two query params:
 *
 *   ?s=<session_id>&sig=<HMAC>
 *
 * `sig` is HMAC-SHA256 over `s=<session_id>` keyed by LINK_SESSION_SECRET.
 * The session row in SQLite is the source of truth (created at
 * initiate_link, looked up by id). The HMAC just guarantees that the
 * session_id in the URL hasn't been tampered with — it doesn't add new
 * authority on top of the row, but it cheaply rejects garbage requests
 * before we touch the database.
 */

const SIG_PARAM = "sig";
const ID_PARAM = "s";

export interface SignedSession {
  id: string;
  url: string;
}

export function newSessionId(): string {
  return randomUUID();
}

export function buildLinkUrl(
  baseUrl: string,
  sessionId: string,
  secret: Buffer,
): string {
  const sig = signHmac(secret, signedPayload(sessionId));
  const url = new URL(baseUrl + "/link/start");
  url.searchParams.set(ID_PARAM, sessionId);
  url.searchParams.set(SIG_PARAM, sig);
  return url.toString();
}

/** OAuth redirect_uri for institutions that require OAuth (e.g. Chase in production).
 *  Plaid rejects redirect_uri values with query parameters, so this is a fixed path.
 *  Session context is passed to the return page via browser localStorage.
 */
export function buildOAuthReturnUrl(baseUrl: string): string {
  return `${baseUrl}/link/oauth-return`;
}

export function parseSignedSession(
  query: Record<string, unknown>,
  secret: Buffer,
): { ok: true; sessionId: string } | { ok: false; reason: string } {
  const id = query[ID_PARAM];
  const sig = query[SIG_PARAM];
  if (typeof id !== "string" || id.length === 0) {
    return { ok: false, reason: "missing session id" };
  }
  if (typeof sig !== "string" || sig.length === 0) {
    return { ok: false, reason: "missing signature" };
  }
  if (!verifyHmac(secret, signedPayload(id), sig)) {
    return { ok: false, reason: "bad signature" };
  }
  return { ok: true, sessionId: id };
}

function signedPayload(sessionId: string): string {
  return `${ID_PARAM}=${sessionId}`;
}
