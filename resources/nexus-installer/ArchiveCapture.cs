// SPDX-License-Identifier: MIT
// Read-only capture of the approved Nexus system area. No raw write access.
using System;
using System.IO;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;
namespace NexusArchiveCapture {
    public static partial class Reader {
        public const long DiskBytes=160041885696;
        public const long SystemBytes=7516192768;
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
        static extern SafeFileHandle CreateFile(string path,uint access,uint share,IntPtr security,uint creation,uint flags,IntPtr template);
        [DllImport("kernel32.dll",SetLastError=true)]
        static extern bool DeviceIoControl(SafeFileHandle handle,uint code,IntPtr input,uint inputBytes,byte[] output,uint outputBytes,out uint returned,IntPtr overlap);
        static byte[] Query(SafeFileHandle handle,uint code,int size) {
            byte[] result=new byte[size];uint returned;
            if(!DeviceIoControl(handle,code,IntPtr.Zero,0,result,(uint)size,out returned,IntPtr.Zero))throw new Win32Exception(Marshal.GetLastWin32Error());
            if(returned<size)throw new IOException("Short opened-device identity response.");
            return result;
        }
        static string Finish(SHA256 hash) {
            hash.TransformFinalBlock(new byte[0],0,0);
            return BitConverter.ToString(hash.Hash).Replace("-","").ToLowerInvariant();
        }
        public static string HashPrefix(Stream input,long count) {
            if(!input.CanRead||!input.CanSeek||count<=0||count%512!=0||count>SystemBytes)throw new ArgumentException("Invalid capture bounds.");
            input.Position=0;byte[] block=new byte[4*1024*1024];
            using(SHA256 hash=SHA256.Create()) {
                long left=count;
                while(left>0) {
                    int want=(int)Math.Min(left,block.Length);int done=0;
                    while(done<want) {
                        int got=input.Read(block,done,want-done);
                        if(got<=0||got%512!=0)throw new IOException("Incomplete capture read.");
                        done+=got;
                    }
                    hash.TransformBlock(block,0,want,block,0);left-=want;
                }
                return Finish(hash);
            }
        }
        public static string CaptureStream(Stream input,long count,string destination) {
            if(!input.CanRead||!input.CanSeek||count<=0||count%512!=0||count>SystemBytes)throw new ArgumentException("Invalid capture bounds.");
            input.Position=0;byte[] block=new byte[4*1024*1024];string expected;
            using(FileStream output=new FileStream(destination,FileMode.CreateNew,FileAccess.ReadWrite,FileShare.Read)) {
                uint returned;
                if(!DeviceIoControl(output.SafeFileHandle,0x000900c4,IntPtr.Zero,0,null,0,out returned,IntPtr.Zero))throw new Win32Exception(Marshal.GetLastWin32Error());
                using(SHA256 hash=SHA256.Create()) {
                    long left=count;
                    while(left>0) {
                        int want=(int)Math.Min(left,block.Length);int done=0;
                        while(done<want) {
                            int got=input.Read(block,done,want-done);
                            if(got<=0||got%512!=0)throw new IOException("Incomplete capture read.");
                            done+=got;
                        }
                        hash.TransformBlock(block,0,want,block,0);
                        bool zero=true;for(int i=0;i<want;i++)if(block[i]!=0){zero=false;break;}
                        if(zero)output.Position+=want;else output.Write(block,0,want);
                        left-=want;
                    }
                    expected=Finish(hash);
                }
                output.SetLength(count);output.Flush(true);
                if(HashPrefix(output,count)!=expected)throw new IOException("Host capture readback differs.");
            }
            if(HashPrefix(input,count)!=expected)throw new IOException("Source changed during read-only capture.");
            return expected;
        }
        public static string CaptureCompressedStream(Stream input,long count,string destination) {
            if(!input.CanRead||!input.CanSeek||count<=0||count%512!=0||count>SystemBytes)throw new ArgumentException("Invalid capture bounds.");
            string hostRoot=Path.GetPathRoot(Path.GetFullPath(destination));
            input.Position=0;byte[] block=new byte[4*1024*1024];string expected;
            using(FileStream output=new FileStream(destination,FileMode.CreateNew,FileAccess.ReadWrite,FileShare.Read)) {
                using(SHA256 hash=SHA256.Create()) {
                    using(var gzip=new System.IO.Compression.GZipStream(output,System.IO.Compression.CompressionLevel.Fastest,true)) {
                        long left=count;
                        while(left>0) {
                            if(new DriveInfo(hostRoot).AvailableFreeSpace<512L*1024*1024)throw new IOException("Capture stopped to preserve 512 MiB host free space; source unchanged.");
                            int want=(int)Math.Min(left,block.Length),done=0;
                            while(done<want) {
                                int got=input.Read(block,done,want-done);
                                if(got<=0||got%512!=0)throw new IOException("Incomplete compressed capture read.");
                                done+=got;
                            }
                            hash.TransformBlock(block,0,want,block,0);gzip.Write(block,0,want);left-=want;
                        }
                    }
                    expected=Finish(hash);
                }
                output.Flush(true);output.Position=0;
                using(var gzip=new System.IO.Compression.GZipStream(output,System.IO.Compression.CompressionMode.Decompress,true))
                using(SHA256 hash=SHA256.Create()) {
                    long left=count;
                    while(left>0) {
                        int got=gzip.Read(block,0,(int)Math.Min(left,block.Length));
                        if(got<=0)throw new IOException("Truncated compressed capture readback.");
                        hash.TransformBlock(block,0,got,block,0);left-=got;
                    }
                    if(gzip.ReadByte()!=-1||Finish(hash)!=expected)throw new IOException("Compressed capture readback differs.");
                }
            }
            if(HashPrefix(input,count)!=expected)throw new IOException("Source changed during compressed read-only capture.");
            return expected;
        }
        public static string CaptureCompressed(string device,int number,string destination) {
            if(number<0||device!=@"\\.\PhysicalDrive"+number)throw new ArgumentException("Unexpected physical path.");
            using(SafeFileHandle handle=CreateFile(device,0x80000000,3,IntPtr.Zero,3,0x80000000,IntPtr.Zero)) {
                if(handle.IsInvalid)throw new Win32Exception(Marshal.GetLastWin32Error());
                byte[] id=Query(handle,0x002d1080,12),length=Query(handle,0x0007405c,8),geometry=Query(handle,0x00070000,24);
                if(BitConverter.ToUInt32(id,0)!=7||BitConverter.ToUInt32(id,4)!=number||BitConverter.ToInt64(length,0)!=DiskBytes||BitConverter.ToUInt32(geometry,20)!=512)throw new IOException("Opened-device identity/geometry differs.");
                using(FileStream disk=new FileStream(handle,FileAccess.Read,1,false))return CaptureCompressedStream(disk,SystemBytes,destination);
            }
        }
        public static string Capture(string device,int number,string destination) {
            if(number<0||device!=@"\\.\PhysicalDrive"+number)throw new ArgumentException("Unexpected physical path.");
            using(SafeFileHandle handle=CreateFile(device,0x80000000,3,IntPtr.Zero,3,0x80000000,IntPtr.Zero)) {
                if(handle.IsInvalid)throw new Win32Exception(Marshal.GetLastWin32Error());
                byte[] id=Query(handle,0x002d1080,12),length=Query(handle,0x0007405c,8),geometry=Query(handle,0x00070000,24);
                if(BitConverter.ToUInt32(id,0)!=7||BitConverter.ToUInt32(id,4)!=number||BitConverter.ToInt64(length,0)!=DiskBytes||BitConverter.ToUInt32(geometry,20)!=512)throw new IOException("Opened-device identity/geometry differs.");
                using(FileStream disk=new FileStream(handle,FileAccess.Read,1,false))return CaptureStream(disk,SystemBytes,destination);
            }
        }
    }
}
