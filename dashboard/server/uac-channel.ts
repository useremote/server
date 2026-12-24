import {
  createCipheriv, createDecipheriv, createPrivateKey, createPublicKey,
  diffieHellman, generateKeyPairSync, hkdfSync, randomBytes,
} from 'node:crypto';

const magic = Buffer.from('RUA1');
const label = Buffer.from('Remote UAC record v1\0');
const x25519Spki = Buffer.from('302a300506032b656e032100', 'hex');
const x25519Pkcs8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const headerSize = 85;
const tagSize = 16;
const nonce = Buffer.alloc(12);
const maxU64 = (1n << 64n) - 1n;
const directions = { helper: 1, server: 2 } as const;

export const MAX_UAC_PAYLOAD = 512 * 1024;
export const MAX_UAC_FRAME = headerSize + MAX_UAC_PAYLOAD + tagSize;

type Role = keyof typeof directions;

function fixedSize(bytes: Buffer, count: number): Buffer {
  if (bytes.length !== count) throw new Error('Invalid UAC channel parameter');
  return bytes;
}

export function generateUacKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  const privateKeyInfo = privateKey.export({ type: 'pkcs8', format: 'der' });
  try {
    return {
      secret: Buffer.from(privateKeyInfo.subarray(-32)),
      publicKey: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
    };
  } finally {
    privateKeyInfo.fill(0);
  }
}

export function newUacContextId(): Buffer {
  return randomBytes(16);
}

export interface UacChannel {
  seal(payload: Buffer, expires: bigint): Buffer;
  open(frame: Buffer, now: bigint): Buffer;
}

/** Each endpoint supplies its installed key and the other endpoint's enrollment pin. */
export function createUacPeer(role: Role, device: Buffer, secret: Buffer, pin: Buffer) {
  const deviceId = Buffer.from(fixedSize(device, 32));
  const privateKeyInfo = Buffer.concat([x25519Pkcs8, fixedSize(secret, 32)]);
  let privateKey;
  try {
    privateKey = createPrivateKey({ key: privateKeyInfo, format: 'der', type: 'pkcs8' });
  } finally {
    privateKeyInfo.fill(0);
  }
  const publicKey = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  if (publicKey.equals(fixedSize(pin, 32))) throw new Error('Invalid UAC peer key');
  const pinnedKey = createPublicKey({ key: Buffer.concat([x25519Spki, pin]), format: 'der', type: 'spki' });
  const shared = diffieHellman({ privateKey, publicKey: pinnedKey });
  if (shared.equals(Buffer.alloc(32))) throw new Error('Invalid UAC peer key');
  const outgoing = directions[role];
  const incoming = role === 'server' ? directions.helper : directions.server;
  const [helperPublic, serverPublic] = role === 'helper' ? [publicKey, pin] : [pin, publicKey];
  const infoPrefix = Buffer.concat([label, helperPublic, serverPublic]);

  function derive(header: Buffer): Buffer {
    return Buffer.from(hkdfSync('sha256', shared, header.subarray(69, 85), Buffer.concat([infoPrefix, header]), 32));
  }

  // Allocate once per handshake, prompt or lease. Never reset counters in an existing context.
  function context(id: Buffer, deadline: bigint): UacChannel {
    const contextId = Buffer.from(fixedSize(id, 16));
    if (deadline <= 0n || deadline > maxU64) throw new Error('Invalid UAC channel deadline');
    let sent = 0n;
    let received = 0n;

    return {
      seal(payload, expires) {
        if (payload.length > MAX_UAC_PAYLOAD) throw new Error('Invalid UAC frame size');
        if (expires <= 0n || expires > deadline) throw new Error('Invalid UAC frame expiry');
        if (sent === maxU64) throw new Error('UAC sequence exhausted');
        const header = Buffer.alloc(headerSize);
        magic.copy(header);
        header[4] = outgoing;
        deviceId.copy(header, 5);
        contextId.copy(header, 37);
        header.writeBigUInt64BE(sent + 1n, 53);
        header.writeBigUInt64BE(expires, 61);
        randomBytes(16).copy(header, 69);
        const key = derive(header);
        try {
          const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: tagSize });
          cipher.setAAD(header);
          const frame = Buffer.concat([header, cipher.update(payload), cipher.final(), cipher.getAuthTag()]);
          sent++;
          return frame;
        } finally {
          key.fill(0);
        }
      },
      open(frame, now) {
        if (frame.length < headerSize + tagSize || frame.length > MAX_UAC_FRAME) throw new Error('Invalid UAC frame size');
        const header = frame.subarray(0, headerSize);
        if (!header.subarray(0, 4).equals(magic) || header[4] !== incoming ||
          !header.subarray(5, 37).equals(deviceId) || !header.subarray(37, 53).equals(contextId)) {
          throw new Error('Wrong UAC frame context');
        }
        const sequence = header.readBigUInt64BE(53);
        if (sequence !== received + 1n) throw new Error('Wrong UAC frame sequence');
        const expires = header.readBigUInt64BE(61);
        if (now < 0n || expires <= now || expires > deadline) throw new Error('Expired UAC frame');
        const key = derive(header);
        try {
          const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: tagSize });
          decipher.setAAD(header);
          decipher.setAuthTag(frame.subarray(-tagSize));
          const plaintext = decipher.update(frame.subarray(headerSize, -tagSize));
          try {
            decipher.final();
          } catch (error) {
            plaintext.fill(0);
            throw error;
          }
          received = sequence;
          return plaintext;
        } finally {
          key.fill(0);
        }
      },
    };
  }

  return { context };
}
