/**
 * **録画の TS から選んだ音声を、2 本のステレオ AAC の音声だけの TS に写す。**
 * デュアルモノの 2 つの SCE は左右それぞれをステレオに写して 2 本にし、普通のステレオ・モノラルは
 * 同じステレオのフレームを 2 本とも写す。複数ブロックのフレームは 1 ブロックずつに分け、
 * 壊れたフレームは無音のステレオ AAC-LC に置き換え、PTS の隙間を残さない。
 */
import { type AdtsHeader, repackStereoAdtsFrames } from "@danything/arib/aac";
import { silentStereoAdtsFrame } from "@danything/arib/aac-silence";
import { concatBytes } from "@danything/arib/bytes";
import { AacFrameClock } from "@danything/arib/pes-recording";
import { STREAM_AAC } from "@danything/arib/psi";

import {
  findFrameStart,
  readAlignedFrame,
  truncatedHeader,
  UnsupportedStream,
} from "./adts-framing";
import {
  type DroppedFrames,
  isIoError,
  runSidecar,
  type SidecarFrame,
  type SidecarReader,
} from "./audio-sidecar";

export type { DroppedFrames };

/** 書き出す音声だけの TS の PID */
export const MAIN_PID = 0x110;
export const SUB_PID = 0x111;

export type SplitDualMonoAudioResult =
  | { kind: "split"; path: string; frames: number; dropped: DroppedFrames }
  | { kind: "unsupported"; reason: string; io?: boolean };

/** 1 本の PES を、溜めていた端数と繋いで ADTS のフレームに切る */
class FrameReader implements SidecarReader {
  private rest = new Uint8Array(0);
  private readonly clock = new AacFrameClock();
  /** 未適用の PES の PTS。offset はいまの `rest` の先頭からの位置 */
  private markers: { offset: number; pts: number }[] = [];
  private aligned = false;
  private droppedCount = 0;
  private droppedSeconds = 0;

  get split(): boolean {
    return true;
  }

  get channelConfiguration(): number {
    return 2;
  }

  get dropped(): DroppedFrames {
    return { frames: this.droppedCount, seconds: this.droppedSeconds };
  }

  feed(data: Uint8Array, pts: number | null): SidecarFrame[] | string {
    const restLength = this.rest.length;
    if (pts !== null) this.addMarker(restLength, pts);
    const buffer = restLength === 0 ? data : concatBytes([this.rest, data]);
    const out: SidecarFrame[] = [];
    let at = 0;
    while (at < buffer.length) {
      if (!this.aligned) {
        const scan = findFrameStart(buffer, at, false);
        if (scan.kind === "pending") {
          at = scan.at;
          break;
        }
        at = scan.at;
        this.aligned = true;
      }
      this.applyMarkers(at);
      let read;
      try {
        read = readAlignedFrame(buffer, at);
      } catch (error) {
        if (error instanceof UnsupportedStream) {
          // 録画途中の TS パケット欠けや誤りで同期が崩れたら、壊れた箇所を読み飛ばして次の有効なフレームへ合わせ直す
          this.aligned = false;
          at += 1;
          continue;
        }
        throw error;
      }
      if (read.kind === "incomplete") break;
      const frame = buffer.subarray(at, read.end);
      out.push(...this.frame(read.header, frame));
      at = read.end;
    }
    this.rest = at === buffer.length ? new Uint8Array(0) : buffer.slice(at);
    this.shiftMarkers(at);
    return out;
  }

  private addMarker(offset: number, pts: number): void {
    this.markers = this.markers.filter((marker) => marker.offset !== offset);
    this.markers.push({ offset, pts });
  }

  /** フレームの先頭が `start` のとき、そこまでの PES の PTS を順に合わせ直す */
  private applyMarkers(start: number): void {
    while (this.markers.length > 0 && this.markers[0]!.offset <= start) {
      const marker = this.markers.shift()!;
      this.clock.setAnchor(marker.pts);
    }
  }

  private shiftMarkers(consumed: number): void {
    for (const marker of this.markers)
      marker.offset = Math.max(0, marker.offset - consumed);
  }

  private frame(header: AdtsHeader, data: Uint8Array): SidecarFrame[] {
    // 最初の PTS が届く前は、写さずに読み飛ばす
    if (this.clock.current(header.sampleRate) === null) return [];
    const result = repackStereoAdtsFrames(data);
    if (result.kind === "split")
      return result.main.map((main, i) =>
        this.emit(header, main, result.sub[i]!),
      );
    if (result.kind === "stereo")
      return result.frames.map((block) =>
        this.emit(header, block, block.slice()),
      );
    return this.silence(header);
  }

  private pts(header: AdtsHeader): number {
    const pts = this.clock.current(header.sampleRate);
    if (pts === null) throw new UnsupportedStream("pts");
    return pts;
  }

  private emit(
    header: AdtsHeader,
    main: Uint8Array,
    sub: Uint8Array,
  ): SidecarFrame {
    const pts = this.pts(header);
    this.clock.step(1024);
    return { pts, main, sub };
  }

  /** 壊れた・写せないフレームの raw_data_block の数だけ無音のステレオ AAC-LC に置き換える */
  private silence(header: AdtsHeader): SidecarFrame[] {
    const blocks = header.rawDataBlocks;
    const frame = silentStereoAdtsFrame(header.samplingFrequencyIndex, 1);
    if (frame === null) throw new UnsupportedStream("silence template");
    const out: SidecarFrame[] = [];
    for (let i = 0; i < blocks; i++) {
      const pts = this.pts(header);
      this.clock.step(1024);
      out.push({ pts, main: frame, sub: frame.slice() });
    }
    this.droppedCount += blocks;
    this.droppedSeconds += (1024 * blocks) / header.sampleRate;
    return out;
  }

  /** 末尾に残った途中のフレーム。ヘッダが読めれば無音にして返し、読めなければ捨てる */
  finish(): SidecarFrame[] {
    const out: SidecarFrame[] = [];
    if (!this.aligned && this.rest.length > 0) {
      let at = 0;
      for (;;) {
        const scan = findFrameStart(this.rest, at, true);
        if (scan.kind !== "found") break;
        this.aligned = true;
        at = scan.at;
        let again = false;
        for (;;) {
          this.applyMarkers(at);
          let read;
          try {
            read = readAlignedFrame(this.rest, at);
          } catch (error) {
            if (error instanceof UnsupportedStream) {
              this.aligned = false;
              at += 1;
              again = true;
              break;
            }
            throw error;
          }
          if (read.kind === "incomplete") break;
          const frame = this.rest.subarray(at, read.end);
          out.push(...this.frame(read.header, frame));
          at = read.end;
        }
        if (!again) break;
      }
      this.rest = this.rest.slice(at);
      this.shiftMarkers(at);
    }
    if (this.aligned && this.rest.length >= 7) {
      this.applyMarkers(0);
      const header = truncatedHeader(this.rest);
      if (header !== null && this.clock.current(header.sampleRate) !== null)
        out.push(...this.silence(header));
    }
    this.rest = new Uint8Array(0);
    this.markers = [];
    return out;
  }
}

/** **録画の TS から音声を 1 本選び、2 本のステレオ AAC の音声だけの TS を書く。** */
export async function splitDualMonoAudio(
  source: string,
  output: string,
  audioStream = 0,
  signal?: AbortSignal,
  audioPid: number | null = null,
): Promise<SplitDualMonoAudioResult> {
  const result = await runSidecar({
    source,
    output,
    audioStream,
    audioPid,
    streamType: STREAM_AAC,
    mainPid: MAIN_PID,
    subPid: SUB_PID,
    ...(signal === undefined ? {} : { signal }),
    openReader: () => new FrameReader(),
    flushPending: true,
  });
  if (result.kind === "written")
    return {
      kind: "split",
      path: output,
      frames: result.frames,
      dropped: result.dropped,
    };
  if (result.kind === "unsupported")
    return { kind: "unsupported", reason: result.reason };
  const error = result.error;
  if (error instanceof UnsupportedStream)
    return { kind: "unsupported", reason: error.reason };
  return {
    kind: "unsupported",
    reason: error instanceof Error ? error.message : "unknown",
    ...(isIoError(error) ? { io: true } : {}),
  };
}
