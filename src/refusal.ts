import type { IncomingMessage, ServerResponse } from 'node:http';
import { ConnectError } from '@connectrpc/connect';
import { codeToHttpStatus, errorToJsonBytes } from '@connectrpc/connect/protocol-connect';
import { setTrailerStatus } from '@connectrpc/connect/protocol-grpc';
import { answerAndClose, type Refusal } from 'node-http-refusal';

// The one place that answers a request connect-node never sees: a refusal
// from the request's headers alone, before any of its body is read. Nothing
// here depends on the HTTP version: node-http-refusal's `answerAndClose`
// does. Over HTTP/1.1 the answer carries `Connection: close` and the socket
// is destroyed once it is written; over HTTP/2 the answer's stream is reset
// once it is written and the session stays open. Either way nothing more of
// the body is read.

const GRPC = /^application\/grpc(?:-web(?:-text)?)?(?:[+;]|$)/i;

/** The most a refusal's body may hold: a refusal without a valid token, among others, stays under 1 KiB. */
export const MAX_REFUSAL_BODY = 1024;

/** `error` as an answer in the form the request's protocol reads errors in, its body at most 1 KiB. */
export function refusalFor(req: IncomingMessage, error: ConnectError): Refusal {
  const answer = answerFor(req, error);
  // The message comes from the token check, whose wording may change: one that won't fit gives way to a fixed one.
  const tooLong = (answer.body?.length ?? 0) > MAX_REFUSAL_BODY || Buffer.byteLength(error.rawMessage) > MAX_REFUSAL_BODY;
  return tooLong ? answerFor(req, new ConnectError('The request was refused.', error.code, error.metadata)) : answer;
}

function answerFor(req: IncomingMessage, error: ConnectError): Refusal {
  const headers: Record<string, string> = {};
  error.metadata.forEach((value, name) => (headers[name] = value));
  const contentType = req.headers['content-type'] ?? '';
  if (GRPC.test(contentType)) {
    // gRPC and gRPC-Web: a trailers-only answer, its status in the headers.
    setTrailerStatus(new Headers(), error).forEach((value, name) => (headers[name] = value));
    return { status: 200, headers: { ...headers, 'content-type': contentType.split(';')[0]! } };
  }
  // The Connect protocol, a GET included, and anything that isn't a protocol at all.
  return { status: codeToHttpStatus(error.code), headers: { ...headers, 'content-type': 'application/json' }, body: errorToJsonBytes(error, undefined) };
}

/** Answers `error` that way, then ends the connection (HTTP/1.1) or the stream (HTTP/2). */
export function refuse(req: IncomingMessage, res: ServerResponse, error: ConnectError): void {
  const { status, headers, body } = refusalFor(req, error);
  answerAndClose(req, res, status, headers, body);
}
