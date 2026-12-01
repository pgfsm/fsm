// safeHttp2Handler (#756): a malformed :authority is replaced, and a
// synchronous throw fails only its request.

import { assertEquals } from "@std/assert";
import type * as http2 from "node:http2";
import {
  isUsableAuthority,
  safeHttp2Handler,
} from "../src/safe-http2-handler.ts";

function fakeRequest(authority: string | undefined) {
  return {
    authority,
    url: "/svc/Method",
  } as unknown as http2.Http2ServerRequest;
}

function fakeResponse() {
  const res = {
    headersSent: false,
    status: undefined as number | undefined,
    ended: false,
    writeHead(status: number) {
      res.status = status;
      res.headersSent = true;
    },
    end() {
      res.ended = true;
    },
  };
  return res;
}

Deno.test("isUsableAuthority: a host[:port] yes, grpc-core's unix: default no", () => {
  assertEquals(isUsableAuthority("localhost"), true);
  assertEquals(isUsableAuthority("127.0.0.1:7443"), true);
  assertEquals(isUsableAuthority("gateway.pgfsm.svc"), true);
  assertEquals(
    isUsableAuthority("var%2Ffolders%2Fx%2FT%2Fpgfsm%2Ffsmlet.sock"),
    false,
  );
  assertEquals(isUsableAuthority(""), false);
  assertEquals(isUsableAuthority(undefined), false);
});

Deno.test("a malformed :authority reaches the handler as localhost; a good one unchanged", () => {
  const seen: (string | undefined)[] = [];
  const handler = safeHttp2Handler((req) => {
    seen.push(req.authority);
  }, ["test"]);
  handler(fakeRequest("var%2Ffolders%2Ffsmlet.sock"), fakeResponse() as never);
  handler(fakeRequest("127.0.0.1:7443"), fakeResponse() as never);
  assertEquals(seen, ["localhost", "127.0.0.1:7443"]);
});

Deno.test("a synchronous throw fails only that request, with a 500", () => {
  const handler = safeHttp2Handler(() => {
    throw new TypeError("Invalid URL");
  }, ["test"]);
  const res = fakeResponse();
  handler(fakeRequest("localhost"), res as never);
  assertEquals(res.status, 500);
  assertEquals(res.ended, true);
});
