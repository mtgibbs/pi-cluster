// A person's request for the factory (laptop/curl) -> one intake request (mtgibbs/fabro-factory docs/design/factory-intake.md).
// The caller is authenticated by the webhook's bearer; whatever it sends, the request goes in as
// source.kind=human, so a person can never pose as a research agent. The intake validates the rest.
const body = ($input.first().json || {}).body;
if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('factory-request: no JSON body');
const KEYS = ['v', 'target', 'dedupe_key', 'title', 'severity', 'problem'];
const req = {};
for (const k of KEYS) if (k in body) req[k] = body[k];
const ref = body.source && typeof body.source.ref === 'string' ? body.source.ref : '';
req.source = ref ? { kind: 'human', ref } : { kind: 'human' };
return [{ json: { url: 'http://factory-intake.fabro.svc.cluster.local:8080/requests', body: req } }];
