const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Frame an image2pipe stream using PNG chunk lengths. Only copy a complete image
 * once, even when a large IDAT arrives across hundreds of stdout reads. */
export class PreviewPngReader {
  private parts: Buffer[] = [];
  private readonly header = Buffer.alloc(8);
  private headerBytes = 0;
  private needsSignature = true;
  private payloadLeft = 0;
  private lastChunk = false;
  private bytes = 0;
  constructor(private readonly limit = 64 * 1024 * 1024) {}

  get incomplete() { return this.bytes !== 0; }

  pushMany(data: Buffer): Buffer[] {
    const images: Buffer[] = [];
    let offset = 0;
    let start = 0;
    while (offset < data.length) {
      if (this.payloadLeft > 0) {
        const size = Math.min(this.payloadLeft, data.length - offset);
        this.payloadLeft -= size;
        this.bytes += size;
        offset += size;
        if (!this.payloadLeft && this.lastChunk) {
          this.parts.push(data.subarray(start, offset));
          images.push(Buffer.concat(this.parts, this.bytes));
          start = offset;
          this.parts = [];
          this.bytes = 0;
          this.needsSignature = true;
          this.lastChunk = false;
        }
        continue;
      }
      const size = Math.min(8 - this.headerBytes, data.length - offset);
      data.copy(this.header, this.headerBytes, offset, offset + size);
      this.headerBytes += size;
      this.bytes += size;
      offset += size;
      if (this.bytes > this.limit) throw new Error('Caption preview exceeded its image safety limit.');
      if (this.headerBytes !== 8) continue;
      this.headerBytes = 0;
      if (this.needsSignature) {
        if (!this.header.equals(signature)) throw new Error('Invalid native preview image.');
        this.needsSignature = false;
      } else {
        const length = this.header.readUInt32BE();
        this.payloadLeft = length + 4; // CRC follows the payload, including for IEND.
        if (this.bytes + this.payloadLeft > this.limit) throw new Error('Caption preview exceeded its image safety limit.');
        this.lastChunk = this.header.toString('ascii', 4) === 'IEND';
        if (this.lastChunk && length !== 0) throw new Error('Invalid native preview image end.');
      }
    }
    if (start < offset) this.parts.push(data.subarray(start, offset));
    return images;
  }

  /** A persistent worker has exactly one outstanding seed. Reject trailing data. */
  push(data: Buffer): Buffer | null {
    const images = this.pushMany(data);
    if (images.length > 1 || (images.length && this.incomplete)) throw new Error('Unexpected native preview frames.');
    return images[0] ?? null;
  }
}
