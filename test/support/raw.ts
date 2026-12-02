// A raw HTTP/1.1 client: sends exactly the bytes given, reads whatever comes
// back, and reports whether the server closed the connection.
import net from 'node:net';

export interface RawAnswer {
  text: string;
  status: number;
  headers: Record<string, string>;
  body: string;
  closed: boolean;
}

/** Sends `head` (and `body`, if any), then waits up to `waitMs` for the answer and the connection's end. */
export function raw(port: number, head: string, body: Buffer | string = '', waitMs = 2000): Promise<RawAnswer> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let text = '';
    let closed = false;
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      const [headPart = '', ...rest] = text.split('\r\n\r\n');
      const [statusLine = '', ...lines] = headPart.split('\r\n');
      const headers: Record<string, string> = {};
      for (const line of lines) {
        const i = line.indexOf(':');
        if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      resolve({ text, status: Number(statusLine.split(' ')[1]), headers, body: rest.join('\r\n\r\n'), closed });
    };
    const timer = setTimeout(finish, waitMs);
    socket.on('data', (d) => (text += d.toString('latin1')));
    socket.on('error', () => {});
    socket.on('close', () => {
      closed = true;
      finish();
    });
    socket.write(head.replace(/\n/g, '\r\n') + '\r\n\r\n');
    if (body.length) socket.write(body);
  });
}
