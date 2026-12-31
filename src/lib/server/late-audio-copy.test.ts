import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  parseAdtsHeader,
  repackDualMonoAdtsAsStereo,
  repackStereoAdtsFrames,
  splitAdtsBlocks,
} from "@danything/arib/aac";
import { silentStereoAdtsFrame } from "@danything/arib/aac-silence";
import {
  MAIN_ADTS,
  msCpeAdts,
  splitAdtsFrames,
  withCrc,
} from "@danything/arib/audio-test-fixtures";
import { concatBytes } from "@danything/arib/bytes";
import { CLOCK, WRAP } from "@danything/arib/pes";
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

import {
  outputOf,
  packetTimes,
  probeStreams,
  readPes,
} from "./audio-test-support";
import { chapterArgs, probeLiveAudio, probeVideo } from "./cm";
import { config } from "./config";
import { buildArgs } from "./encoder";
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

/** 構文の壊れたデュアルモノのフレーム (2 つ目の SCE のコードブックを予約の 12 にする) */
function brokenDual(): Uint8Array {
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
  const payload = bits.bytes();
  const head = new Bits();
  head.put(0xfff, 12);
  head.put(0, 1);
  head.put(0, 2);
  head.put(1, 1);
  head.put(1, 2);
  head.put(3, 4);
  head.put(0, 1);
  head.put(0, 3);
  head.put(0, 4);
  head.put(7 + payload.length, 13);
  head.put(0x7ff, 11);
  head.put(0, 2);
  return concatBytes([head.bytes(), payload]);
}

/** SBR の FIL を 1 つ目の SCE に付けたデュアルモノ (repack が unsupported になる) */
function withSbrDual(): Uint8Array {
  const bits = new Bits();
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
    if (tag === 0) {
      bits.put(6, 3); // FIL
      bits.put(1, 4); // count = 1
      bits.put(13, 4); // SBR
      bits.put(0b1010, 4);
    }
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
  head.put(0, 3);
  head.put(0, 4);
  head.put(7 + payload.length, 13);
  head.put(0x7ff, 11);
  head.put(0, 2);
  return concatBytes([head.bytes(), payload]);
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

function multiBlockFrame(frame: Uint8Array, blocks: number): Uint8Array {
  const header = parseAdtsHeader(frame);
  if (header === null) throw new Error("ADTS のヘッダを読めない");
  const payload = frame.subarray(header.headerLength);
  const multi = new Uint8Array(header.headerLength + payload.length * blocks);
  multi.set(frame.subarray(0, header.headerLength));
  const length = multi.length;
  multi[3] = (multi[3]! & 0xfc) | ((length >> 11) & 0x03);
  multi[4] = (length >> 3) & 0xff;
  multi[5] = (multi[5]! & 0x1f) | ((length & 0x07) << 5);
  multi[6] = (multi[6]! & 0xfc) | (blocks - 1);
  for (let i = 0; i < blocks; i++)
    multi.set(payload, header.headerLength + i * payload.length);
  return multi;
}

/** ADTS の同期と長さはあるが、標本化周波数が壊れていて `parseAdtsHeader` が null になるフレーム */
function garbageAdtsFrame(): Uint8Array {
  const bits = new Bits();
  bits.put(0xfff, 12);
  bits.put(0, 1);
  bits.put(0, 2);
  bits.put(1, 1); // protection_absent
  bits.put(1, 2); // AAC-LC
  bits.put(15, 4); // sampling_frequency_index = 15 (壊れている)
  bits.put(0, 1);
  bits.put(2, 3); // channel_configuration = 2
  bits.put(0, 4);
  bits.put(7, 13); // frame_length = 7
  bits.put(0x7ff, 11);
  bits.put(0, 2);
  return bits.bytes();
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
      replacedAll: false,
    });
    expect(readPes(await outputOf(out)).packets[0]!.pts).toBe(15 * CLOCK);
  });

  test("途中から現れるデュアルモノは 2 本のステレオ AAC に分けて写す", async () => {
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
      replacedAll: false,
    });
    const data = await outputOf(out);
    const main = readPes(data, 0);
    const sub = readPes(data, 1);
    expect(main.streams.audio).toEqual([LATE_PID, LATE_SUB_PID]);
    expect(main.packets).toHaveLength(2);
    expect(sub.packets).toHaveLength(2);
    for (let i = 0; i < frames.length; i++) {
      const split = repackStereoAdtsFrames(frames[i]!);
      if (split.kind !== "split") throw new Error("デュアルモノに分けられない");
      expect(main.packets[i]!.data).toEqual(split.main[0]!);
      expect(sub.packets[i]!.data).toEqual(split.sub[0]!);
      for (const packet of [main.packets[i]!, sub.packets[i]!])
        expect(parseAdtsHeader(packet.data)).toMatchObject({
          samplingFrequencyIndex: 3,
          channelConfiguration: 2,
          rawDataBlocks: 1,
        });
    }
    expect(main.packets.map((p) => p.pts)).toEqual([
      20 * CLOCK,
      20 * CLOCK + AUDIO_TICKS,
    ]);
    expect(sub.packets.map((p) => p.pts)).toEqual(
      main.packets.map((p) => p.pts),
    );
  });

  test("デュアルモノの列の config0 1 SCE は、両方のトラックに同じ非無音のステレオを写す", async () => {
    const t0 = BASE + 20 * CLOCK;
    const single = withChannelConfiguration(splitAdtsFrames(MAIN_ADTS)[0]!, 0);
    const frames = [dualFrame(0), single];
    const path = singleSource(t0, concatBytes(frames));
    const es = await findEs(path);
    const out = tempPath("late-dual-single-sce");
    const offset = lateOffset(es, BASE / CLOCK, 0);
    expect(
      await copyLateAudio(path, es, offset, out, undefined, {
        dualMono: true,
      }),
    ).toEqual({ path: out, frames: 2, tracks: 2, replacedAll: false });
    const data = await outputOf(out);
    const main = readPes(data, 0).packets;
    const sub = readPes(data, 1).packets;
    const expected = repackStereoAdtsFrames(single);
    if (expected.kind !== "stereo")
      throw new Error("config0 の 1 つの SCE をステレオにできない");
    const duplicated = expected.frames[0]!;
    expect(duplicated).not.toEqual(silentStereoAdtsFrame(3)!);
    expect(main).toHaveLength(2);
    expect(sub).toHaveLength(2);
    expect(main[1]!.data).toEqual(duplicated);
    expect(sub[1]!.data).toEqual(duplicated);
    for (const packet of [main[1]!, sub[1]!])
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        channelConfiguration: 2,
      });
  });

  test("デュアルモノの 2 本のモードでは、ステレオ区間も同じフレームを 2 本とも写す", async () => {
    const t0 = BASE + 20 * CLOCK;
    const stereo = silentAac();
    const cpe = msCpeAdts();
    const cpeRepacked = repackDualMonoAdtsAsStereo(cpe);
    if (cpeRepacked.kind !== "stereo") throw new Error("CPE を写せない");
    const frames = [dualFrame(0), stereo, cpe, dualFrame(1)];
    const path = singleSource(t0, concatBytes(frames));
    const es = await findEs(path);
    const out = tempPath("late-dual-stereo");
    const offset = lateOffset(es, BASE / CLOCK, 0);
    expect(
      await copyLateAudio(path, es, offset, out, undefined, {
        dualMono: true,
      }),
    ).toEqual({ path: out, frames: 4, tracks: 2, replacedAll: false });
    const data = await outputOf(out);
    const main = readPes(data, 0).packets;
    const sub = readPes(data, 1).packets;
    const expectedFirst = repackStereoAdtsFrames(frames[0]!);
    const expectedLast = repackStereoAdtsFrames(frames[3]!);
    if (expectedFirst.kind !== "split" || expectedLast.kind !== "split")
      throw new Error("デュアルモノに分けられない");
    expect(main.map((p) => p.data)).toEqual([
      expectedFirst.main[0]!,
      stereo,
      cpeRepacked.frame,
      expectedLast.main[0]!,
    ]);
    expect(sub.map((p) => p.data)).toEqual([
      expectedFirst.sub[0]!,
      stereo,
      cpeRepacked.frame,
      expectedLast.sub[0]!,
    ]);
    const pts = frames.map((_, i) => t0 - BASE + i * AUDIO_TICKS);
    expect(main.map((p) => p.pts)).toEqual(pts);
    expect(sub.map((p) => p.pts)).toEqual(pts);
  });

  test("番組表がデュアルモノと言うときは、最初のフレームがステレオでも 2 本に分ける", async () => {
    const t0 = BASE + 20 * CLOCK;
    const stereo = silentAac();
    const dual = dualFrame(0);
    const path = singleSource(t0, concatBytes([stereo, dual]));
    const es = await findEs(path);
    const out = tempPath("late-dual-leading-stereo");
    const offset = lateOffset(es, BASE / CLOCK, 0);
    expect(
      await copyLateAudio(path, es, offset, out, undefined, {
        dualMono: true,
      }),
    ).toEqual({ path: out, frames: 2, tracks: 2, replacedAll: false });
    const data = await outputOf(out);
    const main = readPes(data, 0).packets;
    const sub = readPes(data, 1).packets;
    const split = repackStereoAdtsFrames(dual);
    if (split.kind !== "split") throw new Error("デュアルモノに分けられない");
    expect(main.map((p) => p.data)).toEqual([stereo, split.main[0]!]);
    expect(sub.map((p) => p.data)).toEqual([stereo, split.sub[0]!]);
    expect(main.map((p) => p.pts)).toEqual([
      t0 - BASE,
      t0 - BASE + AUDIO_TICKS,
    ]);
    expect(sub.map((p) => p.pts)).toEqual([t0 - BASE, t0 - BASE + AUDIO_TICKS]);
  });

  test("デュアルモノでない config0 の CPE は 1 本のステレオに組み直す", async () => {
    const t0 = BASE + 20 * CLOCK;
    const frame = msCpeAdts();
    const expected = repackDualMonoAdtsAsStereo(frame);
    if (expected.kind !== "stereo") throw new Error("CPE を写せない");
    const path = singleSource(t0, frame);
    const es = await findEs(path);
    const out = tempPath("late-cpe");
    const offset = lateOffset(es, BASE / CLOCK, 0);
    expect(await copyLateAudio(path, es, offset, out)).toEqual({
      path: out,
      frames: 1,
      tracks: 1,
      replacedAll: false,
    });
    const { streams, packets } = readPes(await outputOf(out));
    expect(streams.audio).toEqual([LATE_PID]);
    expect(packets[0]!.data).toEqual(expected.frame);
    expect(parseAdtsHeader(packets[0]!.data)).toMatchObject({
      channelConfiguration: 2,
    });
  });

  test("普通のモノラルや 5.1ch は 1 本のままバイト列を変えずに写す", async () => {
    for (const channelConfiguration of [1, 6]) {
      const t0 = BASE + 20 * CLOCK;
      const frame = withChannelConfiguration(
        variantAac(channelConfiguration),
        channelConfiguration,
      );
      const path = singleSource(t0, withCrc(frame));
      const es = await findEs(path);
      const out = tempPath(`late-ch${channelConfiguration}`);
      const offset = lateOffset(es, BASE / CLOCK, 0);
      expect(
        await copyLateAudio(path, es, offset, out),
        `channel_configuration ${channelConfiguration}`,
      ).toEqual({ path: out, frames: 1, tracks: 1, replacedAll: false });
      const { streams, packets } = readPes(await outputOf(out));
      expect(streams.audio).toEqual([LATE_PID]);
      expect(packets[0]!.data).toEqual(withCrc(frame));
      expect(parseAdtsHeader(packets[0]!.data)).toMatchObject({
        channelConfiguration,
        protectionAbsent: false,
        headerLength: 9,
      });
    }
  });

  test("壊れたフレームや対応しないレイアウトは、両方のトラックで無音のステレオにする", async () => {
    const cases = [
      ["壊れたデュアルモノ", brokenDual()],
      ["対応しないチャンネル構成", withChannelConfiguration(silentAac(), 3)],
    ] as const;
    for (const [name, bad] of cases) {
      const t0 = BASE + 20 * CLOCK;
      const path = singleSource(t0, concatBytes([dualFrame(0), bad]));
      const es = await findEs(path);
      const out = tempPath("late-dual-bad");
      const offset = lateOffset(es, BASE / CLOCK, 0);
      expect(
        await copyLateAudio(path, es, offset, out, undefined, {
          dualMono: true,
        }),
        name,
      ).toEqual({ path: out, frames: 2, tracks: 2, replacedAll: false });
      const data = await outputOf(out);
      const main = readPes(data, 0).packets;
      const sub = readPes(data, 1).packets;
      expect(main, name).toHaveLength(2);
      expect(sub, name).toHaveLength(2);
      const silent = silentStereoAdtsFrame(3)!;
      expect(main[1]!.data, name).toEqual(silent);
      expect(sub[1]!.data, name).toEqual(silent);
      expect(
        main.map((p) => p.pts),
        name,
      ).toEqual([t0 - BASE, t0 - BASE + AUDIO_TICKS]);
      expect(
        sub.map((p) => p.pts),
        name,
      ).toEqual([t0 - BASE, t0 - BASE + AUDIO_TICKS]);
    }
  });

  test("1 本のモードで config0 のフレームがすべて無音になるなら replacedAll を立てる", async () => {
    const t0 = BASE + 20 * CLOCK;
    for (const [name, frame] of [
      ["corrupt", brokenDual()],
      ["unsupported", withSbrDual()],
    ] as const) {
      const path = singleSource(t0, frame);
      const es = await findEs(path);
      const out = tempPath(`late-single-silence-${name}`);
      const offset = lateOffset(es, BASE / CLOCK, 0);
      expect(await copyLateAudio(path, es, offset, out), name).toEqual({
        path: out,
        frames: 1,
        tracks: 1,
        replacedAll: true,
      });
      const { streams, packets } = readPes(await outputOf(out));
      expect(streams.audio, name).toEqual([LATE_PID]);
      expect(packets, name).toHaveLength(1);
      expect(packets[0]!.data, name).toEqual(silentStereoAdtsFrame(3, 1)!);
    }
  });

  test("2 本のモードで全フレームが無音になるなら replacedAll を立てる", async () => {
    const t0 = BASE + 20 * CLOCK;
    for (const [name, frame] of [
      ["corrupt", brokenDual()],
      ["unsupported", withSbrDual()],
    ] as const) {
      const path = singleSource(t0, frame);
      const es = await findEs(path);
      const out = tempPath(`late-dual-silence-${name}`);
      const offset = lateOffset(es, BASE / CLOCK, 0);
      expect(
        await copyLateAudio(path, es, offset, out, undefined, {
          dualMono: true,
        }),
        name,
      ).toEqual({
        path: out,
        frames: 1,
        tracks: 2,
        replacedAll: true,
      });
      const data = await outputOf(out);
      const main = readPes(data, 0).packets;
      const sub = readPes(data, 1).packets;
      const silent = silentStereoAdtsFrame(3)!;
      expect(main, name).toHaveLength(1);
      expect(sub, name).toHaveLength(1);
      expect(main[0]!.data, name).toEqual(silent);
      expect(sub[0]!.data, name).toEqual(silent);
    }
  });

  test("デュアルモノの複数ブロックは 1 ブロックずつに分け、PTS を進める", async () => {
    const t0 = BASE + 20 * CLOCK;
    const multi = multiBlockFrame(dualFrame(0), 2);
    const expected = repackStereoAdtsFrames(multi);
    if (expected.kind !== "split")
      throw new Error("デュアルモノに分けられない");
    const path = singleSource(t0, multi);
    const es = await findEs(path);
    const out = tempPath("late-dual-multi");
    const offset = lateOffset(es, BASE / CLOCK, 0);
    expect(
      await copyLateAudio(path, es, offset, out, undefined, {
        dualMono: true,
      }),
    ).toEqual({ path: out, frames: 2, tracks: 2, replacedAll: false });
    const data = await outputOf(out);
    const main = readPes(data, 0).packets;
    const sub = readPes(data, 1).packets;
    expect(main.map((p) => p.pts)).toEqual([
      t0 - BASE,
      t0 - BASE + AUDIO_TICKS,
    ]);
    expect(sub.map((p) => p.pts)).toEqual([t0 - BASE, t0 - BASE + AUDIO_TICKS]);
    expect(main.map((p) => p.data)).toEqual(expected.main);
    expect(sub.map((p) => p.data)).toEqual(expected.sub);
    for (const packet of [...main, ...sub])
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        channelConfiguration: 2,
        rawDataBlocks: 1,
        protectionAbsent: true,
      });
  });

  test("ADTS として読めないフレームはモードを決めず、音声としても書かない", async () => {
    const garbage = garbageAdtsFrame();
    expect(parseAdtsHeader(garbage)).toBeNull();
    for (const [name, frame] of [
      ["デュアルモノ", dualFrame(0)],
      ["普通のステレオ", variantAac(1)],
    ] as const) {
      const t0 = BASE + 20 * CLOCK;
      const path = singleSource(t0, concatBytes([garbage, frame]));
      const es = await findEs(path);
      const out = tempPath(`late-garbage-${name}`);
      const offset = lateOffset(es, BASE / CLOCK, 0);
      const expectedTracks = name === "デュアルモノ" ? 2 : 1;
      expect(await copyLateAudio(path, es, offset, out), name).toEqual({
        path: out,
        frames: 1,
        tracks: expectedTracks,
        replacedAll: false,
      });
      const data = await outputOf(out);
      const main = readPes(data, 0).packets;
      expect(main, name).toHaveLength(1);
      expect(
        main.map((p) => p.pts),
        name,
      ).toEqual([20 * CLOCK + AUDIO_TICKS]);
      if (name === "デュアルモノ") {
        const split = repackStereoAdtsFrames(frame);
        if (split.kind !== "split")
          throw new Error("デュアルモノに分けられない");
        expect(main[0]!.data, name).toEqual(split.main[0]!);
        expect(readPes(data, 1).packets[0]!.data, name).toEqual(split.sub[0]!);
      } else {
        expect(main[0]!.data, name).toEqual(frame);
      }
    }
  });

  test("ADTS として読めないフレームは replacedAll に数えない", async () => {
    const t0 = BASE + 20 * CLOCK;
    const path = singleSource(
      t0,
      concatBytes([garbageAdtsFrame(), brokenDual()]),
    );
    const es = await findEs(path);
    const out = tempPath("late-garbage-replaced-all");
    const offset = lateOffset(es, BASE / CLOCK, 0);
    expect(
      await copyLateAudio(path, es, offset, out, undefined, {
        dualMono: true,
      }),
    ).toEqual({ path: out, frames: 1, tracks: 2, replacedAll: true });
    const data = await outputOf(out);
    const main = readPes(data, 0).packets;
    const sub = readPes(data, 1).packets;
    expect(main).toHaveLength(1);
    expect(sub).toHaveLength(1);
    expect(main[0]!.data).toEqual(silentStereoAdtsFrame(3)!);
    expect(sub[0]!.data).toEqual(silentStereoAdtsFrame(3)!);
    expect(main.map((p) => p.pts)).toEqual([20 * CLOCK + AUDIO_TICKS]);
    expect(sub.map((p) => p.pts)).toEqual([20 * CLOCK + AUDIO_TICKS]);
  });

  test("1 本のトラックの複数ブロックのステレオは CRC 無しの 1 ブロックずつに分け、PTS を進める", async () => {
    const t0 = BASE + 20 * CLOCK;
    const multi = multiBlockFrame(variantAac(1), 2);
    const expected = splitAdtsBlocks(multi);
    if (expected.kind !== "split")
      throw new Error("ステレオの複数ブロックを分けられない");
    expect(expected.frames).toHaveLength(2);
    const path = singleSource(t0, multi);
    const es = await findEs(path);
    const out = tempPath("late-single-multi-stereo");
    const offset = lateOffset(es, BASE / CLOCK, 0);
    expect(await copyLateAudio(path, es, offset, out)).toEqual({
      path: out,
      frames: 2,
      tracks: 1,
      replacedAll: false,
    });
    const { packets } = readPes(await outputOf(out));
    expect(packets.map((p) => p.data)).toEqual(expected.frames);
    expect(packets.map((p) => p.pts)).toEqual([
      20 * CLOCK,
      20 * CLOCK + AUDIO_TICKS,
    ]);
    for (const packet of packets)
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        channelConfiguration: 2,
        rawDataBlocks: 1,
        protectionAbsent: true,
        headerLength: 7,
      });
  });

  test("1 本のトラックの複数ブロックの 5.1ch は分割せず、フレームをそのまま写す", async () => {
    const t0 = BASE + 20 * CLOCK;
    const multi = multiBlockFrame(
      withChannelConfiguration(variantAac(6), 6),
      2,
    );
    expect(parseAdtsHeader(multi)).toMatchObject({
      channelConfiguration: 6,
      rawDataBlocks: 2,
    });
    const path = singleSource(t0, multi);
    const es = await findEs(path);
    const out = tempPath("late-single-multi-51ch");
    const offset = lateOffset(es, BASE / CLOCK, 0);
    expect(await copyLateAudio(path, es, offset, out)).toEqual({
      path: out,
      frames: 1,
      tracks: 1,
      replacedAll: false,
    });
    const { streams, packets } = readPes(await outputOf(out));
    expect(streams.audio).toEqual([LATE_PID]);
    expect(packets).toHaveLength(1);
    expect(packets[0]!.data).toEqual(multi);
    expect(packets[0]!.pts).toBe(t0 - BASE);
  });

  test("1 本のトラックの複数ブロックの config0 はステレオに組み直して 1 ブロックずつに分ける", async () => {
    const t0 = BASE + 20 * CLOCK;
    const multi = multiBlockFrame(msCpeAdts(), 2);
    const repacked = repackDualMonoAdtsAsStereo(multi);
    if (repacked.kind !== "stereo")
      throw new Error("config0 の複数ブロックをステレオにできない");
    const expected = splitAdtsBlocks(repacked.frame);
    if (expected.kind !== "split")
      throw new Error("ステレオの複数ブロックを分けられない");
    expect(expected.frames).toHaveLength(2);
    const path = singleSource(t0, multi);
    const es = await findEs(path);
    const out = tempPath("late-single-multi-config0");
    const offset = lateOffset(es, BASE / CLOCK, 0);
    expect(await copyLateAudio(path, es, offset, out)).toEqual({
      path: out,
      frames: 2,
      tracks: 1,
      replacedAll: false,
    });
    const { packets } = readPes(await outputOf(out));
    expect(packets.map((p) => p.data)).toEqual(expected.frames);
    expect(packets.map((p) => p.pts)).toEqual([
      20 * CLOCK,
      20 * CLOCK + AUDIO_TICKS,
    ]);
    for (const packet of packets)
      expect(parseAdtsHeader(packet.data)).toMatchObject({
        channelConfiguration: 2,
        rawDataBlocks: 1,
        protectionAbsent: true,
        headerLength: 7,
      });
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
        } else expect(late!.title).toBe("副音声");

        const lateTs = tempPath(dual ? "late-dual" : "late", "mka");
        const offset = lateOffset(late!.es, measured.formatStart, 0);
        // 写すのに ffmpeg を使わない (使えない設定でも書ける)
        const realFfmpeg = config.ffmpeg;
        config.ffmpeg = "/nonexistent/ffmpeg";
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
        const expectedStart = late!.es.first / CLOCK + offset;
        expect(Math.abs(expectedStart - 20)).toBeLessThan(0.05);

        const main = tempPath(dual ? "main-dual" : "main", "mkv");
        const args = buildArgs(source, main, 3, null, "h264", {
          audioStreams: [0],
          audioTitles: ["主音声"],
          progress: "/dev/null",
        });
        const preset = args.indexOf("-preset");
        if (preset !== -1) args[preset + 1] = "ultrafast";
        const encoded = Bun.spawnSync([ffmpeg!, "-v", "error", ...args]);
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
          expect(streams.slice(2)).toMatchObject([
            {
              codec_name: "aac",
              channels: 2,
              tags: { title: late!.dualTitles[0] },
            },
            {
              codec_name: "aac",
              channels: 2,
              tags: { title: late!.dualTitles[1] },
            },
          ]);
        } else {
          expect(streams.slice(2)).toMatchObject([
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

        const mainTimes = packetTimes(ffprobe!, output, "a:0");
        expect(mainTimes[0]!).toBeLessThan(0.05);
        for (const stream of dual ? ["a:1", "a:2"] : ["a:1"]) {
          const times = packetTimes(ffprobe!, output, stream);
          expect(times.length, stream).toBe(copied!.frames);
          // 先頭は無音で埋めない。本編の 0 秒ではなく、副音声が現れる 20 秒の所から始まる
          expect(times[0]!, stream).toBeGreaterThan(19.9);
          expect(Math.abs(times[0]! - expectedStart), stream).toBeLessThan(
            0.02,
          );
          // 終わりは本編の音声と同じく番組の終わりに収まる
          expect(Math.abs(times.at(-1)! - 24), stream).toBeLessThan(0.1);
          expect(
            Math.abs(times.at(-1)! - mainTimes.at(-1)!),
            stream,
          ).toBeLessThan(0.1);
        }
      };

      await run(true);
      await run(false);
    } finally {
      config.ffmpeg = saved.ffmpeg;
      config.ffprobe = saved.ffprobe;
    }
  },
  120_000,
);
