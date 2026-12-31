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

import {
  parseAdtsHeader,
  splitDualMonoAdtsMonoFrames,
} from "@danything/arib/aac";
import { silentMonoAdtsFrame } from "@danything/arib/aac-silence";
import {
  DUAL_ADTS as DUAL,
  msCpeAdts,
  splitAdtsFrames,
  withCrc,
} from "@danything/arib/audio-test-fixtures";
import { buildTs, outputOf, readPes } from "./audio-test-support";
import { concatBytes } from "@danything/arib/bytes";
import { PACKET, PID_PAT } from "@danything/arib/psi";
import { packetize, patSection, programMap } from "@danything/arib/synth";
import { Bits, packetizePes, pes, silentAac } from "@danything/arib/synth-av";

import { config } from "./config";
import { MAIN_PID, SUB_PID, splitDualMonoAudio } from "./dual-mono-audio";
import { stereoRunFrameLimit } from "./mono-aac";

const SERVICE = 1024;
const PMT_PID = 0x1f0;
const AUDIO = 0x110;
const BASE = 10 * 90_000;
const TICKS = 1920;
const NO_DROPS = { frames: 0, seconds: 0 };

function monoFrameList(frame: Uint8Array): {
  main: Uint8Array[];
  sub: Uint8Array[];
} {
  const result = splitDualMonoAdtsMonoFrames(frame);
  if (result.kind === "split") return { main: result.main, sub: result.sub };
  if (result.kind === "mono")
    return { main: result.frames, sub: result.frames };
  throw new Error(`モノラルに分けられない: ${result.kind}`);
}

function monoFrames(frame: Uint8Array): {
  main: Uint8Array;
  sub: Uint8Array;
} {
  const result = monoFrameList(frame);
  return { main: result.main[0]!, sub: result.sub[0]! };
}

/** 偽 ffmpeg。入力の音声フレームと同じ数 + 1 の無音モノラル ADTS を返す (`mono-aac` が先頭を捨てる) */
function makeFakeFfmpeg(name: string, fail = false): string {
  const root = join(import.meta.dir, "../../..");
  const script = join(dir, `${name}.ts`);
  if (fail) {
    writeFileSync(
      script,
      'process.stderr.write("fake aac encode failed\\n");\nprocess.exit(1);\n',
    );
  } else {
    const source = `
{
  const { appendFileSync } = await import("node:fs");
  appendFileSync(${JSON.stringify(join(dir, "fake-aac-calls.log"))}, "call\\n");
}
const args = process.argv.slice(2);
let input = "";
let rate = 48000;
for (let i = 0; i + 1 < args.length; i++) {
  if (args[i] === "-i") input = args[i + 1]!;
  if (args[i] === "-ar") rate = Number(args[i + 1]);
}
const { RecordingPesDemuxer } = await import(${JSON.stringify(join(root, "packages/arib/src/pes-recording.ts"))});
const { silentMonoAdtsFrame } = await import(${JSON.stringify(join(root, "packages/arib/src/aac-silence.ts"))});
const demuxer = new RecordingPesDemuxer();
demuxer.selectAudioStream(0, 0x0f);
const { pes } = demuxer.feed(new Uint8Array(await Bun.file(input).arrayBuffer()));
const index = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350].indexOf(rate);
if (index < 0) throw new Error("unknown rate");
const frame = silentMonoAdtsFrame(index, 1)!;
const out = new Uint8Array(frame.length * (pes.length + 1));
for (let i = 0; i <= pes.length; i++) out.set(frame, i * frame.length);
await Bun.stdout.write(out);
`;
    writeFileSync(script, source);
  }
  writeFileSync(
    script,
    `#!${process.execPath}\n${readFileSync(script, "utf8")}`,
  );
  chmodSync(script, 0o755);
  return script;
}

function multiBlockFrame(frame: Uint8Array, blocks: number): Uint8Array {
  return multiBlockRaw(Array.from({ length: blocks }, () => frame.subarray(7)));
}

/** 複数の raw_data_block を持つ ADTS フレーム (1 ブロックずつ、CRC なし) */
function multiBlockRaw(blocks: readonly Uint8Array[]): Uint8Array {
  const payload = concatBytes(blocks);
  const head = new Bits();
  head.put(0xfff, 12);
  head.put(0, 1);
  head.put(0, 2);
  head.put(1, 1);
  head.put(1, 2); // AAC-LC
  head.put(3, 4); // 48 kHz
  head.put(0, 1);
  head.put(0, 3); // channel_configuration = 0
  head.put(0, 4);
  head.put(7 + payload.length, 13);
  head.put(0x7ff, 11);
  head.put(blocks.length - 1, 2);
  return concatBytes([head.bytes(), payload]);
}

function falseAdtsHeader(frameLength: number): Uint8Array {
  const bits = new Bits();
  bits.put(0xfff, 12);
  bits.put(0, 1);
  bits.put(0, 2);
  bits.put(1, 1); // protection_absent
  bits.put(1, 2); // AAC-LC
  bits.put(3, 4); // 48 kHz
  bits.put(0, 1);
  bits.put(2, 3); // channel_configuration = 2
  bits.put(0, 4);
  bits.put(frameLength, 13);
  bits.put(0x7ff, 11);
  bits.put(0, 2);
  return bits.bytes();
}

function withChannelConfiguration(
  frame: Uint8Array,
  channelConfiguration: number,
): Uint8Array {
  const out = frame.slice();
  out[2] = (out[2]! & 0xfc) | ((channelConfiguration >> 2) & 1);
  out[3] = (out[3]! & 0x3f) | ((channelConfiguration & 3) << 6);
  return out;
}

const dir = mkdtempSync(join(tmpdir(), "denpa-dual-mono-"));
const savedFfmpeg = config.ffmpeg;
const fakeFfmpeg = makeFakeFfmpeg("fake-ffmpeg-ok");
const fakeFfmpegFail = makeFakeFfmpeg("fake-ffmpeg-fail", true);
config.ffmpeg = fakeFfmpeg;
afterAll(() => {
  config.ffmpeg = savedFfmpeg;
  rmSync(dir, { recursive: true, force: true });
});
let files = 0;

/**
 * 試験用のデュアルモノの AAC-LC フレーム (2 つの SCE、係数なし)。`corrupt` なら
 * 2 つ目の SCE のコードブックを予約の 12 にして、構文だけ壊す
 */
function craftedDual(samplingFrequencyIndex = 3, corrupt = false): Uint8Array {
  const bits = new Bits();
  const sce = (tag: number, bad: boolean) => {
    bits.put(0, 3); // SCE
    bits.put(tag, 4);
    bits.put(100, 8); // global_gain
    bits.put(0, 1); // ics_reserved_bit
    bits.put(0, 2); // ONLY_LONG
    bits.put(0, 1); // window_shape
    bits.put(bad ? 1 : 0, 6); // max_sfb
    bits.put(0, 1); // predictor_data_present
    if (bad) {
      bits.put(12, 4); // 予約のコードブック (壊れたフレーム)
      bits.put(1, 5); // length
    } else {
      bits.put(0, 3); // pulse / tns / gain_control
    }
  };
  sce(0, false);
  sce(1, corrupt);
  bits.put(7, 3); // ID_END
  const payload = bits.bytes();
  const head = new Bits();
  head.put(0xfff, 12);
  head.put(0, 1);
  head.put(0, 2);
  head.put(1, 1);
  head.put(1, 2); // AAC-LC
  head.put(samplingFrequencyIndex, 4);
  head.put(0, 1);
  head.put(0, 3); // channel_configuration = 0
  head.put(0, 4);
  head.put(7 + payload.length, 13);
  head.put(0x7ff, 11);
  head.put(0, 2);
  return concatBytes([head.bytes(), payload]);
}

/** 試験用のモノラルの AAC-LC フレーム (SCE 1 つ、係数なし) */
function craftedMono(samplingFrequencyIndex = 3): Uint8Array {
  const bits = new Bits();
  bits.put(0, 3); // SCE
  bits.put(0, 4); // tag
  bits.put(100, 8); // global_gain
  bits.put(0, 1); // ics_reserved_bit
  bits.put(0, 2); // ONLY_LONG
  bits.put(0, 1); // window_shape
  bits.put(0, 6); // max_sfb
  bits.put(0, 1); // predictor_data_present
  bits.put(0, 3); // pulse / tns / gain_control
  bits.put(7, 3); // ID_END
  const payload = bits.bytes();
  const head = new Bits();
  head.put(0xfff, 12);
  head.put(0, 1);
  head.put(0, 2);
  head.put(1, 1);
  head.put(1, 2); // AAC-LC
  head.put(samplingFrequencyIndex, 4);
  head.put(0, 1);
  head.put(1, 3); // channel_configuration = 1
  head.put(0, 4);
  head.put(7 + payload.length, 13);
  head.put(0x7ff, 11);
  head.put(0, 2);
  return concatBytes([head.bytes(), payload]);
}

/** SBR の FIL を SCE ごとに付けたデュアルモノの AAC-LC フレーム */
function craftedDualWithSbr(
  samplingFrequencyIndex = 3,
  placement: "valid" | "before" | "duplicate" = "valid",
): Uint8Array {
  const bits = new Bits();
  const sce = (tag: number) => {
    bits.put(0, 3); // SCE
    bits.put(tag, 4);
    bits.put(100, 8); // global_gain
    bits.put(0, 1);
    bits.put(0, 2); // ONLY_LONG
    bits.put(0, 1);
    bits.put(0, 6); // max_sfb
    bits.put(0, 1);
    bits.put(0, 3); // pulse / tns / gain_control
  };
  const fil = (extType: number) => {
    bits.put(6, 3); // FIL
    bits.put(1, 4); // count = 1 バイト
    bits.put(extType, 4);
    bits.put(0, 4);
  };
  if (placement === "before") fil(13);
  sce(0);
  if (placement === "duplicate") {
    fil(13);
    fil(14);
  } else if (placement === "valid") fil(13);
  sce(1);
  if (placement === "valid") fil(14);
  bits.put(7, 3); // ID_END
  const payload = bits.bytes();
  const head = new Bits();
  head.put(0xfff, 12);
  head.put(0, 1);
  head.put(0, 2);
  head.put(1, 1);
  head.put(1, 2); // AAC-LC
  head.put(samplingFrequencyIndex, 4);
  head.put(0, 1);
  head.put(0, 3); // channel_configuration = 0
  head.put(0, 4);
  head.put(7 + payload.length, 13);
  head.put(0x7ff, 11);
  head.put(0, 2);
  return concatBytes([head.bytes(), payload]);
}

/** 入力の音声フレーム (デュアルモノの AAC) */
const dualFrames = (data: Uint8Array = DUAL): Uint8Array[] =>
  splitAdtsFrames(data);
const readOutput = readPes;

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

describe("デュアルモノの音声を 2 本の音声 PID のモノラル TS にする", () => {
  test("2 つの SCE の AAC を同じ PTS の 2 本のモノラル AAC に分け、元の PTS を残す", async () => {
    const frames = dualFrames();
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        frames.map((data, i) => ({
          pid: AUDIO,
          pts: BASE + i * TICKS,
          data,
        })),
      ),
    );
    const output = outPath();
    const result = await splitDualMonoAudio(input, output, 0);
    expect(result).toEqual({
      kind: "split",
      path: output,
      frames: frames.length,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    expect(data.length % PACKET).toBe(0);
    // 出力の PAT/PMT には 2 本の AAC の音声 PID がある
    const main = readOutput(data, 0);
    expect(main.streams.audio).toEqual([MAIN_PID, SUB_PID]);
    const sub = readOutput(data, 1);
    const expectedPts = frames.map((_, i) => BASE + i * TICKS);
    expect(main.packets.map((p) => p.pts)).toEqual(expectedPts);
    expect(sub.packets.map((p) => p.pts)).toEqual(expectedPts);
    for (let i = 0; i < frames.length; i++) {
      const expected = monoFrames(frames[i]!);
      expect(main.packets[i]!.data).toEqual(expected.main);
      expect(sub.packets[i]!.data).toEqual(expected.sub);
      expect(parseAdtsHeader(main.packets[i]!.data)).toMatchObject({
        channelConfiguration: 1,
        protectionAbsent: true,
      });
      expect(parseAdtsHeader(sub.packets[i]!.data)).toMatchObject({
        channelConfiguration: 1,
        protectionAbsent: true,
      });
    }
  });

  test("1 つの PES に複数のフレームがあれば PTS を 1 フレームずつ足す", async () => {
    const frames = dualFrames();
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          {
            pid: AUDIO,
            pts: BASE,
            data: concatBytes([frames[0]!, frames[1]!]),
          },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 2,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    expect(readOutput(data, 0).packets.map((p) => p.pts)).toEqual([
      BASE,
      BASE + TICKS,
    ]);
    expect(readOutput(data, 1).packets.map((p) => p.pts)).toEqual([
      BASE,
      BASE + TICKS,
    ]);
  });

  test("PES をまたいだフレームも繋ぎ、時刻は前の PES から続ける", async () => {
    const frames = dualFrames();
    const cut = 100;
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          {
            pid: AUDIO,
            pts: BASE,
            data: concatBytes([frames[0]!, frames[1]!]),
          },
          {
            pid: AUDIO,
            pts: BASE + 2 * TICKS,
            data: frames[2]!.subarray(0, cut),
          },
          { pid: AUDIO, pts: 99_999, data: frames[2]!.subarray(cut) },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 3,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    expect(main.map((p) => p.pts)).toEqual([
      BASE,
      BASE + TICKS,
      BASE + 2 * TICKS,
    ]);
    expect(main[2]!.data).toEqual(monoFrames(frames[2]!).main);
    expect(readOutput(data, 1).packets[2]!.data).toEqual(
      monoFrames(frames[2]!).sub,
    );
  });

  test("9 バイトの CRC ヘッダのフレームも 2 本のモノラルに分ける", async () => {
    const frames = dualFrames();
    const crc = withCrc(frames[0]!);
    const input = pPath(
      buildTs([[0x0f, AUDIO]], [{ pid: AUDIO, pts: BASE, data: crc }]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 1,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const expected = monoFrames(crc);
    expect(readOutput(data, 0).packets[0]!.data).toEqual(expected.main);
    expect(readOutput(data, 1).packets[0]!.data).toEqual(expected.sub);
    expect(parseAdtsHeader(readOutput(data, 0).packets[0]!.data)).toMatchObject(
      { channelConfiguration: 1 },
    );
  });

  test("PMT の AAC の並びから audioStream 本目を選ぶ", async () => {
    const frames = dualFrames();
    const input = pPath(
      buildTs(
        [
          [0x0f, AUDIO],
          [0x0f, AUDIO + 1],
        ],
        [
          // 1 本目は普通のステレオ、2 本目がデュアルモノなので、2 本目の PTS を選ぶ
          { pid: AUDIO, pts: BASE, data: silentAac() },
          { pid: AUDIO + 1, pts: BASE + 7_000, data: frames[0]! },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 1)).toEqual({
      kind: "split",
      path: output,
      frames: 1,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    expect(readOutput(await outputOf(output), 0).packets[0]!.pts).toBe(
      BASE + 7_000,
    );
    // 1 本目は普通のステレオなので、左右を混ぜたモノラルを 2 本のトラックに写す
    const out0 = outPath();
    expect(await splitDualMonoAudio(input, out0, 0)).toEqual({
      kind: "split",
      path: out0,
      frames: 1,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const stereoData = await outputOf(out0);
    expect(readOutput(stereoData, 0).packets[0]!.data).toEqual(
      silentMonoAdtsFrame(3)!,
    );
    expect(readOutput(stereoData, 1).packets[0]!.data).toEqual(
      silentMonoAdtsFrame(3)!,
    );
    const out2 = outPath();
    expect(await splitDualMonoAudio(input, out2, 2)).toMatchObject({
      kind: "unsupported",
    });
    expect(existsSync(out2)).toBe(false);
  });

  test("PTS の無い先頭 PES は捨て、次の PES の PTS から写す", async () => {
    const frames = dualFrames();
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          { pid: AUDIO, pts: null, data: frames[0]! },
          { pid: AUDIO, pts: BASE, data: frames[1]! },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 1,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual([BASE]);
    expect(sub.map((p) => p.pts)).toEqual([BASE]);
    const expected = monoFrames(frames[1]!);
    expect(main[0]!.data).toEqual(expected.main);
    expect(sub[0]!.data).toEqual(expected.sub);
  });

  test("すべての PES に PTS が無ければ unsupported にして出力を消す", async () => {
    const frames = dualFrames();
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          { pid: AUDIO, pts: null, data: frames[0]! },
          { pid: AUDIO, pts: null, data: frames[1]! },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "unsupported",
      reason: "no frames",
    });
    expect(existsSync(output)).toBe(false);
  });
});

describe("普通のステレオやモノラルと混在するとき", () => {
  test("普通のステレオ (CPE) の音声も再エンコードして 2 本の同じモノラルにする", async () => {
    const frame = silentAac();
    const input = pPath(
      buildTs([[0x0f, AUDIO]], [{ pid: AUDIO, pts: BASE, data: frame }]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 1,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    expect(existsSync(output)).toBe(true);
    const data = await outputOf(output);
    expect(readOutput(data, 0).streams.audio).toEqual([MAIN_PID, SUB_PID]);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main).toHaveLength(1);
    expect(sub).toHaveLength(1);
    expect(main[0]!.pts).toBe(BASE);
    expect(sub[0]!.pts).toBe(BASE);
    expect(main[0]!.data).toEqual(silentMonoAdtsFrame(3)!);
    expect(sub[0]!.data).toEqual(silentMonoAdtsFrame(3)!);
    for (const packet of [main[0]!, sub[0]!])
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        channelConfiguration: 1,
        samplingFrequencyIndex: 3,
      });
  });

  test("モノラル (channel_configuration = 1) はそのまま 2 本の同じモノラルにする", async () => {
    const frame = craftedMono();
    const expected = monoFrames(frame);
    const input = pPath(
      buildTs([[0x0f, AUDIO]], [{ pid: AUDIO, pts: BASE, data: frame }]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 1,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main).toHaveLength(1);
    expect(sub).toHaveLength(1);
    expect(main[0]!.pts).toBe(BASE);
    expect(sub[0]!.pts).toBe(BASE);
    expect(main[0]!.data).toEqual(expected.main);
    expect(sub[0]!.data).toEqual(expected.sub);
    for (const packet of [main[0]!, sub[0]!])
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        channelConfiguration: 1,
        samplingFrequencyIndex: 3,
      });
  });

  test("普通のステレオ・デュアルモノ・普通のステレオが入れ替わっても、2 本のモノラル AAC のまま写す", async () => {
    const stereo = silentAac();
    const dual = dualFrames()[0]!;
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          {
            pid: AUDIO,
            pts: BASE,
            data: concatBytes([stereo, dual, stereo]),
          },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 3,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    expect(readOutput(data, 0).streams.audio).toEqual([MAIN_PID, SUB_PID]);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    const pts = [BASE, BASE + TICKS, BASE + 2 * TICKS];
    expect(main.map((p) => p.pts)).toEqual(pts);
    expect(sub.map((p) => p.pts)).toEqual(pts);
    const split = monoFrames(dual);
    const encoded = silentMonoAdtsFrame(3)!;
    expect(main.map((p) => p.data)).toEqual([encoded, split.main, encoded]);
    expect(sub.map((p) => p.data)).toEqual([encoded, split.sub, encoded]);
    for (const packet of [...main, ...sub])
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        channelConfiguration: 1,
        samplingFrequencyIndex: 3,
      });
  });

  test("末尾のフレームが途中で切れていても、ヘッダから分かるので無音のモノラルにする", async () => {
    const frames = dualFrames();
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          { pid: AUDIO, pts: BASE, data: frames[0]! },
          {
            pid: AUDIO,
            pts: BASE + TICKS,
            data: frames[1]!.subarray(0, frames[1]!.length - 10),
          },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 2,
      dropped: { frames: 1, seconds: 1024 / 48000 },
      reencodeFailed: false,
    });
    expect(existsSync(output)).toBe(true);
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main).toHaveLength(2);
    expect(sub).toHaveLength(2);
    expect(main[0]!.data).toEqual(monoFrames(frames[0]!).main);
    expect(sub[0]!.data).toEqual(monoFrames(frames[0]!).sub);
    expect(main[1]!.pts).toBe(BASE + TICKS);
    expect(sub[1]!.pts).toBe(BASE + TICKS);
    expect(main[1]!.data).toEqual(silentMonoAdtsFrame(3)!);
    expect(sub[1]!.data).toEqual(silentMonoAdtsFrame(3)!);
  });

  test("先頭が壊れていても、続く CPE は組み直して両方のトラックに写す", async () => {
    const frame = msCpeAdts();
    const expected = silentMonoAdtsFrame(3)!;
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          {
            pid: AUDIO,
            pts: BASE,
            data: concatBytes([craftedDual(3, true), frame]),
          },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 2,
      dropped: { frames: 1, seconds: 1024 / 48000 },
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main).toHaveLength(2);
    expect(sub).toHaveLength(2);
    expect(main.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    expect(sub.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    expect(main[0]!.data).toEqual(silentMonoAdtsFrame(3)!);
    expect(sub[0]!.data).toEqual(silentMonoAdtsFrame(3)!);
    expect(main[1]!.data).toEqual(expected);
    expect(sub[1]!.data).toEqual(expected);
  });

  test("TS でないファイル・AAC でない PMT・音声の無い TS・中止は、書きかけを消して unsupported", async () => {
    const frames = dualFrames();
    const random = pPath(
      Uint8Array.from({ length: 1024 }, (_, i) => (i * 31 + 7) & 0xff),
    );
    const mp2 = pPath(
      buildTs([[0x03, AUDIO]], [{ pid: AUDIO, pts: BASE, data: frames[0]! }]),
    );
    const empty = pPath(buildTs([[0x0f, AUDIO]], []));
    const full = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        frames.map((data, i) => ({
          pid: AUDIO,
          pts: BASE + i * TICKS,
          data,
        })),
      ),
    );
    const aborted = new AbortController();
    aborted.abort();
    const cases: [string, string, AbortSignal?][] = [
      ["random", random],
      ["mp2", mp2],
      ["empty", empty],
      ["abort", full, aborted.signal],
    ];
    for (const [name, input, signal] of cases) {
      const output = outPath();
      expect(
        await splitDualMonoAudio(input, output, 0, signal),
        name,
      ).toMatchObject({ kind: "unsupported" });
      expect(existsSync(output), name).toBe(false);
    }
    const missing = join(dir, `missing-${files}.ts`);
    const ioOutput = outPath();
    expect(await splitDualMonoAudio(missing, ioOutput, 0)).toMatchObject({
      kind: "unsupported",
      io: true,
    });
    expect(existsSync(ioOutput)).toBe(false);
  });
});

describe("先頭の途中のフレームと PES の境目", () => {
  test("先頭がフレームの 72 バイト目から始まるとき、途中のフレームを捨てて次のフレームから写す", async () => {
    const frames = dualFrames();
    const leading = frames[0]!.subarray(72);
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          {
            pid: AUDIO,
            pts: BASE,
            data: concatBytes([leading, frames[1]!]),
          },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 1,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual([BASE]);
    expect(sub.map((p) => p.pts)).toEqual([BASE]);
    expect(main[0]!.data).toEqual(monoFrames(frames[1]!).main);
    expect(sub[0]!.data).toEqual(monoFrames(frames[1]!).sub);
  });

  test("先頭にある途中のフレームのあとに複数のフレームがあっても、PTS を連続にする", async () => {
    const frames = dualFrames();
    const leading = frames[0]!.subarray(72);
    const rest = concatBytes(frames);
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [{ pid: AUDIO, pts: BASE, data: concatBytes([leading, rest]) }],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: frames.length,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual(
      frames.map((_, i) => BASE + i * TICKS),
    );
    expect(sub.map((p) => p.pts)).toEqual(
      frames.map((_, i) => BASE + i * TICKS),
    );
    for (let i = 0; i < frames.length; i++) {
      const expected = monoFrames(frames[i]!);
      expect(main[i]!.data).toEqual(expected.main);
      expect(sub[i]!.data).toEqual(expected.sub);
    }
  });

  test("先頭にある途中のデータに偽の同期があっても、次の境界にヘッダが無いので捨てて本物のフレームから写す", async () => {
    const frames = dualFrames();
    const leading = new Uint8Array(72).fill(0x55);
    leading.set(falseAdtsHeader(20), 10);
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          {
            pid: AUDIO,
            pts: BASE,
            data: concatBytes([leading, frames[0]!, frames[1]!]),
          },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 2,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    expect(sub.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    for (const [i, frame] of [frames[0]!, frames[1]!].entries()) {
      const expected = monoFrames(frame);
      expect(main[i]!.data).toEqual(expected.main);
      expect(sub[i]!.data).toEqual(expected.sub);
    }
  });

  test("先頭の偽のヘッダが長さ 8191 を指しても、後ろの 3 つのフレームを探して写す", async () => {
    const frames = dualFrames();
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          {
            pid: AUDIO,
            pts: BASE,
            data: concatBytes([falseAdtsHeader(8191), ...frames]),
          },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: frames.length,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual(
      frames.map((_, i) => BASE + i * TICKS),
    );
    expect(sub.map((p) => p.pts)).toEqual(
      frames.map((_, i) => BASE + i * TICKS),
    );
    for (const [i, frame] of frames.entries()) {
      const expected = monoFrames(frame);
      expect(main[i]!.data).toEqual(expected.main);
      expect(sub[i]!.data).toEqual(expected.sub);
    }
  });

  test("終端で偽のヘッダが長さ 8191 を指しても、後ろの 1 つの有効なフレームを探して写す", async () => {
    const frames = dualFrames();
    const frame = frames[1]!;
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          {
            pid: AUDIO,
            pts: BASE,
            data: concatBytes([falseAdtsHeader(8191), frame]),
          },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 1,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual([BASE]);
    expect(sub.map((p) => p.pts)).toEqual([BASE]);
    const expected = monoFrames(frame);
    expect(main[0]!.data).toEqual(expected.main);
    expect(sub[0]!.data).toEqual(expected.sub);
  });

  test("1 つのフレームだけの入力も、終端で有効なフレームと確定して写す", async () => {
    const frame = dualFrames()[0]!;
    const input = pPath(
      buildTs([[0x0f, AUDIO]], [{ pid: AUDIO, pts: BASE, data: frame }]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 1,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual([BASE]);
    expect(sub.map((p) => p.pts)).toEqual([BASE]);
    const expected = monoFrames(frame);
    expect(main[0]!.data).toEqual(expected.main);
    expect(sub[0]!.data).toEqual(expected.sub);
  });

  test("先頭にある途中のフレームだけのときは、無音にも数えず unsupported にして出力を消す", async () => {
    const frame = dualFrames()[0]!;
    const cases: [string, Uint8Array][] = [
      ["garbage", new Uint8Array(72).fill(0x55)],
      ["partial", frame.subarray(72)],
    ];
    for (const [name, data] of cases) {
      const input = pPath(
        buildTs([[0x0f, AUDIO]], [{ pid: AUDIO, pts: BASE, data }]),
      );
      const output = outPath();
      expect(await splitDualMonoAudio(input, output, 0), name).toMatchObject({
        kind: "unsupported",
      });
      expect(existsSync(output), name).toBe(false);
    }
  });

  test("先頭にある途中のフレームを捨てたあと、PES をまたぐフレームは前の PTS、そのあとのフレームは次の PES の PTS にする", async () => {
    const frames = dualFrames();
    const leading = frames[0]!.subarray(72);
    const cut = 100;
    const next = BASE + 5 * TICKS;
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          {
            pid: AUDIO,
            pts: BASE,
            data: concatBytes([leading, frames[1]!.subarray(0, cut)]),
          },
          {
            pid: AUDIO,
            pts: next,
            data: concatBytes([frames[1]!.subarray(cut), frames[2]!]),
          },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 2,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual([BASE, next]);
    expect(sub.map((p) => p.pts)).toEqual([BASE, next]);
    for (const [i, frame] of [frames[1]!, frames[2]!].entries()) {
      const expected = monoFrames(frame);
      expect(main[i]!.data).toEqual(expected.main);
      expect(sub[i]!.data).toEqual(expected.sub);
    }
  });
});

describe("デュアルモノの音声の選び方と境界", () => {
  test("ffmpeg の 0:a:<n> と同じく、MP2 のあとの AAC を選ぶ。AAC でない番号と PID は unsupported", async () => {
    const frames = dualFrames();
    const input = pPath(
      buildTs(
        [
          [0x04, AUDIO],
          [0x0f, AUDIO + 1],
        ],
        [
          { pid: AUDIO, pts: BASE, data: silentAac() },
          { pid: AUDIO + 1, pts: BASE + 7_000, data: frames[0]! },
        ],
      ),
    );
    // MP2 が 0 本目、AAC が 1 本目 (ffmpeg の 0:a:1)
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 1)).toEqual({
      kind: "split",
      path: output,
      frames: 1,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    expect(readOutput(await outputOf(output), 0).packets[0]!.pts).toBe(
      BASE + 7_000,
    );
    // 0 本目は MP2 なので扱えない
    const mp2 = outPath();
    expect(await splitDualMonoAudio(input, mp2, 0)).toMatchObject({
      kind: "unsupported",
    });
    expect(existsSync(mp2)).toBe(false);
    // PID を渡せば、番号が食い違っていてもその AAC を選ぶ
    const byPid = outPath();
    expect(
      await splitDualMonoAudio(input, byPid, 0, undefined, AUDIO + 1),
    ).toEqual({
      kind: "split",
      path: byPid,
      frames: 1,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    // MP2 の PID は選ばない
    const mp2Pid = outPath();
    expect(
      await splitDualMonoAudio(input, mp2Pid, 1, undefined, AUDIO),
    ).toMatchObject({ kind: "unsupported" });
    expect(existsSync(mp2Pid)).toBe(false);
  });

  test("最後の PES が途中で切れていても、それまでのフレームと切れた続きを書く", async () => {
    const frames = dualFrames();
    const complete = packetizePes(
      AUDIO,
      pes(0xc0, BASE, frames[0]!),
      0,
    ).packets;
    const second = packetizePes(
      AUDIO,
      pes(0xc0, BASE + TICKS, frames[2]!),
      2,
    ).packets;
    // 2 つ目の PES の最後の TS パケットを落とす (書いてある長さに届かない)
    const truncated = second.subarray(0, second.length - PACKET);
    const input = pPath(
      concatBytes([buildTs([[0x0f, AUDIO]], []), complete, truncated]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 2,
      dropped: { frames: 1, seconds: 1024 / 48000 },
      reencodeFailed: false,
    });
    expect(existsSync(output)).toBe(true);
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    expect(sub.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    const expected = monoFrames(frames[0]!);
    expect(main[0]!.data).toEqual(expected.main);
    expect(sub[0]!.data).toEqual(expected.sub);
    expect(main[1]!.data).toEqual(silentMonoAdtsFrame(3)!);
    expect(sub[1]!.data).toEqual(silentMonoAdtsFrame(3)!);
  });

  test("最後の PES が途中で切れていても、そこまでに届いた複数のフレームを書く", async () => {
    const frames = dualFrames();
    const complete = packetizePes(
      AUDIO,
      pes(0xc0, BASE, frames[0]!),
      0,
    ).packets;
    const second = packetizePes(
      AUDIO,
      pes(0xc0, BASE + TICKS, concatBytes([frames[1]!, frames[2]!])),
      2,
    ).packets;
    const truncated = second.subarray(0, second.length - PACKET);
    const input = pPath(
      concatBytes([buildTs([[0x0f, AUDIO]], []), complete, truncated]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 3,
      dropped: { frames: 1, seconds: 1024 / 48000 },
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    const pts = [BASE, BASE + TICKS, BASE + 2 * TICKS];
    expect(main.map((p) => p.pts)).toEqual(pts);
    expect(sub.map((p) => p.pts)).toEqual(pts);
    for (const [i, frame] of [frames[0]!, frames[1]!].entries()) {
      const expected = monoFrames(frame);
      expect(main[i]!.data).toEqual(expected.main);
      expect(sub[i]!.data).toEqual(expected.sub);
    }
    expect(main[2]!.data).toEqual(silentMonoAdtsFrame(3)!);
    expect(sub[2]!.data).toEqual(silentMonoAdtsFrame(3)!);
  });

  test("途中で PMT の音声 PID が変わったら unsupported にして出力を消す", async () => {
    const frames = dualFrames();
    const counters = new Map<number, number>();
    const put = (pid: number, pts: number, data: Uint8Array) => {
      const sent = packetizePes(
        pid,
        pes(0xc0, pts, data),
        counters.get(pid) ?? 0,
      );
      counters.set(pid, sent.counter);
      return sent.packets;
    };
    const input = pPath(
      concatBytes([
        packetize(PID_PAT, patSection([[SERVICE, PMT_PID]])),
        packetize(PMT_PID, programMap(SERVICE, 0x1fff, [[0x0f, AUDIO]])),
        put(AUDIO, BASE, frames[0]!),
        packetize(PMT_PID, programMap(SERVICE, 0x1fff, [[0x0f, AUDIO + 1]]), 1),
        put(AUDIO + 1, BASE + TICKS, frames[1]!),
      ]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toMatchObject({
      kind: "unsupported",
    });
    expect(existsSync(output)).toBe(false);
  });

  test("PES をまたぐ続きは前の PTS、そのあと PES の中で始まるフレームはその PES の PTS", async () => {
    const frames = dualFrames();
    const cut = 100;
    const resync = BASE + 5 * TICKS;
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          {
            pid: AUDIO,
            pts: BASE,
            data: frames[0]!.subarray(0, cut),
          },
          {
            pid: AUDIO,
            pts: resync,
            data: concatBytes([frames[0]!.subarray(cut), frames[1]!]),
          },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 2,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual([BASE, resync]);
    expect(sub.map((p) => p.pts)).toEqual([BASE, resync]);
    expect(main[0]!.data).toEqual(monoFrames(frames[0]!).main);
    expect(sub[0]!.data).toEqual(monoFrames(frames[0]!).sub);
    expect(main[1]!.data).toEqual(monoFrames(frames[1]!).main);
    expect(sub[1]!.data).toEqual(monoFrames(frames[1]!).sub);

    // PTS の無い続きの PES では、前のフレームから 1 フレームぶん足す
    const noPts = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          {
            pid: AUDIO,
            pts: BASE,
            data: frames[0]!.subarray(0, cut),
          },
          {
            pid: AUDIO,
            pts: null,
            data: concatBytes([frames[0]!.subarray(cut), frames[1]!]),
          },
        ],
      ),
    );
    const noPtsOut = outPath();
    expect(await splitDualMonoAudio(noPts, noPtsOut, 0)).toEqual({
      kind: "split",
      path: noPtsOut,
      frames: 2,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    expect(
      readOutput(await outputOf(noPtsOut), 0).packets.map((p) => p.pts),
    ).toEqual([BASE, BASE + TICKS]);
  });

  test("フレームのヘッダが PES をまたいでも、そのフレームが始まる PES の PTS を残す", async () => {
    const frames = dualFrames();
    const first = 90_000;
    const second = 180_000;
    const third = 181_920;
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          { pid: AUDIO, pts: first, data: frames[0]! },
          { pid: AUDIO, pts: second, data: frames[1]!.subarray(0, 5) },
          {
            pid: AUDIO,
            pts: third,
            data: concatBytes([frames[1]!.subarray(5), frames[2]!]),
          },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 3,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual([first, second, third]);
    expect(sub.map((p) => p.pts)).toEqual([first, second, third]);
    for (const [i, frame] of frames.entries()) {
      const expected = monoFrames(frame);
      expect(main[i]!.data).toEqual(expected.main);
      expect(sub[i]!.data).toEqual(expected.sub);
    }
  });
});

describe("壊れたフレームと長い並び", () => {
  test("先頭・途中・連続・末尾の壊れたフレームを両方のトラックで無音にし、PTS を連続にする", async () => {
    const good = craftedDual();
    const bad = craftedDual(3, true);
    const silent = silentMonoAdtsFrame(3)!;
    const cases = [
      { name: "途中", frames: [good, bad, good], dropped: 1 },
      { name: "先頭", frames: [bad, good], dropped: 1 },
      { name: "連続", frames: [good, bad, bad, good], dropped: 2 },
      { name: "末尾", frames: [good, bad], dropped: 1 },
    ];
    for (const { name, frames, dropped } of cases) {
      const input = pPath(
        buildTs(
          [[0x0f, AUDIO]],
          [
            {
              pid: AUDIO,
              pts: BASE,
              data: concatBytes(frames),
            },
          ],
        ),
      );
      const output = outPath();
      expect(await splitDualMonoAudio(input, output, 0), name).toEqual({
        kind: "split",
        path: output,
        frames: frames.length,
        dropped: { frames: dropped, seconds: (dropped * 1024) / 48000 },
        reencodeFailed: false,
      });
      const data = await outputOf(output);
      const main = readOutput(data, 0).packets;
      const sub = readOutput(data, 1).packets;
      const pts = frames.map((_, i) => BASE + i * TICKS);
      expect(
        main.map((p) => p.pts),
        name,
      ).toEqual(pts);
      expect(
        sub.map((p) => p.pts),
        name,
      ).toEqual(pts);
      frames.forEach((frame, i) => {
        const expected =
          frame === bad ? { main: silent, sub: silent } : monoFrames(frame);
        expect(main[i]!.data, `${name} main ${i}`).toEqual(expected.main);
        expect(sub[i]!.data, `${name} sub ${i}`).toEqual(expected.sub);
      });
    }
  });

  test("ヘッダが読める対応しないフレームは、全体を unsupported にせず無音のモノラルにする", async () => {
    const good = dualFrames()[0]!;
    const unsupported = withChannelConfiguration(silentAac(), 3);
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          {
            pid: AUDIO,
            pts: BASE,
            data: concatBytes([good, unsupported, good]),
          },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 3,
      dropped: { frames: 1, seconds: 1024 / 48000 },
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    const pts = [BASE, BASE + TICKS, BASE + 2 * TICKS];
    expect(main.map((p) => p.pts)).toEqual(pts);
    expect(sub.map((p) => p.pts)).toEqual(pts);
    const expected = monoFrames(good);
    expect(main[0]!.data).toEqual(expected.main);
    expect(sub[0]!.data).toEqual(expected.sub);
    expect(main[1]!.data).toEqual(silentMonoAdtsFrame(3)!);
    expect(sub[1]!.data).toEqual(silentMonoAdtsFrame(3)!);
    expect(main[2]!.data).toEqual(expected.main);
    expect(sub[2]!.data).toEqual(expected.sub);
  });

  test("末尾に続く同期やヘッダの壊れたデータは読み飛ばし、それまでの有効なフレームを写す", async () => {
    const frames = dualFrames();
    const cases: [string, Uint8Array][] = [
      ["sync", Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7])],
      ["header", Uint8Array.from([0xff, 0xf1, 0x7c, 0x00, 0x00, 0x00, 0xfc])],
    ];
    for (const [name, bad] of cases) {
      const input = pPath(
        buildTs(
          [[0x0f, AUDIO]],
          [
            {
              pid: AUDIO,
              pts: BASE,
              data: concatBytes([frames[0]!, frames[1]!, bad]),
            },
          ],
        ),
      );
      const output = outPath();
      expect(await splitDualMonoAudio(input, output, 0), name).toEqual({
        kind: "split",
        path: output,
        frames: 2,
        dropped: NO_DROPS,
        reencodeFailed: false,
      });
      const data = await outputOf(output);
      const main = readOutput(data, 0).packets;
      const sub = readOutput(data, 1).packets;
      expect(
        main.map((p) => p.pts),
        name,
      ).toEqual([BASE, BASE + TICKS]);
      expect(
        sub.map((p) => p.pts),
        name,
      ).toEqual([BASE, BASE + TICKS]);
      for (let i = 0; i < 2; i++) {
        const expected = monoFrames(frames[i]!);
        expect(main[i]!.data, `${name} main ${i}`).toEqual(expected.main);
        expect(sub[i]!.data, `${name} sub ${i}`).toEqual(expected.sub);
      }
    }
  });

  test("途中で同期やヘッダが崩れても、次の PES の有効なフレームへ合わせ直して前後のフレームを写す", async () => {
    const frames = dualFrames();
    const next = BASE + 5 * TICKS;
    const cases: [string, Uint8Array][] = [
      ["sync", Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7])],
      ["header", Uint8Array.from([0xff, 0xf1, 0x7c, 0x00, 0x00, 0x00, 0xfc])],
    ];
    for (const [name, bad] of cases) {
      const input = pPath(
        buildTs(
          [[0x0f, AUDIO]],
          [
            {
              pid: AUDIO,
              pts: BASE,
              data: concatBytes([frames[0]!, frames[1]!, bad]),
            },
            { pid: AUDIO, pts: next, data: frames[2]! },
          ],
        ),
      );
      const output = outPath();
      expect(await splitDualMonoAudio(input, output, 0), name).toEqual({
        kind: "split",
        path: output,
        frames: 3,
        dropped: NO_DROPS,
        reencodeFailed: false,
      });
      const data = await outputOf(output);
      const main = readOutput(data, 0).packets;
      const sub = readOutput(data, 1).packets;
      const pts = [BASE, BASE + TICKS, next];
      expect(
        main.map((p) => p.pts),
        name,
      ).toEqual(pts);
      expect(
        sub.map((p) => p.pts),
        name,
      ).toEqual(pts);
      for (let i = 0; i < 3; i++) {
        const expected = monoFrames(frames[i]!);
        expect(main[i]!.data, `${name} main ${i}`).toEqual(expected.main);
        expect(sub[i]!.data, `${name} sub ${i}`).toEqual(expected.sub);
      }
    }
  });

  test("10 秒以内でも離れていても、壊れたフレームは無音にして PTS を連続にする", async () => {
    const good = craftedDual(8); // 16 kHz
    const bad = craftedDual(8, true);
    const count = 320;
    const parts: Uint8Array[] = [];
    for (let i = 0; i < count; i++)
      parts.push(i === 1 || i === 200 ? bad : good);
    const data = concatBytes(parts);
    const input = pPath(
      buildTs([[0x0f, AUDIO]], [{ pid: AUDIO, pts: BASE, data }]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: count,
      dropped: { frames: 2, seconds: (2 * 1024) / 16000 },
      reencodeFailed: false,
    });
    const out = await outputOf(output);
    const main = readOutput(out, 0).packets;
    const sub = readOutput(out, 1).packets;
    expect(main).toHaveLength(count);
    expect(sub).toHaveLength(count);
    for (let i = 0; i < count; i++) {
      const expected = BASE + Math.round((i * 1024 * 90_000) / 16000);
      expect(main[i]!.pts).toBe(expected);
      expect(sub[i]!.pts).toBe(expected);
    }
    for (const packets of [main, sub]) {
      expect(packets[1]!.data).toEqual(silentMonoAdtsFrame(8)!);
      expect(packets[200]!.data).toEqual(silentMonoAdtsFrame(8)!);
    }
  });

  test("複数の raw_data_block を持つフレームは 1 ブロックずつに分け、1024 サンプルずつ PTS を進める", async () => {
    const single = craftedDual();
    const multi = multiBlockFrame(single, 2);
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [{ pid: AUDIO, pts: BASE, data: concatBytes([multi, single]) }],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 3,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    const pts = [BASE, BASE + TICKS, BASE + 2 * TICKS];
    expect(main.map((p) => p.pts)).toEqual(pts);
    expect(sub.map((p) => p.pts)).toEqual(pts);
    expect(main).toHaveLength(3);
    expect(sub).toHaveLength(3);
    for (const packet of [...main, ...sub])
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        rawDataBlocks: 1,
        protectionAbsent: true,
        headerLength: 7,
        channelConfiguration: 1,
      });
    const expectedMulti = monoFrameList(multi);
    const expectedSingle = monoFrameList(single);
    expect(expectedMulti.main).toHaveLength(2);
    expect(expectedMulti.sub).toHaveLength(2);
    expect(expectedSingle.main).toHaveLength(1);
    for (const [i, expected] of [
      expectedMulti.main[0]!,
      expectedMulti.main[1]!,
      expectedSingle.main[0]!,
    ].entries()) {
      expect(main[i]!.data).toEqual(expected);
      expect(sub[i]!.data).toEqual(
        i < 2 ? expectedMulti.sub[i]! : expectedSingle.sub[0]!,
      );
    }
  });

  test("複数ブロックのフレームの PTS はブロックごとに進み、次の PES のフレームはその PES の PTS に合わせる", async () => {
    const single = craftedDual();
    const multi = multiBlockFrame(single, 2);
    const next = BASE + 5 * TICKS;
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          { pid: AUDIO, pts: BASE, data: multi },
          { pid: AUDIO, pts: next, data: single },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 3,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual([BASE, BASE + TICKS, next]);
    expect(sub.map((p) => p.pts)).toEqual([BASE, BASE + TICKS, next]);
    const expectedMulti = monoFrameList(multi);
    const expectedSingle = monoFrameList(single);
    expect(main.map((p) => p.data)).toEqual([
      expectedMulti.main[0]!,
      expectedMulti.main[1]!,
      expectedSingle.main[0]!,
    ]);
    expect(sub.map((p) => p.data)).toEqual([
      expectedMulti.sub[0]!,
      expectedMulti.sub[1]!,
      expectedSingle.sub[0]!,
    ]);
  });

  test("壊れた複数ブロックのフレームはブロックの数だけ無音のモノラルにする", async () => {
    const bad = multiBlockFrame(craftedDual(3, true), 2);
    const input = pPath(
      buildTs([[0x0f, AUDIO]], [{ pid: AUDIO, pts: BASE, data: bad }]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 2,
      dropped: { frames: 2, seconds: (2 * 1024) / 48000 },
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    expect(sub.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    for (const packets of [main, sub]) {
      for (const packet of packets) {
        expect(packet.data).toEqual(silentMonoAdtsFrame(3, 1)!);
        expect(parseAdtsHeader(packet.data)).toMatchObject({
          rawDataBlocks: 1,
          channelConfiguration: 1,
        });
      }
    }
  });

  test("末尾の複数ブロックのフレームが途中で切れていても、ブロックの数だけ無音のモノラルにする", async () => {
    const single = craftedDual();
    const multi = multiBlockFrame(single, 2);
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          {
            pid: AUDIO,
            pts: BASE,
            data: concatBytes([single, multi.subarray(0, multi.length - 10)]),
          },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 3,
      dropped: { frames: 2, seconds: (2 * 1024) / 48000 },
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    const pts = [BASE, BASE + TICKS, BASE + 2 * TICKS];
    expect(main.map((p) => p.pts)).toEqual(pts);
    expect(sub.map((p) => p.pts)).toEqual(pts);
    for (const packets of [main, sub]) {
      expect(packets[1]!.data).toEqual(silentMonoAdtsFrame(3, 1)!);
      expect(packets[2]!.data).toEqual(silentMonoAdtsFrame(3, 1)!);
    }
  });

  test("CPE (M/S) は再エンコードして 2 本の同じモノラルにする", async () => {
    const frame = msCpeAdts();
    const expected = silentMonoAdtsFrame(3)!;
    const input = pPath(
      buildTs([[0x0f, AUDIO]], [{ pid: AUDIO, pts: BASE, data: frame }]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 1,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0);
    const sub = readOutput(data, 1);
    expect(main.streams.audio).toEqual([MAIN_PID, SUB_PID]);
    expect(main.packets).toHaveLength(1);
    expect(sub.packets).toHaveLength(1);
    expect(main.packets[0]!.pts).toBe(BASE);
    expect(sub.packets[0]!.pts).toBe(BASE);
    expect(main.packets[0]!.data).toEqual(expected);
    expect(sub.packets[0]!.data).toEqual(expected);
    for (const packet of [main.packets[0]!, sub.packets[0]!])
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        channelConfiguration: 1,
        samplingFrequencyIndex: 3,
      });
  });

  test("96 kHz と、44.1 kHz・22.05 kHz の長い並びでも PTS がずれない", async () => {
    for (const [index, rate] of [
      [0, 96000],
      [4, 44100],
      [7, 22050],
    ] as const) {
      const frame = craftedDual(index);
      const count = 500;
      const data = new Uint8Array(frame.length * count);
      for (let i = 0; i < count; i++) data.set(frame, i * frame.length);
      const input = pPath(
        buildTs([[0x0f, AUDIO]], [{ pid: AUDIO, pts: BASE, data }]),
      );
      const output = outPath();
      const result = await splitDualMonoAudio(input, output, 0);
      expect(result, `${rate} Hz`).toMatchObject({
        kind: "split",
        frames: count,
      });
      if (result.kind !== "split") throw new Error(`${rate} Hz: not split`);
      expect(result.frames, `${rate} Hz`).toBe(count);
      const out = await outputOf(output);
      const main = readOutput(out, 0).packets;
      expect(main).toHaveLength(count);
      expect(parseAdtsHeader(main[0]!.data), `${rate} Hz`).toMatchObject({
        samplingFrequencyIndex: index,
        sampleRate: rate,
        channelConfiguration: 1,
      });
      expect(
        parseAdtsHeader(readOutput(out, 1).packets[0]!.data),
        `${rate} Hz`,
      ).toMatchObject({
        samplingFrequencyIndex: index,
        sampleRate: rate,
        channelConfiguration: 1,
      });
      for (let i = 0; i < count; i++) {
        const expected = BASE + Math.round((i * 1024 * 90_000) / rate);
        if (main[i]!.pts !== expected)
          throw new Error(
            `${rate} Hz frame ${i}: ${main[i]!.pts} != ${expected}`,
          );
      }
      expect(readOutput(out, 1).packets.map((p) => p.pts)).toEqual(
        main.map((p) => p.pts),
      );
    }
  });
});

describe("途中で PMT が変わっても", () => {
  test("副音声の ES が増えても、選んだ主音声の PID のまま途中の PES を捨てずに 2 本に写す", async () => {
    const frames = dualFrames();
    const sent = packetizePes(
      AUDIO,
      pes(0xc0, BASE, concatBytes([frames[0]!, frames[1]!])),
      0,
    );
    const half = Math.floor(sent.packets.length / PACKET / 2) * PACKET;
    const input = pPath(
      concatBytes([
        packetize(PID_PAT, patSection([[SERVICE, PMT_PID]])),
        packetize(PMT_PID, programMap(SERVICE, 0x1fff, [[0x0f, AUDIO]])),
        sent.packets.subarray(0, half),
        packetize(
          PMT_PID,
          programMap(SERVICE, 0x1fff, [
            [0x0f, AUDIO],
            [0x0f, AUDIO + 1],
          ]),
          1,
        ),
        sent.packets.subarray(half),
      ]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 2,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    expect(
      readOutput(await outputOf(output), 0).packets.map((p) => p.pts),
    ).toEqual([BASE, BASE + TICKS]);
  });

  test("選んだ音声が AAC でなくなったら unsupported にして出力を消す", async () => {
    const frames = dualFrames();
    const counters = new Map<number, number>();
    const put = (pts: number, data: Uint8Array) => {
      const sent = packetizePes(
        AUDIO,
        pes(0xc0, pts, data),
        counters.get(AUDIO) ?? 0,
      );
      counters.set(AUDIO, sent.counter);
      return sent.packets;
    };
    const input = pPath(
      concatBytes([
        packetize(PID_PAT, patSection([[SERVICE, PMT_PID]])),
        packetize(PMT_PID, programMap(SERVICE, 0x1fff, [[0x0f, AUDIO]])),
        put(BASE, frames[0]!),
        packetize(PMT_PID, programMap(SERVICE, 0x1fff, [[0x04, AUDIO]]), 1),
        put(BASE + TICKS, frames[1]!),
      ]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toMatchObject({
      kind: "unsupported",
    });
    expect(existsSync(output)).toBe(false);
  });
});

describe("ハイブリッド: config0 は無損失、CPE は再エンコード", () => {
  test("config0 → config2 → config0 の入れ替わりで PTS を連続にし、config0 は無損失のまま", async () => {
    const dual = craftedDual();
    const stereo = silentAac();
    const encoded = silentMonoAdtsFrame(3)!;
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          {
            pid: AUDIO,
            pts: BASE,
            data: concatBytes([dual, stereo, dual]),
          },
        ],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 3,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    const pts = [BASE, BASE + TICKS, BASE + 2 * TICKS];
    expect(main.map((p) => p.pts)).toEqual(pts);
    expect(sub.map((p) => p.pts)).toEqual(pts);
    const split = monoFrames(dual);
    expect(main.map((p) => p.data)).toEqual([split.main, encoded, split.main]);
    expect(sub.map((p) => p.data)).toEqual([split.sub, encoded, split.sub]);
    for (const packet of [...main, ...sub])
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        channelConfiguration: 1,
        samplingFrequencyIndex: 3,
        rawDataBlocks: 1,
      });
  });

  test("複数ブロックの config2 を 1 ブロックずつ再エンコードし、PTS を進める", async () => {
    const multi = multiBlockFrame(silentAac(), 2);
    const input = pPath(
      buildTs([[0x0f, AUDIO]], [{ pid: AUDIO, pts: BASE, data: multi }]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 2,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    const pts = [BASE, BASE + TICKS];
    expect(main.map((p) => p.pts)).toEqual(pts);
    expect(sub.map((p) => p.pts)).toEqual(pts);
    for (const packet of [...main, ...sub]) {
      expect(packet.data).toEqual(silentMonoAdtsFrame(3)!);
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        channelConfiguration: 1,
        rawDataBlocks: 1,
      });
    }
  });

  test("config2 の再エンコードに失敗したら、その区間を無音のモノラルにして数える", async () => {
    const dual = craftedDual();
    const stereo = silentAac();
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [
          {
            pid: AUDIO,
            pts: BASE,
            data: concatBytes([dual, stereo]),
          },
        ],
      ),
    );
    const output = outPath();
    config.ffmpeg = fakeFfmpegFail;
    try {
      expect(await splitDualMonoAudio(input, output, 0)).toEqual({
        kind: "split",
        path: output,
        frames: 2,
        dropped: { frames: 1, seconds: 1024 / 48000 },
        reencodeFailed: true,
      });
    } finally {
      config.ffmpeg = fakeFfmpeg;
    }
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    expect(sub.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    const split = monoFrames(dual);
    expect(main[0]!.data).toEqual(split.main);
    expect(sub[0]!.data).toEqual(split.sub);
    expect(main[1]!.data).toEqual(silentMonoAdtsFrame(3)!);
    expect(sub[1]!.data).toEqual(silentMonoAdtsFrame(3)!);
  });

  test("config2 の並びは PTS が続く間はまとめ、PTS が離れたら分けて再エンコードする", async () => {
    const stereo = silentAac();
    const log = join(dir, "fake-aac-calls.log");
    rmSync(log, { force: true });
    try {
      const contiguous = pPath(
        buildTs(
          [[0x0f, AUDIO]],
          [
            { pid: AUDIO, pts: BASE, data: stereo },
            { pid: AUDIO, pts: BASE + TICKS, data: stereo },
          ],
        ),
      );
      const out1 = outPath();
      expect(await splitDualMonoAudio(contiguous, out1, 0)).toEqual({
        kind: "split",
        path: out1,
        frames: 2,
        dropped: NO_DROPS,
        reencodeFailed: false,
      });
      expect((await Bun.file(log).text()).trim().split("\n")).toHaveLength(1);
      const gap = pPath(
        buildTs(
          [[0x0f, AUDIO]],
          [
            { pid: AUDIO, pts: BASE, data: stereo },
            { pid: AUDIO, pts: BASE + 5 * TICKS, data: stereo },
          ],
        ),
      );
      const out2 = outPath();
      expect(await splitDualMonoAudio(gap, out2, 0)).toEqual({
        kind: "split",
        path: out2,
        frames: 2,
        dropped: NO_DROPS,
        reencodeFailed: false,
      });
      expect((await Bun.file(log).text()).trim().split("\n")).toHaveLength(3);
      const data = await outputOf(out2);
      expect(readOutput(data, 0).packets.map((p) => p.pts)).toEqual([
        BASE,
        BASE + 5 * TICKS,
      ]);
    } finally {
      rmSync(log, { force: true });
    }
  });

  test("config0 の複数ブロックに 2SCE と CPE とモノラルが混ざっても、順に無損失・再エンコードする", async () => {
    const dual = craftedDual();
    const cpeRaw = msCpeAdts().subarray(7);
    const monoRaw = craftedMono().subarray(7);
    const mixed = multiBlockRaw([dual.subarray(7), cpeRaw, monoRaw]);
    const input = pPath(
      buildTs([[0x0f, AUDIO]], [{ pid: AUDIO, pts: BASE, data: mixed }]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 3,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    const pts = [BASE, BASE + TICKS, BASE + 2 * TICKS];
    expect(main.map((p) => p.pts)).toEqual(pts);
    expect(sub.map((p) => p.pts)).toEqual(pts);
    const split = monoFrames(dual);
    const mono = monoFrames(craftedMono());
    const encoded = silentMonoAdtsFrame(3)!;
    expect(main.map((p) => p.data)).toEqual([split.main, encoded, mono.main]);
    expect(sub.map((p) => p.data)).toEqual([split.sub, encoded, mono.sub]);
  });

  test("config0 のモノラル (1 つの SCE) は同じモノラルを 2 本に写す", async () => {
    const monoRaw = craftedMono().subarray(7);
    const mono = multiBlockRaw([monoRaw]);
    const input = pPath(
      buildTs([[0x0f, AUDIO]], [{ pid: AUDIO, pts: BASE, data: mono }]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 1,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    for (const stream of [0, 1]) {
      const packets = readOutput(data, stream).packets;
      expect(packets).toHaveLength(1);
      expect(packets[0]!.pts).toBe(BASE);
      expect(parseAdtsHeader(packets[0]!.data)).toMatchObject({
        channelConfiguration: 1,
        rawDataBlocks: 1,
      });
      expect(packets[0]!.data.subarray(7)).toEqual(monoRaw);
    }
  });

  test("ステレオ区間の一時ファイルを書けないときは I/O 失敗にして出力を消す", async () => {
    const stereo = silentAac();
    const input = pPath(
      buildTs([[0x0f, AUDIO]], [{ pid: AUDIO, pts: BASE, data: stereo }]),
    );
    const output = outPath();
    const blocker = `${output}.mono-in`;
    mkdirSync(blocker);
    try {
      expect(await splitDualMonoAudio(input, output, 0)).toMatchObject({
        kind: "unsupported",
        io: true,
      });
      expect(existsSync(output)).toBe(false);
    } finally {
      rmSync(blocker, { recursive: true, force: true });
    }
  });

  test("長いステレオ区間は上限で分けてエンコードする", async () => {
    const limit = stereoRunFrameLimit(48_000);
    const log = join(dir, "fake-aac-calls.log");
    rmSync(log, { force: true });
    const stereo = silentAac();
    const perPes = 50;
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        Array.from({ length: Math.ceil((limit + 1) / perPes) }, (_, i) => {
          const count = Math.min(perPes, limit + 1 - i * perPes);
          return {
            pid: AUDIO,
            pts: BASE + i * perPes * TICKS,
            data: concatBytes(Array.from({ length: count }, () => stereo)),
          };
        }),
      ),
    );
    const output = outPath();
    try {
      expect(await splitDualMonoAudio(input, output, 0)).toEqual({
        kind: "split",
        path: output,
        frames: limit + 1,
        dropped: NO_DROPS,
        reencodeFailed: false,
      });
      expect((await Bun.file(log).text()).trim().split("\n")).toHaveLength(2);
    } finally {
      rmSync(log, { force: true });
    }
  });

  test("複数ブロックのモノラル (config1) を 1 ブロックずつ 2 本の同じモノラルにする", async () => {
    const mono = craftedMono();
    const multi = multiBlockFrame(mono, 2);
    const input = pPath(
      buildTs([[0x0f, AUDIO]], [{ pid: AUDIO, pts: BASE, data: multi }]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 2,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    const expected = monoFrameList(multi);
    expect(main.map((p) => p.data)).toEqual(expected.main);
    expect(sub.map((p) => p.data)).toEqual(expected.sub);
    expect(main.map((p) => p.pts)).toEqual([BASE, BASE + TICKS]);
    for (const packet of [...main, ...sub])
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        channelConfiguration: 1,
        rawDataBlocks: 1,
      });
  });
});

describe("SBR の付いたデュアルモノ", () => {
  test("SCE ごとに SBR の FIL が付いた config0 を SBR ごと 2 本に分ける", async () => {
    const frame = craftedDualWithSbr();
    const input = pPath(
      buildTs([[0x0f, AUDIO]], [{ pid: AUDIO, pts: BASE, data: frame }]),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 1,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    const expected = monoFrames(frame);
    expect(main).toHaveLength(1);
    expect(sub).toHaveLength(1);
    expect(main[0]!.pts).toBe(BASE);
    expect(sub[0]!.pts).toBe(BASE);
    expect(main[0]!.data).toEqual(expected.main);
    expect(sub[0]!.data).toEqual(expected.sub);
    expect(main[0]!.data).not.toEqual(silentMonoAdtsFrame(3)!);
  });

  test("SBR の置き方が不正な config0 は無音のモノラル 2 本に置き換える", async () => {
    for (const placement of ["before", "duplicate"] as const) {
      const frame = craftedDualWithSbr(3, placement);
      const input = pPath(
        buildTs([[0x0f, AUDIO]], [{ pid: AUDIO, pts: BASE, data: frame }]),
      );
      const output = outPath();
      expect(await splitDualMonoAudio(input, output, 0), placement).toEqual({
        kind: "split",
        path: output,
        frames: 1,
        dropped: { frames: 1, seconds: 1024 / 48000 },
        reencodeFailed: false,
      });
      const data = await outputOf(output);
      for (const track of [0, 1]) {
        const packets = readOutput(data, track).packets;
        expect(packets, placement).toHaveLength(1);
        expect(packets[0]!.pts, placement).toBe(BASE);
        expect(packets[0]!.data, placement).toEqual(silentMonoAdtsFrame(3)!);
      }
    }
  });
});

const ffmpeg = Bun.which("ffmpeg");
const ffprobe = Bun.which("ffprobe");
test.skipIf(ffmpeg === null || ffprobe === null)(
  "本物の ffmpeg: 0〜12 の全周波数のデュアルモノを 2 本のモノラル AAC に写し、写してデコードできる",
  async () => {
    config.ffmpeg = ffmpeg!;
    for (const [index, rate] of [
      [0, 96000],
      [1, 88200],
      [2, 64000],
      [3, 48000],
      [4, 44100],
      [5, 32000],
      [6, 24000],
      [7, 22050],
      [8, 16000],
      [9, 12000],
      [10, 11025],
      [11, 8000],
      [12, 7350],
    ] as const) {
      const frame = craftedDual(index);
      const bad = craftedDual(index, true);
      const input = pPath(
        buildTs(
          [[0x0f, AUDIO]],
          [
            {
              pid: AUDIO,
              pts: BASE,
              data: concatBytes([frame, bad, frame]),
            },
          ],
        ),
      );
      const output = outPath();
      expect(
        await splitDualMonoAudio(input, output, 0),
        `${rate} Hz`,
      ).toMatchObject({
        kind: "split",
        frames: 3,
        dropped: { frames: 1, seconds: 1024 / rate },
        reencodeFailed: false,
      });
      const mkv = `${output}.mkv`;
      const copied = Bun.spawnSync([
        ffmpeg!,
        "-v",
        "error",
        "-i",
        output,
        "-map",
        "0:a",
        "-c",
        "copy",
        "-f",
        "matroska",
        mkv,
      ]);
      if (copied.exitCode !== 0) console.error(copied.stderr.toString());
      expect(copied.exitCode, `${rate} Hz copy`).toBe(0);
      const probed = Bun.spawnSync([
        ffprobe!,
        "-v",
        "error",
        "-show_entries",
        "stream=codec_name,sample_rate,channels",
        "-of",
        "json",
        mkv,
      ]);
      if (probed.exitCode !== 0) console.error(probed.stderr.toString());
      expect(probed.exitCode, `${rate} Hz probe`).toBe(0);
      const streams = (
        JSON.parse(probed.stdout.toString()) as {
          streams: {
            codec_name: string;
            sample_rate: string;
            channels: number;
          }[];
        }
      ).streams;
      expect(streams, `${rate} Hz`).toHaveLength(2);
      for (const stream of streams)
        expect(stream).toMatchObject({
          codec_name: "aac",
          sample_rate: String(rate),
          channels: 1,
        });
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
      expect(decoded.exitCode, `${rate} Hz decode`).toBe(0);
      const pcmPath = `${mkv}.pcm`;
      const pcmOut = Bun.spawnSync([
        ffmpeg!,
        "-v",
        "error",
        "-i",
        mkv,
        "-map",
        "0:a:0",
        "-f",
        "s16le",
        pcmPath,
      ]);
      if (pcmOut.exitCode !== 0) console.error(pcmOut.stderr.toString());
      expect(pcmOut.exitCode, `${rate} Hz pcm`).toBe(0);
      const pcm = new Int16Array(await Bun.file(pcmPath).arrayBuffer());
      expect(pcm.length, `${rate} Hz samples`).toBeGreaterThanOrEqual(3 * 1024);
      let max = 0;
      for (let at = 0; at < pcm.length; at++)
        max = Math.max(max, Math.abs(pcm[at]!));
      expect(max, `${rate} Hz silence`).toBeLessThanOrEqual(1);
    }
    config.ffmpeg = fakeFfmpeg;
  },
  120_000,
);

test.skipIf(ffmpeg === null || ffprobe === null)(
  "本物の ffmpeg: デュアルモノから写した 2 本のモノラル AAC は、どちらもデコードできる",
  async () => {
    config.ffmpeg = ffmpeg!;
    const frames = dualFrames();
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        frames.map((data, i) => ({
          pid: AUDIO,
          pts: BASE + i * TICKS,
          data,
        })),
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: frames.length,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const mkv = `${output}.mkv`;
    const copied = Bun.spawnSync([
      ffmpeg!,
      "-v",
      "error",
      "-i",
      output,
      "-map",
      "0:a",
      "-c",
      "copy",
      "-f",
      "matroska",
      mkv,
    ]);
    if (copied.exitCode !== 0) console.error(copied.stderr.toString());
    expect(copied.exitCode).toBe(0);
    const probed = Bun.spawnSync([
      ffprobe!,
      "-v",
      "error",
      "-show_entries",
      "stream=codec_name,channels",
      "-of",
      "json",
      mkv,
    ]);
    if (probed.exitCode !== 0) console.error(probed.stderr.toString());
    expect(probed.exitCode).toBe(0);
    const streams = (
      JSON.parse(probed.stdout.toString()) as {
        streams: { codec_name: string; channels: number }[];
      }
    ).streams;
    expect(streams).toHaveLength(2);
    for (const stream of streams)
      expect(stream).toMatchObject({ codec_name: "aac", channels: 1 });
    for (const stream of ["0:a:0", "0:a:1"]) {
      const pcmPath = `${output}.${stream}.pcm`;
      const pcmOut = Bun.spawnSync([
        ffmpeg!,
        "-v",
        "error",
        "-i",
        mkv,
        "-map",
        stream,
        "-f",
        "s16le",
        pcmPath,
      ]);
      if (pcmOut.exitCode !== 0) console.error(pcmOut.stderr.toString());
      expect(pcmOut.exitCode, stream).toBe(0);
      const pcm = new Int16Array(await Bun.file(pcmPath).arrayBuffer());
      expect(pcm.length, stream).toBeGreaterThanOrEqual(frames.length * 1024);
    }
    config.ffmpeg = fakeFfmpeg;
  },
  120_000,
);

test.skipIf(ffmpeg === null || ffprobe === null)(
  "本物の ffmpeg: 複数ブロックのデュアルモノを 1 ブロックずつにした 2 本のモノラル AAC を Matroska に写してデコードできる",
  async () => {
    config.ffmpeg = ffmpeg!;
    const multi = multiBlockFrame(craftedDual(), 2);
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [{ pid: AUDIO, pts: BASE, data: concatBytes([multi, multi]) }],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 4,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    for (const index of [0, 1]) {
      const packets = readOutput(data, index).packets;
      expect(packets).toHaveLength(4);
      for (const packet of packets)
        expect(parseAdtsHeader(packet.data)).toMatchObject({
          rawDataBlocks: 1,
          channelConfiguration: 1,
        });
    }
    const mkv = `${output}.mkv`;
    const copied = Bun.spawnSync([
      ffmpeg!,
      "-v",
      "error",
      "-i",
      output,
      "-map",
      "0:a",
      "-c",
      "copy",
      "-f",
      "matroska",
      mkv,
    ]);
    if (copied.exitCode !== 0) console.error(copied.stderr.toString());
    expect(copied.exitCode).toBe(0);
    const probed = Bun.spawnSync([
      ffprobe!,
      "-v",
      "error",
      "-show_entries",
      "stream=codec_name,channels",
      "-of",
      "json",
      mkv,
    ]);
    if (probed.exitCode !== 0) console.error(probed.stderr.toString());
    expect(probed.exitCode).toBe(0);
    const streams = (
      JSON.parse(probed.stdout.toString()) as {
        streams: { codec_name: string; channels: number }[];
      }
    ).streams;
    expect(streams).toHaveLength(2);
    for (const stream of streams)
      expect(stream).toMatchObject({ codec_name: "aac", channels: 1 });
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
    config.ffmpeg = fakeFfmpeg;
  },
  120_000,
);

test.skipIf(ffmpeg === null || ffprobe === null)(
  "本物の ffmpeg: config2 のステレオ区間をモノラルに再エンコードし、config0 の無損失なフレームと 2 本のモノラルトラックにまとめる",
  async () => {
    config.ffmpeg = ffmpeg!;
    const dual = craftedDual();
    const stereo = silentAac();
    const input = pPath(
      buildTs(
        [[0x0f, AUDIO]],
        [{ pid: AUDIO, pts: BASE, data: concatBytes([dual, stereo, dual]) }],
      ),
    );
    const output = outPath();
    expect(await splitDualMonoAudio(input, output, 0)).toEqual({
      kind: "split",
      path: output,
      frames: 3,
      dropped: NO_DROPS,
      reencodeFailed: false,
    });
    const data = await outputOf(output);
    const main = readOutput(data, 0).packets;
    const sub = readOutput(data, 1).packets;
    const split = monoFrames(dual);
    expect(main[0]!.data).toEqual(split.main);
    expect(sub[0]!.data).toEqual(split.sub);
    expect(main[2]!.data).toEqual(split.main);
    expect(sub[2]!.data).toEqual(split.sub);
    for (const packet of [...main, ...sub])
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        channelConfiguration: 1,
        rawDataBlocks: 1,
      });
    const mkv = `${output}.mkv`;
    const copied = Bun.spawnSync([
      ffmpeg!,
      "-v",
      "error",
      "-i",
      output,
      "-map",
      "0:a",
      "-c",
      "copy",
      "-f",
      "matroska",
      mkv,
    ]);
    if (copied.exitCode !== 0) console.error(copied.stderr.toString());
    expect(copied.exitCode).toBe(0);
    const probed = Bun.spawnSync([
      ffprobe!,
      "-v",
      "error",
      "-show_entries",
      "stream=codec_name,channels",
      "-of",
      "json",
      mkv,
    ]);
    if (probed.exitCode !== 0) console.error(probed.stderr.toString());
    expect(probed.exitCode).toBe(0);
    const streams = (
      JSON.parse(probed.stdout.toString()) as {
        streams: { codec_name: string; channels: number }[];
      }
    ).streams;
    expect(streams).toHaveLength(2);
    for (const stream of streams)
      expect(stream).toMatchObject({ codec_name: "aac", channels: 1 });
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
    config.ffmpeg = fakeFfmpeg;
  },
  120_000,
);
