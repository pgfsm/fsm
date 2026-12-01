// Keeps one bad request from crashing the gateway (#756). connect-node's
// adapter builds `new URL(path, "http://" + req.authority)` synchronously, in
// the HTTP/2 server's request listener: an `:authority` that isn't a URL host
// (grpc-core sends the percent-encoded socket path for a `unix:` target)
// throws there, outside any promise, and the uncaught error ends the process.
//
// The authority carries no meaning on these servers (no virtual hosts), so an
// unparseable one is replaced with "localhost" and the request is served;
// anything else thrown synchronously fails only that request (HTTP 500).

import type * as http2 from "node:http2";
import { getLogger } from "@logtape/logtape";

type Handler = (
  req: http2.Http2ServerRequest,
  res: http2.Http2ServerResponse,
) => void;

/** Whether `authority` can be a URL's host (what connect-node needs). */
export function isUsableAuthority(authority: string | undefined): boolean {
  if (!authority) return false;
  try {
    new URL(`http://${authority}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * `handler` (a connect-node adapter, or a wrapper around one) for an HTTP/2
 * server, made safe against a malformed `:authority` and synchronous throws.
 */
export function safeHttp2Handler(
  handler: Handler,
  logCategory: string[],
): Handler {
  const logger = getLogger(logCategory);
  return (req, res) => {
    if (!isUsableAuthority(req.authority)) {
      logger.debug("Replacing unusable :authority {authority} with localhost", {
        authority: req.authority,
      });
      Object.defineProperty(req, "authority", {
        value: "localhost",
        configurable: true,
      });
    }
    try {
      handler(req, res);
    } catch (error) {
      logger.warn(
        "Request {path} failed before reaching its handler: {error}",
        {
          path: req.url,
          error,
        },
      );
      if (!res.headersSent) {
        res.writeHead(500);
      }
      res.end();
    }
  };
}
