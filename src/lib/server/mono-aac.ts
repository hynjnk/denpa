/** **ステレオ AAC の区間を、モノラルの AAC にまとめてエンコードする。** */
import { type FileHandle, open } from "node:fs/promises";

import { parseAdtsHeader } from "@danything/arib/aac";

import { BufferedWriter, isIoError, SidecarTsWriter } from "./audio-sidecar";
import { removeIfExists } from "./fsx";
import { run } from "./stream";

const AUDIO_PID = 0x110;
const SUB_PID = 0x111;
const SAMPLE_TICKS = 90_000;
/** 1 回の FFmpeg にまとめるステレオ区間の最大の長さ (秒) */
export const MAX_ENCODE_RUN_SECONDS = 300;
/** 5 分の区間を実時間より遅い機械でもエンコードできる余裕 */
const ENCODE_TIMEOUT_MS = MAX_ENCODE_RUN_SECONDS * 1000 * 6;

export type MonoEncodeResult =
  | { ok: true; frames: Uint8Array[] }
  | {
      ok: false;
      reason: string;
      aborted?: boolean;
      io?: boolean;
      error?: unknown;
    };

/** そのサンプリング周波数で、1 回の FFmpeg にまとめるステレオ区間の最大フレーム数 */
export function stereoRunFrameLimit(sampleRate: number): number {
  return Math.max(1, Math.floor((MAX_ENCODE_RUN_SECONDS * sampleRate) / 1024));
}

export interface EncodeStereoRunOptions {
  ffmpeg: string;
  sampleRate: number;
  /** 入力に使う一時的なステレオ ADTS の TS。呼ぶ側が用意する */
  inputPath: string;
  signal?: AbortSignal;
}

function abortedResult(): MonoEncodeResult {
  return { ok: false, reason: "aborted", aborted: true };
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function errorReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type ParsedFrames =
  { ok: true; frames: Uint8Array[] } | { ok: false; reason: string };

/** ffmpeg の標準出力から ADTS のフレームを順に読む。途中の欠け・末尾の余りは失敗 */
function parseAdtsFrames(data: Uint8Array): ParsedFrames {
  const frames: Uint8Array[] = [];
  let at = 0;
  while (at < data.length) {
    let start = at;
    if (frames.length === 0) {
      while (start + 7 <= data.length) {
        if (
          data[start] === 0xff &&
          (data[start + 1]! & 0xf6) === 0xf0 &&
          parseAdtsHeader(data.subarray(start)) !== null
        )
          break;
        start++;
      }
    }
    if (start + 7 > data.length) return { ok: false, reason: "sync" };
    if (data[start] !== 0xff || (data[start + 1]! & 0xf6) !== 0xf0)
      return { ok: false, reason: "sync" };
    const header = parseAdtsHeader(data.subarray(start));
    if (header === null) return { ok: false, reason: "header" };
    if (start + header.frameLength > data.length)
      return { ok: false, reason: "incomplete" };
    frames.push(data.slice(start, start + header.frameLength));
    at = start + header.frameLength;
  }
  return { ok: true, frames };
}

/**
 * **ステレオ AAC-LC のフレームの並びを、モノラルの AAC-LC のフレームにエンコードする。**
 * 入力は 1 ブロック・チャンネル設定 2 の ADTS フレームの並び。左右を混ぜたモノラルを作り、
 * ffmpeg が先頭に付ける準備のフレームを捨てて、元と同じ数のフレームを返す
 */
export async function encodeStereoRunAsMono(
  frames: readonly Uint8Array[],
  options: EncodeStereoRunOptions,
): Promise<MonoEncodeResult> {
  if (isAborted(options.signal)) return abortedResult();
  if (frames.length === 0) return { ok: true, frames: [] };
  if (
    !Number.isInteger(options.sampleRate) ||
    options.sampleRate <= 0 ||
    options.sampleRate > SAMPLE_TICKS
  )
    return { ok: false, reason: "sample rate" };

  let file: FileHandle | null = null;
  try {
    file = await open(options.inputPath, "w");
    const buffered = new BufferedWriter(file);
    const writer = new SidecarTsWriter(buffered, AUDIO_PID, SUB_PID);
    for (let i = 0; i < frames.length; i++) {
      if (isAborted(options.signal)) return abortedResult();
      const pts = Math.round((i * 1024 * SAMPLE_TICKS) / options.sampleRate);
      await writer.write({ pts, main: frames[i]! });
    }
    await buffered.flush();
    await file.close();
    file = null;
    if (isAborted(options.signal)) return abortedResult();

    const result = await run(
      [
        options.ffmpeg,
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "mpegts",
        "-i",
        options.inputPath,
        "-map",
        "0:a:0",
        "-vn",
        "-af",
        "pan=mono|c0=0.5*c0+0.5*c1",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-ar",
        String(options.sampleRate),
        "-f",
        "adts",
        "pipe:1",
      ],
      {
        stdout: true,
        stderr: true,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        timeoutMs: ENCODE_TIMEOUT_MS,
        lowPriority: true,
      },
    );
    if (isAborted(options.signal)) return abortedResult();
    if (result.code !== 0)
      return {
        ok: false,
        reason: result.stderr.trim() || `ffmpeg exited ${result.code}`,
      };

    const parsed = parseAdtsFrames(result.stdout);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    for (const frame of parsed.frames) {
      const header = parseAdtsHeader(frame);
      if (header === null) return { ok: false, reason: "header" };
      if (header.channelConfiguration !== 1)
        return { ok: false, reason: "channel configuration" };
      if (header.profile !== 1) return { ok: false, reason: "profile" };
      if (header.sampleRate !== options.sampleRate)
        return { ok: false, reason: "sample rate" };
      if (header.rawDataBlocks !== 1)
        return { ok: false, reason: "raw data blocks" };
    }
    if (parsed.frames.length !== frames.length + 1)
      return { ok: false, reason: "frame count" };
    return { ok: true, frames: parsed.frames.slice(1) };
  } catch (error) {
    if (isAborted(options.signal)) return abortedResult();
    if (isIoError(error))
      return { ok: false, reason: errorReason(error), io: true, error };
    return { ok: false, reason: errorReason(error) };
  } finally {
    await file?.close().catch(() => {});
    try {
      removeIfExists(options.inputPath);
    } catch {
      // 後始末に失敗しても結果は返す
    }
  }
}
