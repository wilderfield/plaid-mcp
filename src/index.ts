import express from "express";
import { randomUUID } from "node:crypto";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadConfig } from "./config.js";
import { logger } from "./logger.js";
import { TokenStore } from "./db.js";
import { createPlaidClient } from "./plaid-client.js";
import { buildLinkRouter } from "./link/routes.js";
import { buildMcpServer } from "./mcp/server.js";

/**
 * Boots the persistent plaid-mcp service.
 *
 * Two surfaces, started together:
 *
 *   1. Express HTTP server on PORT — always running. Hosts:
 *        - /health                 (liveness probe; used by the Docker HEALTHCHECK)
 *        - /link/start             (HTML — user opens in a browser to link a bank)
 *        - /link/callback          (Plaid Link onSuccess POSTs here)
 *        - /link/admin/*           (when ADMIN_TOKEN is set; introspection)
 *        - POST /mcp               (only when MCP_TRANSPORT=http; bearer-gated)
 *
 *   2. MCP server, attached to either:
 *        - stdio (when MCP_TRANSPORT=stdio): the agent spawns this process
 *          and speaks JSON-RPC over stdin/stdout.
 *        - HTTP at POST /mcp (when MCP_TRANSPORT=http): the agent connects
 *          to a long-lived nanoclaw-hosted instance.
 *
 * The HTTP transport here is *stateless* (sessionIdGenerator: undefined) so
 * that a fleet of ephemeral agent containers can hit a single persistent
 * server without us having to track per-agent sessions.
 */
async function main(): Promise<void> {
  const cfg = loadConfig();
  logger.info(
    {
      transport: cfg.mcp.transport,
      port: cfg.port,
      plaidEnv: cfg.plaid.env,
      linkBaseUrl: cfg.linkBaseUrl,
      dbPath: cfg.dbPath,
    },
    "starting plaid-mcp",
  );

  const store = new TokenStore(cfg.dbPath, cfg.encryptionKey);
  const plaid = createPlaidClient(cfg);
  const mcpServer = buildMcpServer({ cfg, store, plaid });

  const app = express();
  app.disable("x-powered-by");
  app.use(buildLinkRouter(cfg, store, plaid));

  // --- MCP transport ---------------------------------------------------

  if (cfg.mcp.transport === "stdio") {
    const transport = new StdioServerTransport();
    await mcpServer.connect(transport);
    logger.info("MCP stdio transport connected");
  } else {
    // Each /mcp request gets a fresh stateless transport. This is the
    // pattern recommended in the MCP TS SDK README for stateless HTTP.
    app.post("/mcp", express.json({ limit: "1mb" }), async (req, res) => {
      const auth = req.headers.authorization || "";
      const expected = `Bearer ${cfg.mcp.bearerToken}`;
      if (auth !== expected) {
        res.status(401).json({
          jsonrpc: "2.0",
          error: { code: -32001, message: "unauthorized" },
          id: null,
        });
        return;
      }
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      try {
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, req.body);
        res.on("close", () => {
          void transport.close();
        });
      } catch (err) {
        logger.error({ err }, "MCP HTTP request failed");
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: { code: -32603, message: "internal error" },
            id: null,
          });
        }
        try {
          await transport.close();
        } catch {
          /* ignore */
        }
      }
    });

    // GET/DELETE on /mcp are part of the streamable spec for sessioned
    // transports; our stateless mode doesn't support them. Reply with the
    // canonical "method not allowed" envelope so misconfigured clients
    // don't hang.
    const notAllowed = (_req: express.Request, res: express.Response) => {
      res.status(405).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method Not Allowed" },
        id: null,
      });
    };
    app.get("/mcp", notAllowed);
    app.delete("/mcp", notAllowed);
  }

  // Generic error handler so unhandled exceptions in routes don't take
  // down the process.
  app.use(
    (
      err: Error,
      req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      const reqId = randomUUID();
      logger.error({ err, reqId, path: req.path }, "unhandled express error");
      if (!res.headersSent) {
        res.status(500).json({ error: "internal error", request_id: reqId });
      }
    },
  );

  const httpServer = app.listen(cfg.port, () => {
    logger.info(
      { port: cfg.port, mcpRoute: cfg.mcp.transport === "http" ? "/mcp" : null },
      "HTTP server listening",
    );
  });

  // Periodic sweep of expired link sessions (once a minute is plenty).
  const sweepTimer = setInterval(() => {
    try {
      const n = store.sweepExpiredSessions();
      if (n > 0) logger.debug({ n }, "swept expired link sessions");
    } catch (err) {
      logger.warn({ err }, "session sweep failed");
    }
  }, 60_000);
  sweepTimer.unref();

  // --- graceful shutdown ----------------------------------------------

  let shuttingDown = false;
  const shutdown = (sig: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ sig }, "shutting down");
    clearInterval(sweepTimer);
    httpServer.close(() => {
      try {
        store.close();
      } catch (err) {
        logger.warn({ err }, "store close failed");
      }
      process.exit(0);
    });
    // Hard exit after 10s if HTTP server refuses to drain.
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  logger.fatal({ err }, "plaid-mcp failed to start");
  process.exit(1);
});
