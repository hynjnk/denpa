import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  makeAdtsFrame,
  parseAdtsHeader,
  repackDualMonoAdtsAsStereo,
  splitAdtsBlocks,
  splitDualMonoAdtsDetailed,
} from "@danything/arib/aac";
import { silentStereoAdtsFrame } from "@danything/arib/aac-silence";
import {
  DUAL_ADTS,
  MAIN_ADTS,
  splitAdtsFrames,
  withCrc,
} from "@danything/arib/audio-test-fixtures";
import { concatBytes } from "@danything/arib/bytes";
import { Bits } from "@danything/arib/synth-av";

import { copyAacAudio } from "./aac-copy";
import {
  checkHeader,
  findFrameStart,
  readAlignedFrame,
  UnsupportedStream,
} from "./adts-framing";
import { buildTs, outputOf, readPes } from "./audio-test-support";

const dir = mkdtempSync(join(tmpdir(), "denpa-aac-copy-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const path = (name: string): string => join(dir, `${name}-${files++}`);

const AUDIO = 0x110;
const BASE = 10 * 90_000;
const TICKS = 1920;

function frame(samplingFrequencyIndex = 3): Uint8Array {
  const found = silentStereoAdtsFrame(samplingFrequencyIndex, 1);
  if (found === null) throw new Error("no silent stereo frame");
  return found;
}

function multiBlock(frameData: Uint8Array, blocks: number): Uint8Array {
  const header = parseAdtsHeader(frameData);
  if (header === null) throw new Error("no header");
  const payload = frameData.subarray(header.headerLength);
  const out = makeAdtsFrame(
    concatBytes(Array.from({ length: blocks }, () => payload)),
    {
      id: header.id,
      profile: header.profile,
      samplingFrequencyIndex: header.samplingFrequencyIndex,
      channelConfiguration: header.channelConfiguration,
      rawDataBlocks: blocks,
    },
  );
  if (out === null) throw new Error("no frame");
  return out;
}

function payloadOf(frameData: Uint8Array): Uint8Array {
  const header = parseAdtsHeader(frameData);
  if (header === null) throw new Error("no header");
  return frameData.subarray(header.headerLength);
}

function adtsHeader(options: {
  id?: number;
  profile?: number;
  samplingFrequencyIndex?: number;
  channelConfiguration: number;
  rawDataBlocks: number;
  frameLength: number;
  protectionAbsent: boolean;
  rawDataBlockPositions?: readonly number[];
}): Uint8Array {
  const bits = new Bits();
  bits.put(0xfff, 12);
  bits.put(options.id ?? 0, 1);
  bits.put(0, 2); // layer
  bits.put(options.protectionAbsent ? 1 : 0, 1);
  bits.put(options.profile ?? 1, 2);
  bits.put(options.samplingFrequencyIndex ?? 3, 4);
  bits.put(0, 1);
  bits.put(options.channelConfiguration, 3);
  bits.put(0, 4);
  bits.put(options.frameLength, 13);
  bits.put(0x7ff, 11);
  bits.put(options.rawDataBlocks - 1, 2);
  if (!options.protectionAbsent) {
    if (options.rawDataBlocks > 1)
      for (const position of options.rawDataBlockPositions ?? [])
        bits.put(position, 16);
    bits.put(0xaa55, 16);
  }
  return bits.bytes();
}

/** 中に有効な 1 ブロックのフレームを包む、2 ブロックの見せかけのフレーム */
function overlappingFalseMultiFrame(
  enclosed: Uint8Array,
  protectionAbsent: boolean,
): Uint8Array {
  const filler = Uint8Array.of(0x40); // 先頭 3 ビットが要素 ID 2 (CCE)
  const frameLength =
    (protectionAbsent ? 7 : 11) + filler.length + enclosed.length;
  const header = adtsHeader({
    channelConfiguration: 2,
    rawDataBlocks: 2,
    frameLength,
    protectionAbsent,
    rawDataBlockPositions: [0xffff],
  });
  return concatBytes([header, filler, enclosed]);
}

/** 2 ブロックの CRC 付きフレームを作る。位置を指定すると壊れた位置を持つフレームになる */
function crcMultiBlock(
  blocks: readonly Uint8Array[],
  positions?: readonly number[],
): Uint8Array {
  const actual: number[] = [];
  let offset = 0;
  for (let i = 0; i < blocks.length; i++) {
    if (i > 0) actual.push(offset);
    offset += blocks[i]!.length + 2;
  }
  const headerPositions = positions ?? actual;
  const crc = Uint8Array.of(0xaa, 0x55);
  const body = concatBytes(blocks.flatMap((block) => [block, crc]));
  const frameLength = 9 + 2 * (blocks.length - 1) + body.length;
  const header = adtsHeader({
    channelConfiguration: 2,
    rawDataBlocks: blocks.length,
    frameLength,
    protectionAbsent: false,
    rawDataBlockPositions: headerPositions,
  });
  return concatBytes([header, body]);
}

/** 中に有効なフレームを包み、raw_data_block_position が壊れた 2 ブロックの CRC 付きフレーム */
function corruptOverlappingMultiFrame(enclosed: Uint8Array): Uint8Array {
  const block = payloadOf(frame());
  const crc = Uint8Array.of(0xaa, 0x55);
  const headerLength = 11;
  const frameLength =
    headerLength + block.length + crc.length + enclosed.length;
  const header = adtsHeader({
    channelConfiguration: 2,
    rawDataBlocks: 2,
    frameLength,
    protectionAbsent: false,
    rawDataBlockPositions: [0xffff],
  });
  return concatBytes([header, block, crc, enclosed]);
}

function putSilentSce(bits: Bits, tag: number): void {
  bits.put(0, 3); // SCE
  bits.put(tag, 4);
  bits.put(100, 8); // global_gain
  bits.put(0, 1); // ics_reserved_bit
  bits.put(0, 2); // ONLY_LONG_SEQUENCE
  bits.put(0, 1); // window_shape
  bits.put(0, 6); // max_sfb = 0
  bits.put(0, 1); // predictor_data_present
  bits.put(0, 3); // pulse / tns / gain_control
}

function putSbrFil(bits: Bits): void {
  bits.put(6, 3); // FIL
  bits.put(1, 4); // count = 1 バイト
  bits.put(13, 4); // EXT_SBR_DATA
  bits.put(0, 4); // 中身はダミー
}

/** 2 つの SCE の間に SBR の FIL を挟んだ、1 ブロックの config0 フレーム */
function config0SbrFrame(samplingFrequencyIndex = 3): Uint8Array {
  const bits = new Bits();
  putSilentSce(bits, 0);
  putSbrFil(bits);
  putSilentSce(bits, 1);
  bits.put(7, 3); // ID_END
  const out = makeAdtsFrame(bits.bytes(), {
    profile: 1,
    samplingFrequencyIndex,
    channelConfiguration: 0,
  });
  if (out === null) throw new Error("no sbr frame");
  return out;
}

function sourceTs(
  packets: { pid?: number; pts: number | null; data: Uint8Array }[],
  streams: readonly [number, number][] = [[0x0f, AUDIO]],
): string {
  const source = path("input");
  writeFileSync(
    source,
    buildTs(
      streams,
      packets.map((packet) => ({
        pid: packet.pid ?? AUDIO,
        pts: packet.pts,
        data: packet.data,
      })),
    ),
  );
  return source;
}

describe("copyAacAudio", () => {
  test("先頭にある途中のデータと偽の同期を捨て、有効な ADTS フレームをそのまま写す", async () => {
    const first = frame();
    const second = withCrc(frame());
    const falseSync = Uint8Array.from([
      0xff, 0xf9, 0x4c, 0x40, 0x00, 0x20, 0xfc, 0x00, 0x00,
    ]);
    const dirty = concatBytes([
      Uint8Array.from([0xac, 0x9e, 0x4b, 0x8b]),
      falseSync,
      first,
      second,
    ]);
    const source = sourceTs([{ pts: BASE, data: dirty }]);
    const output = path("out");
    expect(await copyAacAudio(source, output, AUDIO)).toEqual({
      kind: "copied",
      path: output,
      frames: 2,
      resyncs: 0,
    });
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.pts)).toEqual([BASE, BASE + TICKS]);
    expect(packets.map((packet) => packet.data)).toEqual([first, second]);
  });

  test("PES をまたぐフレームを繋ぎ、PES の PTS に合わせ直す", async () => {
    const first = frame();
    const second = frame();
    const third = frame();
    const cut = 5;
    const pieces = [
      concatBytes([
        Uint8Array.from([0x01, 0x02]),
        first,
        second.subarray(0, cut),
      ]),
      concatBytes([second.subarray(cut), third]),
    ];
    const source = sourceTs([
      { pts: BASE, data: pieces[0]! },
      { pts: BASE + TICKS * 2, data: pieces[1]! },
    ]);
    const output = path("out");
    expect(await copyAacAudio(source, output, AUDIO)).toMatchObject({
      kind: "copied",
      frames: 3,
    });
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.pts)).toEqual([
      BASE,
      BASE + TICKS,
      BASE + TICKS * 2,
    ]);
    expect(packets.map((packet) => packet.data)).toEqual([
      first,
      second,
      third,
    ]);
  });

  test("途中で落ちた TS のあとも、新しい PES の PTS に合わせ直して写し続ける", async () => {
    const first = frame();
    const second = withCrc(frame());
    const dropped = Uint8Array.from([0xac, 0x9e, 0x4b, 0x8b]);
    const third = frame();
    const fourth = withCrc(frame());
    const jumped = BASE + TICKS * 100;
    const source = sourceTs([
      { pts: BASE, data: concatBytes([first, second, dropped]) },
      { pts: jumped, data: concatBytes([third, fourth]) },
    ]);
    const output = path("out");
    const result = await copyAacAudio(source, output, AUDIO);
    expect(result).toMatchObject({ kind: "copied", frames: 4 });
    expect(result.kind === "copied" && result.resyncs).toBeGreaterThanOrEqual(
      1,
    );
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.pts)).toEqual([
      BASE,
      BASE + TICKS,
      jumped,
      jumped + TICKS,
    ]);
    expect(packets.map((packet) => packet.data)).toEqual([
      first,
      second,
      third,
      fourth,
    ]);
  });

  test("途中のヘッダが壊れていても、そのあとの有効なフレームで組み直す", async () => {
    const first = frame();
    const second = withCrc(frame());
    // 同期の見た目は合うが、標本化周波数の番号が範囲外なので parseAdtsHeader が null を返す
    const brokenHeader = Uint8Array.from([
      0xff, 0xf1, 0x7c, 0x00, 0x00, 0x00, 0xfc,
    ]);
    const third = frame();
    const fourth = withCrc(frame());
    const source = sourceTs([
      {
        pts: BASE,
        data: concatBytes([first, second, brokenHeader, third, fourth]),
      },
    ]);
    const output = path("out");
    const result = await copyAacAudio(source, output, AUDIO);
    expect(result).toMatchObject({ kind: "copied", frames: 4 });
    expect(result.kind === "copied" && result.resyncs).toBeGreaterThanOrEqual(
      1,
    );
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.data)).toEqual([
      first,
      second,
      third,
      fourth,
    ]);
    expect(packets.map((packet) => packet.pts)).toEqual([
      BASE,
      BASE + TICKS,
      BASE + TICKS * 2,
      BASE + TICKS * 3,
    ]);
  });

  test("複数ブロックのフレームはブロックごとに分け、末尾の途中のフレームは捨てる", async () => {
    const multi = multiBlock(frame(), 2);
    const incomplete = frame().subarray(0, 5);
    const source = sourceTs([
      { pts: BASE, data: concatBytes([multi, incomplete]) },
    ]);
    const output = path("out");
    expect(await copyAacAudio(source, output, AUDIO)).toEqual({
      kind: "copied",
      path: output,
      frames: 2,
      resyncs: 0,
    });
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.pts)).toEqual([BASE, BASE + TICKS]);
    for (const packet of packets) {
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        channelConfiguration: 2,
        protectionAbsent: true,
        rawDataBlocks: 1,
      });
    }
  });

  test("音声のもとの番号を選び、複数あっても選んだものだけ写す", async () => {
    const first = frame();
    const second = withCrc(frame());
    const source = sourceTs(
      [
        {
          pid: 0x110,
          pts: BASE,
          data: concatBytes([Uint8Array.of(1, 2), first]),
        },
        {
          pid: 0x111,
          pts: BASE + TICKS,
          data: concatBytes([Uint8Array.of(3, 4), second]),
        },
      ],
      [
        [0x0f, 0x110],
        [0x0f, 0x111],
      ],
    );
    const output = path("out2");
    expect(await copyAacAudio(source, output, 0x111)).toEqual({
      kind: "copied",
      path: output,
      frames: 1,
      resyncs: 0,
    });
    const packets = readPes(await outputOf(output)).packets;
    expect(packets).toHaveLength(1);
    expect(packets[0]!.pts).toBe(BASE + TICKS);
    expect(packets[0]!.data).toEqual(second);
  });

  test("有効なフレームが無い・入出力に失敗したときは出力を残さない", async () => {
    const garbage = sourceTs([
      { pts: BASE, data: Uint8Array.from([0xac, 0x9e, 0x4b, 0x8b, 0x12]) },
    ]);
    const output = path("out-garbage");
    expect(await copyAacAudio(garbage, output, AUDIO)).toEqual({
      kind: "unsupported",
      reason: "no frames",
    });
    expect(existsSync(output)).toBe(false);

    const missing = path("missing");
    const missingOut = path("out-missing");
    expect(await copyAacAudio(missing, missingOut, AUDIO)).toMatchObject({
      kind: "unsupported",
      io: true,
    });
    expect(existsSync(missingOut)).toBe(false);
  });

  test("mono の複数ブロックもモノラルとして分ける", async () => {
    const monoFrame = splitAdtsFrames(MAIN_ADTS)[0]!;
    const header = parseAdtsHeader(monoFrame)!;
    const payload = monoFrame.subarray(header.headerLength);
    const multi = makeAdtsFrame(concatBytes([payload, payload]), {
      profile: 1,
      samplingFrequencyIndex: header.samplingFrequencyIndex,
      channelConfiguration: 1,
      rawDataBlocks: 2,
    });
    if (multi === null) throw new Error("no multi mono frame");
    expect(parseAdtsHeader(multi)).toMatchObject({
      channelConfiguration: 1,
      rawDataBlocks: 2,
    });
    const source = sourceTs([{ pts: BASE, data: multi }]);
    const output = path("out-mono");
    expect(await copyAacAudio(source, output, AUDIO)).toEqual({
      kind: "copied",
      path: output,
      frames: 2,
      resyncs: 0,
    });
    const packets = readPes(await outputOf(output)).packets;
    expect(packets).toHaveLength(2);
    for (const packet of packets)
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        channelConfiguration: 1,
        rawDataBlocks: 1,
      });
  });

  test("1 ブロックの config0 デュアルモノはステレオ CPE に組み直して写す", async () => {
    const dual = splitAdtsFrames(DUAL_ADTS)[0]!;
    expect(parseAdtsHeader(dual)).toMatchObject({
      channelConfiguration: 0,
      rawDataBlocks: 1,
    });
    const expected = repackDualMonoAdtsAsStereo(dual);
    expect(expected).toMatchObject({ kind: "stereo", channelConfiguration: 2 });
    if (expected.kind !== "stereo") return;
    const source = sourceTs([{ pts: BASE, data: dual }]);
    const output = path("out-config0");
    expect(await copyAacAudio(source, output, AUDIO)).toEqual({
      kind: "copied",
      path: output,
      frames: 1,
      resyncs: 0,
    });
    const packets = readPes(await outputOf(output)).packets;
    expect(packets).toHaveLength(1);
    expect(packets[0]!.pts).toBe(BASE);
    expect(parseAdtsHeader(packets[0]!.data)).toMatchObject({
      channelConfiguration: 2,
      protectionAbsent: true,
      rawDataBlocks: 1,
    });
    expect(packets[0]!.data).toEqual(expected.frame);
    // ADTS ヘッダの直後は CPE (要素 ID 1) になる
    expect(packets[0]!.data[7]! >> 5).toBe(1);
  });

  test("SBR の FIL を持つ 1 ブロックの config0 はそのまま写して録画を失わない", async () => {
    const first = frame();
    const last = frame();
    const sbr = config0SbrFrame();
    expect(parseAdtsHeader(sbr)).toMatchObject({
      channelConfiguration: 0,
      rawDataBlocks: 1,
    });
    expect(repackDualMonoAdtsAsStereo(sbr)).toMatchObject({
      kind: "unsupported",
    });
    const source = sourceTs([
      { pts: BASE, data: concatBytes([first, sbr, last]) },
    ]);
    const output = path("out-config0-sbr");
    expect(await copyAacAudio(source, output, AUDIO)).toEqual({
      kind: "copied",
      path: output,
      frames: 3,
      resyncs: 0,
    });
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.pts)).toEqual([
      BASE,
      BASE + TICKS,
      BASE + TICKS * 2,
    ]);
    expect(packets.map((packet) => packet.data)).toEqual([first, sbr, last]);
  });

  test("1 ブロックの config0 で読めない要素 ID のフレームは通さず、前後の有効なフレームを写す", async () => {
    const first = frame();
    const last = withCrc(frame());
    // ペイロードの先頭 3 ビットが要素 ID 2 (CCE) で、config0 の 1 ブロックとして読まれる
    const badConfig0 = makeAdtsFrame(Uint8Array.of(0x40), {
      profile: 1,
      samplingFrequencyIndex: 3,
      channelConfiguration: 0,
    });
    if (badConfig0 === null) throw new Error("no bad config0 frame");
    expect(parseAdtsHeader(badConfig0)).toMatchObject({
      channelConfiguration: 0,
      rawDataBlocks: 1,
    });
    expect(repackDualMonoAdtsAsStereo(badConfig0)).toEqual({
      kind: "unsupported",
      reason: "element",
    });
    const source = sourceTs([
      { pts: BASE, data: concatBytes([first, badConfig0, last]) },
    ]);
    const output = path("out-config0-element");
    const result = await copyAacAudio(source, output, AUDIO);
    expect(result).toMatchObject({ kind: "copied", frames: 2 });
    expect(result.kind === "copied" && result.resyncs).toBeGreaterThanOrEqual(
      1,
    );
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.data)).toEqual([first, last]);
    expect(packets.map((packet) => packet.pts)).toEqual([BASE, BASE + TICKS]);
  });

  test("中に有効なフレームを包む 1 ブロックの SBR config0 は通さず、包まれたフレームと続きを写す", async () => {
    const enclosed = frame();
    const following = withCrc(frame());
    const corrupt = makeAdtsFrame(
      concatBytes([payloadOf(config0SbrFrame()), enclosed]),
      {
        profile: 1,
        samplingFrequencyIndex: 3,
        channelConfiguration: 0,
      },
    );
    if (corrupt === null) throw new Error("no corrupt config0 frame");
    expect(parseAdtsHeader(corrupt)).toMatchObject({
      channelConfiguration: 0,
      rawDataBlocks: 1,
    });
    expect(repackDualMonoAdtsAsStereo(corrupt)).toEqual({
      kind: "unsupported",
      reason: "sbr",
    });
    expect(splitDualMonoAdtsDetailed(corrupt)).toMatchObject({
      kind: "corrupt",
    });
    const source = sourceTs([
      { pts: BASE, data: concatBytes([corrupt, following]) },
    ]);
    const output = path("out-config0-sbr-corrupt");
    const result = await copyAacAudio(source, output, AUDIO);
    expect(result).toMatchObject({ kind: "copied", frames: 2 });
    expect(result.kind === "copied" && result.resyncs).toBeGreaterThanOrEqual(
      1,
    );
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.data)).toEqual([enclosed, following]);
    expect(packets.map((packet) => packet.pts)).toEqual([BASE, BASE + TICKS]);
  });

  test("複数ブロックの config0 デュアルモノは組み直して 1 ブロックずつに分ける", async () => {
    const dual = splitAdtsFrames(DUAL_ADTS)[0]!;
    const multi = multiBlock(dual, 2);
    expect(parseAdtsHeader(multi)).toMatchObject({
      channelConfiguration: 0,
      rawDataBlocks: 2,
    });
    const repacked = repackDualMonoAdtsAsStereo(multi);
    expect(repacked).toMatchObject({ kind: "stereo", channelConfiguration: 2 });
    if (repacked.kind !== "stereo") return;
    const split = splitAdtsBlocks(repacked.frame);
    expect(split).toMatchObject({ kind: "split" });
    if (split.kind !== "split") return;
    expect(split.frames).toHaveLength(2);
    const source = sourceTs([{ pts: BASE, data: multi }]);
    const output = path("out-config0-multi");
    expect(await copyAacAudio(source, output, AUDIO)).toEqual({
      kind: "copied",
      path: output,
      frames: 2,
      resyncs: 0,
    });
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.pts)).toEqual([BASE, BASE + TICKS]);
    expect(packets.map((packet) => packet.data)).toEqual(split.frames);
    for (const packet of packets)
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        channelConfiguration: 2,
        protectionAbsent: true,
        rawDataBlocks: 1,
      });
  });

  test("SBR の FIL を持つ複数ブロックの config0 だけなら、残るフレームが無く no frames にする", async () => {
    const multi = multiBlock(config0SbrFrame(), 2);
    expect(parseAdtsHeader(multi)).toMatchObject({
      channelConfiguration: 0,
      rawDataBlocks: 2,
    });
    expect(repackDualMonoAdtsAsStereo(multi)).toMatchObject({
      kind: "unsupported",
    });
    const source = sourceTs([{ pts: BASE, data: multi }]);
    const output = path("out-config0-sbr-multi");
    expect(await copyAacAudio(source, output, AUDIO)).toEqual({
      kind: "unsupported",
      reason: "no frames",
    });
    expect(existsSync(output)).toBe(false);
  });

  test("中に有効なフレームを包む 2 ブロックの偽ヘッダを捨て、包まれたフレームと続きを写す", async () => {
    for (const protectionAbsent of [false, true]) {
      const enclosed = frame();
      const following = withCrc(frame());
      const fake = overlappingFalseMultiFrame(enclosed, protectionAbsent);
      expect(parseAdtsHeader(fake)).toMatchObject({
        channelConfiguration: 2,
        rawDataBlocks: 2,
        protectionAbsent,
      });
      expect(splitAdtsBlocks(fake)).toMatchObject({
        kind: "unsupported",
        reason: "element",
      });
      const source = sourceTs([
        { pts: BASE, data: concatBytes([fake, following]) },
      ]);
      const output = path("out-false-sync");
      const result = await copyAacAudio(source, output, AUDIO);
      expect(result).toMatchObject({ kind: "copied", frames: 2 });
      expect(result.kind === "copied" && result.resyncs).toBeGreaterThanOrEqual(
        1,
      );
      const packets = readPes(await outputOf(output)).packets;
      expect(packets.map((packet) => packet.data)).toEqual([
        enclosed,
        following,
      ]);
      expect(packets.map((packet) => packet.pts)).toEqual([BASE, BASE + TICKS]);
    }
  });

  test("位置が壊れた 2 ブロックの CRC 付きフレームを捨て、包まれたフレームと後ろの PES の PTS を守る", async () => {
    const enclosed = frame();
    const between = withCrc(frame());
    const after = frame();
    const last = withCrc(frame());
    const fake = corruptOverlappingMultiFrame(enclosed);
    expect(splitAdtsBlocks(fake)).toMatchObject({
      kind: "corrupt",
      reason: "raw_data_block_position",
    });
    const jumped = BASE + TICKS * 100;
    const source = sourceTs([
      { pts: BASE, data: concatBytes([fake, between]) },
      { pts: jumped, data: concatBytes([after, last]) },
    ]);
    const output = path("out-bad-position");
    const result = await copyAacAudio(source, output, AUDIO);
    expect(result).toMatchObject({ kind: "copied", frames: 4 });
    expect(result.kind === "copied" && result.resyncs).toBeGreaterThanOrEqual(
      1,
    );
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.data)).toEqual([
      enclosed,
      between,
      after,
      last,
    ]);
    expect(packets.map((packet) => packet.pts)).toEqual([
      BASE,
      BASE + TICKS,
      jumped,
      jumped + TICKS,
    ]);
  });

  test("2 ブロックの SBR config0 を飛ばしても、同じ PES の前後のフレームの時刻を詰めない", async () => {
    const first = frame();
    const last = withCrc(frame());
    const skipped = multiBlock(config0SbrFrame(), 2);
    const source = sourceTs([
      { pts: BASE, data: concatBytes([first, skipped, last]) },
    ]);
    const output = path("out-config0-sbr-skip");
    expect(await copyAacAudio(source, output, AUDIO)).toEqual({
      kind: "copied",
      path: output,
      frames: 2,
      resyncs: 0,
    });
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.data)).toEqual([first, last]);
    expect(packets.map((packet) => packet.pts)).toEqual([
      BASE,
      BASE + TICKS * 3,
    ]);
  });

  test("同じ PES で 48 kHz と 24 kHz をまたぐ 2 ブロックの SBR config0 を飛ばしても時刻がずれない", async () => {
    const first = frame();
    const last = withCrc(frame());
    const skipped = multiBlock(config0SbrFrame(6), 2);
    expect(parseAdtsHeader(skipped)).toMatchObject({
      channelConfiguration: 0,
      rawDataBlocks: 2,
      samplingFrequencyIndex: 6,
    });
    expect(repackDualMonoAdtsAsStereo(skipped)).toMatchObject({
      kind: "unsupported",
    });
    const source = sourceTs([
      { pts: BASE, data: concatBytes([first, skipped, last]) },
    ]);
    const output = path("out-config0-sbr-skip-rate");
    expect(await copyAacAudio(source, output, AUDIO)).toEqual({
      kind: "copied",
      path: output,
      frames: 2,
      resyncs: 0,
    });
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.data)).toEqual([first, last]);
    expect(packets.map((packet) => packet.pts)).toEqual([
      BASE,
      BASE + 1920 + 7680,
    ]);
  });

  test("末尾の複数ブロックの変換に失敗しても、それまでの有効なフレームを残す", async () => {
    const good = frame();
    const bad = crcMultiBlock(
      [payloadOf(frame()), payloadOf(frame())],
      [0xffff],
    );
    expect(splitAdtsBlocks(bad)).toMatchObject({ kind: "corrupt" });
    const source = sourceTs([{ pts: BASE, data: concatBytes([good, bad]) }]);
    const output = path("out-trailing-bad");
    const result = await copyAacAudio(source, output, AUDIO);
    expect(result).toMatchObject({ kind: "copied", frames: 1 });
    expect(result.kind === "copied" && result.resyncs).toBeGreaterThanOrEqual(
      1,
    );
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.data)).toEqual([good]);
    expect(packets.map((packet) => packet.pts)).toEqual([BASE]);
  });

  test("末尾の長すぎるヘッダの奥にある 2 つの有効なフレームを拾い、途中のフレームは増やさない", async () => {
    const good = frame();
    const hiddenFirst = frame();
    const hiddenSecond = withCrc(frame());
    const oversized = adtsHeader({
      channelConfiguration: 2,
      rawDataBlocks: 1,
      frameLength: 0x1fff,
      protectionAbsent: true,
    });
    const source = sourceTs([
      {
        pts: BASE,
        data: concatBytes([
          good,
          oversized,
          Uint8Array.of(1, 2, 3),
          hiddenFirst,
          hiddenSecond,
        ]),
      },
    ]);
    const output = path("out-hidden-tail");
    const result = await copyAacAudio(source, output, AUDIO);
    expect(result).toMatchObject({ kind: "copied", frames: 3 });
    expect(result.kind === "copied" && result.resyncs).toBeGreaterThanOrEqual(
      1,
    );
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.data)).toEqual([
      good,
      hiddenFirst,
      hiddenSecond,
    ]);
    expect(packets.map((packet) => packet.pts)).toEqual([
      BASE,
      BASE + TICKS,
      BASE + TICKS * 2,
    ]);

    // 普通に途中で切れた最後のフレームは、余計な再同期を数えない
    const truncated = frame().subarray(0, frame().length - 1);
    expect(parseAdtsHeader(truncated)).not.toBeNull();
    const normalSource = sourceTs([
      { pts: BASE, data: concatBytes([good, truncated]) },
    ]);
    const normalOutput = path("out-truncated-tail");
    expect(await copyAacAudio(normalSource, normalOutput, AUDIO)).toEqual({
      kind: "copied",
      path: normalOutput,
      frames: 1,
      resyncs: 0,
    });
    const normalPackets = readPes(await outputOf(normalOutput)).packets;
    expect(normalPackets.map((packet) => packet.data)).toEqual([good]);
    expect(normalPackets.map((packet) => packet.pts)).toEqual([BASE]);
  });

  test("最初の PTS より前のフレームは写さず、PTS が一度も無ければ no frames にする", async () => {
    const first = frame();
    const second = withCrc(frame());
    const third = frame();
    const fourth = withCrc(frame());
    const source = sourceTs([
      { pts: null, data: concatBytes([first, second]) },
      { pts: BASE, data: concatBytes([third, fourth]) },
    ]);
    const output = path("out-unanchored");
    expect(await copyAacAudio(source, output, AUDIO)).toEqual({
      kind: "copied",
      path: output,
      frames: 2,
      resyncs: 0,
    });
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.data)).toEqual([third, fourth]);
    expect(packets.map((packet) => packet.pts)).toEqual([BASE, BASE + TICKS]);

    const noPtsSource = sourceTs([
      { pts: null, data: frame() },
      { pts: null, data: frame() },
    ]);
    const noPtsOutput = path("out-no-pts");
    expect(await copyAacAudio(noPtsSource, noPtsOutput, AUDIO)).toEqual({
      kind: "unsupported",
      reason: "no frames",
    });
    expect(existsSync(noPtsOutput)).toBe(false);
  });

  test("PES をまたいで続く壊れた候補を捨てても、そのあとの PES の PTS に合わせる", async () => {
    const goodFirst = frame();
    const goodSecond = withCrc(frame());
    const goodThird = frame();
    const goodFourth = withCrc(frame());
    const bad = () =>
      crcMultiBlock([payloadOf(frame()), payloadOf(frame())], [0xffff]);
    const jumped = BASE + TICKS * 100;
    const source = sourceTs([
      { pts: BASE, data: concatBytes([bad(), goodFirst, goodSecond]) },
      { pts: jumped, data: concatBytes([bad(), goodThird, goodFourth]) },
    ]);
    const output = path("out-repeated-resync");
    const result = await copyAacAudio(source, output, AUDIO);
    expect(result).toMatchObject({ kind: "copied", frames: 4 });
    expect(result.kind === "copied" && result.resyncs).toBeGreaterThanOrEqual(
      2,
    );
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.data)).toEqual([
      goodFirst,
      goodSecond,
      goodThird,
      goodFourth,
    ]);
    expect(packets.map((packet) => packet.pts)).toEqual([
      BASE,
      BASE + TICKS,
      jumped,
      jumped + TICKS,
    ]);
  });

  test("PES をまたぐ偽の複数ブロック同期を捨て、PES の PTS に合わせ直す", async () => {
    const first = frame();
    const enclosed = frame();
    const following = withCrc(frame());
    const fake = overlappingFalseMultiFrame(enclosed, true);
    const cut = 5;
    const jumped = BASE + TICKS * 100;
    const source = sourceTs([
      { pts: BASE, data: concatBytes([first, fake.subarray(0, cut)]) },
      { pts: jumped, data: concatBytes([fake.subarray(cut), following]) },
    ]);
    const output = path("out-false-sync-across-pes");
    const result = await copyAacAudio(source, output, AUDIO);
    expect(result).toMatchObject({ kind: "copied", frames: 3 });
    expect(result.kind === "copied" && result.resyncs).toBeGreaterThanOrEqual(
      1,
    );
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.data)).toEqual([
      first,
      enclosed,
      following,
    ]);
    expect(packets.map((packet) => packet.pts)).toEqual([
      BASE,
      jumped,
      jumped + TICKS,
    ]);
  });
});

describe("ADTS のヘッダを調べる", () => {
  test("末尾 1〜6 バイトに次のヘッダが無い候補は、終端でもフレームの先頭にしない", () => {
    for (let tail = 1; tail <= 6; tail++) {
      const total = 24;
      const fake = adtsHeader({
        channelConfiguration: 2,
        rawDataBlocks: 1,
        frameLength: total - tail,
        protectionAbsent: true,
      });
      const buffer = concatBytes([
        fake,
        new Uint8Array(total - fake.length).fill(0x00),
      ]);
      expect(buffer.length, `tail ${tail}`).toBe(total);
      expect(checkHeader(buffer, 0), `tail ${tail}`).toEqual(
        expect.objectContaining({ kind: "ok" }),
      );
      expect(checkHeader(buffer, total - tail), `tail ${tail}`).toEqual({
        kind: "invalid",
      });
      expect(findFrameStart(buffer, 0, true), `tail ${tail}`).toEqual({
        kind: "pending",
        at: total,
      });
    }
  });

  test("次のフレームと ID・プロファイルが違う偽のヘッダは確定せず、後ろの連続したフレームを先頭にする", () => {
    const first = frame(3);
    const second = frame(3);
    for (const mismatch of [{ id: 1 }, { profile: 0 }]) {
      const fakeLength = 10;
      const fake = adtsHeader({
        channelConfiguration: 2,
        rawDataBlocks: 1,
        frameLength: fakeLength,
        protectionAbsent: true,
        ...mismatch,
      });
      const buffer = concatBytes([
        fake,
        new Uint8Array(fakeLength - fake.length).fill(0x00),
        first,
        second,
      ]);
      expect(checkHeader(buffer, 0), JSON.stringify(mismatch)).toEqual(
        expect.objectContaining({ kind: "ok" }),
      );
      expect(checkHeader(buffer, fakeLength), JSON.stringify(mismatch)).toEqual(
        expect.objectContaining({ kind: "ok" }),
      );
      expect(
        findFrameStart(buffer, 0, false),
        JSON.stringify(mismatch),
      ).toEqual({ kind: "found", at: fakeLength });
    }
    // 標本化周波数が 48 kHz から 24 kHz に変わっても、ID・プロファイルが同じなら確定する
    const switched = concatBytes([frame(3), frame(6)]);
    expect(findFrameStart(switched, 0, false)).toEqual({
      kind: "found",
      at: 0,
    });
  });

  test("次のフレームと CRC の有無やチャンネル構成が違っても、ID・プロファイルが同じなら確定する", () => {
    const stereo = frame();
    const withCrcFrame = withCrc(frame());
    expect(
      findFrameStart(concatBytes([stereo, withCrcFrame]), 0, false),
    ).toEqual({ kind: "found", at: 0 });
    const dual = splitAdtsFrames(DUAL_ADTS)[0]!;
    expect(findFrameStart(concatBytes([stereo, dual]), 0, false)).toEqual({
      kind: "found",
      at: 0,
    });
    expect(findFrameStart(concatBytes([dual, stereo]), 0, false)).toEqual({
      kind: "found",
      at: 0,
    });
  });

  test("予約のプロファイル 3 のヘッダは有効なヘッダとして扱わない", () => {
    const reserved = adtsHeader({
      channelConfiguration: 2,
      rawDataBlocks: 1,
      frameLength: 10,
      protectionAbsent: true,
      profile: 3,
    });
    const buffer = concatBytes([reserved, Uint8Array.of(1, 2, 3)]);
    expect(checkHeader(buffer, 0)).toEqual({ kind: "invalid" });
    expect(() => readAlignedFrame(buffer, 0)).toThrow(UnsupportedStream);
  });
});

const ffmpeg = Bun.which("ffmpeg");
test.skipIf(ffmpeg === null)(
  "本物の ffmpeg: 先頭がフレームの途中から始まる AAC を写した TS を MKV にコピーできる",
  async () => {
    const first = frame();
    const second = withCrc(frame());
    const sourceTsPath = sourceTs([
      {
        pts: BASE,
        data: concatBytes([Uint8Array.from([1, 2, 3]), first, second]),
      },
    ]);
    const output = path("real");
    expect(await copyAacAudio(sourceTsPath, output, AUDIO)).toEqual({
      kind: "copied",
      path: output,
      frames: 2,
      resyncs: 0,
    });
    const mkv = path("real.mkv");
    const copied = Bun.spawnSync([
      ffmpeg!,
      "-v",
      "error",
      "-y",
      "-i",
      output,
      "-map",
      "0:a:0",
      "-c:a",
      "copy",
      "-f",
      "matroska",
      mkv,
    ]);
    expect(copied.exitCode).toBe(0);
    const decoded = Bun.spawnSync([
      ffmpeg!,
      "-v",
      "error",
      "-i",
      mkv,
      "-map",
      "0:a:0",
      "-f",
      "null",
      "-",
    ]);
    expect(decoded.exitCode).toBe(0);
  },
);

test.skipIf(ffmpeg === null)(
  "本物の ffmpeg: 途中の偽の複数ブロック同期を捨てた AAC を MKV にコピーしてデコードできる",
  async () => {
    const first = frame();
    const second = frame();
    const enclosed = frame();
    const third = frame();
    const fourth = withCrc(frame());
    const fake = overlappingFalseMultiFrame(enclosed, false);
    expect(splitAdtsBlocks(fake)).toMatchObject({
      kind: "unsupported",
      reason: "element",
    });
    const sourceTsPath = sourceTs([
      {
        pts: BASE,
        data: concatBytes([first, second, fake, third, fourth]),
      },
    ]);
    const output = path("real-false-sync");
    const result = await copyAacAudio(sourceTsPath, output, AUDIO);
    expect(result).toMatchObject({ kind: "copied", frames: 5 });
    expect(result.kind === "copied" && result.resyncs).toBeGreaterThanOrEqual(
      1,
    );
    const packets = readPes(await outputOf(output)).packets;
    expect(packets.map((packet) => packet.data)).toEqual([
      first,
      second,
      enclosed,
      third,
      fourth,
    ]);
    const mkv = path("real-false-sync.mkv");
    const copied = Bun.spawnSync([
      ffmpeg!,
      "-v",
      "error",
      "-y",
      "-i",
      output,
      "-map",
      "0:a:0",
      "-c:a",
      "copy",
      "-f",
      "matroska",
      mkv,
    ]);
    expect(copied.exitCode).toBe(0);
    const decoded = Bun.spawnSync([
      ffmpeg!,
      "-v",
      "error",
      "-i",
      mkv,
      "-map",
      "0:a:0",
      "-f",
      "null",
      "-",
    ]);
    expect(decoded.exitCode).toBe(0);
  },
);
