// The sealed records between this server and Remote Connect's permission prompt helper, against protocol/uac-channel.json.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  createUacPeer, generateUacKeyPair, MAX_UAC_FRAME, MAX_UAC_PAYLOAD, newUacContextId,
} from './uac-channel.ts';

const vectors = JSON.parse(readFileSync(new URL('../../protocol/uac-channel.json', import.meta.url), 'utf8'));
const bytes = (name: string) => Buffer.from(vectors[name], 'hex');
const device = bytes('device');
const id = bytes('context');
const expires = BigInt(vectors.expires);
const helper = () => createUacPeer('helper', device, bytes('helperSecret'), bytes('serverPublic'));
const server = () => createUacPeer('server', device, bytes('serverSecret'), bytes('helperPublic'));

test('opens both directions of the shared vectors', () => {
  const h = helper().context(id, expires);
  const s = server().context(id, expires);
  assert.deepEqual(s.open(bytes('helperFrame'), 1n), Buffer.from('0053797374656dff', 'hex'));
  assert.deepEqual(h.open(bytes('serverFrame'), 1n), Buffer.from('fb120043', 'hex'));
  assert.deepEqual(h.open(bytes('serverSecond'), 1n), Buffer.from('90', 'hex'));
});

test('refuses forged, replayed, reordered, misbound, expired, reflected, truncated and oversized frames', () => {
  const h = helper().context(id, expires);
  const first = bytes('serverFrame');
  const second = bytes('serverSecond');
  const forged = Buffer.from(first);
  forged[85] ^= 1;
  assert.throws(() => h.open(forged, 1n));
  assert.throws(() => h.open(first.subarray(0, -1), 1n));
  assert.throws(() => h.open(first.subarray(0, 85), 1n), /size/);
  assert.throws(() => h.open(Buffer.alloc(MAX_UAC_FRAME + 1), 1n), /size/);
  assert.throws(() => h.open(first, expires), /Expired/);
  assert.throws(() => h.open(bytes('helperFrame'), 1n), /context/);
  assert.throws(() => h.open(second, 1n), /sequence/);
  const wrongDevice = createUacPeer('helper', Buffer.alloc(32, 1), bytes('helperSecret'), bytes('serverPublic'));
  assert.throws(() => wrongDevice.context(id, expires).open(first, 1n), /context/);
  assert.throws(() => helper().context(Buffer.alloc(16, 2), expires).open(first, 1n), /context/);
  assert.throws(() => helper().context(id, expires - 1n).open(first, 1n), /Expired/);
  const wrongPin = createUacPeer('helper', device, bytes('helperSecret'), generateUacKeyPair().publicKey);
  assert.throws(() => wrongPin.context(id, expires).open(first, 1n));
  assert.doesNotThrow(() => h.open(first, 1n));
  assert.throws(() => h.open(first, 1n), /sequence/);
  assert.doesNotThrow(() => h.open(second, 1n));
});

test('validates pins, generates interoperable keys, and enforces the outgoing frame limit', () => {
  assert.throws(() => createUacPeer('helper', device, bytes('helperSecret'), Buffer.alloc(32)));
  assert.throws(() => createUacPeer('helper', device, bytes('helperSecret'), bytes('helperPublic')));
  const key = generateUacKeyPair();
  const pin = generateUacKeyPair();
  const context = newUacContextId();
  const h = createUacPeer('helper', device, key.secret, pin.publicKey).context(context, 20n);
  const s = createUacPeer('server', device, pin.secret, key.publicKey).context(context, 20n);
  const largest = Buffer.alloc(MAX_UAC_PAYLOAD, 0x80);
  assert.throws(() => s.seal(largest, 21n), /expiry/);
  assert.throws(() => s.seal(Buffer.alloc(MAX_UAC_PAYLOAD + 1), 20n), /size/);
  const frame = s.seal(largest, 20n);
  assert.equal(frame.length, MAX_UAC_FRAME);
  assert.deepEqual(h.open(frame, 19n), largest);
});
