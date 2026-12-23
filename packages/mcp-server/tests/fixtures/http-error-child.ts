/**
 * Child process for the HTTP error-logging test: runs the real HTTP server with
 * and without authentication and sends the parent both ports.
 */

import type { AddressInfo } from "node:net";
import { startHttpServer } from "../../src/http-server.ts";

// A message with a line that looks like a stack frame, which must not be logged.
const failingFactory = () => {
  throw new RangeError("SENTINEL7f3a\n    at SENTINEL7f3a");
};
const listen = { port: 0, host: "127.0.0.1" };

const server = await startHttpServer(failingFactory, {
  ...listen,
  auth: {
    username: "tester",
    password: "test-password",
    jwtSecret: "test-secret-test-secret-test-secret",
    jwtExpiry: "1h",
    issuerUrl: "http://localhost:3100",
    noAuth: false,
  },
});
const openServer = await startHttpServer(failingFactory, listen);

process.send?.([server, openServer].map((s) => (s.address() as AddressInfo).port));
