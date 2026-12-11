// SPDX-License-Identifier: MIT
const fs = require('node:fs/promises');
const {createReadStream, createWriteStream} = require('node:fs');
const {pipeline} = require('node:stream/promises');

const sectorBytes = 2048;
const channelBytes = 512;
const blockBytes = 2*channelBytes;
const byteLimit = 0x7fffffff;
const endCode = Buffer.from([0,0,1,0xb9]);

// FFmpeg's VOB muxer supplies the MPEG-2 packets and the audio/video timing.
// Its PCM is DVD LPCM. The stock PSBBN PSS demuxer expects private stream
// 0xa0 with SShd/SSbd and blocks of left then right little-endian PCM samples.
async function* vobPackets(file, signal) {
  let partial=Buffer.alloc(0);
  for await (const chunk of createReadStream(file,{highWaterMark:128*1024,signal})) {
    const data=partial.length?Buffer.concat([partial,chunk]):chunk;
    const full=data.length-data.length%sectorBytes;
    for (let start=0;start<full;start+=sectorBytes) {
      const sector=data.subarray(start,start+sectorBytes);
      if (sector.readUInt32BE()!==0x1ba) throw new Error('Invalid MPEG pack.');
      let at=14+(sector[13]&7);
      yield sector.subarray(0,at);
      while (at<sector.length) {
        if (at+6>sector.length || sector.readUIntBE(at,3)!==1)
          throw new Error('Invalid MPEG packet.');
        const end=at+6+sector.readUInt16BE(at+4);
        if (end>sector.length) throw new Error('Truncated MPEG packet.');
        yield sector.subarray(at,end);
        at=end;
      }
    }
    partial=data.subarray(full);
  }
  if (partial.length) throw new Error('Truncated MPEG program stream.');
}

function audioHeader() {
  const header=Buffer.alloc(40);
  header.write('SShd');
  [24,1,48000,2,channelBytes,0xffffffff,0xffffffff].forEach(
    (value,index)=>header.writeUInt32LE(value,4+4*index));
  header.write('SSbd',32);
  return header;
}

function packetPts(packet) {
  if (packet.length<14 || (packet[7]&0x80)===0 || packet[8]<5 ||
      (packet[9]&1)===0 || (packet[11]&1)===0 || (packet[13]&1)===0)
    throw new Error('Cannot determine the PCM start time.');
  return ((packet[9]>>1)&7)*2**30 + (packet.readUInt16BE(10)>>1)*2**15 + (packet.readUInt16BE(12)>>1);
}

function pcmPacket(interleaved, pts, header) {
  const pes=Buffer.alloc(23+(header?.length??0)+interleaved.length);
  pes.writeUInt32BE(0x1bd);
  pes.writeUInt16BE(pes.length-6,4);
  pes.set([0x83,0x80,10],6);
  // The pinned stock files place one stuffing byte before the substream ID.
  pes[9]=0x21|((Math.floor(pts/2**30)&7)<<1);
  pes.writeUInt16BE(((Math.floor(pts/2**15)&0x7fff)<<1)|1,10);
  pes.writeUInt16BE(((pts&0x7fff)<<1)|1,12);
  pes.fill(0xff,14,20);
  pes[20]=0xa0;
  if (header) header.copy(pes,23);
  let dst=23+(header?.length??0);
  for (let base=0;base<interleaved.length;base+=blockBytes) {
    for (let i=0;i<channelBytes;i+=2) {
      const src=base+i*2;
      pes[dst+i]=interleaved[src+1];
      pes[dst+i+1]=interleaved[src];
      pes[dst+channelBytes+i]=interleaved[src+3];
      pes[dst+channelBytes+i+1]=interleaved[src+2];
    }
    dst+=blockBytes;
  }
  return pes;
}

async function writePsmWithAudio(stream, file, header, signal) {
  let sizeOffset, bytesWritten=header.length, pcmBytes=0, firstPts;
  let pending=Buffer.alloc(0);
  function makePacket(samples) {
    const subheader=pcmBytes===0?audioHeader():null;
    const pts=(firstPts+Math.round(pcmBytes*90000/(48000*4)))%2**33;
    const packet=pcmPacket(samples,pts,subheader);
    if (subheader) sizeOffset=bytesWritten+23+36;
    pcmBytes+=samples.length;
    return packet;
  }
  async function* clip() {
    yield header;
    for await (const packet of vobPackets(stream,signal)) {
      signal?.throwIfAborted();
      let output=packet;
      if (packet[3]===0xbd) {
        const start=9+packet[8];
        if (start+7>packet.length || packet[start]!==0xa0 || packet[start+5]!==0x01)
          throw new Error('Expected 48 kHz 16-bit stereo DVD PCM.');
        if (firstPts===undefined) firstPts=packetPts(packet);
        pending=Buffer.concat([pending,packet.subarray(start+7)]);
        const full=pending.length-pending.length%blockBytes;
        if (!full) continue;
        output=makePacket(pending.subarray(0,full));
        pending=pending.subarray(full);
      }
      bytesWritten+=output.length;
      if (bytesWritten>byteLimit) throw new Error('PSM exceeds the stock player’s 2 GiB file limit.');
      yield output;
    }
    if (pending.length%4) throw new Error('Truncated stereo PCM samples.');
    if (pending.length) {
      const last=Buffer.alloc(blockBytes);
      pending.copy(last);
      const packet=makePacket(last);
      bytesWritten+=packet.length;
      yield packet;
    }
    if (!pcmBytes) throw new Error('The source audio produced no PCM samples.');
    if (bytesWritten+endCode.length>byteLimit) throw new Error('PSM exceeds the stock player’s 2 GiB file limit.');
    yield endCode;
  }
  await pipeline(clip(),createWriteStream(file,{flags:'wx'}),{signal});
  const handle=await fs.open(file,'r+');
  try {
    const size=Buffer.alloc(4);
    size.writeUInt32LE(pcmBytes);
    if ((await handle.write(size,0,4,sizeOffset)).bytesWritten!==4) throw new Error('Could not finalize PSM audio.');
  } finally {await handle.close();}
}

module.exports={writePsmWithAudio};
