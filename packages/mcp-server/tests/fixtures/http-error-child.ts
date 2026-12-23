/**
 * Child process for the HTTP error-logging test: runs the real HTTP server with
 * authentication on and sends the parent the port it is listening on.
 */

import type { AddressInfo } from "node:net";
import { startHttpServer } from "../../src/http-server.ts";

const server = await startHttpServer(
  () => {
    throw new Error("no MCP request should reach the server factory in this test");
  },
  {
    port: 0,
    host: "127.0.0.1",
    auth: {
      username: "tester",
      password: "test-password",
      jwtSecret: "test-secret-test-secret-test-secret",
      jwtExpiry: "1h",
      issuerUrl: "http://localhost:3100",
      noAuth: false,
    },
  },
);

process.send?.((server.address() as AddressInfo).port);
