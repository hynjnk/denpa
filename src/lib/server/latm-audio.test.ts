import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  duplicateSceRawBlockAsStereo,
  makeAdtsFrame,
  parseAdtsHeader,
  repackRawDataBlockAsStereo,
} from "@danything/arib/aac";
import {
  silentMonoAdtsFrame,
  silentStereoAdtsFrame,
} from "@danything/arib/aac-silence";
import {
  dualMonoAsc,
  explicitSbrAsc,
  frameLengthAsc,
  msCpeRaw,
} from "@danything/arib/audio-test-fixtures";
import { concatBytes, fromBase64 } from "@danything/arib/bytes";
import {
  buildTs as buildTsWith,
  outputOf,
  readPes,
} from "./audio-test-support";
import {
  LatmReader,
  parseAudioSpecificConfig,
  splitDualMonoFrameDetailed,
} from "@danything/arib/latm";
import { Bits } from "@danything/arib/synth-av";
import { latmElement } from "@danything/arib/synth-mmt";
import { LOAS, latmElements } from "@danything/arib/synth-mmt-av";

import {
  extractLatmAudio,
  LATM_MAIN_PID,
  LATM_SUB_PID,
  splitDualMonoLatm,
  STREAM_AAC_LATM,
} from "./latm-audio";

const AUDIO = 0x110;
const VIDEO_PID = 0x100;
const BASE = 10 * 90_000;
const TICKS = 1920;

const dir = mkdtempSync(join(tmpdir(), "denpa-latm-audio-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;

function pPath(data: Uint8Array): string {
  const path = join(dir, `in-${files}.ts`);
  files++;
  writeFileSync(path, data);
  return path;
}

function outPath(): string {
  const path = join(dir, `out-${files}.audio`);
  files++;
  return path;
}

/** 1 本の LATM 音声の PES を持つ TS */
function buildTs(
  streamType: number,
  packets: readonly {
    pts: number | null;
    data: Uint8Array;
    declaredExtra?: number;
  }[],
): Uint8Array {
  return buildTsWith(
    [
      [0x02, VIDEO_PID],
      [streamType, AUDIO],
    ],
    packets.map((packet) => ({ ...packet, pid: AUDIO })),
  );
}

/** 1 つの AudioMuxElement に LOAS の 3 バイトのヘッダを付ける */
function loas(element: Uint8Array): Uint8Array {
  const head = new Bits();
  head.put(0x2b7, 11);
  head.put(element.length, 13);
  return concatBytes([head.bytes(), element]);
}

/** デュアルモノの raw_data_block (係数なしの SCE 2 つ) */
function craftedDualRaw(): Uint8Array {
  const bits = new Bits();
  for (let tag = 0; tag < 2; tag++) {
    bits.put(0, 3); // SCE
    bits.put(tag, 4);
    bits.put(100, 8);
    bits.put(0, 1);
    bits.put(0, 2);
    bits.put(0, 1);
    bits.put(0, 6); // max_sfb
    bits.put(0, 1);
    bits.put(0, 3);
  }
  bits.put(7, 3); // ID_END
  return bits.bytes();
}

/** モノラルの raw_data_block (係数なしの SCE 1 つ) */
function craftedMonoRaw(): Uint8Array {
  const bits = new Bits();
  bits.put(0, 3);
  bits.put(0, 4);
  bits.put(100, 8);
  bits.put(0, 1);
  bits.put(0, 2);
  bits.put(0, 1);
  bits.put(0, 6);
  bits.put(0, 1);
  bits.put(0, 3);
  bits.put(7, 3);
  return bits.bytes();
}

/** 分けられるステレオの raw_data_block (common_window = 0 の CPE 1 つ) */
function craftedSplittableCpeRaw(): Uint8Array {
  const bits = new Bits();
  bits.put(1, 3); // CPE
  bits.put(0, 4); // tag
  bits.put(0, 1); // common_window = 0
  for (let channel = 0; channel < 2; channel++) {
    bits.put(100 + channel, 8); // global_gain
    bits.put(0, 1);
    bits.put(0, 2);
    bits.put(0, 1);
    bits.put(0, 6);
    bits.put(0, 1);
    bits.put(0, 3);
  }
  bits.put(7, 3); // ID_END
  return bits.bytes();
}

/** SBR の FIL (extType 13) を 1 つ目の SCE に付けたデュアルモノの raw_data_block */
function craftedDualWithSbrRaw(): Uint8Array {
  const bits = new Bits();
  bits.put(0, 3); // SCE
  bits.put(0, 4); // tag
  bits.put(100, 8);
  bits.put(0, 1);
  bits.put(0, 2);
  bits.put(0, 1);
  bits.put(0, 6);
  bits.put(0, 1);
  bits.put(0, 3);
  bits.put(6, 3); // FIL
  bits.put(1, 4); // count = 1 バイト
  bits.put(13, 4); // extType = SBR
  bits.put(0, 4); // 残りのビット
  bits.put(0, 3); // SCE
  bits.put(1, 4); // tag
  bits.put(100, 8);
  bits.put(0, 1);
  bits.put(0, 2);
  bits.put(0, 1);
  bits.put(0, 6);
  bits.put(0, 1);
  bits.put(0, 3);
  bits.put(7, 3); // ID_END
  return bits.bytes();
}

/** channel_configuration = 0 の PCE が front CPE 1 つのステレオの AudioSpecificConfig */
function stereoPceAsc(): Uint8Array {
  const bits = new Bits();
  bits.put(2, 5).put(3, 4).put(0, 4);
  bits.put(0, 1).put(0, 1).put(0, 1);
  bits.put(0, 4).put(2, 2).put(3, 4);
  bits.put(1, 4).put(0, 4).put(0, 4);
  bits.put(0, 2).put(0, 3).put(0, 4);
  bits.put(0, 1).put(0, 1).put(0, 1);
  bits.put(1, 1).put(0, 4);
  bits.align();
  bits.put(0, 8);
  return bits.bytes();
}

/** channel_configuration = 6 (5.1ch) の 48 kHz AAC-LC の AudioSpecificConfig */
function fiveOneAsc(): Uint8Array {
  const bits = new Bits();
  bits.put(2, 5); // AAC-LC
  bits.put(3, 4); // 48 kHz
  bits.put(6, 4); // channel_configuration = 6 (5.1ch)
  bits.put(0, 1);
  bits.put(0, 1);
  bits.put(0, 1);
  return bits.bytes();
}

/** 1 つの SCE をステレオの CPE に写した raw_data_block */
function duplicatedStereo(
  raw: Uint8Array,
  samplingFrequencyIndex = 3,
): Uint8Array {
  const result = duplicateSceRawBlockAsStereo(raw, samplingFrequencyIndex);
  if (result.kind !== "stereo") throw new Error("SCE をステレオにできない");
  return result.raw;
}

/** 1 つの raw_data_block をステレオの CPE に組み直した raw_data_block */
function repackedStereo(
  raw: Uint8Array,
  samplingFrequencyIndex = 3,
): Uint8Array {
  const result = repackRawDataBlockAsStereo(raw, samplingFrequencyIndex);
  if (result.kind !== "stereo") throw new Error("ステレオにできない");
  return result.raw;
}

/** LOAS の並びを 1 フレームずつに切る (試験で PES の切れ目を作るときだけ) */
function loasFrames(data: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let at = 0;
  while (at + 3 <= data.length) {
    const length = ((data[at + 1]! & 0x1f) << 8) | data[at + 2]!;
    out.push(data.subarray(at, at + 3 + length));
    at += 3 + length;
  }
  return out;
}

describe("AAC LATM を ADTS の音声だけの TS に写す", () => {
  test("通常の LATM を 1 本の ADTS に写し、フレームと PTS を変えない", async () => {
    const loasData = fromBase64(LOAS);
    const latm = new LatmReader();
    const expected = latmElements(loasData).map((element) =>
      latm.read(element)!,
    );
    const frames = loasFrames(loasData);
    expect(frames.length).toBe(expected.length);
    // 3 つ目のフレームの途中で PES を分け、続きの時刻と次の PES の PTS の合わせ直しを見る
    const cut = frames[0]!.length + frames[1]!.length + 10;
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        { pts: BASE, data: loasData.subarray(0, cut) },
        { pts: BASE + 5 * TICKS, data: loasData.subarray(cut) },
      ]),
    );
    const output = outPath();
    expect(await extractLatmAudio(input, output, 0)).toEqual({
      path: output,
      frames: expected.length,
    });
    const { streams, packets } = readPes(await outputOf(output));
    expect(streams.audio).toEqual([LATM_MAIN_PID]);
    expect(packets).toHaveLength(expected.length);
    for (let i = 0; i < expected.length; i++) {
      const header = parseAdtsHeader(packets[i]!.data)!;
      expect(header).toMatchObject({
        profile: 1,
        samplingFrequencyIndex: 3,
        sampleRate: 48000,
        channelConfiguration: 2,
        protectionAbsent: true,
      });
      expect(packets[i]!.data.subarray(header.headerLength)).toEqual(
        expected[i]!.frame,
      );
    }
    expect(packets[0]!.pts).toBe(BASE);
    expect(packets[1]!.pts).toBe(BASE + TICKS);
    expect(packets[2]!.pts).toBe(BASE + 2 * TICKS);
    expect(packets[3]!.pts).toBe(BASE + 5 * TICKS);
    expect(packets[4]!.pts).toBe(BASE + 5 * TICKS + TICKS);
  });

  test("PCE がデュアルモノの LATM を 2 本のステレオ ADTS に分ける", async () => {
    const raw = craftedDualRaw();
    const asc = dualMonoAsc();
    const config = parseAudioSpecificConfig(asc)!;
    const split = splitDualMonoFrameDetailed(raw, config);
    if (split.kind !== "split") throw new Error("split しない");
    const expectedMain = duplicatedStereo(split.main);
    const expectedSub = duplicatedStereo(split.sub);
    const stream = concatBytes([
      loas(latmElement(raw, asc)),
      loas(latmElement(raw)),
      loas(latmElement(raw)),
    ]);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [{ pts: BASE, data: stream }]),
    );
    const output = outPath();
    expect(await splitDualMonoLatm(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 3,
      dropped: { frames: 0, seconds: 0 },
    });
    const data = await outputOf(output);
    const main = readPes(data, 0);
    const sub = readPes(data, 1);
    expect(main.streams.audio).toEqual([LATM_MAIN_PID, LATM_SUB_PID]);
    expect(main.packets).toHaveLength(3);
    expect(sub.packets).toHaveLength(3);
    expect(main.packets.map((p) => p.pts)).toEqual([
      BASE,
      BASE + TICKS,
      BASE + 2 * TICKS,
    ]);
    expect(sub.packets.map((p) => p.pts)).toEqual(
      main.packets.map((p) => p.pts),
    );
    for (const packet of main.packets) {
      const header = parseAdtsHeader(packet.data)!;
      expect(header).toMatchObject({
        samplingFrequencyIndex: 3,
        channelConfiguration: 2,
      });
      expect(packet.data.subarray(header.headerLength)).toEqual(expectedMain);
    }
    for (const packet of sub.packets) {
      const header = parseAdtsHeader(packet.data)!;
      expect(header).toMatchObject({
        samplingFrequencyIndex: 3,
        channelConfiguration: 2,
      });
      expect(packet.data.subarray(header.headerLength)).toEqual(expectedSub);
    }
  });

  test("44.1 kHz・96 kHz のデュアルモノも 2 本のステレオに写せる", async () => {
    for (const [index, rate] of [
      [4, 44100],
      [0, 96000],
    ] as const) {
      const raw = craftedDualRaw();
      const asc = dualMonoAsc(index);
      const config = parseAudioSpecificConfig(asc)!;
      const split = splitDualMonoFrameDetailed(raw, config);
      if (split.kind !== "split") throw new Error("split しない");
      const expectedMain = duplicatedStereo(split.main, index);
      const expectedSub = duplicatedStereo(split.sub, index);
      const input = pPath(
        buildTs(STREAM_AAC_LATM, [
          {
            pts: BASE,
            data: concatBytes([
              loas(latmElement(raw, asc)),
              loas(latmElement(raw)),
            ]),
          },
        ]),
      );
      const output = outPath();
      expect(await splitDualMonoLatm(input, output, 0), `${rate} Hz`).toEqual({
        kind: "split",
        path: output,
        frames: 2,
        dropped: { frames: 0, seconds: 0 },
      });
      const data = await outputOf(output);
      const main = readPes(data, 0).packets;
      const sub = readPes(data, 1).packets;
      const step = Math.round((1024 * 90_000) / rate);
      expect(
        main.map((p) => p.pts),
        `${rate} Hz`,
      ).toEqual([BASE, BASE + step]);
      expect(
        sub.map((p) => p.pts),
        `${rate} Hz`,
      ).toEqual([BASE, BASE + step]);
      for (const packet of main) {
        const header = parseAdtsHeader(packet.data)!;
        expect(header, `${rate} Hz`).toMatchObject({
          samplingFrequencyIndex: index,
          sampleRate: rate,
          channelConfiguration: 2,
        });
        expect(packet.data.subarray(header.headerLength), `${rate} Hz`).toEqual(
          expectedMain,
        );
      }
      for (const packet of sub) {
        const header = parseAdtsHeader(packet.data)!;
        expect(header, `${rate} Hz`).toMatchObject({
          samplingFrequencyIndex: index,
          sampleRate: rate,
          channelConfiguration: 2,
        });
        expect(packet.data.subarray(header.headerLength), `${rate} Hz`).toEqual(
          expectedSub,
        );
      }
    }
  });

  test("壊れたデュアルモノのフレームは両方のトラックで無音に置き換え、PTS を空けない", async () => {
    const good = craftedDualRaw();
    const bits = new Bits();
    for (let tag = 0; tag < 2; tag++) {
      bits.put(0, 3);
      bits.put(tag, 4);
      bits.put(100, 8);
      bits.put(0, 1);
      bits.put(0, 2);
      bits.put(0, 1);
      bits.put(tag === 1 ? 1 : 0, 6);
      bits.put(0, 1);
      if (tag === 1) {
        bits.put(12, 4); // 予約のコードブック (壊れたフレーム)
        bits.put(1, 5);
      } else bits.put(0, 3);
    }
    bits.put(7, 3);
    const bad = bits.bytes();
    const asc = dualMonoAsc();
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        {
          pts: BASE,
          data: concatBytes([
            loas(latmElement(bad, asc)),
            loas(latmElement(good)),
          ]),
        },
      ]),
    );
    const output = outPath();
    expect(await splitDualMonoLatm(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 2,
      dropped: { frames: 1, seconds: 1024 / 48000 },
    });
    const data = await outputOf(output);
    const main = readPes(data, 0).packets;
    const sub = readPes(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    expect(sub.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    const silent = silentStereoAdtsFrame(3)!;
    expect(main[0]!.data).toEqual(silent);
    expect(sub[0]!.data).toEqual(silent);
  });

  test("SBR の FIL を含むデュアルモノは無音のステレオ 2 本に置き換える", async () => {
    const sbr = craftedDualWithSbrRaw();
    const good = craftedDualRaw();
    const asc = dualMonoAsc();
    const config = parseAudioSpecificConfig(asc)!;
    const split = splitDualMonoFrameDetailed(good, config);
    if (split.kind !== "split") throw new Error("split しない");
    const expectedMain = duplicatedStereo(split.main);
    const expectedSub = duplicatedStereo(split.sub);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        {
          pts: BASE,
          data: concatBytes([
            loas(latmElement(sbr, asc)),
            loas(latmElement(good)),
          ]),
        },
      ]),
    );
    const output = outPath();
    expect(await splitDualMonoLatm(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 2,
      dropped: { frames: 1, seconds: 1024 / 48000 },
    });
    const data = await outputOf(output);
    for (const [track, expected] of [
      [0, expectedMain],
      [1, expectedSub],
    ] as const) {
      const { packets } = readPes(data, track);
      expect(packets).toHaveLength(2);
      expect(packets[0]!.data).toEqual(silentStereoAdtsFrame(3)!);
      const header = parseAdtsHeader(packets[1]!.data)!;
      expect(header.channelConfiguration).toBe(2);
      expect(packets[1]!.data.subarray(header.headerLength)).toEqual(expected);
    }
  });

  test("デュアルモノの録画では、CPE も普通のステレオ LATM も同じステレオの 2 本に写す", async () => {
    const latm = new LatmReader();
    const stereoFrames = latmElements(fromBase64(LOAS)).map(
      (element) => latm.read(element)!.frame,
    );
    const cases = [
      {
        name: "repack",
        data: concatBytes([loas(latmElement(msCpeRaw(), dualMonoAsc()))]),
        expected: [repackedStereo(msCpeRaw())],
      },
      { name: "stereo", data: fromBase64(LOAS), expected: stereoFrames },
    ];
    for (const { name, data, expected } of cases) {
      const input = pPath(buildTs(STREAM_AAC_LATM, [{ pts: BASE, data }]));
      const output = outPath();
      const result = await splitDualMonoLatm(input, output, 0);
      expect(result, name).toEqual({
        kind: "split",
        path: output,
        frames: expected.length,
        dropped: { frames: 0, seconds: 0 },
      });
      const outputData = await outputOf(output);
      const main = readPes(outputData, 0);
      const sub = readPes(outputData, 1);
      expect(main.streams.audio, name).toEqual([LATM_MAIN_PID, LATM_SUB_PID]);
      expect(main.packets, name).toHaveLength(expected.length);
      expect(sub.packets, name).toHaveLength(expected.length);
      for (const [track, packets] of [
        ["main", main.packets],
        ["sub", sub.packets],
      ] as const) {
        for (let i = 0; i < packets.length; i++) {
          const header = parseAdtsHeader(packets[i]!.data)!;
          expect(header, `${name} ${track} ${i}`).toMatchObject({
            samplingFrequencyIndex: 3,
            sampleRate: 48000,
            channelConfiguration: 2,
          });
          expect(
            packets[i]!.data.subarray(header.headerLength),
            `${name} ${track} ${i}`,
          ).toEqual(expected[i]!);
        }
      }
    }
  });

  test("デュアルモノの ASC でも、独立した CPE やモノラルは同じステレオの 2 本に写す", async () => {
    const asc = dualMonoAsc();
    const cases = [
      {
        name: "分けられる CPE",
        raw: craftedSplittableCpeRaw(),
        expected: repackedStereo(craftedSplittableCpeRaw()),
      },
      {
        name: "モノラル",
        raw: craftedMonoRaw(),
        expected: duplicatedStereo(craftedMonoRaw()),
      },
    ];
    for (const { name, raw, expected } of cases) {
      const input = pPath(
        buildTs(STREAM_AAC_LATM, [
          {
            pts: BASE,
            data: concatBytes([
              loas(latmElement(raw, asc)),
              loas(latmElement(raw)),
            ]),
          },
        ]),
      );
      const output = outPath();
      expect(await splitDualMonoLatm(input, output, 0), name).toEqual({
        kind: "split",
        path: output,
        frames: 2,
        dropped: { frames: 0, seconds: 0 },
      });
      const packetsByTrack = [
        readPes(await outputOf(output), 0).packets,
        readPes(await outputOf(output), 1).packets,
      ];
      for (const [track, packets] of packetsByTrack.entries()) {
        expect(packets, `${name} ${track}`).toHaveLength(2);
        expect(
          packets.map((p) => p.pts),
          `${name} ${track}`,
        ).toEqual([BASE, BASE + TICKS]);
        for (const packet of packets) {
          const header = parseAdtsHeader(packet.data)!;
          expect(header, `${name} ${track}`).toMatchObject({
            samplingFrequencyIndex: 3,
            channelConfiguration: 2,
          });
          expect(
            packet.data.subarray(header.headerLength),
            `${name} ${track}`,
          ).toEqual(expected);
        }
      }
      expect(
        packetsByTrack[0]!.map((packet) => packet.data),
        name,
      ).toEqual(packetsByTrack[1]!.map((packet) => packet.data));
    }
  });

  test("デュアルモノの録画では、モノラルや PCE ステレオの LATM も同じステレオの 2 本に写す", async () => {
    const cases = [
      {
        name: "mono",
        asc: Uint8Array.of(0x11, 0x88),
        raw: craftedMonoRaw(),
        expected: duplicatedStereo(craftedMonoRaw()),
      },
      {
        name: "PCE stereo",
        asc: stereoPceAsc(),
        raw: msCpeRaw(),
        expected: repackedStereo(msCpeRaw()),
      },
    ];
    for (const { name, asc, raw, expected } of cases) {
      const input = pPath(
        buildTs(STREAM_AAC_LATM, [
          {
            pts: BASE,
            data: concatBytes([
              loas(latmElement(raw, asc)),
              loas(latmElement(raw)),
            ]),
          },
        ]),
      );
      const output = outPath();
      expect(await splitDualMonoLatm(input, output, 0), name).toEqual({
        kind: "split",
        path: output,
        frames: 2,
        dropped: { frames: 0, seconds: 0 },
      });
      const outputData = await outputOf(output);
      for (const track of [0, 1]) {
        const { packets } = readPes(outputData, track);
        expect(packets, `${name} ${track}`).toHaveLength(2);
        expect(
          packets.map((p) => p.pts),
          `${name} ${track}`,
        ).toEqual([BASE, BASE + TICKS]);
        for (const packet of packets) {
          const header = parseAdtsHeader(packet.data)!;
          expect(header, `${name} ${track}`).toMatchObject({
            samplingFrequencyIndex: 3,
            channelConfiguration: 2,
          });
          expect(
            packet.data.subarray(header.headerLength),
            `${name} ${track}`,
          ).toEqual(expected);
        }
      }
    }
  });

  test("デュアルモノでもステレオと PCE デュアルモノの設定を切り替えられる", async () => {
    const dualAsc = dualMonoAsc();
    const dualRaw = craftedDualRaw();
    const stereoAsc = Uint8Array.of(0x11, 0x90);
    const stereoRaw = msCpeRaw();
    const config = parseAudioSpecificConfig(dualAsc)!;
    const split = splitDualMonoFrameDetailed(dualRaw, config);
    if (split.kind !== "split") throw new Error("split しない");
    const expectedMain = duplicatedStereo(split.main);
    const expectedSub = duplicatedStereo(split.sub);
    const first = loas(latmElement(dualRaw, dualAsc));
    const second = loas(latmElement(stereoRaw, stereoAsc));
    const third = loas(latmElement(dualRaw, dualAsc));
    const cut = first.length + 8;
    const stream = concatBytes([first, second, third]);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        { pts: BASE, data: stream.subarray(0, cut) },
        { pts: BASE + 5 * TICKS, data: stream.subarray(cut) },
      ]),
    );
    const output = outPath();
    expect(await splitDualMonoLatm(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 3,
      dropped: { frames: 0, seconds: 0 },
    });
    const outputData = await outputOf(output);
    for (const [track, expectedDual] of [
      [0, expectedMain],
      [1, expectedSub],
    ] as const) {
      const { packets } = readPes(outputData, track);
      expect(packets).toHaveLength(3);
      expect(packets.map((p) => p.pts)).toEqual([
        BASE,
        BASE + TICKS,
        BASE + 5 * TICKS,
      ]);
      const expected = [expectedDual, stereoRaw, expectedDual];
      for (let i = 0; i < packets.length; i++) {
        const header = parseAdtsHeader(packets[i]!.data)!;
        expect(header, `${track} ${i}`).toMatchObject({
          samplingFrequencyIndex: 3,
          sampleRate: 48000,
          channelConfiguration: 2,
        });
        expect(
          packets[i]!.data.subarray(header.headerLength),
          `${track} ${i}`,
        ).toEqual(expected[i]!);
      }
    }
  });

  test("デュアルモノでもベースの設定が変わる LATM は写さない", async () => {
    const raw = craftedDualRaw();
    const data = concatBytes([
      loas(latmElement(raw, dualMonoAsc(3))),
      loas(latmElement(raw, dualMonoAsc(4))),
    ]);
    const input = pPath(buildTs(STREAM_AAC_LATM, [{ pts: BASE, data }]));
    const output = outPath();
    expect(await splitDualMonoLatm(input, output, 0)).toEqual({
      kind: "unsupported",
      reason: "latm",
    });
    expect(existsSync(output)).toBe(false);
  });

  test("先頭が壊れていても、続く CPE が読めれば 2 本のステレオに写す", async () => {
    const data = concatBytes([
      loas(latmElement(new Uint8Array([0xff]), dualMonoAsc())),
      loas(latmElement(msCpeRaw())),
    ]);
    const input = pPath(buildTs(STREAM_AAC_LATM, [{ pts: BASE, data }]));
    const output = outPath();
    expect(await splitDualMonoLatm(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 2,
      dropped: { frames: 1, seconds: 1024 / 48000 },
    });
    const outputData = await outputOf(output);
    const expectedSecond = repackedStereo(msCpeRaw());
    for (const track of [0, 1]) {
      const { packets } = readPes(outputData, track);
      expect(packets).toHaveLength(2);
      expect(packets[0]!.data).toEqual(silentStereoAdtsFrame(3)!);
      const header = parseAdtsHeader(packets[1]!.data)!;
      expect(header.channelConfiguration).toBe(2);
      expect(packets[1]!.data.subarray(header.headerLength)).toEqual(
        expectedSecond,
      );
    }
  });

  test("ADTS で正しく表せない LATM の設定は写さない", async () => {
    for (const asc of [frameLengthAsc(), explicitSbrAsc()]) {
      const input = pPath(
        buildTs(STREAM_AAC_LATM, [
          {
            pts: BASE,
            data: loas(latmElement(new Uint8Array([1, 2, 3]), asc)),
          },
        ]),
      );
      const output = outPath();
      expect(await extractLatmAudio(input, output, 0)).toBeNull();
      expect(existsSync(output)).toBe(false);
    }
  });

  test("末尾の PES が途中で切れていても、読めたフレームと無音で書く", async () => {
    const raw = craftedMonoRaw();
    const asc = Uint8Array.of(0x11, 0x88);
    const first = loas(latmElement(raw, asc));
    const second = loas(latmElement(raw));
    // 2 つ目の PES は、途中で切れた LOAS フレームの先頭も持っている
    const incomplete = second.subarray(0, 5);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        { pts: BASE, data: first },
        {
          pts: BASE + TICKS,
          data: concatBytes([second, incomplete]),
          declaredExtra: 100,
        },
      ]),
    );
    const output = outPath();
    const result = await extractLatmAudio(input, output, 0);
    expect(result).not.toBeNull();
    if (result === null || "ioError" in result) throw new Error("no result");
    expect(result.frames).toBe(3);
    expect(result.dropped).toEqual({ frames: 1, seconds: 1024 / 48000 });
    const { packets } = readPes(await outputOf(output));
    expect(packets.map((p) => p.pts)).toEqual([
      BASE,
      BASE + TICKS,
      BASE + 2 * TICKS,
    ]);
    expect(packets[2]!.data).toEqual(silentMonoAdtsFrame(3)!);
  });

  test("壊れた入力は null にして書きかけを残さない", async () => {
    // LOAS のヘッダ長よりデータが短い (末尾が途中で切れている)
    const one = loas(latmElement(craftedMonoRaw(), Uint8Array.of(0x11, 0x88)));
    const broken = pPath(
      buildTs(STREAM_AAC_LATM, [
        { pts: BASE, data: one.subarray(0, one.length - 3) },
      ]),
    );
    const brokenOut = outPath();
    expect(await extractLatmAudio(broken, brokenOut, 0)).toBeNull();
    expect(existsSync(brokenOut)).toBe(false);

    // LOAS ではないデータ
    const garbage = pPath(
      buildTs(STREAM_AAC_LATM, [
        { pts: BASE, data: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]) },
      ]),
    );
    expect(await extractLatmAudio(garbage, brokenOut, 0)).toBeNull();
    expect(existsSync(brokenOut)).toBe(false);
  });

  test("先頭のゴミや途中の LOAS フレームを飛ばして同期を取る", async () => {
    const raw = craftedMonoRaw();
    const asc = Uint8Array.of(0x11, 0x88);
    const frame = loas(latmElement(raw, asc));
    const next = loas(latmElement(raw));
    const partial = frame.subarray(3);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        {
          pts: BASE,
          data: concatBytes([Uint8Array.of(0xde, 0xad), partial, frame, next]),
        },
      ]),
    );
    const output = outPath();
    expect(await extractLatmAudio(input, output, 0)).toEqual({
      path: output,
      frames: 2,
    });
    const { packets } = readPes(await outputOf(output));
    expect(packets.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    for (const packet of packets) {
      const header = parseAdtsHeader(packet.data)!;
      expect(header.channelConfiguration).toBe(1);
      expect(packet.data.subarray(header.headerLength)).toEqual(raw);
    }
  });

  test("先頭の一部フレームを飛ばしても、PES をまたぐフレームの PTS を引き継ぐ", async () => {
    const raw = craftedMonoRaw();
    const asc = Uint8Array.of(0x11, 0x88);
    const frame = loas(latmElement(raw, asc));
    const next = loas(latmElement(raw));
    const partial = frame.subarray(3);
    const cut = 4;
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        {
          pts: BASE,
          data: concatBytes([partial, frame.subarray(0, frame.length - cut)]),
        },
        {
          pts: BASE + 5 * TICKS,
          data: concatBytes([frame.subarray(frame.length - cut), next]),
        },
      ]),
    );
    const output = outPath();
    expect(await extractLatmAudio(input, output, 0)).toEqual({
      path: output,
      frames: 2,
    });
    const { packets } = readPes(await outputOf(output));
    expect(packets.map((p) => p.pts)).toEqual([BASE, BASE + 5 * TICKS]);
  });

  test("先頭の PES がゴミだけでも、次の PES の PTS から始める", async () => {
    const raw = craftedMonoRaw();
    const asc = Uint8Array.of(0x11, 0x88);
    const frame = loas(latmElement(raw, asc));
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        { pts: BASE, data: frame.subarray(3) },
        { pts: BASE + 5 * TICKS, data: frame },
      ]),
    );
    const output = outPath();
    expect(await extractLatmAudio(input, output, 0)).toEqual({
      path: output,
      frames: 1,
    });
    const { packets } = readPes(await outputOf(output));
    expect(packets.map((p) => p.pts)).toEqual([BASE + 5 * TICKS]);
  });

  test("途中で LOAS の同期が崩れても、次の PES の有効なフレームから写し続ける", async () => {
    const jumped = BASE + 100 * TICKS;
    const garbages: [string, Uint8Array][] = [
      ["ゴミ", Uint8Array.from([0xde, 0xad, 0xbe, 0xef, 1, 2, 3, 4, 5])],
      [
        "長さ 0 の偽の同期",
        Uint8Array.from([0x56, 0xe0, 0x00, 0xde, 0xad, 0xbe, 0xef, 1, 2]),
      ],
    ];
    const raw = craftedMonoRaw();
    const asc = Uint8Array.of(0x11, 0x88);
    const dualRaw = craftedDualRaw();
    const dualAsc = dualMonoAsc();
    const config = parseAudioSpecificConfig(dualAsc)!;
    const split = splitDualMonoFrameDetailed(dualRaw, config);
    if (split.kind !== "split") throw new Error("split しない");
    const expectedMain = duplicatedStereo(split.main);
    const expectedSub = duplicatedStereo(split.sub);
    const expectedPts = [BASE, BASE + TICKS, jumped, jumped + TICKS];
    for (const [name, garbage] of garbages) {
      const monoFlow = [
        loas(latmElement(raw, asc)),
        loas(latmElement(raw)),
        loas(latmElement(raw, asc)),
        loas(latmElement(raw)),
      ];
      const normalInput = pPath(
        buildTs(STREAM_AAC_LATM, [
          {
            pts: BASE,
            data: concatBytes([monoFlow[0]!, monoFlow[1]!, garbage]),
          },
          { pts: jumped, data: concatBytes([monoFlow[2]!, monoFlow[3]!]) },
        ]),
      );
      const normalOutput = outPath();
      expect(
        await extractLatmAudio(normalInput, normalOutput, 0),
        `${name} 通常`,
      ).toEqual({
        path: normalOutput,
        frames: 4,
      });
      const normalPackets = readPes(await outputOf(normalOutput)).packets;
      expect(normalPackets, `${name} 通常`).toHaveLength(4);
      expect(
        normalPackets.map((p) => p.pts),
        `${name} 通常`,
      ).toEqual(expectedPts);
      for (const packet of normalPackets) {
        const header = parseAdtsHeader(packet.data)!;
        expect(header, `${name} 通常`).toMatchObject({
          channelConfiguration: 1,
        });
        expect(
          packet.data.subarray(header.headerLength),
          `${name} 通常`,
        ).toEqual(raw);
      }

      const dualFlow = [
        loas(latmElement(dualRaw, dualAsc)),
        loas(latmElement(dualRaw)),
        loas(latmElement(dualRaw, dualAsc)),
        loas(latmElement(dualRaw)),
      ];
      const dualInput = pPath(
        buildTs(STREAM_AAC_LATM, [
          {
            pts: BASE,
            data: concatBytes([dualFlow[0]!, dualFlow[1]!, garbage]),
          },
          { pts: jumped, data: concatBytes([dualFlow[2]!, dualFlow[3]!]) },
        ]),
      );
      const dualOutput = outPath();
      expect(
        await splitDualMonoLatm(dualInput, dualOutput, 0),
        `${name} デュアルモノ`,
      ).toEqual({
        kind: "split",
        path: dualOutput,
        frames: 4,
        dropped: { frames: 0, seconds: 0 },
      });
      const dualData = await outputOf(dualOutput);
      for (const [track, expected] of [
        [0, expectedMain],
        [1, expectedSub],
      ] as const) {
        const { packets } = readPes(dualData, track);
        expect(packets, `${name} デュアルモノ ${track}`).toHaveLength(4);
        expect(
          packets.map((p) => p.pts),
          `${name} デュアルモノ ${track}`,
        ).toEqual(expectedPts);
        for (const packet of packets) {
          const header = parseAdtsHeader(packet.data)!;
          expect(header, `${name} デュアルモノ ${track}`).toMatchObject({
            samplingFrequencyIndex: 3,
            channelConfiguration: 2,
          });
          expect(
            packet.data.subarray(header.headerLength),
            `${name} デュアルモノ ${track}`,
          ).toEqual(expected);
        }
      }
    }
  });

  test("先頭の PES に PTS が無い間は読み飛ばし、PTS を持つ PES のフレームから写す", async () => {
    const raw = craftedMonoRaw();
    const asc = Uint8Array.of(0x11, 0x88);
    const first = loas(latmElement(raw, asc));
    const second = loas(latmElement(raw));
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        { pts: null, data: first },
        { pts: BASE, data: second },
      ]),
    );
    const output = outPath();
    expect(await extractLatmAudio(input, output, 0)).toEqual({
      path: output,
      frames: 1,
    });
    const { packets } = readPes(await outputOf(output));
    expect(packets.map((p) => p.pts)).toEqual([BASE]);
    const header = parseAdtsHeader(packets[0]!.data)!;
    expect(header.channelConfiguration).toBe(1);
    expect(packets[0]!.data.subarray(header.headerLength)).toEqual(raw);
  });

  test("PTS の無い PES の後に壊れたフレームだけの PES が来ても、通常の録画は 1 本の無音で写す", async () => {
    const raw = craftedMonoRaw();
    const asc = Uint8Array.of(0x11, 0x88);
    const first = loas(latmElement(raw, asc));
    const corrupt = loas(Uint8Array.of(0));
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        { pts: null, data: first },
        { pts: BASE, data: corrupt },
      ]),
    );
    const output = outPath();
    const result = await extractLatmAudio(input, output, 0);
    expect(result).toEqual({
      path: output,
      frames: 1,
      dropped: { frames: 1, seconds: 1024 / 48000 },
    });
    expect(existsSync(output)).toBe(true);
    const { packets } = readPes(await outputOf(output));
    expect(packets).toHaveLength(1);
    expect(packets[0]!.pts).toBe(BASE);
    const header = parseAdtsHeader(packets[0]!.data)!;
    expect(header.channelConfiguration).toBe(1);
    expect(packets[0]!.data).toEqual(silentMonoAdtsFrame(3)!);
  });

  test("すべての PES に PTS が無ければ null にして書きかけを残さない", async () => {
    const raw = craftedMonoRaw();
    const asc = Uint8Array.of(0x11, 0x88);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        {
          pts: null,
          data: concatBytes([
            loas(latmElement(raw, asc)),
            loas(latmElement(raw)),
          ]),
        },
      ]),
    );
    const output = outPath();
    expect(await extractLatmAudio(input, output, 0)).toBeNull();
    expect(existsSync(output)).toBe(false);
  });

  test("5.1ch の LATM は、途中の壊れたフレームや末尾の切れたフレームがあっても読めたフレームを残して写す", async () => {
    const asc = fiveOneAsc();
    const firstRaw = craftedMonoRaw();
    const secondRaw = craftedMonoRaw();
    secondRaw[0] = secondRaw[0]! ^ 0x08;
    const first = loas(latmElement(firstRaw, asc));
    const second = loas(latmElement(secondRaw));
    // 設定を読めない壊れた LOAS フレーム
    const corrupt = loas(Uint8Array.of(0));
    const incomplete = second.subarray(0, 5);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        {
          pts: BASE,
          data: concatBytes([first, corrupt, second, incomplete]),
        },
      ]),
    );
    const output = outPath();
    const result = await extractLatmAudio(input, output, 0);
    expect(result).not.toBeNull();
    if (result === null || "ioError" in result) throw new Error("no result");
    expect(result.frames).toBe(2);
    // 5.1ch は無音に置き換えられないので、落とした数に数えない (全フレームを置き換えたと誤判定させない)
    expect(result.dropped?.frames ?? 0).toBe(0);
    const { packets } = readPes(await outputOf(output));
    // 壊れたフレームを 1 つ飛ばしたぶん、2 つ目の有効なフレームは 2 フレーム先の時刻になる
    expect(packets.map((p) => p.pts)).toEqual([BASE, BASE + 3840]);
    for (const [i, raw] of [firstRaw, secondRaw].entries()) {
      const header = parseAdtsHeader(packets[i]!.data)!;
      expect(header, `${i}`).toMatchObject({
        samplingFrequencyIndex: 3,
        channelConfiguration: 6,
      });
      expect(packets[i]!.data.subarray(header.headerLength), `${i}`).toEqual(
        raw,
      );
    }
  });

  test("PTS の無い間に読んだ 5.1ch の設定は、次の PES の壊れたフレームを 2ch の無音にしない", async () => {
    const asc = fiveOneAsc();
    const first = loas(latmElement(craftedMonoRaw(), asc));
    const secondRaw = craftedMonoRaw();
    secondRaw[0] = secondRaw[0]! ^ 0x08;
    const corrupt = loas(Uint8Array.of(0));
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        { pts: null, data: first },
        {
          pts: BASE,
          data: concatBytes([corrupt, loas(latmElement(secondRaw))]),
        },
      ]),
    );
    const output = outPath();
    expect(await extractLatmAudio(input, output, 0)).toEqual({
      path: output,
      frames: 1,
    });
    const { packets } = readPes(await outputOf(output));
    expect(packets).toHaveLength(1);
    expect(packets[0]!.pts).toBe(BASE + TICKS);
    const header = parseAdtsHeader(packets[0]!.data)!;
    expect(header.channelConfiguration).toBe(6);
    expect(packets[0]!.data.subarray(header.headerLength)).toEqual(secondRaw);
  });

  test("最初の設定を読む前の壊れた LOAS フレームは読み飛ばして、次の有効なフレームから写す", async () => {
    const raw = craftedMonoRaw();
    const asc = Uint8Array.of(0x11, 0x88);
    const valid = loas(latmElement(raw, asc));
    const corrupt = loas(Uint8Array.of(0));
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        { pts: BASE, data: concatBytes([corrupt, valid]) },
      ]),
    );
    const output = outPath();
    expect(await extractLatmAudio(input, output, 0)).toEqual({
      path: output,
      frames: 1,
    });
    const { packets } = readPes(await outputOf(output));
    expect(packets.map((p) => p.pts)).toEqual([BASE]);
    const header = parseAdtsHeader(packets[0]!.data)!;
    expect(header.channelConfiguration).toBe(1);
    expect(packets[0]!.data.subarray(header.headerLength)).toEqual(raw);
  });

  test("LOAS の長さの上限いっぱいのフレームも写せる", async () => {
    const raw = craftedMonoRaw();
    const asc = Uint8Array.of(0x11, 0x88);
    // LOAS の長さは 13 ビット (最大 8191 バイト)。13 ビットに収まる最大の raw_data_block は 8158 バイト
    const big = new Uint8Array(8158);
    big.set(raw);
    const bigFrame = loas(latmElement(big));
    expect(bigFrame).toHaveLength(3 + 0x1fff);
    const reader = new LatmReader();
    expect(reader.read(latmElement(raw, asc))).not.toBeNull();
    expect(reader.read(bigFrame.subarray(3))?.frame.length).toBe(8158);
    const nextRaw = craftedMonoRaw();
    nextRaw[0] = nextRaw[0]! ^ 0x08;
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        {
          pts: BASE,
          data: concatBytes([
            loas(latmElement(raw, asc)),
            bigFrame,
            loas(latmElement(nextRaw)),
          ]),
        },
      ]),
    );
    const output = outPath();
    expect(await extractLatmAudio(input, output, 0)).toEqual({
      path: output,
      frames: 3,
    });
    const { packets } = readPes(await outputOf(output));
    expect(packets.map((p) => p.pts)).toEqual([
      BASE,
      BASE + TICKS,
      BASE + 2 * TICKS,
    ]);
    const header = parseAdtsHeader(packets[1]!.data)!;
    expect(header.frameLength).toBe(7 + 8158);
    expect(packets[1]!.data.subarray(header.headerLength)).toEqual(big);
    const nextHeader = parseAdtsHeader(packets[2]!.data)!;
    expect(packets[2]!.data.subarray(nextHeader.headerLength)).toEqual(nextRaw);
  });

  test("ADTS の長さ上限を超える raw_data_block は LATM では読めても ADTS にできない", () => {
    const raw = new Uint8Array(8185);
    const element = latmElement(raw);
    // 8185 バイトの raw_data_block は 7 バイトの ADTS ヘッダを付けると 8192 バイトになり上限を超える。
    // 長さの情報だけで 33 バイトかかるため、要素は 8191 バイトを超えて 13 ビットの LOAS 長に収まらない
    expect(element.length).toBeGreaterThan(0x1fff);
    const reader = new LatmReader();
    expect(
      reader.read(latmElement(craftedMonoRaw(), Uint8Array.of(0x11, 0x88))),
    ).not.toBeNull();
    const read = reader.read(element);
    expect(read).not.toBeNull();
    expect(read!.frame.length).toBe(8185);
    expect(
      makeAdtsFrame(read!.frame, {
        profile: 1,
        samplingFrequencyIndex: 3,
        channelConfiguration: 1,
      }),
    ).toBeNull();
  });
});

const ffmpeg = Bun.which("ffmpeg");
const ffprobe = Bun.which("ffprobe");
test.skipIf(ffmpeg === null || ffprobe === null)(
  "本物の ffmpeg: LATM から写した ADTS を MKV に写してデコードできる",
  async () => {
    const copyToMkv = (ts: string, mkv: string) => {
      const done = Bun.spawnSync([
        ffmpeg!,
        "-v",
        "error",
        "-i",
        ts,
        "-map",
        "0:a",
        "-c",
        "copy",
        "-f",
        "matroska",
        mkv,
      ]);
      if (done.exitCode !== 0) console.error(done.stderr.toString());
      expect(done.exitCode).toBe(0);
      const decoded = Bun.spawnSync([
        ffmpeg!,
        "-v",
        "error",
        "-i",
        mkv,
        "-f",
        "null",
        "-",
      ]);
      if (decoded.exitCode !== 0) console.error(decoded.stderr.toString());
      expect(decoded.exitCode).toBe(0);
    };
    const streamsOf = (mkv: string) => {
      const probed = Bun.spawnSync([
        ffprobe!,
        "-v",
        "error",
        "-show_entries",
        "stream=codec_type,codec_name,sample_rate,channels",
        "-of",
        "json",
        mkv,
      ]);
      return (
        JSON.parse(probed.stdout.toString()) as {
          streams: {
            codec_type: string;
            codec_name: string;
            sample_rate: string;
            channels: number;
          }[];
        }
      ).streams;
    };

    const normal = pPath(
      buildTs(STREAM_AAC_LATM, [{ pts: BASE, data: fromBase64(LOAS) }]),
    );
    const inputProbed = Bun.spawnSync([
      ffprobe!,
      "-v",
      "error",
      "-select_streams",
      "a",
      "-show_entries",
      "stream=channels,id,codec_name",
      "-of",
      "json",
      normal,
    ]);
    const inputStreams = (
      JSON.parse(inputProbed.stdout.toString()) as {
        streams: { channels: number; id: string; codec_name: string }[];
      }
    ).streams;
    expect(inputStreams).toHaveLength(1);
    expect(inputStreams[0]).toMatchObject({
      codec_name: "aac_latm",
      channels: 2,
      id: "0x110",
    });
    const normalTs = outPath();
    expect(await extractLatmAudio(normal, normalTs, 0)).not.toBeNull();
    const normalMkv = `${normalTs}.mkv`;
    copyToMkv(normalTs, normalMkv);
    expect(streamsOf(normalMkv)).toMatchObject([
      {
        codec_type: "audio",
        codec_name: "aac",
        sample_rate: "48000",
        channels: 2,
      },
    ]);

    const raw = craftedDualRaw();
    const asc = dualMonoAsc();
    const dual = pPath(
      buildTs(STREAM_AAC_LATM, [
        {
          pts: BASE,
          data: concatBytes([
            loas(latmElement(raw, asc)),
            loas(latmElement(raw)),
          ]),
        },
      ]),
    );
    const dualTs = outPath();
    expect(await splitDualMonoLatm(dual, dualTs, 0)).toMatchObject({
      kind: "split",
    });
    const dualMkv = `${dualTs}.mkv`;
    copyToMkv(dualTs, dualMkv);
    const dualStreams = streamsOf(dualMkv);
    expect(dualStreams).toHaveLength(2);
    for (const stream of dualStreams)
      expect(stream).toMatchObject({
        codec_type: "audio",
        codec_name: "aac",
        sample_rate: "48000",
        channels: 2,
      });

    const stereoDualTs = outPath();
    expect(await splitDualMonoLatm(normal, stereoDualTs, 0)).toMatchObject({
      kind: "split",
    });
    const stereoDualMkv = `${stereoDualTs}.mkv`;
    copyToMkv(stereoDualTs, stereoDualMkv);
    const stereoDualStreams = streamsOf(stereoDualMkv);
    expect(stereoDualStreams).toHaveLength(2);
    for (const stream of stereoDualStreams)
      expect(stream).toMatchObject({
        codec_type: "audio",
        codec_name: "aac",
        sample_rate: "48000",
        channels: 2,
      });

    // 普通の録画で PCE デュアルモノの LATM が来たら、CPE ステレオ 1 本に組み直して写せる
    const repackedTs = outPath();
    expect(await extractLatmAudio(dual, repackedTs, 0)).not.toBeNull();
    const repackedMkv = `${repackedTs}.mkv`;
    copyToMkv(repackedTs, repackedMkv);
    expect(streamsOf(repackedMkv)).toMatchObject([
      {
        codec_type: "audio",
        codec_name: "aac",
        sample_rate: "48000",
        channels: 2,
      },
    ]);
  },
  120_000,
);
