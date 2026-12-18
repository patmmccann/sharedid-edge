// The stubs of the vendors that modules send requests to from `run` (ID5 for `id5`, IntentIQ for `intentiq`), each as
// its own HTTP server, so the server's request really leaves it: the Node.js target runs each as a child process, and
// the `docker` target as a container next to the server's (the server's image, with `node` as the entry point, on the
// host's network). The server reaches a stub through the upstream stand-in's environment variable for it
// (`CONFORMANCE_ID5_STUB`, `CONFORMANCE_INTENTIQ_STUB`; upstream-stand-in.ts), a test preload no build includes.
//
// Every stub answers:
// - any request to the vendor's API: the vendor's answer, from the in-memory stand-in, recording what it received;
// - `GET /__requests`: what it has recorded, as a JSON array, for the check scripts (id5-checks.ts, intentiq-checks.ts);
// - `GET /__conformance_ready`: `ok`, for the targets' start-up wait.
import { createServer, type Server } from 'node:http';
import { argv } from 'node:process';
import { pathToFileURL } from 'node:url';

/** A stubbed vendor: the module that calls it, the stub's script in conformance/dist, and the stand-in's variable. */
export interface StubbedVendor {
  readonly module: string;
  readonly script: string;
  readonly env: string;
}

export const VENDOR_STUBS: readonly StubbedVendor[] = [
  { module: 'id5', script: 'id5-stub.js', env: 'CONFORMANCE_ID5_STUB' },
  { module: 'intentiq', script: 'intentiq-stub.js', env: 'CONFORMANCE_INTENTIQ_STUB' }
];

/** The stubbed vendors whose module a configuration's SID_MODULES lists. */
export function stubbedVendors(config: Readonly<Record<string, string>>): readonly StubbedVendor[] {
  const modules = (config['SID_MODULES'] ?? '').split(',').map(name => name.trim());
  return VENDOR_STUBS.filter(vendor => modules.includes(vendor.module));
}

/** The largest request body read, in bytes. */
const MAX_BODY = 65_536;

/** What a stub does with one request to the vendor's API: what to record, and the answer. */
export type StubHandler = (request: Request) => Promise<{ readonly record: unknown; readonly response: Response }>;

/** Starts a stub on 127.0.0.1:`port`; resolves to the server once it's listening. */
export function startVendorStub(port: number, handle: StubHandler): Promise<Server> {
  const recorded: unknown[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(chunk);
    });
    req.on('end', () => {
      void (async () => {
        if (req.method === 'GET' && req.url === '/__requests') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(recorded));
          return;
        }
        if (req.method === 'GET' && req.url === '/__conformance_ready') {
          res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
          return;
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value);
        const method = req.method ?? 'GET';
        const body = method === 'GET' || method === 'HEAD' ? undefined : Buffer.concat(chunks).toString('utf8');
        const { record, response } = await handle(new Request(`http://127.0.0.1${req.url ?? '/'}`, { method, headers, ...(body === undefined ? {} : { body }) }));
        recorded.push(record);
        res.writeHead(response.status, { 'content-type': 'application/json' }).end(await response.text());
      })();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { resolve(server); });
  });
}

/** Runs a stub script from the command line (`node <script> <port>`), when `moduleUrl` is the script run. */
export async function runVendorStub(moduleUrl: string, handle: StubHandler): Promise<void> {
  if (argv[1] === undefined || moduleUrl !== pathToFileURL(argv[1]).href) return;
  const port = Number(argv[2]);
  if (!Number.isInteger(port) || port <= 0) throw new Error(`usage: node ${argv[1]} <port>`);
  await startVendorStub(port, handle);
}
