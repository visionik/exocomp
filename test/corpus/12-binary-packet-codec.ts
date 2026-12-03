// 12: Binary network packet codec using ArrayBuffer, DataView (BE/LE), Uint8Array & TextEncoder/Decoder
interface Packet {
  version: number;
  kind: number;
  seq: number;
  payload: string;
}

function checksum32(bytes: Uint8Array, len: number): number {
  let acc = 0x811c9dc5;
  for (let i = 0; i < len; i++) {
    acc = (acc ^ bytes[i]) >>> 0;
    acc = Math.imul(acc, 16777619) >>> 0;
  }
  return acc >>> 0;
}

function encodePacket(pkt: Packet): Uint8Array {
  const enc = new TextEncoder();
  const body = enc.encode(pkt.payload);
  const total = 12 + body.length;
  const ab = new ArrayBuffer(total);
  const dv = new DataView(ab);
  dv.setUint8(0, pkt.version);
  dv.setUint8(1, pkt.kind);
  dv.setUint16(2, body.length, false); // big-endian length
  dv.setUint32(4, pkt.seq, true);      // little-endian sequence number
  const view = new Uint8Array(ab);
  for (let i = 0; i < body.length; i++) {
    view[8 + i] = body[i];
  }
  const csum = checksum32(view, 8 + body.length);
  dv.setUint32(8 + body.length, csum, false);
  return view;
}

function decodePacket(raw: Uint8Array): any {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const version = dv.getUint8(0);
  const kind = dv.getUint8(1);
  const bodyLen = dv.getUint16(2, false);
  const seq = dv.getUint32(4, true);
  const expectedCsum = dv.getUint32(8 + bodyLen, false);
  const actualCsum = checksum32(raw, 8 + bodyLen);
  const dec = new TextDecoder();
  const payload = dec.decode(raw.subarray(8, 8 + bodyLen));
  return { version, kind, seq, payload, checksumValid: expectedCsum === actualCsum };
}

const wire = encodePacket({ version: 2, kind: 7, seq: 987654, payload: "hello-codemode" });
return decodePacket(wire);
