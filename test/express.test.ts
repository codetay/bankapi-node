import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { MalformedEventError } from '../src/errors.js';
import { bankapiWebhook, type WebhookRequest } from '../src/express.js';

const SECRET = 'whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';
const TS = '1735689600';
const ID = 'msg_1';
const BODY = JSON.stringify({
  id: '0b6f3c1e-0000-4000-8000-000000000001',
  type: 'banking.credit',
  api_version: '2',
  created_at: '2025-01-01T00:00:00Z',
  org_id: '01a0a592-0000-7000-8000-000000000001',
  data: {
    transaction_id: 'btx_1',
    amount: 50000,
    currency: 'VND',
    bank: 'mb',
    bank_ref: 'R1',
    description: 'x',
    transaction_date: '2026-11-17T00:00:00Z',
  },
});

function sign(body: string, timestamp = TS): string {
  const key = Buffer.from(SECRET.slice('whsec_'.length), 'base64');
  return `v1,${createHmac('sha256', key).update(`${ID}.${timestamp}.${body}`).digest('base64')}`;
}

function makeReq(
  body: string | Buffer | undefined,
  headers: Record<string, string>,
  preParsed?: unknown,
): WebhookRequest {
  const stream =
    body === undefined ? Readable.from([]) : Readable.from([Buffer.from(body as string)]);
  return Object.assign(stream, {
    method: 'POST',
    headers,
    body: preParsed,
  }) as unknown as WebhookRequest;
}

function makeRes() {
  const res = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    ended: '' as string,
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
    },
    end(chunk?: string) {
      this.ended = chunk ?? '';
    },
  };
  return res as unknown as typeof res & Parameters<ReturnType<typeof bankapiWebhook>>[1];
}

function goodHeaders(body = BODY, timestamp = TS) {
  return {
    'webhook-id': ID,
    'webhook-timestamp': timestamp,
    'webhook-signature': sign(body, timestamp),
  };
}

/** Runs the middleware and resolves once next() or res.end() has happened. */
async function run(
  req: WebhookRequest,
  res: ReturnType<typeof makeRes>,
  options: Parameters<typeof bankapiWebhook>[0],
) {
  const next = vi.fn();
  const middleware = bankapiWebhook(options);
  await new Promise<void>((resolve) => {
    const originalEnd = res.end.bind(res);
    (res.end as any) = (chunk?: string) => {
      originalEnd(chunk);
      resolve();
    };
    next.mockImplementation(() => resolve());
    middleware(req, res, next);
  });
  return next;
}

const now = () => Number(TS);

describe('bankapiWebhook — accepted deliveries', () => {
  it('verifies a streamed body and attaches the event', async () => {
    const req = makeReq(BODY, goodHeaders());
    const res = makeRes();
    const next = await run(req, res, { secret: SECRET, now });
    expect(next).toHaveBeenCalledWith();
    expect(req.bankapiEvent).toEqual({
      id: '0b6f3c1e-0000-4000-8000-000000000001',
      type: 'banking.credit',
      api_version: '2',
      created_at: '2025-01-01T00:00:00Z',
      org_id: '01a0a592-0000-7000-8000-000000000001',
      data: {
        transaction_id: 'btx_1',
        amount: 50000,
        currency: 'VND',
        bank: 'mb',
        bank_ref: 'R1',
        description: 'x',
        transaction_date: '2026-11-17T00:00:00Z',
      },
      webhookId: ID,
      timestamp: Number(TS),
    });
  });

  it('reuses a Buffer body that an earlier express.raw() already captured', async () => {
    const req = makeReq(undefined, goodHeaders(), Buffer.from(BODY));
    const res = makeRes();
    const next = await run(req, res, { secret: SECRET, now });
    expect(next).toHaveBeenCalledWith();
    expect(req.bankapiEvent?.type).toBe('banking.credit');
  });

  it('reuses a string body', async () => {
    const req = makeReq(undefined, goodHeaders(), BODY);
    const res = makeRes();
    const next = await run(req, res, { secret: SECRET, now });
    expect(next).toHaveBeenCalledWith();
  });
});

describe('bankapiWebhook — rejected deliveries', () => {
  it('passes money it cannot read to the error handler, so the 500 makes BankAPI retry', async () => {
    const body = BODY.replace('"currency":"VND",', '');
    const req = makeReq(body, goodHeaders(body));
    const res = makeRes();
    const next = await run(req, res, { secret: SECRET, now });
    expect(next).toHaveBeenCalledWith(expect.any(MalformedEventError));
    expect(res.statusCode).toBe(0);
    expect(req.bankapiEvent).toBeUndefined();
  });

  it('answers 400 and never calls next when the signature is wrong', async () => {
    const req = makeReq(BODY, { ...goodHeaders(), 'webhook-signature': 'v1,deadbeef' });
    const res = makeRes();
    const next = await run(req, res, { secret: SECRET, now });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
    expect(req.bankapiEvent).toBeUndefined();
  });

  it('answers 400 when the timestamp is outside the tolerance', async () => {
    const req = makeReq(BODY, goodHeaders());
    const res = makeRes();
    const next = await run(req, res, { secret: SECRET, now: () => Number(TS) + 3600 });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
  });

  it('answers 400 when a required header is missing', async () => {
    const headers = goodHeaders();
    delete (headers as Record<string, string>)['webhook-timestamp'];
    const req = makeReq(BODY, headers);
    const res = makeRes();
    const next = await run(req, res, { secret: SECRET, now });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
  });

  it('does not leak why verification failed', async () => {
    const req = makeReq(BODY, { ...goodHeaders(), 'webhook-signature': 'v1,deadbeef' });
    const res = makeRes();
    await run(req, res, { secret: SECRET, now });
    expect(res.ended).not.toContain('mismatch');
    expect(res.ended).not.toContain(SECRET);
  });

  it('answers 413 and stops when the body exceeds the cap', async () => {
    const big = 'x'.repeat(2048);
    const req = makeReq(big, goodHeaders(big));
    const res = makeRes();
    const next = await run(req, res, { secret: SECRET, now, maxBodyBytes: 1024 });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(413);
  });

  it('honours a custom tolerance', async () => {
    const req = makeReq(BODY, goodHeaders());
    const res = makeRes();
    const next = await run(req, res, { secret: SECRET, now: () => Number(TS) + 60, tolerance: 30 });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
  });
});
