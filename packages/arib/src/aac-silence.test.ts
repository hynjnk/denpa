import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseAdtsHeader } from "./aac.js";
import { concatBytes } from "./bytes.js";
import { packetize, patSection, programMap } from "./synth.js";
import { packetizePes, pes } from "./synth-av.js";
import {
  silentMonoAdtsFrame,
  silentMonoRawBlock,
  silentStereoAdtsFrame,
  silentStereoRawBlock,
} from "./aac-silence.js";

describe("無音の AAC-LC フレーム", () => {
  test("0〜12 の周波数 index のモノラル・ステレオ ADTS ヘッダ", () => {
    for (let index = 0; index <= 12; index++) {
      const mono = silentMonoAdtsFrame(index)!;
      expect(mono).not.toBeNull();
      expect(parseAdtsHeader(mono)).toMatchObject({
        profile: 1,
        samplingFrequencyIndex: index,
        channelConfiguration: 1,
        protectionAbsent: true,
        rawDataBlocks: 1,
        frameLength: mono.length,
      });
      const stereo = silentStereoAdtsFrame(index)!;
      expect(parseAdtsHeader(stereo)).toMatchObject({
        profile: 1,
        samplingFrequencyIndex: index,
        channelConfiguration: 2,
        protectionAbsent: true,
        rawDataBlocks: 1,
        frameLength: stereo.length,
      });
      expect(silentMonoRawBlock(index)).toEqual(mono.subarray(7));
      expect(silentStereoRawBlock(index)).toEqual(stereo.subarray(7));
    }
    expect(silentMonoAdtsFrame(13)).toBeNull();
    expect(silentStereoAdtsFrame(13)).toBeNull();
    expect(silentMonoRawBlock(13)).toBeNull();
    expect(silentStereoRawBlock(13)).toBeNull();
  });

  test("複数の raw_data_block を持つ無音フレーム", () => {
    for (const blocks of [2, 3, 4]) {
      const mono = silentMonoAdtsFrame(3, blocks)!;
      const header = parseAdtsHeader(mono)!;
      expect(header).toMatchObject({
        rawDataBlocks: blocks,
        channelConfiguration: 1,
        protectionAbsent: true,
        frameLength: mono.length,
      });
      const payload = silentMonoRawBlock(3)!;
      const expected = new Uint8Array(payload.length * blocks);
      for (let i = 0; i < blocks; i++)
        expected.set(payload, i * payload.length);
      expect(mono.subarray(7)).toEqual(expected);
      const stereo = silentStereoAdtsFrame(0, blocks)!;
      expect(parseAdtsHeader(stereo)).toMatchObject({
        rawDataBlocks: blocks,
        channelConfiguration: 2,
        samplingFrequencyIndex: 0,
      });
    }
    expect(silentMonoAdtsFrame(3, 0)).toBeNull();
    expect(silentMonoAdtsFrame(3, 5)).toBeNull();
  });
});

const ffmpeg = Bun.which("ffmpeg");
test.skipIf(ffmpeg === null)(
  "0〜12 の無音フレームは ffmpeg でデコードしても無音になる",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "denpa-aac-silence-"));
    try {
      for (let index = 0; index <= 12; index++) {
        for (const stereo of [false, true]) {
          const frame = stereo
            ? silentStereoAdtsFrame(index)!
            : silentMonoAdtsFrame(index)!;
          const path = join(dir, `${index}-${stereo ? "stereo" : "mono"}.ts`);
          const parts = [
            packetize(0, patSection([[1, 0x100]])),
            packetize(0x100, programMap(1, 0x1fff, [[0x0f, 0x110]])),
          ];
          let counter = 0;
          for (let i = 0; i < 10; i++) {
            const sent = packetizePes(
              0x110,
              pes(0xc0, 90_000 + i * 1920, frame),
              counter,
            );
            counter = sent.counter;
            parts.push(sent.packets);
          }
          writeFileSync(path, concatBytes(parts));
          const done = Bun.spawnSync([
            ffmpeg!,
            "-v",
            "error",
            "-i",
            path,
            "-f",
            "s16le",
            "-",
          ]);
          if (done.exitCode !== 0) console.error(done.stderr.toString());
          expect(done.exitCode, `${index} ${stereo}`).toBe(0);
          const pcm = Buffer.from(done.stdout);
          expect(pcm.length, `${index} ${stereo}`).toBeGreaterThanOrEqual(
            1024 * (stereo ? 2 : 1) * 2,
          );
          let max = 0;
          for (let at = 0; at + 1 < pcm.length; at += 2)
            max = Math.max(max, Math.abs(pcm.readInt16LE(at)));
          expect(max, `${index} ${stereo}`).toBeLessThanOrEqual(1);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
