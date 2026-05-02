// Minimal liveness probe used by the Docker HEALTHCHECK.
// We hit /health on plain HTTP — TLS terminates upstream at nanoclaw, the
// container only ever speaks HTTP internally.
import http from "node:http";

const port = process.env.PORT || 3333;

http
  .get(
    { hostname: "127.0.0.1", port, path: "/health", timeout: 5000 },
    (res) => process.exit(res.statusCode === 200 ? 0 : 1),
  )
  .on("error", () => process.exit(1));
