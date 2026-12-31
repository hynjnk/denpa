import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseAdtsHeader } from "@danything/arib/aac";
import { silentStereoAdtsFrame } from "@danything/arib/aac-silence";

import { BufferedWriter, SidecarTsWriter } from "./audio-sidecar";
import { encodeStereoRunAsMono } from "./mono-aac";

const dir = mkdtempSync(join(tmpdir(), "denpa-mono-aac-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const path = (name: string): string => join(dir, `${name}-${files++}`);

function stereoFrames(count: number): Uint8Array[] {
  const frame = silentStereoAdtsFrame(3, 1);
  if (frame === null) throw new Error("no silent stereo frame");
  return Array.from({ length: count }, () => frame.slice());
}

async function writeTs(
  output: string,
  frames: readonly Uint8Array[],
  sampleRate: number,
): Promise<void> {
  const file = await open(output, "w");
  try {
    const buffered = new BufferedWriter(file);
    const writer = new SidecarTsWriter(buffered, 0x110, 0x111);
    for (let i = 0; i < frames.length; i++)
      await writer.write({
        pts: Math.round((i * 1024 * 90_000) / sampleRate),
        main: frames[i]!,
      });
    await buffered.flush();
  } finally {
    await file.close();
  }
}

describe("encodeStereoRunAsMono", () => {
  test("空の並びは ffmpeg を動かさずに空の並びを返す", async () => {
    const inputPath = path("empty");
    const result = await encodeStereoRunAsMono([], {
      ffmpeg: "/no/such/ffmpeg",
      sampleRate: 48_000,
      inputPath,
    });
    expect(result).toEqual({ ok: true, frames: [] });
    expect(existsSync(inputPath)).toBe(false);
  });

  test("ffmpeg を起こせなければ失敗を返し、入力の一時ファイルを消す", async () => {
    const inputPath = path("missing-ffmpeg");
    const result = await encodeStereoRunAsMono(stereoFrames(3), {
      ffmpeg: "/no/such/ffmpeg",
      sampleRate: 48_000,
      inputPath,
    });
    expect(result.ok).toBe(false);
    expect(existsSync(inputPath)).toBe(false);
  });

  test("入力の一時ファイルを書けないときは I/O 失敗として返す", async () => {
    const inputPath = join(dir, "missing-dir", "input.ts");
    const result = await encodeStereoRunAsMono(stereoFrames(1), {
      ffmpeg: "/no/such/ffmpeg",
      sampleRate: 48_000,
      inputPath,
    });
    expect(result).toMatchObject({ ok: false, io: true });
    expect(existsSync(inputPath)).toBe(false);
  });

  test("0 バイトしか書けないファイルへの書き込みは I/O 失敗になる", async () => {
    const writer = new BufferedWriter({
      write: async () => ({ bytesWritten: 0 }),
    } as unknown as Awaited<ReturnType<typeof open>>);
    await writer.write(new Uint8Array([1]));
    const error = await writer.flush().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).toBe("EIO");
  });

  test("もう押されている中止の合図は abort として返す", async () => {
    const controller = new AbortController();
    controller.abort();
    const inputPath = path("pre-aborted");
    const result = await encodeStereoRunAsMono(stereoFrames(3), {
      ffmpeg: "/no/such/ffmpeg",
      sampleRate: 48_000,
      inputPath,
      signal: controller.signal,
    });
    expect(result).toEqual({ ok: false, reason: "aborted", aborted: true });
    expect(existsSync(inputPath)).toBe(false);
  });

  test.skipIf(process.platform === "win32")(
    "動いている途中で中止したらプロセスを止め、入力の一時ファイルを消す",
    async () => {
      const script = path("slow-ffmpeg.ts");
      writeFileSync(script, `#!${process.execPath}\nawait Bun.sleep(30000);\n`);
      chmodSync(script, 0o755);
      const controller = new AbortController();
      const inputPath = path("aborted");
      const result = encodeStereoRunAsMono(stereoFrames(3), {
        ffmpeg: script,
        sampleRate: 48_000,
        inputPath,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 50);
      expect(await result).toEqual({
        ok: false,
        reason: "aborted",
        aborted: true,
      });
      expect(existsSync(inputPath)).toBe(false);
    },
  );
});

const ffmpeg = Bun.which("ffmpeg");
test.skipIf(ffmpeg === null)(
  "本物の ffmpeg: 1 フレームと 3 フレームのステレオをモノラルの同じ数にエンコードする",
  async () => {
    for (const count of [1, 3]) {
      const inputPath = path("real");
      const result = await encodeStereoRunAsMono(stereoFrames(count), {
        ffmpeg: ffmpeg!,
        sampleRate: 48_000,
        inputPath,
      });
      if (!result.ok) throw new Error(result.reason);
      expect(result.frames.length).toBe(count);
      expect(existsSync(inputPath)).toBe(false);
      for (const frame of result.frames) {
        expect(parseAdtsHeader(frame)).toMatchObject({
          channelConfiguration: 1,
          profile: 1,
          sampleRate: 48_000,
          rawDataBlocks: 1,
        });
      }
      const ts = path("decoded");
      await writeTs(ts, result.frames, 48_000);
      const pcm = path("decoded.pcm");
      const decoded = Bun.spawnSync([
        ffmpeg!,
        "-v",
        "error",
        "-i",
        ts,
        "-map",
        "0:a:0",
        "-c:a",
        "pcm_s16le",
        "-f",
        "s16le",
        pcm,
      ]);
      if (decoded.exitCode !== 0) console.error(decoded.stderr.toString());
      expect(decoded.exitCode).toBe(0);
      expect(readFileSync(pcm).length).toBe(count * 1024 * 2);
    }
  },
);
