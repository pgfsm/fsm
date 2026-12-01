// A minimal test executor for the Sync Executor protocol (SPEC-018): one
// Session stream over the fsmlet's Unix socket. Not a *.test.ts file, so
// `deno test test/` doesn't run it on its own.

import { assert, assertEquals } from "@std/assert";
import * as net from "node:net";
import { createClient } from "@connectrpc/connect";
import {
  createGrpcTransport,
  Http2SessionManager,
} from "@connectrpc/connect-node";
import { SyncExecutorService } from "@pgfsm/proto-codegen-sync/syncexecutor/v1/connect";
import {
  CallResult,
  FsmVersion,
  Operation,
  OperationType,
  Register,
  SessionRequest,
} from "@pgfsm/proto-codegen-sync/syncexecutor/v1/pb";
import { AsyncQueue } from "../src/executor/server.ts";

export type SessionRequestMessage = InstanceType<typeof SessionRequest>;

// Structural view of what the engine sends back (the generated types widen
// under `deno check`, see server.ts).
export type Ack = {
  accepted: boolean;
  engineProtocolVersion: string;
  problems: {
    kind: number;
    fsmName: string;
    fsmVersion: string;
    message: string;
  }[];
};
export type Response = {
  payload: { case: string | undefined; value?: unknown };
};

/** A test executor: one Session stream over the socket. */
export function dial(socketPath: string) {
  const sessionManager = new Http2SessionManager(
    "http://localhost",
    undefined,
    { createConnection: () => net.connect(socketPath) },
  );
  const transport = createGrpcTransport({
    baseUrl: "http://localhost",
    httpVersion: "2",
    sessionManager,
  });
  const client = createClient(SyncExecutorService, transport) as unknown as {
    session(requests: AsyncIterable<SessionRequestMessage>): AsyncIterable<
      Response
    >;
  };
  const outbox = new AsyncQueue<SessionRequestMessage>();
  const responses = client.session(outbox)[Symbol.asyncIterator]();
  return {
    send: (payload: SessionRequestMessage["payload"]) =>
      outbox.push(new SessionRequest({ payload })),
    next: () => responses.next(),
    close: () => {
      outbox.close();
      sessionManager.abort();
    },
  };
}

export function register(
  executorId: string,
  language: string,
  fsmName = "creditCheck",
): SessionRequestMessage["payload"] {
  return {
    case: "register",
    value: new Register({
      executorId,
      language,
      protocolVersion: "1.0",
      sdkVersion: "0.1.0",
      fsmVersions: [
        new FsmVersion({
          fsmName,
          fsmVersion: "v01",
          fsmJsonDigest: "abc",
          operations: [
            new Operation({ type: OperationType.GUARD, name: "allSucceeded" }),
          ],
        }),
      ],
    }),
  };
}

export async function ackOf(session: ReturnType<typeof dial>): Promise<Ack> {
  const first = await session.next();
  assert(!first.done, "the stream ended before RegisterAck");
  assertEquals(first.value.payload.case, "registerAck");
  return first.value.payload.value as Ack;
}

/** What a test executor sees of a `Call` (structural, as above). */
export type CallFields = {
  callId: string;
  fsmName: string;
  fsmVersion: string;
  operationType: number;
  operationName: string;
  contextJson: string;
  eventJson: string;
  paramsJson: string;
  meta?: { instanceId: string; attempt: number };
  deadlineMs: number;
};

/** The next message, which must be a `Call`. */
export async function nextCall(
  session: ReturnType<typeof dial>,
): Promise<CallFields> {
  const next = await session.next();
  assert(!next.done, "the stream ended before a Call");
  assertEquals(next.value.payload.case, "call");
  return next.value.payload.value as CallFields;
}

/** Answers a call: a JSON value, no value, or an error. */
export function answer(
  session: ReturnType<typeof dial>,
  callId: string,
  outcome:
    | { case: "valueJson"; value: string }
    | { case: "noValue"; value: Record<string, never> }
    | {
      case: "error";
      value: { errorType: string; message: string; stack: string };
    },
) {
  session.send({
    case: "callResult",
    value: new CallResult({
      callId,
      // deno-lint-ignore no-explicit-any
      outcome: outcome as any,
      durationMs: 1,
    }),
  });
}
