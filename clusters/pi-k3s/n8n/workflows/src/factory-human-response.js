// The intake's answer, passed back to the caller with the intake's own status code (202/409/422/...).
const r = $input.first().json || {};
const status = Number(r.statusCode) || 502;
const out = r.body && typeof r.body === 'object' ? r.body : { error: 'intake_unreachable', detail: String(r.body || r.error || '').slice(0, 500) };
return [{ json: { status, ...out } }];
