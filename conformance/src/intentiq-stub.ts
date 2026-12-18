// A stub of IntentIQ's ProfilesEngineServlet as its own HTTP server (vendor-stub.ts), for the `intentiq` module: a
// request gets IntentIQ's answer as the in-memory stand-in gives it (`intentiqStandIn`), and each request is recorded as
// `{ method, path, query, headers }` (the query as an object, header names lower-case) for intentiq-checks.ts.
//
//   node conformance/dist/intentiq-stub.js <port>    # listens on 127.0.0.1:<port>
import { intentiqRecord, intentiqStandIn } from './upstream-stand-in.js';
import { runVendorStub, type StubHandler } from './vendor-stub.js';

const handle: StubHandler = async request => ({ record: intentiqRecord(request), response: await intentiqStandIn(request) });

await runVendorStub(import.meta.url, handle);
