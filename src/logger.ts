import { pino } from "pino";
import { prettyFactory } from "pino-pretty";

/**
 * pino logger that always writes to stderr.
 *
 * MCP-over-stdio uses stdout for newline-delimited JSON-RPC. Anything we
 * emit to stdout would corrupt that stream, so logs MUST go to stderr.
 * The HTTP transport doesn't share that constraint but writing to stderr
 * unconditionally keeps `node dist/index.js | mcp-client` behavior identical
 * across both transports.
 */
const prettify = prettyFactory({
  colorize: process.stderr.isTTY === true,
  translateTime: "SYS:HH:MM:ss.l",
});

const stderrSink = {
  write(jsonLine: string): void {
    process.stderr.write(String(prettify(jsonLine)));
  },
};

export const logger = pino(
  {
    level: process.env["LOG_LEVEL"] || "info",
    base: { svc: "plaid-mcp" },
  },
  stderrSink,
);
