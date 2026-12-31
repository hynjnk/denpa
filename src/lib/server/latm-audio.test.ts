import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseAdtsHeader } from "@danything/arib/aac";
import { silentMonoAdtsFrame } from "@danything/arib/aac-silence";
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

import { config } from "./config";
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
const savedFfmpeg = config.ffmpeg;
afterAll(() => {
  config.ffmpeg = savedFfmpeg;
  rmSync(dir, { recursive: true, force: true });
});
let files = 0;

/** テストの間だけ config.ffmpeg を差し替える */
async function withFfmpeg<T>(
  ffmpeg: string,
  run: () => Promise<T>,
): Promise<T> {
  const saved = config.ffmpeg;
  config.ffmpeg = ffmpeg;
  try {
    return await run();
  } finally {
    config.ffmpeg = saved;
  }
}

/** 入力の PES の数だけモノラルの ADTS フレームを返す偽 ffmpeg */
function fakeFfmpeg(distinct = false): string {
  const path = join(dir, `fake-ffmpeg-${files++}.mjs`);
  const mark = distinct ? "  frame[frame.length - 1] = i & 0xff;\n" : "";
  writeFileSync(
    path,
    `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const input = args[args.indexOf("-i") + 1];
const data = readFileSync(input);
let count = 0;
for (let at = 0; at + 188 <= data.length; at += 188) {
  if (data[at] !== 0x47 || (data[at + 1] & 0x40) === 0) continue;
  const adaptation = (data[at + 3] >> 4) & 3;
  const off = at + 4 + (adaptation === 3 ? 1 + data[at + 4] : 0);
  if (
    data[off] === 0 &&
    data[off + 1] === 0 &&
    data[off + 2] === 1 &&
    data[off + 3] === 0xc0
  )
    count++;
}
appendFileSync(${JSON.stringify(`${path}.calls`)}, count + "\\n");
const rate = Number(args[args.indexOf("-ar") + 1]);
const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const sfi = rates.indexOf(rate);
const frame = Buffer.from([0xff, 0xf1, 0x40 | (sfi << 2), 0x40, 0x01, 0x7f, 0xfc, 0x00, 0x00, 0x20, 0x07]);
const out = Buffer.alloc(frame.length * (count + 1));
for (let i = 0; i <= count; i++) {
${mark}  frame.copy(out, i * frame.length);
}
process.stdout.write(out);
`,
  );
  chmodSync(path, 0o755);
  return path;
}

/** distinct な偽 ffmpeg が index 番目に返す ADTS フレームの raw_data_block */
function fakeMonoPayload(index: number): Uint8Array {
  return Uint8Array.of(0x00, 0x00, 0x20, index & 0xff);
}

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

/** SBR の置き方が不正なデュアルモノの raw_data_block */
function craftedDualWithBadSbrRaw(kind: "before" | "duplicate"): Uint8Array {
  const bits = new Bits();
  if (kind === "before") {
    bits.put(6, 3); // SCE の前に FIL がある
    bits.put(1, 4);
    bits.put(13, 4); // extType = SBR
    bits.put(0, 4);
  }
  for (let tag = 0; tag < 2; tag++) {
    bits.put(0, 3);
    bits.put(tag, 4);
    bits.put(100, 8);
    bits.put(0, 1);
    bits.put(0, 2);
    bits.put(0, 1);
    bits.put(0, 6);
    bits.put(0, 1);
    bits.put(0, 3);
    if (kind === "duplicate" && tag === 0) {
      bits.put(6, 3);
      bits.put(1, 4);
      bits.put(13, 4);
      bits.put(0, 4);
      bits.put(6, 3);
      bits.put(1, 4);
      bits.put(14, 4);
      bits.put(0, 4);
    }
  }
  bits.put(7, 3);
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

  test("PCE がデュアルモノの LATM を 2 本のモノラル ADTS に分ける", async () => {
    const raw = craftedDualRaw();
    const asc = dualMonoAsc();
    const parsed = parseAudioSpecificConfig(asc)!;
    const split = splitDualMonoFrameDetailed(raw, parsed);
    if (split.kind !== "split") throw new Error("split しない");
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
      reencodeFailed: false,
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
        channelConfiguration: 1,
      });
      expect(packet.data.subarray(header.headerLength)).toEqual(split.main);
    }
    for (const packet of sub.packets) {
      const header = parseAdtsHeader(packet.data)!;
      expect(header).toMatchObject({
        samplingFrequencyIndex: 3,
        channelConfiguration: 1,
      });
      expect(packet.data.subarray(header.headerLength)).toEqual(split.sub);
    }
  });

  test("途中のゴミのあとも次の LOAS フレームへ同期して写し、PES の PTS を合わせる", async () => {
    const loasData = fromBase64(LOAS);
    const latm = new LatmReader();
    const expected = latmElements(loasData).map((element) =>
      latm.read(element)!,
    );
    const frames = loasFrames(loasData);
    const next = BASE + 5 * TICKS;
    const garbage = Uint8Array.from([0xde, 0xad, 0xbe, 0xef, 0x12, 0x34]);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        {
          pts: BASE,
          data: concatBytes([frames[0]!, frames[1]!, garbage]),
        },
        { pts: next, data: concatBytes(frames.slice(2)) },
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
    expect(packets.map((p) => p.pts)).toEqual(
      expected.map((_, i) =>
        i < 2 ? BASE + i * TICKS : next + (i - 2) * TICKS,
      ),
    );
    for (let i = 0; i < expected.length; i++) {
      const header = parseAdtsHeader(packets[i]!.data)!;
      expect(packets[i]!.data.subarray(header.headerLength)).toEqual(
        expected[i]!.frame,
      );
    }
  });

  test("デュアルモノでも途中のゴミのあと次の LOAS フレームへ同期し、PES の PTS を合わせる", async () => {
    const raw = craftedDualRaw();
    const asc = dualMonoAsc();
    const parsed = parseAudioSpecificConfig(asc)!;
    const split = splitDualMonoFrameDetailed(raw, parsed);
    if (split.kind !== "split") throw new Error("split しない");
    const first = loas(latmElement(raw, asc));
    const rest = loas(latmElement(raw));
    const garbage = Uint8Array.from([0xde, 0xad, 0xbe, 0xef, 0x12, 0x34]);
    const next = BASE + 5 * TICKS;
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        { pts: BASE, data: concatBytes([first, rest, garbage]) },
        { pts: next, data: concatBytes([rest, rest]) },
      ]),
    );
    const output = outPath();
    expect(await splitDualMonoLatm(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 4,
      dropped: { frames: 0, seconds: 0 },
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    for (const [track, expected] of [
      [0, split.main],
      [1, split.sub],
    ] as const) {
      const { packets } = readPes(data, track);
      expect(packets).toHaveLength(4);
      expect(packets.map((p) => p.pts)).toEqual([
        BASE,
        BASE + TICKS,
        next,
        next + TICKS,
      ]);
      for (const packet of packets) {
        const header = parseAdtsHeader(packet.data)!;
        expect(header).toMatchObject({
          samplingFrequencyIndex: 3,
          channelConfiguration: 1,
        });
        expect(packet.data.subarray(header.headerLength)).toEqual(expected);
      }
    }
  });

  test("44.1 kHz・96 kHz のデュアルモノも 2 本のモノラルに写せる", async () => {
    for (const [index, rate] of [
      [4, 44100],
      [0, 96000],
    ] as const) {
      const raw = craftedDualRaw();
      const asc = dualMonoAsc(index);
      const parsed = parseAudioSpecificConfig(asc)!;
      const split = splitDualMonoFrameDetailed(raw, parsed);
      if (split.kind !== "split") throw new Error("split しない");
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
        reencodeFailed: false,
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
          channelConfiguration: 1,
        });
        expect(packet.data.subarray(header.headerLength), `${rate} Hz`).toEqual(
          split.main,
        );
      }
      for (const packet of sub) {
        const header = parseAdtsHeader(packet.data)!;
        expect(header, `${rate} Hz`).toMatchObject({
          samplingFrequencyIndex: index,
          sampleRate: rate,
          channelConfiguration: 1,
        });
        expect(packet.data.subarray(header.headerLength), `${rate} Hz`).toEqual(
          split.sub,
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
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readPes(data, 0).packets;
    const sub = readPes(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    expect(sub.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    const silent = silentMonoAdtsFrame(3)!;
    expect(main[0]!.data).toEqual(silent);
    expect(sub[0]!.data).toEqual(silent);
  });

  test("SCE ごとに SBR の FIL が付いたデュアルモノは 2 本のモノラルに分ける", async () => {
    const sbr = craftedDualWithSbrRaw();
    const good = craftedDualRaw();
    const asc = dualMonoAsc();
    const parsed = parseAudioSpecificConfig(asc)!;
    const split = splitDualMonoFrameDetailed(sbr, parsed);
    if (split.kind !== "split") throw new Error("split しない");
    const goodSplit = splitDualMonoFrameDetailed(good, parsed);
    if (goodSplit.kind !== "split") throw new Error("split しない");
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
      dropped: { frames: 0, seconds: 0 },
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    for (const [track, first, second] of [
      [0, split.main, goodSplit.main],
      [1, split.sub, goodSplit.sub],
    ] as const) {
      const { packets } = readPes(data, track);
      expect(packets).toHaveLength(2);
      for (const [index, expected] of [
        [0, first],
        [1, second],
      ] as const) {
        const header = parseAdtsHeader(packets[index]!.data)!;
        expect(header.channelConfiguration).toBe(1);
        expect(packets[index]!.data.subarray(header.headerLength)).toEqual(
          expected,
        );
      }
    }
  });

  test("SBR の置き方が不正なデュアルモノは無音のモノラル 2 本に置き換える", async () => {
    const good = craftedDualRaw();
    const asc = dualMonoAsc();
    const parsed = parseAudioSpecificConfig(asc)!;
    const split = splitDualMonoFrameDetailed(good, parsed);
    if (split.kind !== "split") throw new Error("split しない");
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        {
          pts: BASE,
          data: concatBytes([
            loas(latmElement(craftedDualWithBadSbrRaw("before"), asc)),
            loas(latmElement(craftedDualWithBadSbrRaw("duplicate"), asc)),
            loas(latmElement(good, asc)),
          ]),
        },
      ]),
    );
    const output = outPath();
    expect(await splitDualMonoLatm(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 3,
      dropped: { frames: 2, seconds: (2 * 1024) / 48000 },
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const silent = silentMonoAdtsFrame(3)!;
    for (const [track, expected] of [
      [0, split.main],
      [1, split.sub],
    ] as const) {
      const { packets } = readPes(data, track);
      expect(packets).toHaveLength(3);
      expect(packets.map((p) => p.pts)).toEqual([
        BASE,
        BASE + TICKS,
        BASE + 2 * TICKS,
      ]);
      expect(packets[0]!.data).toEqual(silent);
      expect(packets[1]!.data).toEqual(silent);
      const header = parseAdtsHeader(packets[2]!.data)!;
      expect(header.channelConfiguration).toBe(1);
      expect(packets[2]!.data.subarray(header.headerLength)).toEqual(expected);
    }
  });

  test("デュアルモノの録画では、分けられる CPE も普通のステレオ LATM もモノラルに再エンコードして 2 本に写す", async () => {
    const fake = fakeFfmpeg();
    const silent = silentMonoAdtsFrame(3)!;
    const silentPayload = silent.subarray(
      parseAdtsHeader(silent)!.headerLength,
    );
    const latm = new LatmReader();
    const stereoFrames = latmElements(fromBase64(LOAS)).map(
      (element) => latm.read(element)!.frame,
    );
    const cases = [
      {
        name: "repack",
        data: concatBytes([loas(latmElement(msCpeRaw(), dualMonoAsc()))]),
        count: 1,
      },
      {
        name: "splittable",
        data: concatBytes([
          loas(latmElement(craftedSplittableCpeRaw(), dualMonoAsc())),
        ]),
        count: 1,
      },
      { name: "stereo", data: fromBase64(LOAS), count: stereoFrames.length },
    ];
    for (const { name, data, count } of cases) {
      const input = pPath(buildTs(STREAM_AAC_LATM, [{ pts: BASE, data }]));
      const output = outPath();
      const result = await withFfmpeg(fake, () =>
        splitDualMonoLatm(input, output, 0),
      );
      expect(result, name).toEqual({
        kind: "split",
        path: output,
        frames: count,
        dropped: { frames: 0, seconds: 0 },
        reencodeFailed: false,
      });
      const outputData = await outputOf(output);
      const main = readPes(outputData, 0);
      const sub = readPes(outputData, 1);
      expect(main.streams.audio, name).toEqual([LATM_MAIN_PID, LATM_SUB_PID]);
      expect(main.packets, name).toHaveLength(count);
      expect(sub.packets, name).toHaveLength(count);
      expect(
        main.packets.map((p) => p.pts),
        name,
      ).toEqual(Array.from({ length: count }, (_, i) => BASE + i * TICKS));
      expect(
        sub.packets.map((p) => p.pts),
        name,
      ).toEqual(Array.from({ length: count }, (_, i) => BASE + i * TICKS));
      for (const [track, packets] of [
        ["main", main.packets],
        ["sub", sub.packets],
      ] as const) {
        for (let i = 0; i < packets.length; i++) {
          const header = parseAdtsHeader(packets[i]!.data)!;
          expect(header, `${name} ${track} ${i}`).toMatchObject({
            samplingFrequencyIndex: 3,
            sampleRate: 48000,
            channelConfiguration: 1,
          });
          expect(
            packets[i]!.data.subarray(header.headerLength),
            `${name} ${track} ${i}`,
          ).toEqual(silentPayload);
        }
      }
    }
  });

  test("デュアルモノの ASC でも、モノラルは同じ音を 2 本に写す", async () => {
    const asc = dualMonoAsc();
    const raw = craftedMonoRaw();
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
    expect(
      await withFfmpeg("/no/such/ffmpeg", () =>
        splitDualMonoLatm(input, output, 0),
      ),
    ).toEqual({
      kind: "split",
      path: output,
      frames: 2,
      dropped: { frames: 0, seconds: 0 },
      reencodeFailed: false,
    });
    const outputData = await outputOf(output);
    for (const track of [0, 1]) {
      const { packets } = readPes(outputData, track);
      expect(packets).toHaveLength(2);
      expect(packets.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
      for (const packet of packets) {
        const header = parseAdtsHeader(packet.data)!;
        expect(header).toMatchObject({
          samplingFrequencyIndex: 3,
          channelConfiguration: 1,
        });
        expect(packet.data.subarray(header.headerLength)).toEqual(raw);
      }
    }
  });

  test("デュアルモノの録画では、連続する CPE 区間をまとめてモノラルに再エンコードする", async () => {
    const fake = fakeFfmpeg(true);
    const asc = dualMonoAsc();
    const stereoAsc = Uint8Array.of(0x11, 0x90);
    const dualRaw = craftedDualRaw();
    const split = splitDualMonoFrameDetailed(
      dualRaw,
      parseAudioSpecificConfig(asc)!,
    );
    if (split.kind !== "split") throw new Error("split しない");
    const stream = concatBytes([
      loas(latmElement(dualRaw, asc)),
      loas(latmElement(craftedSplittableCpeRaw(), asc)),
      loas(latmElement(msCpeRaw(), stereoAsc)),
      loas(latmElement(craftedSplittableCpeRaw(), asc)),
      loas(latmElement(dualRaw)),
    ]);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [{ pts: BASE, data: stream }]),
    );
    const output = outPath();
    expect(
      await withFfmpeg(fake, () => splitDualMonoLatm(input, output, 0)),
    ).toEqual({
      kind: "split",
      path: output,
      frames: 5,
      dropped: { frames: 0, seconds: 0 },
      reencodeFailed: false,
    });
    expect(readFileSync(`${fake}.calls`, "utf8").trim()).toBe("3");
    const outputData = await outputOf(output);
    for (const [track, expectedDual] of [
      [0, split.main],
      [1, split.sub],
    ] as const) {
      const { packets } = readPes(outputData, track);
      expect(packets).toHaveLength(5);
      expect(packets.map((p) => p.pts)).toEqual([
        BASE,
        BASE + TICKS,
        BASE + 2 * TICKS,
        BASE + 3 * TICKS,
        BASE + 4 * TICKS,
      ]);
      const expected = [
        expectedDual,
        fakeMonoPayload(1),
        fakeMonoPayload(2),
        fakeMonoPayload(3),
        expectedDual,
      ];
      for (let i = 0; i < packets.length; i++) {
        const header = parseAdtsHeader(packets[i]!.data)!;
        expect(header, `${track} ${i}`).toMatchObject({
          samplingFrequencyIndex: 3,
          sampleRate: 48000,
          channelConfiguration: 1,
        });
        expect(
          packets[i]!.data.subarray(header.headerLength),
          `${track} ${i}`,
        ).toEqual(expected[i]!);
      }
    }
  });

  test("デュアルモノの CPE 区間の間の壊れたフレームで再エンコードを区切り、無音を挟む", async () => {
    const fake = fakeFfmpeg(true);
    const asc = dualMonoAsc();
    const good = craftedSplittableCpeRaw();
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
        bits.put(12, 4);
        bits.put(1, 5);
      } else bits.put(0, 3);
    }
    bits.put(7, 3);
    const bad = bits.bytes();
    const stream = concatBytes([
      loas(latmElement(good, asc)),
      loas(latmElement(bad)),
      loas(latmElement(good)),
    ]);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [{ pts: BASE, data: stream }]),
    );
    const output = outPath();
    expect(
      await withFfmpeg(fake, () => splitDualMonoLatm(input, output, 0)),
    ).toEqual({
      kind: "split",
      path: output,
      frames: 3,
      dropped: { frames: 1, seconds: 1024 / 48000 },
      reencodeFailed: false,
    });
    expect(readFileSync(`${fake}.calls`, "utf8").trim().split("\n")).toEqual([
      "1",
      "1",
    ]);
    const outputData = await outputOf(output);
    const silent = silentMonoAdtsFrame(3)!;
    for (const track of [0, 1]) {
      const { packets } = readPes(outputData, track);
      expect(packets).toHaveLength(3);
      expect(packets.map((p) => p.pts)).toEqual([
        BASE,
        BASE + TICKS,
        BASE + 2 * TICKS,
      ]);
      for (const index of [0, 2]) {
        const header = parseAdtsHeader(packets[index]!.data)!;
        expect(header.channelConfiguration).toBe(1);
        expect(
          packets[index]!.data.subarray(header.headerLength),
          `${track} ${index}`,
        ).toEqual(fakeMonoPayload(1));
      }
      expect(packets[1]!.data, `${track} 1`).toEqual(silent);
    }
  });

  test("デュアルモノの分けられる CPE は再エンコードに失敗したら無音のモノラル 2 本にする", async () => {
    const asc = dualMonoAsc();
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        {
          pts: BASE,
          data: loas(latmElement(craftedSplittableCpeRaw(), asc)),
        },
      ]),
    );
    const output = outPath();
    expect(
      await withFfmpeg("/no/such/ffmpeg", () =>
        splitDualMonoLatm(input, output, 0),
      ),
    ).toEqual({
      kind: "split",
      path: output,
      frames: 1,
      dropped: { frames: 1, seconds: 1024 / 48000 },
      reencodeFailed: true,
    });
    const outputData = await outputOf(output);
    const silent = silentMonoAdtsFrame(3)!;
    for (const track of [0, 1]) {
      const { packets } = readPes(outputData, track);
      expect(packets).toHaveLength(1);
      expect(packets[0]!.pts).toBe(BASE);
      expect(packets[0]!.data, `${track}`).toEqual(silent);
    }
  });

  test("デュアルモノの録画では、モノラルは同じ音を写し、PCE ステレオはモノラルに再エンコードする", async () => {
    const fake = fakeFfmpeg();
    const silent = silentMonoAdtsFrame(3)!;
    const silentPayload = silent.subarray(
      parseAdtsHeader(silent)!.headerLength,
    );
    const cases = [
      {
        name: "mono",
        asc: Uint8Array.of(0x11, 0x88),
        raw: craftedMonoRaw(),
        expectedMain: craftedMonoRaw(),
        expectedSub: craftedMonoRaw(),
      },
      {
        name: "PCE stereo",
        asc: stereoPceAsc(),
        raw: msCpeRaw(),
        expectedMain: silentPayload,
        expectedSub: silentPayload,
      },
    ];
    for (const { name, asc, raw, expectedMain, expectedSub } of cases) {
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
      expect(
        await withFfmpeg(fake, () => splitDualMonoLatm(input, output, 0)),
        name,
      ).toEqual({
        kind: "split",
        path: output,
        frames: 2,
        dropped: { frames: 0, seconds: 0 },
        reencodeFailed: false,
      });
      const outputData = await outputOf(output);
      for (const [track, expected] of [
        [0, expectedMain],
        [1, expectedSub],
      ] as const) {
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
            channelConfiguration: 1,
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
    const fake = fakeFfmpeg();
    const silent = silentMonoAdtsFrame(3)!;
    const silentPayload = silent.subarray(
      parseAdtsHeader(silent)!.headerLength,
    );
    const dualAsc = dualMonoAsc();
    const dualRaw = craftedDualRaw();
    const stereoAsc = Uint8Array.of(0x11, 0x90);
    const stereoRaw = msCpeRaw();
    const parsed = parseAudioSpecificConfig(dualAsc)!;
    const split = splitDualMonoFrameDetailed(dualRaw, parsed);
    if (split.kind !== "split") throw new Error("split しない");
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
    expect(
      await withFfmpeg(fake, () => splitDualMonoLatm(input, output, 0)),
    ).toEqual({
      kind: "split",
      path: output,
      frames: 3,
      dropped: { frames: 0, seconds: 0 },
      reencodeFailed: false,
    });
    const outputData = await outputOf(output);
    for (const [track, expectedDual] of [
      [0, split.main],
      [1, split.sub],
    ] as const) {
      const { packets } = readPes(outputData, track);
      expect(packets).toHaveLength(3);
      expect(packets.map((p) => p.pts)).toEqual([
        BASE,
        BASE + TICKS,
        BASE + 5 * TICKS,
      ]);
      const expected = [expectedDual, silentPayload, expectedDual];
      for (let i = 0; i < packets.length; i++) {
        const header = parseAdtsHeader(packets[i]!.data)!;
        expect(header, `${track} ${i}`).toMatchObject({
          samplingFrequencyIndex: 3,
          sampleRate: 48000,
          channelConfiguration: 1,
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

  test("先頭が壊れていても、続く CPE が読めればモノラルに再エンコードして 2 本に写す", async () => {
    const fake = fakeFfmpeg();
    const silent = silentMonoAdtsFrame(3)!;
    const data = concatBytes([
      loas(latmElement(new Uint8Array([0xff]), dualMonoAsc())),
      loas(latmElement(msCpeRaw())),
    ]);
    const input = pPath(buildTs(STREAM_AAC_LATM, [{ pts: BASE, data }]));
    const output = outPath();
    expect(
      await withFfmpeg(fake, () => splitDualMonoLatm(input, output, 0)),
    ).toEqual({
      kind: "split",
      path: output,
      frames: 2,
      dropped: { frames: 1, seconds: 1024 / 48000 },
      reencodeFailed: false,
    });
    const outputData = await outputOf(output);
    for (const track of [0, 1]) {
      const { packets } = readPes(outputData, track);
      expect(packets).toHaveLength(2);
      expect(packets.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
      expect(packets[0]!.data).toEqual(silent);
      const header = parseAdtsHeader(packets[1]!.data)!;
      expect(header.channelConfiguration).toBe(1);
      expect(packets[1]!.data).toEqual(silent);
    }
  });

  test("config2 ステレオ区間をまとめて再エンコードし、デュアルモノに戻っても PTS が連続する", async () => {
    const fake = fakeFfmpeg();
    const silent = silentMonoAdtsFrame(3)!;
    const silentPayload = silent.subarray(
      parseAdtsHeader(silent)!.headerLength,
    );
    const dualAsc = dualMonoAsc();
    const dualRaw = craftedDualRaw();
    const stereoAsc = Uint8Array.of(0x11, 0x90);
    const split = splitDualMonoFrameDetailed(
      dualRaw,
      parseAudioSpecificConfig(dualAsc)!,
    );
    if (split.kind !== "split") throw new Error("split しない");
    const stream = concatBytes([
      loas(latmElement(dualRaw, dualAsc)),
      loas(latmElement(msCpeRaw(), stereoAsc)),
      loas(latmElement(msCpeRaw())),
      loas(latmElement(msCpeRaw())),
      loas(latmElement(dualRaw, dualAsc)),
    ]);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [{ pts: BASE, data: stream }]),
    );
    const output = outPath();
    expect(
      await withFfmpeg(fake, () => splitDualMonoLatm(input, output, 0)),
    ).toEqual({
      kind: "split",
      path: output,
      frames: 5,
      dropped: { frames: 0, seconds: 0 },
      reencodeFailed: false,
    });
    expect(readFileSync(`${fake}.calls`, "utf8").trim()).toBe("3");
    const outputData = await outputOf(output);
    for (const [track, expectedDual] of [
      [0, split.main],
      [1, split.sub],
    ] as const) {
      const { packets } = readPes(outputData, track);
      expect(packets).toHaveLength(5);
      expect(packets.map((p) => p.pts)).toEqual([
        BASE,
        BASE + TICKS,
        BASE + 2 * TICKS,
        BASE + 3 * TICKS,
        BASE + 4 * TICKS,
      ]);
      const expected = [
        expectedDual,
        silentPayload,
        silentPayload,
        silentPayload,
        expectedDual,
      ];
      for (let i = 0; i < packets.length; i++) {
        const header = parseAdtsHeader(packets[i]!.data)!;
        expect(header.channelConfiguration).toBe(1);
        expect(packets[i]!.data.subarray(header.headerLength)).toEqual(
          expected[i]!,
        );
      }
    }
  });

  test("ステレオ区間の再エンコードに失敗したら無音のモノラルにして PTS を空けない", async () => {
    const silent = silentMonoAdtsFrame(3)!;
    const dualAsc = dualMonoAsc();
    const dualRaw = craftedDualRaw();
    const stereoAsc = Uint8Array.of(0x11, 0x90);
    const split = splitDualMonoFrameDetailed(
      dualRaw,
      parseAudioSpecificConfig(dualAsc)!,
    );
    if (split.kind !== "split") throw new Error("split しない");
    const stream = concatBytes([
      loas(latmElement(dualRaw, dualAsc)),
      loas(latmElement(msCpeRaw(), stereoAsc)),
      loas(latmElement(msCpeRaw())),
      loas(latmElement(dualRaw, dualAsc)),
    ]);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [{ pts: BASE, data: stream }]),
    );
    const output = outPath();
    expect(
      await withFfmpeg("/no/such/ffmpeg", () =>
        splitDualMonoLatm(input, output, 0),
      ),
    ).toEqual({
      kind: "split",
      path: output,
      frames: 4,
      dropped: { frames: 2, seconds: (2 * 1024) / 48000 },
      reencodeFailed: true,
    });
    const outputData = await outputOf(output);
    for (const [track, expectedDual] of [
      [0, split.main],
      [1, split.sub],
    ] as const) {
      const { packets } = readPes(outputData, track);
      expect(packets).toHaveLength(4);
      expect(packets.map((p) => p.pts)).toEqual([
        BASE,
        BASE + TICKS,
        BASE + 2 * TICKS,
        BASE + 3 * TICKS,
      ]);
      const header0 = parseAdtsHeader(packets[0]!.data)!;
      expect(header0.channelConfiguration).toBe(1);
      expect(packets[0]!.data.subarray(header0.headerLength)).toEqual(
        expectedDual,
      );
      expect(packets[1]!.data).toEqual(silent);
      expect(packets[2]!.data).toEqual(silent);
      const header3 = parseAdtsHeader(packets[3]!.data)!;
      expect(header3.channelConfiguration).toBe(1);
      expect(packets[3]!.data.subarray(header3.headerLength)).toEqual(
        expectedDual,
      );
    }
  });

  test("ステレオ区間の一時ファイルを書けないときは I/O 失敗として返す", async () => {
    const stereoAsc = Uint8Array.of(0x11, 0x90);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        {
          pts: BASE,
          data: loas(latmElement(msCpeRaw(), stereoAsc)),
        },
      ]),
    );
    const output = outPath();
    const blocker = `${output}.mono-in`;
    mkdirSync(blocker);
    try {
      expect(
        await withFfmpeg(fakeFfmpeg(), () =>
          splitDualMonoLatm(input, output, 0),
        ),
      ).toMatchObject({ kind: "unsupported", io: true });
      expect(existsSync(output)).toBe(false);
    } finally {
      rmSync(blocker, { recursive: true, force: true });
    }
  });

  test("ステレオ区間の PTS が飛んだら区間を分けて再エンコードする", async () => {
    const fake = fakeFfmpeg();
    const stereoAsc = Uint8Array.of(0x11, 0x90);
    const firstRun = concatBytes([
      loas(latmElement(msCpeRaw(), stereoAsc)),
      loas(latmElement(msCpeRaw())),
    ]);
    const secondRun = concatBytes([
      loas(latmElement(msCpeRaw())),
      loas(latmElement(msCpeRaw())),
    ]);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        { pts: BASE, data: firstRun },
        { pts: BASE + 5 * TICKS, data: secondRun },
      ]),
    );
    const output = outPath();
    expect(
      await withFfmpeg(fake, () => splitDualMonoLatm(input, output, 0)),
    ).toEqual({
      kind: "split",
      path: output,
      frames: 4,
      dropped: { frames: 0, seconds: 0 },
      reencodeFailed: false,
    });
    expect(readFileSync(`${fake}.calls`, "utf8").trim().split("\n")).toEqual([
      "2",
      "2",
    ]);
    const outputData = await outputOf(output);
    for (const track of [0, 1]) {
      const { packets } = readPes(outputData, track);
      expect(packets.map((p) => p.pts)).toEqual([
        BASE,
        BASE + TICKS,
        BASE + 5 * TICKS,
        BASE + 6 * TICKS,
      ]);
    }
  });

  test("ステレオ区間の再エンコード中に中止したら書きかけを消して unsupported にする", async () => {
    const script = join(dir, `slow-ffmpeg-${files++}.mjs`);
    writeFileSync(
      script,
      `#!${process.execPath}\nsetTimeout(() => {}, 30000);\n`,
    );
    chmodSync(script, 0o755);
    const stereoAsc = Uint8Array.of(0x11, 0x90);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        {
          pts: BASE,
          data: concatBytes([loas(latmElement(msCpeRaw(), stereoAsc))]),
        },
      ]),
    );
    const output = outPath();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const result = await withFfmpeg(script, () =>
      splitDualMonoLatm(input, output, 0, controller.signal),
    );
    expect(result).toEqual({ kind: "unsupported", reason: "aborted" });
    expect(existsSync(output)).toBe(false);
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

  test("PTS の無い先頭 PES を捨て、次の PES の PTS から写す", async () => {
    const loasData = fromBase64(LOAS);
    const latm = new LatmReader();
    const expected = latmElements(loasData).map((element) =>
      latm.read(element)!,
    );
    const frames = loasFrames(loasData);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        { pts: null, data: frames[0]! },
        { pts: BASE, data: concatBytes(frames.slice(1, 3)) },
      ]),
    );
    const output = outPath();
    expect(await extractLatmAudio(input, output, 0)).toEqual({
      path: output,
      frames: 2,
    });
    const { packets } = readPes(await outputOf(output));
    expect(packets.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    for (let i = 0; i < packets.length; i++) {
      const header = parseAdtsHeader(packets[i]!.data)!;
      expect(packets[i]!.data.subarray(header.headerLength)).toEqual(
        expected[i + 1]!.frame,
      );
    }
  });

  test("PTS の無い PES の有効なフレームのあと、壊れたフレームだけの PES を無音で写す", async () => {
    const raw = craftedMonoRaw();
    const asc = Uint8Array.of(0x11, 0x88);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        { pts: null, data: loas(latmElement(raw, asc)) },
        { pts: BASE, data: loas(Uint8Array.of(0)) },
      ]),
    );
    const output = outPath();
    expect(await extractLatmAudio(input, output, 0)).toEqual({
      path: output,
      frames: 1,
      dropped: { frames: 1, seconds: 1024 / 48000 },
    });
    expect(existsSync(output)).toBe(true);
    const { packets } = readPes(await outputOf(output));
    expect(packets).toHaveLength(1);
    expect(packets[0]!.pts).toBe(BASE);
    expect(packets[0]!.data).toEqual(silentMonoAdtsFrame(3)!);
    const header = parseAdtsHeader(packets[0]!.data)!;
    expect(header).toMatchObject({
      channelConfiguration: 1,
      protectionAbsent: true,
    });
  });

  test("すべての PES に PTS が無ければ null にして書きかけを残さない", async () => {
    const loasData = fromBase64(LOAS);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [{ pts: null, data: loasData }]),
    );
    const output = outPath();
    expect(await extractLatmAudio(input, output, 0)).toBeNull();
    expect(existsSync(output)).toBe(false);
  });

  test("5.1ch の通常 LATM は壊れたフレームや末尾の欠けがあっても写す", async () => {
    const asc = Uint8Array.of(0x11, 0xb0); // AAC-LC 48 kHz 5.1ch
    const rawA = Uint8Array.of(0x01, 0x02, 0x03, 0x04);
    const rawB = Uint8Array.of(0x05, 0x06, 0x07, 0x08);
    const first = loas(latmElement(rawA, asc));
    const second = loas(latmElement(rawB));
    const corrupt = loas(Uint8Array.of(0));
    const incomplete = loas(latmElement(rawA)).subarray(0, 5);
    const cases = [
      {
        name: "途中の壊れたフレーム",
        data: concatBytes([first, corrupt, second]),
        pts: [BASE, BASE + 2 * TICKS],
      },
      {
        name: "末尾の欠け",
        data: concatBytes([first, second, incomplete]),
        pts: [BASE, BASE + TICKS],
      },
    ];
    for (const { name, data, pts } of cases) {
      const input = pPath(buildTs(STREAM_AAC_LATM, [{ pts: BASE, data }]));
      const output = outPath();
      const result = await extractLatmAudio(input, output, 0);
      expect(result, name).toMatchObject({ path: output, frames: 2 });
      if (result === null || "ioError" in result) throw new Error(name);
      expect(result.dropped?.frames ?? 0, name).toBe(0);
      const { packets } = readPes(await outputOf(output));
      expect(packets, name).toHaveLength(2);
      expect(
        packets.map((p) => p.pts),
        name,
      ).toEqual(pts);
      for (const [index, raw] of [rawA, rawB].entries()) {
        const header = parseAdtsHeader(packets[index]!.data)!;
        expect(header, `${name} ${index}`).toMatchObject({
          channelConfiguration: 6,
          protectionAbsent: true,
        });
        expect(
          packets[index]!.data.subarray(header.headerLength),
          `${name} ${index}`,
        ).toEqual(raw);
      }
    }
  });

  test("PTS の無い PES で覚えた 5.1ch の設定を、続く PES の無音でステレオにしない", async () => {
    const asc = Uint8Array.of(0x11, 0xb0); // AAC-LC 48 kHz 5.1ch
    const rawA = Uint8Array.of(0x01, 0x02, 0x03, 0x04);
    const rawB = Uint8Array.of(0x05, 0x06, 0x07, 0x08);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        { pts: null, data: loas(latmElement(rawA, asc)) },
        {
          pts: BASE,
          data: concatBytes([loas(Uint8Array.of(0)), loas(latmElement(rawB))]),
        },
      ]),
    );
    const output = outPath();
    const result = await extractLatmAudio(input, output, 0);
    expect(result).toEqual({ path: output, frames: 1 });
    if (result === null || "ioError" in result) throw new Error("no result");
    expect(result.dropped?.frames ?? 0).toBe(0);
    const { packets } = readPes(await outputOf(output));
    expect(packets).toHaveLength(1);
    expect(packets[0]!.pts).toBe(BASE + TICKS);
    const header = parseAdtsHeader(packets[0]!.data)!;
    expect(header).toMatchObject({
      channelConfiguration: 6,
      protectionAbsent: true,
    });
    expect(packets[0]!.data.subarray(header.headerLength)).toEqual(rawB);
  });

  test("壊れたフレームの後ろに次の LOAS の先頭が 1〜2 バイトだけ残っても余計なフレームを出さない", async () => {
    const raw = craftedMonoRaw();
    const asc = Uint8Array.of(0x11, 0x88);
    const frame = loas(latmElement(raw, asc));
    const next = loas(latmElement(raw));
    const embedded = Uint8Array.of(0x56, 0xe0, 0x03, 0x80, 0x80, 0x00);
    const corrupt = loas(concatBytes([Uint8Array.of(0x80), embedded]));
    for (const prefixLength of [1, 2]) {
      const input = pPath(
        buildTs(STREAM_AAC_LATM, [
          {
            pts: BASE,
            data: concatBytes([frame, corrupt, next.subarray(0, prefixLength)]),
          },
          {
            pts: BASE + 2 * TICKS,
            data: next.subarray(prefixLength),
          },
        ]),
      );
      const output = outPath();
      expect(
        await extractLatmAudio(input, output, 0),
        `${prefixLength}`,
      ).toEqual({
        path: output,
        frames: 3,
        dropped: { frames: 1, seconds: 1024 / 48000 },
      });
      const { packets } = readPes(await outputOf(output));
      expect(packets, `${prefixLength}`).toHaveLength(3);
      expect(
        packets.map((p) => p.pts),
        `${prefixLength}`,
      ).toEqual([BASE, BASE + TICKS, BASE + 2 * TICKS]);
      expect(packets[1]!.data).toEqual(silentMonoAdtsFrame(3)!);
      for (const index of [0, 2]) {
        const header = parseAdtsHeader(packets[index]!.data)!;
        expect(header, `${prefixLength} ${index}`).toMatchObject({
          channelConfiguration: 1,
        });
        expect(
          packets[index]!.data.subarray(header.headerLength),
          `${prefixLength} ${index}`,
        ).toEqual(raw);
      }
    }
  });

  test("最初の設定を読む前の壊れた LOAS フレームを飛ばして同期する", async () => {
    const raw = craftedMonoRaw();
    const asc = Uint8Array.of(0x11, 0x88);
    const frame = loas(latmElement(raw, asc));
    const corrupt = loas(Uint8Array.of(0));
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        {
          pts: BASE,
          data: concatBytes([Uint8Array.of(0xde, 0xad), corrupt, frame]),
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
    expect(packets[0]!.pts).toBe(BASE);
    const header = parseAdtsHeader(packets[0]!.data)!;
    expect(packets[0]!.data.subarray(header.headerLength)).toEqual(raw);
  });

  test("ADTS の長さ上限を超える長さを宣言した壊れた LOAS フレームは無音に置き換えて続きを写す", async () => {
    const raw = craftedMonoRaw();
    const asc = Uint8Array.of(0x11, 0x88);
    const frame = loas(latmElement(raw, asc));
    // LOAS の長さは 13 ビット (最大 8191) に収め、LATM のペイロード長だけを
    // 限界 (8185) と宣言して、実際のペイロードを途中で切った壊れたフレームにする
    const bits = new Bits();
    bits.put(1, 1); // useSameStreamMux = 1
    let left = 8185;
    for (; left >= 255; left -= 255) bits.put(255, 8);
    bits.put(left, 8);
    const hugeElement = concatBytes([bits.bytes(), new Uint8Array(8157)]);
    expect(hugeElement.length).toBe(8191);
    const huge = loas(hugeElement);
    const input = pPath(
      buildTs(STREAM_AAC_LATM, [
        { pts: BASE, data: concatBytes([frame, huge, frame]) },
      ]),
    );
    const output = outPath();
    expect(await extractLatmAudio(input, output, 0)).toEqual({
      path: output,
      frames: 3,
      dropped: { frames: 1, seconds: 1024 / 48000 },
    });
    const { packets } = readPes(await outputOf(output));
    expect(packets.map((p) => p.pts)).toEqual([
      BASE,
      BASE + TICKS,
      BASE + 2 * TICKS,
    ]);
    expect(packets[1]!.data).toEqual(silentMonoAdtsFrame(3)!);
    for (const index of [0, 2]) {
      const header = parseAdtsHeader(packets[index]!.data)!;
      expect(packets[index]!.data.subarray(header.headerLength)).toEqual(raw);
    }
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

    config.ffmpeg = ffmpeg!;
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
        channels: 1,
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
        channels: 1,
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
