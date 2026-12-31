import { describe, expect, test } from "bun:test";

import {
  AacFrameClock,
  RecordingAdtsSplitter,
  RecordingPesDemuxer,
} from "./pes-recording.js";
import { AUDIO_TICKS, packetizePes, pes, silentAac } from "./synth-av.js";
import { packetize, patSection, programMap } from "./synth.js";

const VIDEO = 0x100;
const AUDIO: [number, number] = [0x110, 0x111];

function head(): Uint8Array {
  return Uint8Array.from([
    ...packetize(0x0000, patSection([[1024, 0x1f0]])),
    ...packetize(
      0x1f0,
      programMap(1024, VIDEO, [
        [0x02, VIDEO],
        [0x0f, AUDIO[0]],
        [0x0f, AUDIO[1]],
      ]),
    ),
  ]);
}

describe("RecordingPesDemuxer", () => {
  test("組み立てかけの PES を PID ごとに知らせる", () => {
    const demuxer = new RecordingPesDemuxer();
    demuxer.feed(head());
    const data = Uint8Array.from({ length: 500 }, (_, i) => i & 0xff);
    const sent = packetizePes(AUDIO[0], pes(0xc0, 5000, data), 0);
    const cut = sent.packets.subarray(0, sent.packets.length - 188);
    expect(demuxer.feed(cut).pes).toEqual([]);
    expect(demuxer.hasPending(AUDIO[0])).toBe(true);
    expect(demuxer.hasPending(AUDIO[1])).toBe(false);
    const rest = sent.packets.subarray(sent.packets.length - 188);
    expect(demuxer.feed(rest).pes.map((p) => p.data)).toEqual([data]);
    expect(demuxer.hasPending(AUDIO[0])).toBe(false);
  });

  test("0:a:<n> と同じく AAC 以外の音声も数えて選び、AAC でなければ選ばない", () => {
    const mixed = Uint8Array.from([
      ...packetize(0x0000, patSection([[1024, 0x1f0]])),
      ...packetize(
        0x1f0,
        programMap(1024, VIDEO, [
          [0x02, VIDEO],
          [0x04, 0x120], // MP2
          [0x0f, AUDIO[0]], // AAC
        ]),
      ),
    ]);
    const selected = new RecordingPesDemuxer();
    selected.selectAudioStream(1);
    selected.feed(mixed);
    expect(selected.pmtAudio).toEqual([
      { type: 0x04, pid: 0x120 },
      { type: 0x0f, pid: AUDIO[0] },
    ]);
    expect(selected.audioPid).toBe(AUDIO[0]);

    // 0 本目は AAC ではないので選ばない / 範囲外も選ばない
    for (const index of [0, 2]) {
      const demuxer = new RecordingPesDemuxer();
      demuxer.selectAudioStream(index);
      demuxer.feed(mixed);
      expect(demuxer.audioPid, `index ${index}`).toBeNull();
    }

    const byPid = new RecordingPesDemuxer();
    byPid.selectAudioPid(AUDIO[0]);
    byPid.feed(mixed);
    expect(byPid.audioPid).toBe(AUDIO[0]);

    const mp2Pid = new RecordingPesDemuxer();
    mp2Pid.selectAudioPid(0x120);
    mp2Pid.feed(mixed);
    expect(mp2Pid.audioPid).toBeNull();
  });

  test("PMT が変わっても、選んだ音声の PID が同じなら組み立てかけの PES を捨てない", () => {
    const demuxer = new RecordingPesDemuxer();
    demuxer.selectAudioPid(AUDIO[0]);
    demuxer.feed(head());
    const data = Uint8Array.from({ length: 500 }, (_, i) => i & 0xff);
    const sent = packetizePes(AUDIO[0], pes(0xc0, 5000, data), 0);
    const cut = sent.packets.subarray(0, sent.packets.length - 188);
    expect(demuxer.feed(cut).pes).toEqual([]);
    expect(demuxer.hasPending(AUDIO[0])).toBe(true);
    // 副音声の ES を足す PMT に変わる
    const changed = demuxer.feed(
      packetize(
        0x1f0,
        programMap(1024, VIDEO, [
          [0x02, VIDEO],
          [0x0f, AUDIO[0]],
          [0x0f, AUDIO[1]],
          [0x0f, 0x112],
        ]),
        1,
      ),
    );
    expect(changed.changed).toBe(true);
    expect(demuxer.audioPid).toBe(AUDIO[0]);
    expect(demuxer.audioPidChanges).toBe(0);
    expect(demuxer.hasPending(AUDIO[0])).toBe(true);
    const rest = sent.packets.subarray(sent.packets.length - 188);
    expect(demuxer.feed(rest).pes.map((p) => p.data)).toEqual([data]);
    expect(demuxer.hasPending(AUDIO[0])).toBe(false);
  });

  test("音声を選ぶ前の既定では、AAC 以外の音声が増えただけの PMT を変わったとみなさない", () => {
    const demuxer = new RecordingPesDemuxer();
    demuxer.feed(head());
    const data = Uint8Array.from({ length: 500 }, (_, i) => i & 0xff);
    const sent = packetizePes(AUDIO[0], pes(0xc0, 5000, data), 0);
    const cut = sent.packets.subarray(0, sent.packets.length - 188);
    expect(demuxer.feed(cut).pes).toEqual([]);
    const changed = demuxer.feed(
      packetize(
        0x1f0,
        programMap(1024, VIDEO, [
          [0x02, VIDEO],
          [0x04, 0x120], // MP2
          [0x0f, AUDIO[0]],
          [0x0f, AUDIO[1]],
        ]),
        1,
      ),
    );
    expect(changed.changed).toBe(false);
    expect(demuxer.hasPending(AUDIO[0])).toBe(true);
  });

  test("PMT で選んだ音声の PID が変わったら、前の音声の続きを捨てる", () => {
    const demuxer = new RecordingPesDemuxer();
    demuxer.feed(head());
    const data = Uint8Array.from({ length: 500 }, (_, i) => i & 0xff);
    const sent = packetizePes(AUDIO[0], pes(0xc0, 5000, data), 0);
    const cut = sent.packets.subarray(0, sent.packets.length - 188);
    const rest = sent.packets.subarray(sent.packets.length - 188);
    expect(demuxer.feed(cut).pes).toEqual([]);
    demuxer.feed(
      packetize(
        0x1f0,
        programMap(1024, VIDEO, [
          [0x02, VIDEO],
          [0x0f, 0x112],
        ]),
        1,
      ),
    );
    expect(demuxer.audioPid).toBe(0x112);
    expect(demuxer.hasPending(AUDIO[0])).toBe(false);
    expect(demuxer.feed(rest).pes).toEqual([]);
  });
});

describe("RecordingAdtsSplitter", () => {
  test("続きのあとに PES の中で始まるフレームは、その PES の PTS に合わせ直す", () => {
    const frame = silentAac();
    const cut = 5;
    const joined = Uint8Array.from([...frame.subarray(cut), ...frame]);
    const splitter = new RecordingAdtsSplitter({ exactClock: true });
    expect(splitter.feed(frame.subarray(0, cut), 1000)).toEqual([]);
    expect(splitter.feed(joined, 5000).map((f) => f.pts)).toEqual([1000, 5000]);

    // PTS の無い PES では前のフレームから 1 フレームぶん足す
    const noPts = new RecordingAdtsSplitter({ exactClock: true });
    expect(noPts.feed(frame.subarray(0, cut), 1000)).toEqual([]);
    expect(noPts.feed(joined, null).map((f) => f.pts)).toEqual([
      1000,
      1000 + AUDIO_TICKS,
    ]);
  });

  test("複数の raw_data_block を持つ ADTS フレームは 1024×ブロック数だけ進む", () => {
    const single = silentAac();
    const payload = single.subarray(7);
    const frame = new Uint8Array(7 + payload.length * 2);
    frame.set(single.subarray(0, 7));
    const length = frame.length;
    frame[3] = (frame[3]! & 0xfc) | ((length >> 11) & 0x03);
    frame[4] = (length >> 3) & 0xff;
    frame[5] = (frame[5]! & 0x1f) | ((length & 0x07) << 5);
    frame[6] = (frame[6]! & 0xfc) | 1; // number_of_raw_data_blocks_in_frame = 1
    frame.set(payload, 7);
    frame.set(payload, 7 + payload.length);
    const out = new RecordingAdtsSplitter({ exactClock: true }).feed(
      Uint8Array.from([...frame, ...single]),
      1000,
    );
    expect(out.map((f) => f.pts)).toEqual([1000, 1000 + 2 * AUDIO_TICKS]);
    expect(out[0]!.duration).toBe(2 * AUDIO_TICKS);
    expect(out[1]!.duration).toBe(AUDIO_TICKS);
  });

  test("44.1 kHz と 22.05 kHz の長い並びでも、端数を溜めて時刻がずれない", () => {
    for (const [index, rate] of [
      [4, 44100],
      [7, 22050],
    ] as const) {
      const frame = silentAac().slice();
      frame[2] = (frame[2]! & ~0x3c) | (index << 2);
      const count = 1000;
      const data = new Uint8Array(frame.length * count);
      for (let i = 0; i < count; i++) data.set(frame, i * frame.length);
      const start = 12345;
      const out = new RecordingAdtsSplitter({ exactClock: true }).feed(
        data,
        start,
      );
      expect(out).toHaveLength(count);
      for (let i = 0; i < count; i++) {
        const expected = start + Math.round((i * 1024 * 90_000) / rate);
        if (out[i]!.pts !== expected)
          throw new Error(
            `${rate} Hz frame ${i}: ${out[i]!.pts} != ${expected}`,
          );
      }
    }
  });
});

describe("AacFrameClock", () => {
  test("標本化周波数が変わっても、それまでに進んだ時間を保つ", () => {
    const clock = new AacFrameClock();
    clock.setAnchor(900000);
    expect(clock.current(48000)).toBe(900000);
    clock.step(1024);
    expect(clock.current(24000)).toBe(901920);
    clock.step(2048);
    expect(clock.current(48000)).toBe(909600);
  });
});
