import { request } from 'node:http';

export interface HttpReply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface HttpOptions {
  host: string;
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
  timeout?: number;
}

/** Plain HTTP on purpose: the TV has no TLS, and fetch() can't send SUBSCRIBE. */
export function http(options: HttpOptions): Promise<HttpReply> {
  const { host, port, method, path, body, timeout = 4000 } = options;
  const headers: Record<string, string> = { ...options.headers };
  if (body !== undefined) {
    headers['Content-Length'] = String(Buffer.byteLength(body));
  }
  return new Promise((resolve, reject) => {
    const req = request({ host, port, method, path, headers, agent: false }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    // A whole-request deadline; the socket's own timeout only covers idle time.
    const deadline = setTimeout(() => req.destroy(new Error(`No reply from ${host} within ${timeout} ms`)), timeout);
    req.on('close', () => clearTimeout(deadline));
    req.on('error', reject);
    req.end(body);
  });
}
