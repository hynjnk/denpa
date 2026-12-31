/**
 * **途中から現れる AAC の音声を音声だけの TS に写す。**
 * 元の ADTS のフレームを PES から取り出し、本編の 0 秒へ時刻をずらして書き直す。
 * デュアルモノのフレームは 2 本のモノラル AAC に分け、ステレオ区間はモノラルに下げて 2 本に写す。
 */
import { type FileHandle, open } from "node:fs/promises";

import {
  type AdtsHeader,
  parseAdtsHeader,
  repackDualMonoAdtsAsStereo,
  splitAdtsBlocks,
  splitDualMonoAdtsMonoFrames,
} from "@danything/arib/aac";
import {
  silentMonoAdtsFrame,
  silentStereoAdtsFrame,
} from "@danything/arib/aac-silence";
import {
  type AdtsFrame,
  CLOCK,
  type Pes,
  unwrap,
  WRAP,
} from "@danything/arib/pes";
import {
  RecordingAdtsSplitter,
  RecordingPesDemuxer,
} from "@danything/arib/pes-recording";

import { BufferedWriter, READ_CHUNK, SidecarTsWriter } from "./audio-sidecar";
import { config } from "./config";
import type { AudioEs } from "./late-audio";
import { removeIfExists } from "./fsx";
import { encodeStereoRunAsMono, stereoRunFrameLimit } from "./mono-aac";
import { openRecording } from "./recording-io";

/** 書き出す音声だけの TS の主音声 PID。選局する物理チャンネルではなく、denpa が作る一時ファイルの中の番号 */
export const LATE_PID = 0x110;
/** デュアルモノを 2 本のモノラルに分けたときの副音声 PID */
export const LATE_SUB_PID = 0x111;

type SplitResult = ReturnType<typeof splitDualMonoAdtsMonoFrames>;
type OutputMode = "single" | "dual";

/** デュアルモノの 2 つの SCE に分けられるフレームか (ブロックの一部に混ざるものも含む) */
function isDualMonoLayout(result: SplitResult): boolean {
  if (result.kind === "split") return true;
  if (result.kind === "blocks")
    return result.blocks.some((block) => block.kind === "split");
  return false;
}

export interface CopyLateAudioResult {
  path: string;
  /** 1 本のトラックに書いたフレーム (組) の数 */
  frames: number;
  /** 書いた音声トラックの数。1 本のときは 1、デュアルモノを 2 本のモノラルに分けたときは 2 */
  tracks: 1 | 2;
  /** ステレオ区間をモノラルへ再エンコードできず、無音に置き換えた区間がある */
  reencodeFailed: boolean;
  /** 書いた音声のフレームがすべて無音への置き換えだった */
  replacedAll: boolean;
}

export interface CopyLateAudioOptions {
  /** 番組表がデュアルモノ (`component_type = 2`) と言っているか。2 本のモノラルトラックに分ける */
  dualMono?: boolean;
}

/**
 * **録画の TS から、途中から現れる AAC の ES を、本編の物差しに合わせた音声だけの TS に写す。**
 *
 * 通常の音声とデュアルモノの 2 つの `SCE` はデコードせずに写す。通常の音声の config0 以外の
 * 1 ブロックのフレームは元のバイト列を変えず (`parseAdtsHeader` の `protectionAbsent` が偽の
 * CRC 付きのヘッダも含む)、モノラル・ステレオの複数ブロックのフレームは 1 ブロックずつに分ける。
 * 再生する側はこの TS を `chapterArgs` で本編に `-c copy` で写す。
 *
 * デュアルモノ (`channel_configuration = 0` の 2 つの `SCE`) は、2 本のモノラル AAC
 * トラックに分けて書く。番組表がデュアルモノと言うとき、または最初のフレームが
 * デュアルモノのときは、最初から 2 本で書く。2 本のモードでステレオ (`CPE`) の区間は
 * デコードして `(L + R) / 2` のモノラルに再エンコードし、同じ音を 2 本とも書く。
 * 変換に失敗したときや、ヘッダが読める壊れたフレーム・写せないフレームは、同じ時刻のモノラルの無音を
 * 2 本とも書く。ADTS ヘッダを読めないフレームは捨てる。
 * 再エンコードに失敗した区間があるときは `reencodeFailed`、書いたフレームがすべて無音への置き換えだったときは
 * `replacedAll` を立てる (`encoder.ts` が元の TS を残すため)。
 * デュアルモノでないときは 1 本のまま書き、途中で現れた config0 はステレオに組み直す
 *
 * @param source 元の TS (または復号・詰め替えした TS)。読み込みは `recording-io` を通す
 * @param es 写す音声の ES (`scanAudioEs` が見つけたもの。`resume` から読む)
 * @param offset 本編の 0 秒に合わせるずらし幅 (秒。`late-audio.lateOffset`)
 * @param output 書き出す音声だけの TS (失敗したら消す)
 * @param signal 中止の合図
 * @param options デュアルモノとして 2 本に分けるか
 * @returns 書けたときは `{ path, frames, tracks, reencodeFailed }`。読めない・中止した・フレームが無いときは `null`
 */
export async function copyLateAudio(
  source: string,
  es: AudioEs,
  offset: number,
  output: string,
  signal?: AbortSignal,
  options: CopyLateAudioOptions = {},
): Promise<CopyLateAudioResult | null> {
  let input: Awaited<ReturnType<typeof openRecording>> | null = null;
  let file: FileHandle | null = null;
  let ok = false;
  let reencodeFailed = false;
  let wroteAudio = false;
  try {
    removeIfExists(output);
    if (!Number.isInteger(es.pid) || es.pid < 0) return null;
    if (!Number.isFinite(offset)) return null;
    file = await open(output, "w");
    input = await openRecording(source);
    const buffered = new BufferedWriter(file);
    const writer = new SidecarTsWriter(buffered, LATE_PID, LATE_SUB_PID);
    const demuxer = new RecordingPesDemuxer();
    demuxer.selectDirectAudio(es.pid);
    const splitter = new RecordingAdtsSplitter({ exactClock: true });
    const offsetTicks = Math.round(offset * CLOCK);
    let lastPts = es.first;
    let mode: OutputMode | null = options.dualMono === true ? "dual" : null;
    const stopped = (): boolean => signal?.aborted === true;
    const buffer = new Uint8Array(READ_CHUNK);
    const stereoInputPath = `${output}.stereo`;
    let stereoRun: {
      pts: number;
      frame: Uint8Array;
      header: AdtsHeader;
    }[] = [];

    const writePair = async (
      pts: number,
      main: Uint8Array,
      sub: Uint8Array,
      audio = true,
    ): Promise<void> => {
      if (pts < 0) return;
      await writer.write({ pts: pts % WRAP, main, sub });
      if (audio) wroteAudio = true;
    };

    /** 溜めたステレオ区間をモノラルに再エンコードして 2 本に書く。失敗したら同じ時刻の無音にする */
    const flushStereoRun = async (): Promise<void> => {
      if (stereoRun.length === 0) return;
      const run = stereoRun;
      stereoRun = [];
      const result = await encodeStereoRunAsMono(
        run.map((entry) => entry.frame),
        {
          ffmpeg: config.ffmpeg,
          sampleRate: run[0]!.header.sampleRate,
          inputPath: stereoInputPath,
          ...(signal === undefined ? {} : { signal }),
        },
      );
      if (stopped()) throw new Error("aborted");
      if (result.ok && result.frames.length === run.length) {
        for (let i = 0; i < run.length; i++)
          await writePair(run[i]!.pts, result.frames[i]!, result.frames[i]!);
        return;
      }
      reencodeFailed = true;
      for (const entry of run) {
        const silence = silentMonoAdtsFrame(
          entry.header.samplingFrequencyIndex,
          1,
        );
        if (silence !== null)
          await writePair(entry.pts, silence, silence, false);
      }
    };

    /** ステレオ区間を溜める。5 分ぶんたまったらそこで再エンコードする */
    const queueStereo = async (
      pts: number,
      frame: Uint8Array,
      header: AdtsHeader,
    ): Promise<void> => {
      if (pts < 0) return;
      if (
        stereoRun.length > 0 &&
        stereoRun[0]!.header.sampleRate !== header.sampleRate
      )
        await flushStereoRun();
      stereoRun.push({ pts, frame, header });
      if (stereoRun.length >= stereoRunFrameLimit(header.sampleRate))
        await flushStereoRun();
    };

    /** 溜めたステレオ区間を先に書いてから、2 本のフレームを書く */
    const emitPair = async (
      pts: number,
      main: Uint8Array,
      sub: Uint8Array,
      audio = true,
    ): Promise<void> => {
      await flushStereoRun();
      await writePair(pts, main, sub, audio);
    };

    /** デュアルモノを 2 本のモノラルに分けて書く。分けられないフレームは無音の 2 本にする */
    const writeDual = async (
      header: AdtsHeader | null,
      data: Uint8Array,
      baseTicks: number,
      known: SplitResult | null,
    ): Promise<void> => {
      if (header === null) return;
      const blockTicks = (index: number): number =>
        baseTicks + Math.round((index * 1024 * CLOCK) / header.sampleRate);
      const silence = silentMonoAdtsFrame(header.samplingFrequencyIndex, 1);
      const silenceBlocks = async (start: number, count: number) => {
        if (silence === null) return;
        for (let i = 0; i < count; i++)
          await emitPair(blockTicks(start + i), silence, silence, false);
      };
      const result = known ?? splitDualMonoAdtsMonoFrames(data);
      if (result.kind === "split") {
        for (let i = 0; i < result.main.length; i++)
          await emitPair(
            blockTicks(i),
            result.main[i]!,
            result.sub[i] ?? result.main[i]!,
          );
        return;
      }
      if (result.kind === "mono") {
        for (let i = 0; i < result.frames.length; i++)
          await emitPair(blockTicks(i), result.frames[i]!, result.frames[i]!);
        return;
      }
      if (result.kind === "blocks") {
        let index = 0;
        for (const block of result.blocks) {
          if (block.kind === "split")
            await emitPair(blockTicks(index), block.main, block.sub);
          else if (block.kind === "mono")
            await emitPair(blockTicks(index), block.frame, block.frame);
          else await queueStereo(blockTicks(index), block.frame, header);
          index++;
        }
        return;
      }
      if (result.kind === "stereo") {
        for (let i = 0; i < result.frames.length; i++)
          await queueStereo(blockTicks(i), result.frames[i]!, header);
      } else await silenceBlocks(0, header.rawDataBlocks);
    };

    /** 1 本のトラックに 1 ブロックずつ写す */
    const writeSingle = async (
      header: AdtsHeader,
      data: Uint8Array,
      baseTicks: number,
    ): Promise<void> => {
      const blockTicks = (index: number): number =>
        baseTicks + Math.round((index * 1024 * CLOCK) / header.sampleRate);
      const writeOne = async (
        pts: number,
        frame: Uint8Array,
        audio = true,
      ): Promise<void> => {
        if (pts < 0) return;
        await writer.write({ pts: pts % WRAP, main: frame });
        if (audio) wroteAudio = true;
      };
      if (header.channelConfiguration === 0) {
        const silence = silentStereoAdtsFrame(header.samplingFrequencyIndex, 1);
        const silenceBlocks = async (): Promise<void> => {
          if (silence === null) return;
          for (let i = 0; i < header.rawDataBlocks; i++)
            await writeOne(blockTicks(i), silence, false);
        };
        const repacked = repackDualMonoAdtsAsStereo(data);
        if (repacked.kind !== "stereo") {
          await silenceBlocks();
          return;
        }
        if (header.rawDataBlocks === 1) {
          await writeOne(baseTicks, repacked.frame);
          return;
        }
        const split = splitAdtsBlocks(repacked.frame);
        if (split.kind !== "split") {
          await silenceBlocks();
          return;
        }
        for (let i = 0; i < split.frames.length; i++)
          await writeOne(blockTicks(i), split.frames[i]!);
        return;
      }
      if (header.rawDataBlocks === 1) {
        await writeOne(baseTicks, data);
        return;
      }
      if (
        header.channelConfiguration !== 1 &&
        header.channelConfiguration !== 2
      ) {
        // 5.1ch などの複数ブロックのフレームは分割せず、そのまま 1 つとして写す
        await writeOne(baseTicks, data);
        return;
      }
      const split = splitAdtsBlocks(data);
      if (split.kind !== "split") return;
      for (let i = 0; i < split.frames.length; i++)
        await writeOne(blockTicks(i), split.frames[i]!);
    };

    const writeFrame = async (frame: AdtsFrame): Promise<void> => {
      const header = parseAdtsHeader(frame.data);
      if (header === null) return;
      let split: SplitResult | null = null;
      if (mode === null) {
        if (header.channelConfiguration === 0) {
          split = splitDualMonoAdtsMonoFrames(frame.data);
          mode = isDualMonoLayout(split) ? "dual" : "single";
        } else mode = "single";
      }
      // PTS は 90kHz。最初の PES の時刻を `es.first` として、本編の物差しへ写す
      const unwrapped = unwrap(frame.pts, lastPts);
      lastPts = unwrapped;
      const ticks = unwrapped + offsetTicks;
      if (mode === "dual") {
        await writeDual(header, frame.data, ticks, split);
        return;
      }
      // 本編の 0 秒より手前 (先頭を捨てた所より前) は書かない。無音で埋めない
      await writeSingle(header, frame.data, ticks);
    };

    const writeFrames = async (packets: readonly Pes[]): Promise<void> => {
      for (const packet of packets) {
        for (const frame of splitter.feed(packet.data, packet.pts)) {
          if (stopped()) return;
          await writeFrame(frame);
        }
      }
    };

    let position = es.resume;
    for (;;) {
      if (stopped()) return null;
      const { bytesRead } = await input.read(buffer, 0, READ_CHUNK, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      const { pes: packets } = demuxer.feed(buffer.subarray(0, bytesRead));
      if (packets.length > 0) await writeFrames(packets);
    }
    const rest = demuxer.flushPendingAudio();
    if (rest.length > 0) await writeFrames(rest);
    await flushStereoRun();
    // 途中で止まっていたら、書きかけを残さない
    if (stopped() || writer.count === 0) return null;
    await buffered.flush();
    ok = true;
    return {
      path: output,
      frames: writer.count,
      tracks: mode === "dual" ? 2 : 1,
      reencodeFailed,
      replacedAll: writer.count > 0 && !wroteAudio,
    };
  } catch {
    return null;
  } finally {
    await input?.close().catch(() => {});
    await file?.close().catch(() => {});
    if (!ok) {
      try {
        removeIfExists(output);
      } catch {
        // 後始末に失敗しても null を返す
      }
    }
  }
}
