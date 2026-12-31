import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  parseAdtsHeader,
  repackDualMonoAdtsAsStereo,
  splitAdtsBlocks,
  splitDualMonoAdtsMonoFrames,
} from "@danything/arib/aac";
import {
  silentMonoAdtsFrame,
  silentStereoAdtsFrame,
} from "@danything/arib/aac-silence";
import { withCrc } from "@danything/arib/audio-test-fixtures";
import {
  outputOf,
  packetTimes,
  probeStreams,
  readPes,
} from "./audio-test-support";
import { concatBytes } from "@danything/arib/bytes";
import { CLOCK, WRAP } from "@danything/arib/pes";
import {
  RecordingAdtsSplitter,
  RecordingPesDemuxer,
} from "@danything/arib/pes-recording";
import { PACKET, PID_PAT } from "@danything/arib/psi";
import { packetize, patSection, programMap } from "@danything/arib/synth";
import {
  AUDIO_TICKS,
  Bits,
  FRAME_TICKS,
  mpeg2Frame,
  packetizePes,
  pes,
  silentAac,
} from "@danything/arib/synth-av";

import { chapterArgs, probeLiveAudio, probeVideo } from "./cm";
import { config } from "./config";
import {
  type AudioEs,
  findLateAudio,
  lateOffset,
  scanAudioEs,
} from "./late-audio";
import { copyLateAudio, LATE_PID, LATE_SUB_PID } from "./late-audio-copy";

const SERVICE = 1024;
const PMT_PID = 0x1f0;
const VIDEO_PID = 0x100;
const MAIN_PID = 0x110;
const SUB_PID = 0x111;
/** 時刻の始まり (90kHz)。放送の PTS は 0 から始まらない */
const BASE = 10 * CLOCK;

const dir = mkdtempSync(join(tmpdir(), "denpa-late-copy-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;

function tempPath(name: string, ext = "ts"): string {
  files++;
  return join(dir, `${name}-${files}.${ext}`);
}

/** 中身の違う AAC-LC のフレーム (global_gain を変える。max_sfb=0 なのでデコードしても無音) */
function variantAac(gain: number): Uint8Array {
  const frame = silentAac();
  frame[8] = 100 + (gain % 100);
  return frame;
}

/** ARIB デュアルモノ (channel_configuration = 0、SCE 2 つ) のフレーム */
function dualFrame(gain = 100): Uint8Array {
  const bits = new Bits();
  for (let tag = 0; tag < 2; tag++) {
    bits.put(0, 3);
    bits.put(tag, 4);
    bits.put(100 + gain, 8);
    bits.put(0, 1);
    bits.put(0, 2);
    bits.put(0, 1);
    bits.put(0, 6);
    bits.put(0, 1);
    bits.put(0, 3);
  }
  bits.put(7, 3);
  const payload = bits.bytes();
  const head = new Bits();
  head.put(0xfff, 12);
  head.put(0, 1);
  head.put(0, 2);
  head.put(1, 1);
  head.put(1, 2);
  head.put(3, 4);
  head.put(0, 1);
  head.put(0, 3); // channel_configuration = 0
  head.put(0, 4);
  head.put(7 + payload.length, 13);
  head.put(0x7ff, 11);
  head.put(0, 2);
  return concatBytes([head.bytes(), payload]);
}

/** ADTS の同期と長さは読めるが、ヘッダが壊れていて `parseAdtsHeader` が null になるフレーム */
function invalidAdtsFrame(length = 8): Uint8Array {
  const bits = new Bits();
  bits.put(0xfff, 12);
  bits.put(0, 1);
  bits.put(0, 2);
  bits.put(1, 1);
  bits.put(1, 2);
  bits.put(15, 4); // 未定義の sampling_frequency_index
  bits.put(0, 1);
  bits.put(2, 3);
  bits.put(0, 4);
  bits.put(length, 13);
  bits.put(0x7ff, 11);
  bits.put(0, 2);
  const head = bits.bytes();
  const out = new Uint8Array(Math.max(length, head.length));
  out.set(head.subarray(0, Math.min(head.length, out.length)));
  return out;
}

/** 複数の raw_data_block を持つ ADTS フレーム (CRC なし) */
function multiBlockAdts(
  payloads: readonly Uint8Array[],
  channelConfiguration: number,
): Uint8Array {
  const payload = concatBytes(payloads);
  const bits = new Bits();
  bits.put(0xfff, 12);
  bits.put(0, 1);
  bits.put(0, 2);
  bits.put(1, 1); // protection_absent
  bits.put(1, 2); // AAC-LC
  bits.put(3, 4); // 48 kHz
  bits.put(0, 1);
  bits.put(channelConfiguration, 3);
  bits.put(0, 4);
  bits.put(7 + payload.length, 13);
  bits.put(0x7ff, 11);
  bits.put(payloads.length - 1, 2);
  return concatBytes([bits.bytes(), payload]);
}

function payloadOf(frame: Uint8Array): Uint8Array {
  const header = parseAdtsHeader(frame);
  if (header === null) throw new Error("ADTS のヘッダを読めない");
  return frame.subarray(header.headerLength);
}

/** 偽 ffmpeg。入力の音声フレームと同じ数 + 1 のモノラル無音 ADTS を返す (`mono-aac` が先頭を捨てる) */
function makeFakeMonoFfmpeg(): { ffmpeg: string; calls: string } {
  const root = join(import.meta.dir, "../../..");
  const calls = join(dir, `fake-ffmpeg-calls-${files++}.log`);
  const script = join(dir, `fake-ffmpeg-${files++}.ts`);
  const source = `
{
  const { appendFileSync } = await import("node:fs");
  appendFileSync(${JSON.stringify(calls)}, "call\\n");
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
  writeFileSync(script, `#!${process.execPath}\n${source}`);
  chmodSync(script, 0o755);
  return { ffmpeg: script, calls };
}

function putPes(
  parts: Uint8Array[],
  counters: Map<number, number>,
  pid: number,
  data: Uint8Array,
  pcr: number | null = null,
): void {
  const sent = packetizePes(pid, data, counters.get(pid) ?? 0, pcr);
  counters.set(pid, sent.counter);
  parts.push(sent.packets);
}

/** 途中から現れる AAC の PES を持つ TS。1 つの PES に 2 フレーム、PES をまたぐフレーム、CRC 付きを含む */
function unitSource() {
  const t0 = BASE + 20 * CLOCK;
  const frames = [
    variantAac(1),
    withCrc(variantAac(2)),
    variantAac(3),
    withCrc(variantAac(4)),
  ];
  const counters = new Map<number, number>();
  const parts: Uint8Array[] = [];
  const map = (): [number, number][] => [
    [0x02, VIDEO_PID],
    [0x0f, SUB_PID],
  ];
  parts.push(
    packetize(PID_PAT, patSection([[SERVICE, PMT_PID]]), 0),
    packetize(PMT_PID, programMap(SERVICE, VIDEO_PID, map()), 0),
  );
  putPes(
    parts,
    counters,
    VIDEO_PID,
    pes(0xe0, BASE + 19 * CLOCK, mpeg2Frame(0)),
  );
  // 最初の音声 PES の手前の PAT。`scanAudioEs` はここを読み始める位置にする
  parts.push(
    packetize(PID_PAT, patSection([[SERVICE, PMT_PID]]), 1),
    packetize(PMT_PID, programMap(SERVICE, VIDEO_PID, map()), 1),
  );
  putPes(
    parts,
    counters,
    SUB_PID,
    pes(0xc0, t0, concatBytes([frames[0]!, frames[1]!])),
  );
  putPes(
    parts,
    counters,
    SUB_PID,
    pes(0xc0, t0 + 2 * AUDIO_TICKS, frames[2]!.subarray(0, 100)),
  );
  putPes(
    parts,
    counters,
    SUB_PID,
    pes(
      0xc0,
      t0 + 5 * AUDIO_TICKS,
      concatBytes([frames[2]!.subarray(100), frames[3]!]),
    ),
  );
  const path = tempPath("unit");
  writeFileSync(path, concatBytes(parts));
  return { path, frames, t0 };
}

/** 1 つの PES だけの TS */
function singleSource(t0: number, data: Uint8Array) {
  const counters = new Map<number, number>();
  const parts: Uint8Array[] = [
    packetize(PID_PAT, patSection([[SERVICE, PMT_PID]])),
    packetize(PMT_PID, programMap(SERVICE, 0x1fff, [[0x0f, SUB_PID]])),
  ];
  putPes(parts, counters, SUB_PID, pes(0xc0, t0, data));
  const path = tempPath("single");
  writeFileSync(path, concatBytes(parts));
  return path;
}

async function findEs(path: string): Promise<AudioEs> {
  const found = (await scanAudioEs(path)).found.find(
    (audio) => audio.pid === SUB_PID,
  );
  if (found === undefined) throw new Error("対象の音声が見つからない");
  return found;
}

describe("途中から現れる AAC を音声だけの TS に写す", () => {
  test("フレームのバイト列と CRC ヘッダを変えず、時刻を本編の物差しに移す", async () => {
    const source = unitSource();
    const es = await findEs(source.path);
    expect(es.resume).toBeGreaterThan(0);
    expect(es.first).toBe(source.t0);

    const out = tempPath("late");
    const offset = lateOffset(es, BASE / CLOCK, 0);
    expect(await copyLateAudio(source.path, es, offset, out)).toEqual({
      path: out,
      frames: 4,
      tracks: 1,
      reencodeFailed: false,
      replacedAll: false,
    });
    const data = await outputOf(out);
    expect(data.length % PACKET).toBe(0);
    const { streams, packets } = readPes(data);
    expect(streams.audio).toEqual([LATE_PID]);
    expect(packets.map((packet) => packet.data)).toEqual(source.frames);
    expect(parseAdtsHeader(packets[1]!.data)).toMatchObject({
      protectionAbsent: false,
      headerLength: 9,
    });
    expect(parseAdtsHeader(packets[3]!.data)).toMatchObject({
      protectionAbsent: false,
      headerLength: 9,
    });
    const first = 20 * CLOCK;
    expect(packets.map((packet) => packet.pts)).toEqual([
      first,
      first + AUDIO_TICKS,
      first + 2 * AUDIO_TICKS,
      first + 5 * AUDIO_TICKS,
    ]);

    // 本編の 0 秒より手前になるフレームは書かず、残りは時刻を保つ
    const dropOut = tempPath("drop");
    const dropOffset = -(source.t0 + 1000) / CLOCK;
    expect(await copyLateAudio(source.path, es, dropOffset, dropOut)).toEqual({
      path: dropOut,
      frames: 3,
      tracks: 1,
      reencodeFailed: false,
      replacedAll: false,
    });
    const dropped = readPes(await outputOf(dropOut)).packets;
    expect(dropped.map((packet) => packet.data)).toEqual(
      source.frames.slice(1),
    );
    expect(dropped.map((packet) => packet.pts)).toEqual([
      AUDIO_TICKS - 1000,
      2 * AUDIO_TICKS - 1000,
      5 * AUDIO_TICKS - 1000,
    ]);
  });

  test("録画の途中で PTS が 1 周していても、本編の物差しの時刻になる", async () => {
    const t0 = 5 * CLOCK;
    const frame = variantAac(7);
    const path = singleSource(t0, frame);
    const es = await findEs(path);
    const formatStart = (WRAP - 10 * CLOCK) / CLOCK;
    const offset = lateOffset(es, formatStart, 0);
    const out = tempPath("wrap");
    expect(await copyLateAudio(path, es, offset, out)).toEqual({
      path: out,
      frames: 1,
      tracks: 1,
      reencodeFailed: false,
      replacedAll: false,
    });
    expect(readPes(await outputOf(out)).packets[0]!.pts).toBe(15 * CLOCK);
  });

  test("途中から現れるデュアルモノは 2 本のモノラルに分けて写す", async () => {
    const t0 = BASE + 20 * CLOCK;
    const frames = [dualFrame(0), dualFrame(1)];
    const path = singleSource(t0, concatBytes(frames));
    const es = await findEs(path);
    const out = tempPath("late-dual");
    const offset = lateOffset(es, BASE / CLOCK, 0);
    expect(await copyLateAudio(path, es, offset, out)).toEqual({
      path: out,
      frames: 2,
      tracks: 2,
      reencodeFailed: false,
      replacedAll: false,
    });
    const data = await outputOf(out);
    const main = readPes(data, 0);
    const sub = readPes(data, 1);
    expect(main.streams.audio).toEqual([LATE_PID, LATE_SUB_PID]);
    expect(main.packets).toHaveLength(2);
    expect(sub.packets).toHaveLength(2);
    const expected = frames.map((frame) => {
      const split = splitDualMonoAdtsMonoFrames(frame);
      if (split.kind !== "split") throw new Error("分けられない");
      return split;
    });
    expect(main.packets.map((packet) => packet.data)).toEqual(
      expected.map((split) => split.main[0]!),
    );
    expect(sub.packets.map((packet) => packet.data)).toEqual(
      expected.map((split) => split.sub[0]!),
    );
    for (const packet of [...main.packets, ...sub.packets])
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        samplingFrequencyIndex: 3,
        channelConfiguration: 1,
        rawDataBlocks: 1,
      });
    expect(main.packets.map((p) => p.pts)).toEqual([
      20 * CLOCK,
      20 * CLOCK + AUDIO_TICKS,
    ]);
    expect(sub.packets.map((p) => p.pts)).toEqual(
      main.packets.map((p) => p.pts),
    );
  });

  test("番組表がデュアルモノのときは、最初のフレームから 2 本のモノラルに分け、ステレオ区間はモノラルに下げる", async () => {
    const saved = config.ffmpeg;
    const fake = makeFakeMonoFfmpeg();
    config.ffmpeg = fake.ffmpeg;
    try {
      const t0 = BASE + 20 * CLOCK;
      const frames = [dualFrame(0), silentAac(), dualFrame(1)];
      const path = singleSource(t0, concatBytes(frames));
      const es = await findEs(path);
      const out = tempPath("late-dual-mixed");
      const offset = lateOffset(es, BASE / CLOCK, 0);
      expect(
        await copyLateAudio(path, es, offset, out, undefined, {
          dualMono: true,
        }),
      ).toEqual({
        path: out,
        frames: 3,
        tracks: 2,
        reencodeFailed: false,
        replacedAll: false,
      });
      expect(readFileSync(fake.calls, "utf8")).toBe("call\n");
      const data = await outputOf(out);
      const main = readPes(data, 0);
      const sub = readPes(data, 1);
      expect(main.packets).toHaveLength(3);
      expect(sub.packets).toHaveLength(3);
      // ステレオのフレーム (CPE) はモノラルに再エンコードし、同じ音を 2 本とも書く
      const silence = silentMonoAdtsFrame(3, 1)!;
      for (const packet of [main.packets[1]!, sub.packets[1]!]) {
        expect(parseAdtsHeader(packet.data)).toMatchObject({
          channelConfiguration: 1,
          rawDataBlocks: 1,
        });
        expect(packet.data).toEqual(silence);
      }
      expect(main.packets[1]!.data).toEqual(sub.packets[1]!.data);
      expect(main.packets.map((p) => p.pts)).toEqual([
        20 * CLOCK,
        20 * CLOCK + AUDIO_TICKS,
        20 * CLOCK + 2 * AUDIO_TICKS,
      ]);
    } finally {
      config.ffmpeg = saved;
    }
  });

  test("デュアルモノのステレオ区間を変換できなければ無音の 2 本にする", async () => {
    const saved = config.ffmpeg;
    config.ffmpeg = "/nonexistent/ffmpeg";
    try {
      const t0 = BASE + 20 * CLOCK;
      const frames = [dualFrame(0), silentAac(), dualFrame(1)];
      const path = singleSource(t0, concatBytes(frames));
      const es = await findEs(path);
      const out = tempPath("late-dual-stereo-fail");
      const offset = lateOffset(es, BASE / CLOCK, 0);
      expect(
        await copyLateAudio(path, es, offset, out, undefined, {
          dualMono: true,
        }),
      ).toEqual({
        path: out,
        frames: 3,
        tracks: 2,
        reencodeFailed: true,
        replacedAll: false,
      });
      const data = await outputOf(out);
      const main = readPes(data, 0);
      const sub = readPes(data, 1);
      expect(main.packets).toHaveLength(3);
      expect(sub.packets).toHaveLength(3);
      const silence = silentMonoAdtsFrame(3, 1)!;
      expect(main.packets[1]!.data).toEqual(silence);
      expect(sub.packets[1]!.data).toEqual(silence);
      expect(existsSync(`${out}.stereo`)).toBe(false);
    } finally {
      config.ffmpeg = saved;
    }
  });

  test("壊れたデュアルモノのフレームは 2 本ともモノラルの無音にする", async () => {
    const t0 = BASE + 20 * CLOCK;
    const good = dualFrame(0);
    const broken = new Uint8Array(good);
    broken.fill(0, 7);
    const path = singleSource(t0, concatBytes([good, broken]));
    const es = await findEs(path);
    const out = tempPath("late-dual-broken");
    const offset = lateOffset(es, BASE / CLOCK, 0);
    expect(
      await copyLateAudio(path, es, offset, out, undefined, {
        dualMono: true,
      }),
    ).toEqual({
      path: out,
      frames: 2,
      tracks: 2,
      reencodeFailed: false,
      replacedAll: false,
    });
    const data = await outputOf(out);
    const main = readPes(data, 0);
    const sub = readPes(data, 1);
    expect(main.packets).toHaveLength(2);
    expect(sub.packets).toHaveLength(2);
    expect(main.packets[1]!.data).toEqual(sub.packets[1]!.data);
    for (const packet of [main.packets[1]!, sub.packets[1]!])
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        channelConfiguration: 1,
        rawDataBlocks: 1,
      });
  });

  test("config0 の壊れたフレームだけを写すと、無音への置き換えとして replacedAll を立てる", async () => {
    const t0 = BASE + 20 * CLOCK;
    const broken = dualFrame(0);
    broken.fill(0xff, 7);
    const path = singleSource(t0, broken);
    const es = await findEs(path);
    const out = tempPath("late-single-corrupt");
    const offset = lateOffset(es, BASE / CLOCK, 0);
    expect(await copyLateAudio(path, es, offset, out)).toEqual({
      path: out,
      frames: 1,
      tracks: 1,
      reencodeFailed: false,
      replacedAll: true,
    });
    const packets = readPes(await outputOf(out)).packets;
    expect(packets).toHaveLength(1);
    expect(packets[0]!.data).toEqual(silentStereoAdtsFrame(3, 1)!);
  });

  test("デュアルモノの壊れたフレームだけを写すと、再エンコード失敗ではない無音への置き換えとして replacedAll を立てる", async () => {
    const t0 = BASE + 20 * CLOCK;
    const broken = dualFrame(0);
    broken.fill(0xff, 7);
    const path = singleSource(t0, broken);
    const es = await findEs(path);
    const out = tempPath("late-dual-corrupt");
    const offset = lateOffset(es, BASE / CLOCK, 0);
    expect(
      await copyLateAudio(path, es, offset, out, undefined, { dualMono: true }),
    ).toEqual({
      path: out,
      frames: 1,
      tracks: 2,
      reencodeFailed: false,
      replacedAll: true,
    });
    const data = await outputOf(out);
    const main = readPes(data, 0);
    const sub = readPes(data, 1);
    const silence = silentMonoAdtsFrame(3, 1)!;
    expect(main.packets).toHaveLength(1);
    expect(sub.packets).toHaveLength(1);
    expect(main.packets[0]!.data).toEqual(silence);
    expect(sub.packets[0]!.data).toEqual(silence);
  });

  test("デュアルモノのステレオ区間だけを再エンコードできずすべて無音にしたときは replacedAll も立てる", async () => {
    const saved = config.ffmpeg;
    config.ffmpeg = "/nonexistent/ffmpeg";
    try {
      const t0 = BASE + 20 * CLOCK;
      const path = singleSource(t0, silentAac());
      const es = await findEs(path);
      const out = tempPath("late-dual-stereo-all-fail");
      const offset = lateOffset(es, BASE / CLOCK, 0);
      expect(
        await copyLateAudio(path, es, offset, out, undefined, {
          dualMono: true,
        }),
      ).toEqual({
        path: out,
        frames: 1,
        tracks: 2,
        reencodeFailed: true,
        replacedAll: true,
      });
    } finally {
      config.ffmpeg = saved;
    }
  });

  test("中止・TS でないファイル・フレームの無い TS は null を返し、書きかけを残さない", async () => {
    const source = unitSource();
    const es = await findEs(source.path);
    const controller = new AbortController();
    controller.abort();
    const noise = tempPath("noise");
    writeFileSync(noise, new Uint8Array(PACKET * 10).fill(0x11));
    const empty = singleSource(BASE, new Uint8Array(0));
    const cases: [string, string, AudioEs, number, AbortSignal?][] = [
      ["abort", source.path, es, 0, controller.signal],
      ["noise", noise, es, 0],
      ["empty", empty, { ...es, pid: SUB_PID }, 0],
    ];
    for (const [name, path, audio, offset, signal] of cases) {
      const out = tempPath(name);
      expect(
        await copyLateAudio(path, audio, offset, out, signal),
        name,
      ).toBeNull();
      expect(existsSync(out), name).toBe(false);
    }
    // 検証で断るときも、前に残っていた書きかけを消す
    const stale = tempPath("stale");
    writeFileSync(stale, "x");
    expect(await copyLateAudio(noise, { ...es, pid: -1 }, 0, stale)).toBeNull();
    expect(existsSync(stale)).toBe(false);
  });

  test("ADTS ヘッダを読めないゴミは写さず、モードを決めず、replacedAll も正しくする", async () => {
    const t0 = BASE + 20 * CLOCK;
    const garbage = invalidAdtsFrame();
    const good = variantAac(9);
    const normalPath = singleSource(t0, concatBytes([garbage, good]));
    const normalEs = await findEs(normalPath);
    const normalOut = tempPath("late-garbage-single");
    expect(
      await copyLateAudio(
        normalPath,
        normalEs,
        lateOffset(normalEs, BASE / CLOCK, 0),
        normalOut,
      ),
    ).toEqual({
      path: normalOut,
      frames: 1,
      tracks: 1,
      reencodeFailed: false,
      replacedAll: false,
    });
    const normalPackets = readPes(await outputOf(normalOut)).packets;
    expect(normalPackets).toHaveLength(1);
    expect(normalPackets[0]!.pts).toBe(20 * CLOCK + AUDIO_TICKS);
    expect(normalPackets[0]!.data).toEqual(good);

    const dual = dualFrame(0);
    const dualPath = singleSource(t0, concatBytes([garbage, dual]));
    const dualEs = await findEs(dualPath);
    const dualOut = tempPath("late-garbage-dual");
    expect(
      await copyLateAudio(
        dualPath,
        dualEs,
        lateOffset(dualEs, BASE / CLOCK, 0),
        dualOut,
      ),
    ).toEqual({
      path: dualOut,
      frames: 1,
      tracks: 2,
      reencodeFailed: false,
      replacedAll: false,
    });
    const dualData = await outputOf(dualOut);
    const split = splitDualMonoAdtsMonoFrames(dual);
    if (split.kind !== "split") throw new Error("分けられない");
    expect(readPes(dualData, 0).packets.map((p) => p.data)).toEqual(split.main);
    expect(readPes(dualData, 1).packets.map((p) => p.data)).toEqual(split.sub);
    expect(readPes(dualData, 0).packets.map((p) => p.pts)).toEqual([
      20 * CLOCK + AUDIO_TICKS,
    ]);

    const broken = dualFrame(0);
    broken.fill(0xff, 7);
    const brokenPath = singleSource(t0, concatBytes([garbage, broken]));
    const brokenEs = await findEs(brokenPath);
    const brokenOut = tempPath("late-garbage-broken");
    expect(
      await copyLateAudio(
        brokenPath,
        brokenEs,
        lateOffset(brokenEs, BASE / CLOCK, 0),
        brokenOut,
      ),
    ).toEqual({
      path: brokenOut,
      frames: 1,
      tracks: 1,
      reencodeFailed: false,
      replacedAll: true,
    });
    expect(readPes(await outputOf(brokenOut)).packets[0]!.data).toEqual(
      silentStereoAdtsFrame(3, 1)!,
    );
  });

  test("複数ブロックのステレオと config0 は 1 ブロックずつに分け、PTS を進める", async () => {
    const t0 = BASE + 20 * CLOCK;
    const stereo = multiBlockAdts(
      [payloadOf(silentAac()), payloadOf(silentAac())],
      2,
    );
    const stereoPath = singleSource(t0, stereo);
    const stereoEs = await findEs(stereoPath);
    const stereoOut = tempPath("late-multi-stereo");
    expect(
      await copyLateAudio(
        stereoPath,
        stereoEs,
        lateOffset(stereoEs, BASE / CLOCK, 0),
        stereoOut,
      ),
    ).toEqual({
      path: stereoOut,
      frames: 2,
      tracks: 1,
      reencodeFailed: false,
      replacedAll: false,
    });
    const stereoPackets = readPes(await outputOf(stereoOut)).packets;
    expect(stereoPackets.map((p) => p.pts)).toEqual([
      20 * CLOCK,
      20 * CLOCK + AUDIO_TICKS,
    ]);
    const expectedStereo = splitAdtsBlocks(stereo);
    if (expectedStereo.kind !== "split") throw new Error("分けられない");
    expect(stereoPackets.map((p) => p.data)).toEqual(expectedStereo.frames);
    for (const packet of stereoPackets)
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        rawDataBlocks: 1,
        protectionAbsent: true,
        headerLength: 7,
        channelConfiguration: 2,
      });

    const config0 = multiBlockAdts(
      [payloadOf(silentAac()), payloadOf(silentAac())],
      0,
    );
    const config0Path = singleSource(t0, config0);
    const config0Es = await findEs(config0Path);
    const config0Out = tempPath("late-multi-config0");
    expect(
      await copyLateAudio(
        config0Path,
        config0Es,
        lateOffset(config0Es, BASE / CLOCK, 0),
        config0Out,
      ),
    ).toEqual({
      path: config0Out,
      frames: 2,
      tracks: 1,
      reencodeFailed: false,
      replacedAll: false,
    });
    const config0Packets = readPes(await outputOf(config0Out)).packets;
    expect(config0Packets.map((p) => p.pts)).toEqual([
      20 * CLOCK,
      20 * CLOCK + AUDIO_TICKS,
    ]);
    const repacked = repackDualMonoAdtsAsStereo(config0);
    if (repacked.kind !== "stereo") throw new Error("組み直せない");
    const expectedConfig0 = splitAdtsBlocks(repacked.frame);
    if (expectedConfig0.kind !== "split") throw new Error("分けられない");
    expect(config0Packets.map((p) => p.data)).toEqual(expectedConfig0.frames);
    for (const packet of config0Packets)
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        rawDataBlocks: 1,
        protectionAbsent: true,
        headerLength: 7,
        channelConfiguration: 2,
      });
  });

  test("複数ブロックの 5.1ch は分割せず、そのまま 1 フレームとして写す", async () => {
    const t0 = BASE + 20 * CLOCK;
    const frame = multiBlockAdts(
      [payloadOf(silentAac()), payloadOf(silentAac())],
      6,
    );
    expect(parseAdtsHeader(frame)).toMatchObject({
      channelConfiguration: 6,
      rawDataBlocks: 2,
    });
    const path = singleSource(t0, frame);
    const es = await findEs(path);
    const out = tempPath("late-multi-51ch");
    expect(
      await copyLateAudio(path, es, lateOffset(es, BASE / CLOCK, 0), out),
    ).toEqual({
      path: out,
      frames: 1,
      tracks: 1,
      reencodeFailed: false,
      replacedAll: false,
    });
    const packets = readPes(await outputOf(out)).packets;
    expect(packets).toHaveLength(1);
    expect(packets[0]!.pts).toBe(20 * CLOCK);
    expect(packets[0]!.data).toEqual(frame);
  });
});

/**
 * **途中から副音声が始まる録画** (偽の TS)。映像 (MPEG-2) と主音声 (AAC) は先頭から、副音声は `subFrom` 秒から。
 * 副音声の AAC のフレームは `global_gain` を変えて 1 つずつ中身を変える (写したことをバイト列で見分ける)
 */
function recording(
  seconds: number,
  subFrom: number,
  dualLate = false,
): Uint8Array {
  const counters = new Map<number, number>();
  const out: Uint8Array[] = [];
  const audio = (tag: number): number[] => [0x52, 0x01, tag];
  const frames = Math.round((seconds * CLOCK) / FRAME_TICKS);
  let mainAt = 0;
  let subAt = Math.round((subFrom * CLOCK) / AUDIO_TICKS) * AUDIO_TICKS;
  let subFrame = 0;
  for (let n = 0; n < frames; n++) {
    const at = n * FRAME_TICKS;
    const withSub = at >= subFrom * CLOCK;
    if (n % 3 === 0) {
      out.push(packetize(PID_PAT, patSection([[SERVICE, PMT_PID]])));
      out.push(
        packetize(
          PMT_PID,
          programMap(SERVICE, VIDEO_PID, [
            [0x02, VIDEO_PID],
            [0x0f, MAIN_PID, audio(0x10)],
            ...(withSub
              ? [[0x0f, SUB_PID, audio(0x11)] as [number, number, number[]]]
              : []),
          ]),
        ),
      );
    }
    putPes(
      out,
      counters,
      VIDEO_PID,
      pes(0xe0, BASE + at, mpeg2Frame(n)),
      BASE + at - 9_000,
    );
    for (; mainAt <= at; mainAt += AUDIO_TICKS)
      putPes(out, counters, MAIN_PID, pes(0xc0, BASE + mainAt, silentAac()));
    if (withSub)
      for (; subAt <= at; subAt += AUDIO_TICKS)
        putPes(
          out,
          counters,
          SUB_PID,
          pes(
            0xc0,
            BASE + subAt,
            dualLate
              ? subFrame >= 20 && subFrame < 23
                ? variantAac(subFrame++ % 100)
                : dualFrame(subFrame++ % 100)
              : variantAac(subFrame++),
          ),
        );
  }
  return concatBytes(out);
}

/** 元の TS の副音声のフレームから、ADTS のヘッダを除いた中身の SHA-256 と時刻を並べる */
async function originalLateFrames(path: string) {
  const data = new Uint8Array(await Bun.file(path).arrayBuffer());
  const demuxer = new RecordingPesDemuxer();
  demuxer.selectAudioPid(SUB_PID);
  const { pes: packets } = demuxer.feed(data);
  const splitter = new RecordingAdtsSplitter();
  const frames: { pts: number; hash: string; size: number }[] = [];
  for (const packet of packets) {
    if (packet.pid !== SUB_PID) continue;
    for (const frame of splitter.feed(packet.data, packet.pts)) {
      const header = parseAdtsHeader(frame.data);
      if (header === null) throw new Error("ADTS のヘッダを読めない");
      const payload = frame.data.subarray(header.headerLength);
      frames.push({
        pts: frame.pts,
        hash: createHash("sha256").update(payload).digest("hex"),
        size: payload.length,
      });
    }
  }
  return frames;
}

const ffmpeg = Bun.which("ffmpeg");
const ffprobe = Bun.which("ffprobe");

test.skipIf(ffmpeg === null || ffprobe === null)(
  "本物の ffmpeg: 途中から始まる副音声 (デュアルモノも) を AAC のまま足してデコードできる",
  async () => {
    const saved = { ffmpeg: config.ffmpeg, ffprobe: config.ffprobe };
    config.ffmpeg = ffmpeg!;
    config.ffprobe = ffprobe!;
    try {
      const run = async (dual: boolean) => {
        const source = tempPath(dual ? "late-dual-source" : "late-source");
        writeFileSync(source, recording(24, 20, dual));
        const live = await probeLiveAudio(source);
        if (!dual) expect(live).toEqual([{ index: 0, pid: MAIN_PID }]);
        const measured = await probeVideo(source);
        const [late, ...others] = findLateAudio(await scanAudioEs(source), {
          live,
          formatStart: measured.formatStart,
          programStart: 0,
          programEnd: 24,
          audios: dual
            ? [
                { componentType: 3, componentTag: 0x10, text: "主音声" },
                {
                  componentType: 2,
                  componentTag: 0x11,
                  langs: ["jpn", "eng"],
                },
              ]
            : [
                { componentType: 3, componentTag: 0x10, text: "主音声" },
                { componentType: 3, componentTag: 0x11, text: "副音声" },
              ],
        });
        expect(others).toEqual([]);
        expect(late!.es.pid).toBe(SUB_PID);
        if (dual) {
          expect(late!.dualMono).toBe(true);
          expect(late!.dualTitles).toEqual([
            "音声 2 主音声 (日本語)",
            "音声 2 副音声 (英語)",
          ]);
        } else {
          expect(late!.title).toBe("副音声");
        }

        const lateTs = tempPath(dual ? "late-dual" : "late", "mka");
        const offset = lateOffset(late!.es, measured.formatStart, 0);
        // デュアルモノでない音声は ffmpeg を使わない (使えない設定でも書ける)。
        // デュアルモノは途中のステレオ区間をモノラルに下げるため ffmpeg を使う
        const realFfmpeg = config.ffmpeg;
        if (!dual) config.ffmpeg = "/nonexistent/ffmpeg";
        const copied = await copyLateAudio(
          source,
          late!.es,
          offset,
          lateTs,
          new AbortController().signal,
          { dualMono: late!.dualMono },
        );
        config.ffmpeg = realFfmpeg;
        expect(copied?.path).toBe(lateTs);
        expect(copied!.frames).toBeGreaterThan(47);
        expect(copied!.tracks).toBe(dual ? 2 : 1);
        expect(copied!.reencodeFailed).toBe(false);

        const original = await originalLateFrames(source);
        expect(original.length).toBe(copied!.frames);
        const expectedStart = late!.es.first / CLOCK + offset;
        expect(Math.abs(expectedStart - 20)).toBeLessThan(0.05);

        const main = tempPath(dual ? "main-dual" : "main", "mkv");
        const encoded = Bun.spawnSync([
          ffmpeg!,
          "-v",
          "error",
          "-y",
          "-i",
          source,
          "-map",
          "0:v:0",
          "-map",
          "0:a:0",
          "-c",
          "copy",
          "-f",
          "matroska",
          main,
        ]);
        if (encoded.exitCode !== 0) console.error(encoded.stderr.toString());
        expect(encoded.exitCode).toBe(0);

        const output = tempPath(dual ? "out-dual" : "out", "mkv");
        const mergeArgs = chapterArgs(main, null, output, {
          audios: 1,
          tracks: dual
            ? [
                {
                  path: lateTs,
                  stream: 0,
                  title: late!.dualTitles[0],
                  language: "jpn",
                },
                {
                  path: lateTs,
                  stream: 1,
                  title: late!.dualTitles[1],
                  language: "und",
                },
              ]
            : [{ path: lateTs, title: late!.title }],
        });
        expect(mergeArgs).toContain("-copyts");
        expect(mergeArgs).toContain("-c");
        expect(mergeArgs[mergeArgs.indexOf("-c") + 1]).toBe("copy");
        for (const reencode of ["-c:a", "libopus", "pcm_s16le", "aresample"])
          expect(mergeArgs).not.toContain(reencode);
        const merged = Bun.spawnSync(mergeArgs);
        if (merged.exitCode !== 0) console.error(merged.stderr.toString());
        expect(merged.exitCode).toBe(0);

        const streams = probeStreams(ffprobe!, output);
        expect(streams.map((stream) => stream.codec_type)).toEqual(
          dual
            ? ["video", "audio", "audio", "audio"]
            : ["video", "audio", "audio"],
        );
        if (dual) {
          expect(streams.slice(1)).toMatchObject([
            { codec_name: "aac", channels: 2 },
            {
              codec_name: "aac",
              channels: 1,
              tags: { title: late!.dualTitles[0] },
            },
            {
              codec_name: "aac",
              channels: 1,
              tags: { title: late!.dualTitles[1] },
            },
          ]);
        } else {
          expect(streams.slice(1)).toMatchObject([
            { codec_name: "aac", channels: 2 },
            {
              codec_name: "aac",
              channels: 2,
              tags: { title: "副音声" },
            },
          ]);
        }
        const decoded = Bun.spawnSync([
          ffmpeg!,
          "-v",
          "error",
          "-i",
          output,
          "-f",
          "null",
          "-",
        ]);
        if (decoded.exitCode !== 0) console.error(decoded.stderr.toString());
        expect(decoded.exitCode).toBe(0);
        if (dual) {
          const mainTimes = packetTimes(ffprobe!, output, "a:0");
          for (const stream of ["a:1", "a:2"]) {
            const times = packetTimes(ffprobe!, output, stream);
            expect(times.length).toBe(original.length);
            expect(times[0]!).toBeGreaterThan(19.9);
            expect(Math.abs(times[0]! - expectedStart)).toBeLessThan(0.02);
            expect(Math.abs(times.at(-1)! - 24)).toBeLessThan(0.1);
            expect(Math.abs(times.at(-1)! - mainTimes.at(-1)!)).toBeLessThan(
              0.1,
            );
          }
        }
        return { output, original, offset, expectedStart };
      };

      const dual = await run(true);
      expect(dual.output).toBeTruthy();
      const { output, original, offset, expectedStart } = await run(false);

      const packetsOut = Bun.spawnSync([
        ffprobe!,
        "-v",
        "error",
        "-select_streams",
        "a:1",
        "-show_packets",
        "-show_data_hash",
        "sha256",
        "-show_entries",
        "packet=pts_time,data_hash,size",
        "-of",
        "json",
        output,
      ]);
      const packets = (
        JSON.parse(packetsOut.stdout.toString()) as {
          packets: { pts_time: string; data_hash: string; size: string }[];
        }
      ).packets;
      expect(packets.length).toBe(original.length);
      for (let i = 0; i < original.length; i++) {
        const packet = packets[i]!;
        expect(packet.data_hash.toLowerCase()).toBe(
          `sha256:${original[i]!.hash}`,
        );
        expect(Number(packet.size)).toBe(original[i]!.size);
        expect(
          Math.abs(
            Number(packet.pts_time) - (original[i]!.pts / CLOCK + offset),
          ),
        ).toBeLessThan(0.01);
      }

      const times = packetTimes(ffprobe!, output, "a:1");
      const mainTimes = packetTimes(ffprobe!, output, "a:0");
      expect(times.length).toBe(original.length);
      // 先頭は無音で埋めない。本編の 0 秒ではなく、副音声が現れる 20 秒の所から始まる
      expect(times[0]!).toBeGreaterThan(19.9);
      expect(Math.abs(times[0]! - expectedStart)).toBeLessThan(0.02);
      // 終わりは本編の音声と同じく番組の終わりに収まる
      expect(Math.abs(times.at(-1)! - 24)).toBeLessThan(0.1);
      expect(Math.abs(times.at(-1)! - mainTimes.at(-1)!)).toBeLessThan(0.1);
      expect(mainTimes[0]!).toBeLessThan(0.05);
    } finally {
      config.ffmpeg = saved.ffmpeg;
      config.ffprobe = saved.ffprobe;
    }
  },
  120_000,
);
