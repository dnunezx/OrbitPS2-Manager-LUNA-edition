// SPDX-License-Identifier: MIT
// The PowerShell entry point performs target identity/consent checks and offlines
// the disk. This engine validates its opened handle before any sector write.
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace NexusInstall {
    public static class Progress {
        public static string FilePath, JobId, Mode;
        public static Action<string,long,long,string> Observer;
        static string previousPhase;
        static long previousTick;
        public static void Configure(string folder, string id, string mode) {
            FilePath=Path.Combine(folder,"progress.json"); JobId=id; Mode=mode; previousPhase=null; previousTick=0;
        }
        static string Quote(string s) { return "\""+(s??"").Replace("\\","\\\\").Replace("\"","\\\"").Replace("\r","\\r").Replace("\n","\\n").Replace("\t","\\t")+"\""; }
        public static void Report(string phase, long done, long total, string message) {
            if(Observer!=null) Observer(phase,done,total,message);
            if(string.IsNullOrEmpty(FilePath)) return;
            long now=DateTime.UtcNow.Ticks;
            if(phase==previousPhase && done!=total && now-previousTick<2000000) return;
            previousPhase=phase; previousTick=now;
            double start=0,end=0;
            if(phase=="image"){start=0;end=15;}
            else if(phase=="planning"){start=18;end=40;}
            else if(phase=="runtime"){start=40;end=48;}
            else if(phase=="journal"){start=48;end=52;}
            else if(phase=="formatting"){start=15;end=24;}
            else if(phase=="verify-format"){start=24;end=30;}
            else if(phase=="writing"){start=Mode=="fresh"?30:52;end=Mode=="fresh"?63:78;}
            else if(phase=="verifying"){start=Mode=="fresh"?63:78;end=Mode=="fresh"?85:98;}
            else if(phase=="publishing"){start=85;end=88;}
            else if(phase=="final-readback"){start=88;end=99;}
            else if(phase=="rollback"){start=0;end=99;}
            string percent=total>0?Math.Min(99,start+(end-start)*Math.Max(0,Math.Min(1,(double)done/total))).ToString("0.0",System.Globalization.CultureInfo.InvariantCulture):"null";
            string unit=phase=="planning"?"files":"bytes";
            string json="{\"id\":"+Quote(JobId)+",\"phase\":"+Quote(phase)+",\"message\":"+Quote(message)+",\"done\":"+done+",\"total\":"+total+",\"unit\":"+Quote(unit)+",\"percent\":"+percent+"}";
            try {
                string temp=FilePath+".tmp";File.WriteAllText(temp,json,new UTF8Encoding(false));
                if(File.Exists(FilePath))File.Replace(temp,FilePath,null);else File.Move(temp,FilePath);
            }catch(IOException){}catch(UnauthorizedAccessException){}
        }
    }
    public sealed class Result {
        public string ReadbackSha256;
        public long ImageBytes;
        public long DiskBytes;
        public bool OldGptTailCleared;
        public bool FlushCompleted;
        public bool RequiredComponentsVerified;
    }
    public static partial class Writer {
        // A one-byte FileStream buffer disables managed read-ahead for all
        // nonempty Read/Write calls. Raw disks may reject reads beyond their
        // final sector instead of returning a short read like regular files.
        public const int DeviceStreamBufferBytes = 1;

        // FileStream.Length uses GetFileSize, which raw Windows disk handles
        // can reject. Use the capacity checked through the disk length IOCTL.
        sealed class DeviceView : Stream {
            readonly Stream disk;
            readonly long length;
            public DeviceView(Stream disk, long length) { this.disk = disk; this.length = length; }
            public override bool CanRead { get { return disk.CanRead; } }
            public override bool CanWrite { get { return disk.CanWrite; } }
            public override bool CanSeek { get { return disk.CanSeek; } }
            public override long Length { get { return length; } }
            public override long Position { get { return disk.Position; } set { disk.Position = value; } }
            public override long Seek(long at, SeekOrigin origin) { return disk.Seek(at, origin); }
            public override int Read(byte[] buffer, int offset, int count) { return disk.Read(buffer, offset, count); }
            public override void Write(byte[] buffer, int offset, int count) { disk.Write(buffer, offset, count); }
            public override void Flush() {
                var file = disk as FileStream;
                if (file != null) file.Flush(true);
                else disk.Flush();
            }
            public override void SetLength(long n) { throw new NotSupportedException(); }
        }

        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern SafeFileHandle CreateFile(string name, uint access, uint share,
            IntPtr security, uint creation, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool DeviceIoControl(SafeFileHandle handle, uint code, IntPtr input,
            uint inputBytes, byte[] output, uint outputBytes, out uint returned, IntPtr overlapped);

        static byte[] Query(SafeFileHandle handle, uint code, int size) {
            byte[] data = new byte[size]; uint returned;
            if (!DeviceIoControl(handle, code, IntPtr.Zero, 0, data, (uint)size, out returned, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if (returned < size) throw new IOException("Short device identity response.");
            return data;
        }
        public static string HashPrefix(Stream stream, long length) {
            return HashProgress(stream,length,null,0,length);
        }
        public static string HashProgress(Stream stream,long length,string phase,long before,long total) {
            if (!stream.CanRead || length < 0) throw new ArgumentException("Invalid hash input.");
            byte[] buffer = new byte[4 * 1024 * 1024]; long left = length;
            using (SHA256 hash = SHA256.Create()) {
                while (left != 0) {
                    int count = stream.Read(buffer, 0, (int)Math.Min(left, buffer.Length));
                    if (count == 0) throw new EndOfStreamException("Short image or disk read.");
                    hash.TransformBlock(buffer, 0, count, buffer, 0);
                    left -= count;
                    if(phase!=null) Progress.Report(phase,before+length-left,total,"Checking "+(phase=="image"?"release files":"written data")+"…");
                }
                hash.TransformFinalBlock(new byte[0], 0, 0);
                return BitConverter.ToString(hash.Hash).Replace("-", "").ToLowerInvariant();
            }
        }
        static void CopyProgress(Stream source,Stream target,long length,string phase,long before,long total) {
            byte[] buffer=new byte[1024*1024];long remaining=length;
            while(remaining>0){int n=source.Read(buffer,0,(int)Math.Min(remaining,buffer.Length));if(n<=0)throw new EndOfStreamException("Short copy input.");target.Write(buffer,0,n);remaining-=n;Progress.Report(phase,before+length-remaining,total,phase=="writing"?"Writing the Nexus system…":"Creating the game filesystem…");}
        }
        static void ReadExactly(Stream stream, byte[] data) {
            int at = 0;
            while (at != data.Length) {
                int count = stream.Read(data, at, data.Length-at);
                if (count == 0) throw new EndOfStreamException("Short disk read.");
                at += count;
            }
        }
        static void Stage(string folder, string value) {
            File.WriteAllText(Path.Combine(folder, "writer-stage.txt"),
                DateTime.UtcNow.ToString("o") + " " + value + Environment.NewLine);
        }
        public static Result CopyAndVerify(Stream source, Stream disk, long diskBytes,
            long imageBytes, string expected, string evidenceFolder, bool durableFlush) {
            if (!source.CanRead || !source.CanSeek || !disk.CanRead || !disk.CanWrite || !disk.CanSeek)
                throw new ArgumentException("Seekable source and target required.");
            if (imageBytes <= 0 || imageBytes % 512 != 0 || source.Length != imageBytes ||
                diskBytes % 512 != 0 || diskBytes < imageBytes + 1024 * 1024 || expected.Length != 64)
                throw new ArgumentException("Invalid image/disk bounds.");
            source.Position = 0;
            Stage(evidenceFolder, "Checking source image");
            if (HashPrefix(source, imageBytes) != expected) throw new IOException("Image hash mismatch; target unchanged.");
            // Preserve the old partition-table regions before any write. This is
            // not a backup of the user's files or a complete data recovery image.
            int headBytes = (int)Math.Min(4 * 1024 * 1024, imageBytes);
            byte[] head = new byte[headBytes]; byte[] tail = new byte[1024 * 1024];
            Stage(evidenceFolder, "Backing up first partition sectors");
            disk.Position = 0; ReadExactly(disk, head);
            Stage(evidenceFolder, "Backing up final megabyte within disk bounds");
            disk.Position = diskBytes-tail.Length; ReadExactly(disk, tail);
            File.WriteAllBytes(Path.Combine(evidenceFolder, "previous-first-sectors.bin"), head);
            File.WriteAllBytes(Path.Combine(evidenceFolder, "previous-last-megabyte.bin"), tail);
            Stage(evidenceFolder, "Writing approved image");
            File.WriteAllText(Path.Combine(evidenceFolder, "image-write-started.flag"), DateTime.UtcNow.ToString("o"));
            byte[] buffer = new byte[4 * 1024 * 1024]; long remaining = imageBytes;
            source.Position = 0; disk.Position = 0;
            int lastPercent = -1;
            while (remaining != 0) {
                int count = source.Read(buffer, 0, (int)Math.Min(remaining, buffer.Length));
                if (count == 0) throw new EndOfStreamException("Source changed during write.");
                disk.Write(buffer, 0, count); remaining -= count;
                int percent = (int)((imageBytes-remaining)*100/imageBytes);
                if (percent/10 != lastPercent/10 || lastPercent < 0) {
                    lastPercent=percent; Stage(evidenceFolder, "Writing image " + percent + "%");
                    Console.WriteLine("Writing image: " + percent + "%");
                }
            }
            // Remove the old GPT backup at the physical disk's end so Windows
            // cannot resurrect the old NTFS layout from that backup header.
            disk.Position=diskBytes-tail.Length;
            disk.Write(new byte[tail.Length], 0, tail.Length);
            if (durableFlush) ((FileStream)disk).Flush(true); else disk.Flush();
            Stage(evidenceFolder, "Reading back the complete installed image");
            disk.Position=0;
            string actual=HashPrefix(disk, imageBytes);
            if (actual != expected) throw new IOException("Installed image readback hash mismatch.");
            disk.Position=diskBytes-tail.Length; ReadExactly(disk, tail);
            for (int i=0;i<tail.Length;i++) if (tail[i] != 0) throw new IOException("Old GPT tail was not cleared.");
            Stage(evidenceFolder, "Verified installed image and cleared GPT backup");
            return new Result {ReadbackSha256=actual, ImageBytes=imageBytes, DiskBytes=diskBytes,
                OldGptTailCleared=true, FlushCompleted=true};
        }
        public static Result Install(string physicalPath, int diskNumber, long diskBytes,
            string imagePath, long imageBytes, string expected, string evidenceFolder) {
            if (physicalPath != @"\\.\PhysicalDrive" + diskNumber || diskNumber < 0)
                throw new ArgumentException("Invalid physical target.");
            using (SafeFileHandle handle=CreateFile(physicalPath, 0xc0000000, 3,
                IntPtr.Zero, 3, 0x80000000, IntPtr.Zero)) {
                if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
                byte[] identity=Query(handle, 0x002d1080, 12); // STORAGE_GET_DEVICE_NUMBER
                byte[] length=Query(handle, 0x0007405c, 8);  // DISK_GET_LENGTH_INFO
                byte[] geometry=Query(handle, 0x00070000, 24); // DISK_GET_DRIVE_GEOMETRY
                if (BitConverter.ToUInt32(identity,0) != 7 || BitConverter.ToUInt32(identity,4) != diskNumber ||
                    BitConverter.ToInt64(length,0) != diskBytes || BitConverter.ToUInt32(geometry,20) != 512)
                    throw new IOException("Opened device identity/geometry mismatch; no write issued.");
                using (FileStream disk=new FileStream(handle,FileAccess.ReadWrite,DeviceStreamBufferBytes,false))
                using (FileStream source=new FileStream(imagePath,FileMode.Open,FileAccess.Read,FileShare.Read))
                    return CopyAndVerify(source,disk,diskBytes,imageBytes,expected,evidenceFolder,true);
            }
        }
    }
}
