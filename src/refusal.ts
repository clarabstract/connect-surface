import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ConnectError } from '@connectrpc/connect';
import { codeToHttpStatus, errorToJsonBytes } from '@connectrpc/connect/protocol-connect';
import { setTrailerStatus } from '@connectrpc/connect/protocol-grpc';
import { answerAndClose } from 'node-http-refusal';

// The one place that answers a request connect-node never sees: a refusal
// from the request's headers alone, before any of its body is read. It is
// HTTP/1.1-specific: the answer carries `Connection: close` and the socket is
// destroyed once it is written, so nothing more of the body is read. Over
// HTTP/2 (not served yet) only this function changes: end the stream, not
// the connection.

const GRPC = /^application\/grpc(?:-web(?:-text)?)?(?:[+;]|$)/i;

/** Answers `error` in the form the request's protocol reads errors in, then ends the connection. */
export function refuse(req: IncomingMessage, res: ServerResponse, error: ConnectError): void {
  const headers: Record<string, string> = {};
  error.metadata.forEach((value, name) => (headers[name] = value));
  const contentType = req.headers['content-type'] ?? '';
  if (GRPC.test(contentType)) {
    // gRPC and gRPC-Web: a trailers-only answer, its status in the headers.
    setTrailerStatus(new Headers(), error).forEach((value, name) => (headers[name] = value));
    answerAndClose(req, res, 200, { ...headers, 'content-type': contentType.split(';')[0]! });
    return;
  }
  // The Connect protocol, a GET included, and anything that isn't a protocol at all.
  answerAndClose(req, res, codeToHttpStatus(error.code), { ...headers, 'content-type': 'application/json' }, errorToJsonBytes(error, undefined));
}
