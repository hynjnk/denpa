/**
 * **途中から現れる AAC の音声を、デコードも再エンコードもせず音声だけの TS に写す。**
 * 元の ADTS のフレームを PES から取り出し、本編の 0 秒へ時刻をずらして書き直す。
 * デュアルモノの ES は 2 本のステレオ AAC トラックに分け、ステレオの区間は同じフレームを
 * 2 本とも写す。普通のステレオ・モノラル・5.1ch は 1 本のトラックに写し、モノラル・ステレオの
 * 複数ブロックのフレームは 1 ブロックずつに分ける。
 */
import { type FileHandle, open } from "node:fs/promises";

import {
  type AdtsHeader,
  parseAdtsHeader,
  repackDualMonoAdtsAsStereo,
  type RepackedStereoAdtsFramesResult,
  repackStereoAdtsFrames,
  splitAdtsBlocks,
} from "@danything/arib/aac";
import { silentStereoAdtsFrame } from "@danything/arib/aac-silence";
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
import { removeIfExists } from "./fsx";
import type { AudioEs } from "./late-audio";
import { openRecording } from "./recording-io";

/** 書き出す音声だけの TS の主音声 PID。選局する物理チャンネルではなく、denpa が作る一時ファイルの中の番号 */
export const LATE_PID = 0x110;
/** デュアルモノを 2 本のステレオ AAC に分けたときの副音声 PID */
export const LATE_SUB_PID = 0x111;

type OutputMode = "single" | "dual";

export interface LateAudioCopy {
  path: string;
  /** 1 本のトラックに書いたフレーム (組) の数 */
  frames: number;
  /** 書いた音声トラックの数。1 本のときは 1、デュアルモノを 2 本のステレオ AAC に分けたときは 2 */
  tracks: 1 | 2;
  /** 書いたフレームをすべて無音に置き換えたか */
  replacedAll: boolean;
}

export interface CopyLateAudioOptions {
  /** 番組表がデュアルモノ (`component_type = 2`) と言っているか。最初のフレームから 2 本のステレオ AAC に分ける */
  dualMono?: boolean;
}

/**
 * **録画の TS から、途中から現れる AAC の ES を、本編の物差しに合わせた音声だけの TS に写す。**
 *
 * 音をデコードしない。config0 以外の 1 ブロックのフレームは元のバイト列のまま写し
 * (`parseAdtsHeader` の `protectionAbsent` が偽の CRC 付きのヘッダも含む)、
 * モノラル・ステレオの複数ブロックのフレームは 1 ブロックずつに分ける。再生する側はこの TS を
 * `chapterArgs` で本編に `-c copy` で写す。
 *
 * デュアルモノ (`channel_configuration = 0` の 2 つの `SCE`) は、2 本のステレオ AAC
 * トラックに分けて書く。番組表がデュアルモノと言うとき、または最初のフレームが
 * デュアルモノの 2 `SCE` のときは、最初から 2 本で書く。2 本のモードではステレオ (`CPE`) の
 * 区間も同じステレオのフレームを 2 本とも写す (再エンコードしない)。ヘッダが読める壊れたフレームや
 * 写せないフレームは、同じ時刻のステレオの無音を 2 本とも書く。ADTS ヘッダを読めないフレームは捨てる。
 * デュアルモノでないときは 1 本に書き、途中で現れた config0 はステレオに組み直す
 *
 * @param source 元の TS (または復号・詰め替えした TS)。読み込みは `recording-io` を通す
 * @param es 写す音声の ES (`scanAudioEs` が見つけたもの。`resume` から読む)
 * @param offset 本編の 0 秒に合わせるずらし幅 (秒。`late-audio.lateOffset`)
 * @param output 書き出す音声だけの TS (失敗したら消す)
 * @param signal 中止の合図
 * @param options デュアルモノとして 2 本のステレオ AAC に分けるか
 * @returns 書けたときは `{ path, frames, tracks, replacedAll }`。読めない・中止した・フレームが無いときは `null`
 */
export async function copyLateAudio(
  source: string,
  es: AudioEs,
  offset: number,
  output: string,
  signal?: AbortSignal,
  options: CopyLateAudioOptions = {},
): Promise<LateAudioCopy | null> {
  let input: Awaited<ReturnType<typeof openRecording>> | null = null;
  let file: FileHandle | null = null;
  let ok = false;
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
    let wroteAudio = false;
    const stopped = (): boolean => signal?.aborted === true;
    const buffer = new Uint8Array(READ_CHUNK);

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
        silence: boolean,
      ): Promise<void> => {
        // 本編の 0 秒より手前 (先頭を捨てた所より前) は書かない。無音で埋めない
        if (pts < 0) return;
        if (!silence) wroteAudio = true;
        await writer.write({ pts: pts % WRAP, main: frame });
      };
      if (header.channelConfiguration !== 0) {
        if (
          header.rawDataBlocks > 1 &&
          (header.channelConfiguration === 1 ||
            header.channelConfiguration === 2)
        ) {
          const split = splitAdtsBlocks(data);
          if (split.kind !== "split") return;
          for (let i = 0; i < split.frames.length; i++)
            await writeOne(blockTicks(i), split.frames[i]!, false);
          return;
        }
        // 5.1ch などの複数ブロックのフレームは分割せず、そのまま 1 つとして写す
        await writeOne(baseTicks, data, false);
        return;
      }
      const repacked = repackDualMonoAdtsAsStereo(data);
      if (repacked.kind === "stereo") {
        if (header.rawDataBlocks === 1) {
          await writeOne(baseTicks, repacked.frame, false);
          return;
        }
        const split = splitAdtsBlocks(repacked.frame);
        if (split.kind === "split") {
          for (let i = 0; i < split.frames.length; i++)
            await writeOne(blockTicks(i), split.frames[i]!, false);
          return;
        }
      }
      const silence = silentStereoAdtsFrame(header.samplingFrequencyIndex, 1);
      if (silence === null) return;
      for (let i = 0; i < header.rawDataBlocks; i++)
        await writeOne(blockTicks(i), silence, true);
    };

    const writeDual = async (
      header: AdtsHeader,
      data: Uint8Array,
      baseTicks: number,
      known: RepackedStereoAdtsFramesResult | null,
    ): Promise<void> => {
      const blockTicks = (index: number): number =>
        baseTicks + Math.round((index * 1024 * CLOCK) / header.sampleRate);
      const writePair = async (
        pts: number,
        main: Uint8Array,
        sub: Uint8Array,
        silence: boolean,
      ): Promise<void> => {
        if (pts < 0) return;
        if (!silence) wroteAudio = true;
        await writer.write({ pts: pts % WRAP, main, sub });
      };
      const result = known ?? repackStereoAdtsFrames(data);
      if (result.kind === "split") {
        for (let i = 0; i < result.main.length; i++)
          await writePair(
            blockTicks(i),
            result.main[i]!,
            result.sub[i] ?? result.main[i]!,
            false,
          );
        return;
      }
      if (result.kind === "stereo") {
        for (let i = 0; i < result.frames.length; i++) {
          const frame = result.frames[i]!;
          await writePair(blockTicks(i), frame, frame.slice(), false);
        }
        return;
      }
      const silence = silentStereoAdtsFrame(header.samplingFrequencyIndex, 1);
      if (silence === null) return;
      for (let i = 0; i < header.rawDataBlocks; i++)
        await writePair(blockTicks(i), silence, silence.slice(), true);
    };

    const writeFrame = async (frame: AdtsFrame): Promise<void> => {
      const header = parseAdtsHeader(frame.data);
      // ADTS として読めないフレームは写さない (モードも決めない)
      if (header === null) return;
      let initial: RepackedStereoAdtsFramesResult | null = null;
      if (mode === null) {
        if (header.channelConfiguration === 0) {
          initial = repackStereoAdtsFrames(frame.data);
          mode = initial.kind === "split" ? "dual" : "single";
        } else mode = "single";
      }
      // PTS は 90kHz。最初の PES の時刻を `es.first` として、本編の物差しへ写す
      const unwrapped = unwrap(frame.pts, lastPts);
      lastPts = unwrapped;
      const ticks = unwrapped + offsetTicks;
      if (mode === "dual") {
        await writeDual(header, frame.data, ticks, initial);
        return;
      }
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
    // 途中で止まっていたら、書きかけを残さない
    if (stopped() || writer.count === 0) return null;
    await buffered.flush();
    ok = true;
    return {
      path: output,
      frames: writer.count,
      tracks: mode === "dual" ? 2 : 1,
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
