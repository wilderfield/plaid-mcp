import express, { type Request, type Response, type Router } from "express";
import type { PlaidApi } from "plaid";
import type { AppConfig } from "../config.js";
import type { TokenStore } from "../db.js";
import { logger } from "../logger.js";
import { plaidErrorCode } from "../plaid-client.js";
import { signHmac } from "../crypto.js";
import { parseSignedSession } from "../session.js";
import { renderLinkPage, renderOAuthReturnPage } from "./page.js";

interface CallbackBody {
  s?: unknown;
  sig?: unknown;
  public_token?: unknown;
  institution?: { id?: unknown; name?: unknown } | null;
  exit_error?: unknown;
  exit_message?: unknown;
}

/**
 * Builds the Express router that handles the browser-facing Plaid Link flow.
 *
 * Routes:
 *
 *   GET  /link/start?s=<session_id>&sig=<hmac>
 *        Returns the Plaid Link HTML page. Verifies the signed session id.
 *
 *   POST /link/callback
 *        Body: { s, sig, public_token, institution }
 *        Exchanges public_token → access_token, persists encrypted, marks
 *        session 'succeeded'. Browser-only — never called by the agent.
 *
 *   GET  /health
 *        Liveness probe (no auth, no DB).
 */
export function buildLinkRouter(
  cfg: AppConfig,
  store: TokenStore,
  plaid: PlaidApi,
): Router {
  const router = express.Router();

  router.use(express.json({ limit: "32kb" }));

  router.get("/health", (_req, res) => {
    res.json({ ok: true, ts: Date.now() });
  });

  router.get("/link/start", (req: Request, res: Response) => {
    const parsed = parseSignedSessionFromQuery(
      req.query as Record<string, unknown>,
      cfg,
    );
    if (!parsed.ok) {
      res.status(400).send(`Invalid link URL: ${parsed.reason}`);
      return;
    }
    const session = store.getLinkSession(parsed.sessionId);
    if (!session) {
      res.status(404).send("Link session not found.");
      return;
    }
    if (session.status !== "pending") {
      res
        .status(410)
        .send(
          `Link session already ${session.status}. Ask the assistant for a new link.`,
        );
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader(
      "Cache-Control",
      "no-store, no-cache, must-revalidate, private",
    );
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.send(
      renderLinkPage({
        linkToken: session.linkToken,
        sessionId: session.id,
        signature: signHmac(cfg.linkSessionSecret, `s=${session.id}`),
        institutionHint: session.institutionHint,
      }),
    );
  });

  // OAuth return: Plaid redirects here after Chase/etc OAuth. Session context
  // is read from localStorage (saved by the /link/start page). No query params
  // or server-side session lookup needed here — Plaid requires a clean URI.
  router.get("/link/oauth-return", (_req: Request, res: Response) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.send(renderOAuthReturnPage());
  });

  router.post("/link/callback", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as CallbackBody;
    const parsed = parseSignedSession(
      { s: body.s, sig: body.sig },
      cfg.linkSessionSecret,
    );
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.reason });
      return;
    }
    const session = store.getLinkSession(parsed.sessionId);
    if (!session) {
      res.status(404).json({ error: "session not found" });
      return;
    }
    if (session.status !== "pending") {
      res.status(409).json({ error: `session already ${session.status}` });
      return;
    }

    // Plaid Link onExit — record failure and return.
    if (body.exit_error !== undefined) {
      const code = String(body.exit_error);
      const msg =
        typeof body.exit_message === "string" ? body.exit_message : null;
      store.markLinkSession(session.id, {
        status: "failed",
        errorMessage: msg ? `${code}: ${msg}` : code,
      });
      logger.info(
        { sessionId: session.id, code },
        "link session ended without success",
      );
      res.json({ ok: true });
      return;
    }

    if (typeof body.public_token !== "string" || body.public_token.length === 0) {
      res.status(400).json({ error: "missing public_token" });
      return;
    }

    try {
      const exchange = await plaid.itemPublicTokenExchange({
        public_token: body.public_token,
      });
      const itemId = exchange.data.item_id;
      const accessToken = exchange.data.access_token;

      const institutionId =
        typeof body.institution?.id === "string" ? body.institution.id : null;
      const institutionName =
        typeof body.institution?.name === "string"
          ? body.institution.name
          : null;

      // Pull the consent expiration from /item/get if present.
      let consentExpiration: number | null = null;
      try {
        const itemResp = await plaid.itemGet({ access_token: accessToken });
        const ce = itemResp.data.item.consent_expiration_time;
        if (typeof ce === "string" && ce.length > 0) {
          const t = Date.parse(ce);
          if (!Number.isNaN(t)) consentExpiration = Math.floor(t / 1000);
        }
      } catch (err) {
        logger.warn(
          { err, itemId },
          "itemGet failed during link callback (non-fatal)",
        );
      }

      store.upsertItem({
        itemId,
        accessToken,
        institutionId,
        institutionName,
        consentExpiration,
      });
      store.markLinkSession(session.id, {
        status: "succeeded",
        itemId,
      });
      logger.info(
        { sessionId: session.id, itemId, institutionName },
        "link succeeded — item stored",
      );
      res.json({ ok: true, item_id: itemId });
    } catch (err) {
      const code = plaidErrorCode(err) ?? "EXCHANGE_FAILED";
      logger.error(
        { err, sessionId: session.id, code },
        "public_token exchange failed",
      );
      store.markLinkSession(session.id, {
        status: "failed",
        errorMessage: code,
      });
      res.status(502).json({ error: code });
    }
  });

  // --- admin (optional, gated by ADMIN_TOKEN) ---------------------------

  if (cfg.adminToken) {
    router.use("/link/admin", (req, res, next) => {
      const auth = req.headers.authorization || "";
      const expected = `Bearer ${cfg.adminToken}`;
      if (auth !== expected) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      next();
    });
    router.get("/link/admin/sessions/:id", (req, res) => {
      const session = store.getLinkSession(req.params["id"] as string);
      if (!session) {
        res.status(404).json({ error: "not found" });
        return;
      }
      // Don't leak the link_token; it's single-use anyway, but defense-in-depth.
      const { linkToken: _omit, ...safe } = session;
      void _omit;
      res.json(safe);
    });
    router.get("/link/admin/items", (_req, res) => {
      res.json({ items: store.listItems() });
    });
  }

  return router;
}

function parseSignedSessionFromQuery(
  q: Record<string, unknown>,
  cfg: AppConfig,
): { ok: true; sessionId: string } | { ok: false; reason: string } {
  return parseSignedSession(q, cfg.linkSessionSecret);
}
