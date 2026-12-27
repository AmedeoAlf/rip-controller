import process from "node:process";
import { crc32 } from "@mary/crc32";

const deviceMAC = "9C:54:00:76:88:B6";

abstract class PacketSplitter {
  public lastPacketTime = Date.now();
  constructor(readonly aclHandle: number, readonly packetStart: string) {
  }
  abstract shouldSwitch(chunk: string): PacketSplitter | undefined;
  split(chunk: string, onPacket: (p: Packet) => boolean) {
    const [_, ...pkts] = chunk.split(packetSplitter.packetStart);
    pkts.pop();
    for (const p of pkts) {
      const shouldBreak = onPacket(parsePacket(p));
      if (shouldBreak) break;
      this.lastPacketTime = Date.now();
    }
  }
}

function parseNewHandle(chunk: string): number | undefined {
  const match: RegExpMatchArray | null = chunk.match(
    /> BR-ACL: Handle (\d*) (\[.*) flags/,
  );
  if (match == null) return;
  const likelyTrimmedMAC = match[2];
  const macStr = `[${deviceMAC}]`;

  const ellipsis = likelyTrimmedMAC.indexOf("..");

  // MAC did not get trimmed
  if (ellipsis == -1) {
    if (likelyTrimmedMAC == macStr) return +match[1];
  } else {
    if (macStr.slice(0, ellipsis) + ".." == likelyTrimmedMAC) {
      return +match[1];
    }
  }
}

class AclPacketSplitter extends PacketSplitter {
  override shouldSwitch(chunk: string): PacketSplitter | undefined {
    const handle = parseNewHandle(chunk);
    if (handle) return new BrAclPacketSplitter(handle);
  }
  constructor(aclHandle: number) {
    super(aclHandle, `> ACL: Handle ${aclHandle}`);
    console.log("looking for > ACL packets", aclHandle);
  }
}

class BrAclPacketSplitter extends PacketSplitter {
  override shouldSwitch(chunk: string): PacketSplitter | undefined {
    if (Date.now() - this.lastPacketTime > 1000) {
      const handle = parseNewHandle(chunk);
      if (handle) return new BrAclPacketSplitter(handle);
    }
  }

  constructor(aclHandle: number) {
    super(aclHandle, `> BR-ACL: Handle ${aclHandle}`);
    console.log("looking for > BR-ACL packets", aclHandle);
  }
}

let packetSplitter = new AclPacketSplitter(256);
if (Deno.args.length >= 1) {
  const arg0 = parseInt(Deno.args[0]);
  if (!isNaN(arg0)) packetSplitter = new AclPacketSplitter(arg0);
}

type Packet = number[];

const conn = Deno.listenDatagram({ transport: "udp" });
const addr: Deno.NetAddr = {
  hostname: "127.0.0.1",
  port: 8081,
  transport: "udp",
};
let incr = 0;
console.log("hit A + B + Minus to change acl handle (controller)"); // defined in onPacket()
function onPacket(p: Packet): boolean {
  const state = ControllerState.parse(p);
  if (
    state.buttons.SOUTH && state.buttons.EAST && state.buttons["-"]
  ) {
    // try another whatever handle
    packetSplitter = new AclPacketSplitter(
      packetSplitter.aclHandle == 256 ? 512 : 256,
    );
    return true
  } else {
    const asProto = state.toDumbControllerProtocol(incr++);
    conn.send(new Uint8Array(asProto), addr);
  }
  return false
}

readBtmonStdin();

// ControllerState code

const BTNS = [
  "WEST",
  "NORTH",
  "SOUTH",
  "EAST",
  "L",
  "R",
  "LS",
  "RS",
  "ZL",
  "ZR",
  "+",
  "-",
  "HOME",
  "SCREENSHOT",
  "D-DOWN",
  "D-UP",
  "D-RIGHT",
  "D-LEFT",
] as const;

type Btn = typeof BTNS[number];

type BtnState = Record<Btn, boolean>;
type Stick = [x: number, y: number];

const cleanAxis = (raw: number): number => {
  const abs = Math.abs(raw);
  if (abs < 0.1) return 0;
  else if (abs > 0.9) return Math.sign(raw);
  return raw;
};

const cleanStick = (s: Stick): Stick => {
  s[0] = cleanAxis(s[0]);
  s[1] = cleanAxis(s[1]);
  return s;
};

const bitToBtn: (Btn | undefined)[][] = [
  ["WEST", "NORTH", "SOUTH", "EAST", , , "R", "ZR"],
  ["-", "+", "RS", "LS", "HOME", "SCREENSHOT"],
  ["D-DOWN", "D-UP", "D-RIGHT", "D-LEFT", , , "L", "ZL"],
];

const readBtn = (() => {
  const precomputed: Partial<Record<Btn, number>> = {};
  for (let bit = 0; bit < bitToBtn.length * 8; bit++) {
    const btn = bitToBtn[bit >> 3].at(bit % 8);
    if (btn) precomputed[btn] = bit + 32;
  }
  // console.log(precomputed);
  return (packet: Packet, btn: Btn) =>
    !!(packet[precomputed[btn]! >> 3] & (1 << (precomputed[btn]! % 8)));
})();

class ControllerState {
  constructor(
    public buttons: BtnState,
    public lstick: Stick,
    public rstick: Stick,
  ) {}

  static parse(p: Packet): ControllerState {
    return new ControllerState(
      this.loadBtnState(p),
      cleanStick(this.loadStick(p, 7)),
      cleanStick(this.loadStick(p, 10)),
    );
  }

  static loadStick(arr: number[], at: number): Stick {
    return [
      (((arr[at + 1] & 0xf) << 8) | (arr[at] & 0xf0)) / 2048 - 1,
      1 - (arr[at + 2] << 4) / 2048,
    ];
  }

  static loadBtnState(packet: Packet): BtnState {
    return Object.fromEntries(
      BTNS.map((it) => [it, readBtn(packet, it)]),
    ) as BtnState;
  }

  toDumbControllerProtocol(incremental: number): ArrayBuffer {
    const buf = new DataView(new ArrayBuffer(59));
    buf.setUint8(0, 0); // Input packet
    buf.setUint32(1, incremental); // Incremental
    buf.setInt16(
      9,
      (
        +this.buttons.SOUTH |
        (+this.buttons.WEST << 1) |
        (+this.buttons.EAST << 2) |
        (+this.buttons.NORTH << 3) |
        (+this.buttons["+"] << 4) |
        (+this.buttons["-"] << 5) |
        (+this.buttons.L << 6) |
        (+this.buttons.R << 7) |
        (+this.buttons.LS << 8) |
        (+this.buttons.RS << 9)
        // TODO: finish
      ),
    );
    const normalizedToI16 = (norm: number) => Math.trunc(norm * 32767);
    buf.setInt16(11, normalizedToI16(this.lstick[0]));
    buf.setInt16(13, normalizedToI16(this.lstick[1]));
    buf.setInt16(15, normalizedToI16(this.rstick[0]));
    buf.setInt16(17, normalizedToI16(this.rstick[1]));
    buf.setUint8(19, +this.buttons.ZL * 255);
    buf.setUint8(20, +this.buttons.ZR * 255);
    const dpadX = (+this.buttons["D-RIGHT"] - +this.buttons["D-LEFT"]) & 0b11;
    const dpadY = (+this.buttons["D-DOWN"] - +this.buttons["D-UP"]) & 0b11;
    buf.setUint8(21, (dpadY << 2) | dpadX);

    buf.setUint32(5, crc32(new Uint8Array(buf.buffer)));
    return buf.buffer;
  }
}

// Btmon stdin reading
function parsePacket(packet: string): Packet {
  const start = packet.indexOf("a1 30");
  const bytes = [
    packet.substring(start, start + 47),
    packet.substring(start + 74, start + 74 + 47),
    packet.substring(start + 148, start + 148 + 47),
    packet.substring(start + 222, start + 222 + 5),
  ].flatMap((it) => it.split(" "))
    .map((it) => parseInt(it, 16));

  return bytes;
}

async function readBtmonStdin() {
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    const switchTo = packetSplitter.shouldSwitch(chunk);
    if (switchTo) packetSplitter = switchTo;
    packetSplitter.split(chunk, onPacket);
    // console.log("got chunk", chunk)
    // const end = chunk.indexOf(START)
    // if (end != -1)  {
    //   onPacket(parsePacket(pkt + chunk.substr(0, end)))
    //   pkt = ""
    // }
    // pkt += chunk.substr(end)
  }
}
