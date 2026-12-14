/**
 * MIT replacement for the `@cryptography/aes` surface (`AES` and `IGE`) used by gramjs.
 * Keeps upstream big-endian 32-bit word layout via `node:crypto`.
 */
import { createCipheriv, createDecipheriv } from "node:crypto";

type Input = string | Uint8Array | Uint32Array;

function toBytes(value: Input): Buffer {
  if (typeof value === "string") return Buffer.from(value, "binary");
  if (value instanceof Uint32Array) {
    const out = Buffer.alloc(value.length * 4);
    for (let i = 0; i < value.length; i++) out.writeUInt32BE(value[i]! >>> 0, i * 4);
    return out;
  }
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

function toWords(value: Buffer): Uint32Array {
  const out = new Uint32Array(value.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = value.readUInt32BE(i * 4);
  return out;
}

function algorithm(key: Buffer): string {
  if (key.length !== 16 && key.length !== 24 && key.length !== 32) {
    throw new Error("AES key must be 16, 24 or 32 bytes");
  }
  return `aes-${key.length * 8}-ecb`;
}

function ecbBlock(key: Buffer, data: Buffer, decrypt: boolean): Buffer {
  const cipher = (decrypt ? createDecipheriv : createCipheriv)(algorithm(key), key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

export default class AES {
  readonly #key: Buffer;

  constructor(key: Input) {
    this.#key = toBytes(key);
    algorithm(this.#key);
  }

  encrypt(message: Input): Uint32Array {
    return toWords(ecbBlock(this.#key, toBytes(message), false));
  }

  decrypt(message: Input): Uint32Array {
    return toWords(ecbBlock(this.#key, toBytes(message), true));
  }
}

/** AES-IGE for MTProto: 32-byte iv = c0 (0..16) || p0 (16..32). */
export class IGE {
  readonly #key: Buffer;
  readonly #iv: Buffer;

  constructor(key: Input, iv: Input) {
    this.#key = toBytes(key);
    this.#iv = toBytes(iv);
    algorithm(this.#key);
    if (this.#iv.length !== 32) throw new Error("IGE iv must be 32 bytes");
  }

  encrypt(message: Input): Uint32Array {
    return this.#run(toBytes(message), false);
  }

  decrypt(message: Input): Uint32Array {
    return this.#run(toBytes(message), true);
  }

  #run(data: Buffer, decrypt: boolean): Uint32Array {
    if (data.length % 16 !== 0) throw new Error("IGE input must be a multiple of 16 bytes");
    let cPrev = Buffer.from(this.#iv.subarray(0, 16));
    let pPrev = Buffer.from(this.#iv.subarray(16, 32));
    const out = Buffer.alloc(data.length);
    const mixed = Buffer.alloc(16);
    for (let offset = 0; offset < data.length; offset += 16) {
      const inBlock = data.subarray(offset, offset + 16);
      const mask = decrypt ? pPrev : cPrev;
      const unmask = decrypt ? cPrev : pPrev;
      for (let i = 0; i < 16; i++) mixed[i] = inBlock[i]! ^ mask[i]!;
      const result = ecbBlock(this.#key, mixed, decrypt);
      for (let i = 0; i < 16; i++) out[offset + i] = result[i]! ^ unmask[i]!;
      const outBlock = out.subarray(offset, offset + 16);
      cPrev = Buffer.from(decrypt ? inBlock : outBlock);
      pPrev = Buffer.from(decrypt ? outBlock : inBlock);
    }
    return toWords(out);
  }
}
