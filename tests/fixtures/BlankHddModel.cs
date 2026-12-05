// SPDX-License-Identifier: MIT
using System;
using System.IO;

public sealed class BlankHddModel : Stream {
    readonly Stream system, template;
    readonly long length;
    readonly System.Func<Stream,long,uint,byte[]> createMetadata;
    Stream metadata;
    readonly byte[] boot = new byte[1024];
    readonly byte[] verify = new byte[4 * 1024 * 1024];
    long metadataWritten, systemWritten;
    int phase;
    public int Flushes;
    public bool Dirty;
    public bool Fresh;
    long clearedGap;
    bool clearedTail;
    public BlankHddModel(Stream system, Stream template, long length, System.Func<Stream,long,uint,byte[]> createMetadata) {
        this.system = system; this.template = template; this.length = length; this.createMetadata = createMetadata;
    }
    public override bool CanRead { get { return true; } }
    public override bool CanWrite { get { return true; } }
    public override bool CanSeek { get { return true; } }
    public override long Length { get { throw new IOException("Incorrect function."); } }
    public override long Position { get; set; }
    public override long Seek(long offset, SeekOrigin origin) { throw new NotSupportedException(); }
    public override void SetLength(long length) { throw new NotSupportedException(); }
    public override void Flush() {
        if (phase != Flushes + 1) throw new IOException("Invalid flush order.");
        if (Fresh && phase == 1 && (clearedGap != 1107296256L || !clearedTail)) throw new IOException("Incomplete fresh format.");
        Flushes++;
    }
    static void ReadFrom(Stream source, long at, byte[] bytes, int offset, int count) {
        source.Position = at;
        while (count > 0) {
            int got = source.Read(bytes, offset, count);
            if (got <= 0) throw new IOException("Short source read.");
            offset += got;
            count -= got;
        }
    }
    public override int Read(byte[] bytes, int offset, int count) {
        if (Fresh && Flushes >= 1 && ((Position >= 7516192768L && Position + count <= 8623489024L) || Position == length - count)) {
            Array.Clear(bytes, offset, count);
        } else if (phase == 0) {
            if (count != 1048576 || (Position != 0 && Position != length - count)) throw new IOException("Wrong blank-disk probe.");
            Array.Clear(bytes, offset, count);
            if (Dirty && Position == length - count) bytes[offset] = 1;
        } else if (Position >= 8623489024L && Position + count <= 8623489024L + metadataWritten) {
            if (Flushes < 1) throw new IOException("Metadata verified before flush.");
            ReadFrom(metadata, Position - 8623489024L, bytes, offset, count);
        } else {
            if (Flushes < 2 || Position + count > 1024 + systemWritten) throw new IOException("Invalid system readback.");
            int head = Position < 1024 ? (int)Math.Min(1024 - Position, count) : 0;
            if (head > 0) {
                if (Flushes != 3) throw new IOException("MBR read before publication.");
                Array.Copy(boot, (int)Position, bytes, offset, head);
            }
            if (head < count) ReadFrom(system, Position + head, bytes, offset + head, count - head);
        }
        Position += count;
        return count;
    }
    void Match(Stream source, long at, byte[] bytes, int offset, int count) {
        ReadFrom(source, at, verify, 0, count);
        for (int i = 0; i < count; i++) if (verify[i] != bytes[offset + i]) throw new IOException("Payload byte differs.");
    }
    public override void Write(byte[] bytes, int offset, int count) {
        if (Flushes == 0 && metadata == null && Position == 8623489024L && count >= 512) {
            uint serial = BitConverter.ToUInt32(bytes, offset + 100);
            metadata = new MemoryStream(createMetadata(template, length, serial), false);
        }
        if (Fresh && Flushes == 0 && metadataWritten == metadata.Length &&
            (Position == 7516192768L + clearedGap || (clearedGap == 1107296256L && Position == length - count))) {
            for (int i = 0; i < count; i++) if (bytes[offset + i] != 0) throw new IOException("Format range must be zero.");
            if (Position == length - count) clearedTail = true;
            else clearedGap += count;
        } else if (Flushes == 0 && Position == 8623489024L + metadataWritten && metadataWritten + count <= metadata.Length) {
            Match(metadata, metadataWritten, bytes, offset, count);
            metadataWritten += count;
            phase = 1;
        } else if (Flushes == 1 && metadataWritten == metadata.Length && Position == 1024 + systemWritten && Position + count <= system.Length) {
            Match(system, Position, bytes, offset, count);
            systemWritten += count;
            phase = 2;
        } else if (Flushes == 2 && systemWritten + 1024 == system.Length && Position == 0 && count == 1024) {
            Array.Copy(bytes, offset, boot, 0, count);
            ReadFrom(system, 0, verify, 0, count);
            uint sum = 0;
            for (int i = 4; i < count; i += 4) sum = unchecked(sum + BitConverter.ToUInt32(boot, i));
            if (sum != BitConverter.ToUInt32(boot, 0) || BitConverter.ToUInt32(boot, 440) == 0)
                throw new IOException("Invalid new signature or APA checksum.");
            if (BitConverter.ToUInt32(boot, 490) * 512L != length - 8623489024L)
                throw new IOException("MBR game extent differs from selected drive size.");
            for (int i = 4; i < count; i++)
                if ((i < 440 || i >= 444) && (i < 490 || i >= 494) && boot[i] != verify[i])
                    throw new IOException("APA boot header changed out of scope.");
            phase = 3;
        } else throw new IOException("An unexpected range was written.");
        Position += count;
    }
}