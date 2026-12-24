import { promisify } from 'node:util';
import { constants, gunzip, gzip } from 'node:zlib';

const pack = promisify(gzip);
const unpack = promisify(gunzip);

export class HeldText {
  private readonly packed: { data: Buffer; bytes: number }[] = [];

  async add(text: string) {
    this.packed.push({
      data: await pack(text, { level: constants.Z_BEST_SPEED }),
      bytes: Buffer.byteLength(text),
    });
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string> {
    for (const { data, bytes } of this.packed) {
      const text = await unpack(data, { chunkSize: Math.max(bytes, constants.Z_MIN_CHUNK) }); // NOSONAR
      yield text.toString('utf8');
    }
  }

  async read(): Promise<string> {
    const parts: string[] = [];
    for await (const part of this) parts.push(part);
    return parts.join('');
  }
}
