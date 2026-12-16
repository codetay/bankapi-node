import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inspect, isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import { MalformedEventError, SignatureVerificationError } from '../src/errors.js';
import { constructEvent, decodeSecret, verifySignature } from '../src/webhook.js';
import { isWebhookEvent, WEBHOOK_EVENT_TYPES } from '../src/webhook-events.js';

interface Vector {
  name: string;
  note: string;
  secret: string;
  previous_secret?: string;
  must_ignore?: boolean;
  msg_id: string;
  timestamp: string;
  body: string;
  signature_header: string;
}

const file = JSON.parse(
  readFileSync(new URL('./fixtures/webhook_vectors_v2.json', import.meta.url), 'utf8'),
) as { tolerance_seconds: number; standard_webhooks_reference: Vector; vectors: Vector[] };

function byName(name: string): Vector {
  const v = file.vectors.find((x) => x.name === name);
  if (!v) throw new Error(`vector ${name} missing from the KIT-RS fixture`);
  return v;
}

const headersFor = (v: Vector): Record<string, string> => ({
  'webhook-id': v.msg_id,
  'webhook-timestamp': v.timestamp,
  'webhook-signature': v.signature_header,
});
const at = (v: Vector) => ({ now: Number(v.timestamp) });
const eventOf = (v: Vector) => constructEvent(v.body, headersFor(v), v.secret, at(v));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Its amount is a valid int64, but JSON.parse has already rounded it. */
const tooLarge = byName('banking.credit.amount_above_2_pow_53');
const mustIgnore = file.vectors.filter((v) => v.must_ignore === true);

describe('golden vectors from KIT-RS', () => {
  it('verifies every vector, and a rotating one with either secret', () => {
    expect(file.vectors).toHaveLength(9);
    expect(file.vectors.filter((v) => v.previous_secret)).not.toHaveLength(0);
    for (const v of file.vectors) {
      verifySignature(v.body, headersFor(v), v.secret, at(v));
      if (v === tooLarge) continue;
      const event = eventOf(v);
      expect(event.webhookId).toBe(v.msg_id);
      expect(event.api_version).toBe('2');
      if (v.previous_secret) {
        expect(constructEvent(v.body, headersFor(v), v.previous_secret, at(v)).id).toBe(event.id);
      }
    }
  });

  it('verifies a Buffer byte for byte', () => {
    const v = byName('banking.credit');
    expect(constructEvent(Buffer.from(v.body, 'utf8'), headersFor(v), v.secret, at(v)).type).toBe(
      'banking.credit',
    );
  });

  it('matches the Standard Webhooks reference signature', () => {
    const v = file.standard_webhooks_reference;
    expect(verifySignature(v.body, headersFor(v), v.secret, at(v)).webhookId).toBe(v.msg_id);
  });

  it('a base64url secret decodes to the same key', () => {
    const v = byName('banking.credit');
    const key = decodeSecret(v.secret);
    const urlSafe = `whsec_${key.toString('base64url')}`;
    expect(urlSafe).not.toContain('=');
    expect(decodeSecret(urlSafe).equals(key)).toBe(true);
    expect(constructEvent(v.body, headersFor(v), urlSafe, at(v)).webhookId).toBe(v.msg_id);
  });

  it('narrows banking.credit and reads amount and currency', () => {
    const event = eventOf(byName('banking.credit'));
    if (!isWebhookEvent(event, 'banking.credit')) throw new Error('banking.credit did not narrow');
    expect(event.data.amount).toBe(2500000);
    expect(event.data.currency).toBe('VND');
    expect(event.data.transaction_id).toMatch(/^btx_/);
    expect(event.org_id).toMatch(UUID);
  });

  it('marks exactly banking.payment_matched, flow.output and connector.test must_ignore', () => {
    expect(mustIgnore.map((v) => v.name).sort()).toEqual([
      'banking.payment_matched',
      'connector.test',
      'flow.output',
    ]);
  });

  it.each(mustIgnore.map((v) => [v.name, v] as const))(
    'never narrows a must_ignore vector to banking.credit: %s',
    (_name, v) => {
      const event = eventOf(v);
      expect(event.webhookId).toBe(v.msg_id);
      expect(isWebhookEvent(event, 'banking.credit')).toBe(false);
    },
  );

  it('narrows flow.output to its own type with a FlowOutputTrigger', () => {
    const event = eventOf(byName('flow.output'));
    if (!isWebhookEvent(event, 'flow.output')) throw new Error('flow.output did not narrow');
    expect(event.trigger.type).toBe('banking.credit');
    expect(event.data.amount).toBe(2500000);
  });

  it('parses an unknown type as an UnknownWebhookEnvelope', () => {
    const event = eventOf(byName('unknown.future_event'));
    expect(event.type).toBe('banking.future_event');
    expect((WEBHOOK_EVENT_TYPES as readonly string[]).includes(event.type)).toBe(false);
    expect(event.data).toEqual({ note: 'receivers must accept unknown types: A & B <tag> > end' });
  });

  it('refuses an amount above 2^53-1 instead of handing over the rounded one', () => {
    expect(tooLarge.body).toContain('"amount":9007199254740993');
    expect(() => eventOf(tooLarge)).toThrow(MalformedEventError);
  });

  it('types a calendar-date quota period as data, not an instant', () => {
    const event = eventOf(byName('quota.exceeded'));
    if (!isWebhookEvent(event, 'quota.exceeded')) throw new Error('not quota.exceeded');
    expect(event.data.period_end_exclusive).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('verification failures', () => {
  const v = byName('banking.credit');

  it('TestToleranceIsSymmetric', () => {
    const ts = Number(v.timestamp);
    for (const now of [ts - 300, ts + 300]) {
      expect(() => constructEvent(v.body, headersFor(v), v.secret, { now })).not.toThrow();
    }
    for (const now of [ts - 301, ts + 301]) {
      expect(() => constructEvent(v.body, headersFor(v), v.secret, { now })).toThrow(
        SignatureVerificationError,
      );
    }
  });

  it('binds the body, the id and the timestamp', () => {
    expect(() => constructEvent(`${v.body} `, headersFor(v), v.secret, at(v))).toThrow(
      'webhook signature mismatch',
    );
    expect(() =>
      constructEvent(v.body, { ...headersFor(v), 'webhook-id': 'other' }, v.secret, at(v)),
    ).toThrow('webhook signature mismatch');
    expect(() =>
      constructEvent(
        v.body,
        { ...headersFor(v), 'webhook-timestamp': String(Number(v.timestamp) + 1) },
        v.secret,
        {
          now: Number(v.timestamp),
        },
      ),
    ).toThrow('webhook signature mismatch');
  });

  it('ignores signature entries that are not v1', () => {
    const header = {
      ...headersFor(v),
      'webhook-signature': v.signature_header.replace(/^v1,/, 'v2,'),
    };
    expect(() => constructEvent(v.body, header, v.secret, at(v))).toThrow(
      'webhook signature mismatch',
    );
  });

  it('rejects missing headers, an empty secret and a body that is not an envelope', () => {
    const { ['webhook-id']: _omit, ...noId } = headersFor(v);
    expect(() => constructEvent(v.body, noId, v.secret, at(v))).toThrow(
      'missing webhook-id header',
    );
    expect(() => constructEvent(v.body, headersFor(v), '', at(v))).toThrow(
      SignatureVerificationError,
    );
    const ref = file.standard_webhooks_reference;
    expect(() => constructEvent(ref.body, headersFor(ref), ref.secret, at(ref))).toThrow(
      'signed payload is not a webhook envelope',
    );
  });

  it('reads headers case-insensitively and from a Headers object', () => {
    const upper = Object.fromEntries(
      Object.entries(headersFor(v)).map(([k, val]) => [k.toUpperCase(), val]),
    );
    expect(constructEvent(v.body, upper, v.secret, at(v)).webhookId).toBe(v.msg_id);
    expect(constructEvent(v.body, new Headers(headersFor(v)), v.secret, at(v)).webhookId).toBe(
      v.msg_id,
    );
  });
});

describe('the money of a banking event', () => {
  const v = byName('banking.credit');

  /** A signed delivery of `type` whose data holds exactly `money` beside a transaction id. */
  function deliver(type: string, money: Record<string, unknown>) {
    const envelope = JSON.parse(v.body) as Record<string, unknown>;
    const body = JSON.stringify({
      ...envelope,
      type,
      data: { transaction_id: 'btx_1', ...money },
    });
    const signature = createHmac('sha256', decodeSecret(v.secret))
      .update(`${v.msg_id}.${v.timestamp}.${body}`)
      .digest('base64');
    return constructEvent(
      body,
      { ...headersFor(v), 'webhook-signature': `v1,${signature}` },
      v.secret,
      at(v),
    );
  }

  const MONEY_TYPES = ['banking.credit', 'banking.debit', 'banking.payment_matched'];

  it.each(MONEY_TYPES)('reads both shapes of %s as amount and currency', (type) => {
    const expected = { transaction_id: 'btx_1', amount: 50000, currency: 'VND' };
    expect(deliver(type, { amount: 50000, currency: 'VND' }).data).toEqual(expected);
    expect(deliver(type, { amount_vnd: 50000 }).data).toEqual(expected);
  });

  it('keeps a currency other than VND, so it never equals a VND order', () => {
    const order = { total: 50000, currency: 'VND' };
    const event = deliver('banking.credit', { amount: 50000, currency: 'USD' });
    if (!isWebhookEvent(event, 'banking.credit')) throw new Error('not banking.credit');
    expect(event.data.amount).toBe(order.total);
    expect(event.data.currency).toBe('USD');
    expect(event.data.currency === order.currency).toBe(false);
  });

  it.each([
    ['amount without currency', { amount: 50000 }],
    ['both names', { amount: 50000, currency: 'VND', amount_vnd: 50000 }],
    ['both names without currency', { amount: 50000, amount_vnd: 50000 }],
    ['currency beside amount_vnd', { amount_vnd: 50000, currency: 'VND' }],
    ['null amount beside amount_vnd', { amount: null, amount_vnd: 50000 }],
    ['no amount', {}],
    ['a null currency', { amount: 50000, currency: null }],
    ['a currency that is no code', { amount: 50000, currency: 'vnd' }],
    ['a string amount', { amount: '50000', currency: 'VND' }],
    ['a fractional amount', { amount: 1.5, currency: 'VND' }],
    ['a zero amount', { amount: 0, currency: 'VND' }],
    ['an amount JSON.parse rounds', { amount: 2 ** 53, currency: 'VND' }],
  ])('throws MalformedEventError on %s', (_name, money) => {
    for (const type of MONEY_TYPES) {
      expect(() => deliver(type, money)).toThrow(MalformedEventError);
    }
  });

  it('is not a signature failure: the sender is right to retry it', () => {
    expect(() => deliver('banking.credit', { amount: 50000 })).not.toThrow(
      SignatureVerificationError,
    );
  });

  it('never pays an order through the code of rc.1, which read `amount_vnd`', () => {
    // `undefined < 150000` is false: without the getter this handler pays the order.
    const handler = (data: Record<string, unknown>) =>
      (data.amount_vnd as number) < 150000 ? 'underpaid' : 'paid';
    for (const type of MONEY_TYPES) {
      for (const money of [{ amount: 1000, currency: 'VND' }, { amount_vnd: 1000 }]) {
        const data: unknown = deliver(type, money).data;
        expect(() => handler(data as Record<string, unknown>)).toThrow(
          /`amount_vnd`.*`amount`.*`currency`/,
        );
      }
    }
  });

  it('hides the removed name from everything but a read of it', () => {
    const { data } = deliver('banking.credit', { amount_vnd: 1000 });
    const plain = { transaction_id: 'btx_1', amount: 1000, currency: 'VND' };
    expect(Object.keys(data)).not.toContain('amount_vnd');
    expect(JSON.parse(JSON.stringify(data))).toEqual(plain);
    expect({ ...data }).toStrictEqual(plain);
    expect(structuredClone(data)).toStrictEqual(plain);
    expect(inspect(data)).not.toContain('amount_vnd');
    expect(isDeepStrictEqual(data, plain)).toBe(true);
  });

  it('leaves the data of every other type alone', () => {
    for (const type of ['flow.output', 'banking.future_event']) {
      expect(deliver(type, { amount: 5, amount_vnd: 5 }).data).toEqual({
        transaction_id: 'btx_1',
        amount: 5,
        amount_vnd: 5,
      });
    }
  });
});
