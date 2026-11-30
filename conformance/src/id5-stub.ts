// A stub of ID5's fetch endpoint as its own HTTP server (vendor-stub.ts), for the `id5` module: `POST <any path>` gets
// ID5's answer as the in-memory stand-in gives it (`id5StandIn`: one EID echoing what was sent in `ext.sent`, or ID5's
// opt-out for a `ua` with `ID5_OPT_OUT_MARKER`), and each request's JSON body is recorded for id5-checks.ts.
//
//   node conformance/dist/id5-stub.js <port>    # listens on 127.0.0.1:<port>
import { id5StandIn } from './upstream-stand-in.js';
import { runVendorStub, type StubHandler } from './vendor-stub.js';

const handle: StubHandler = async request => {
  const text = await request.text();
  let record: unknown = null;
  try {
    record = JSON.parse(text);
  } catch {
    // recorded as null
  }
  return { record, response: await id5StandIn(new Request(request.url, { method: 'POST', body: text })) };
};

await runVendorStub(import.meta.url, handle);
