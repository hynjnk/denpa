/**
 * **録画の TS から選んだ音声を、2 本のモノラル AAC の音声だけの TS に写す。**
 * デュアルモノの 2 つの SCE は左右それぞれをモノラルに分け、普通のモノラルは同じモノラルを
 * 2 本とも写す。ステレオ (CPE) は左右を混ぜてモノラルに再エンコードし、同じ音を 2 本に写す (`mono-aac.ts`)。
 * 複数ブロックのフレームは 1 ブロックずつに分け、壊れたフレームは無音のモノラル AAC-LC に
 * 置き換え、PTS の隙間を残さない。
 */
import {
  type AdtsHeader,
  splitDualMonoAdtsMonoFrames,
} from "@danything/arib/aac";
import { silentMonoAdtsFrame } from "@danything/arib/aac-silence";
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
} from "./audio-sidecar";
import { config } from "./config";
import { encodeStereoRunAsMono, stereoRunFrameLimit } from "./mono-aac";

export type { DroppedFrames };

/** 書き出す音声だけの TS の PID */
export const MAIN_PID = 0x110;
export const SUB_PID = 0x111;

export type SplitDualMonoAudioResult =
  | {
      kind: "split";
      path: string;
      frames: number;
      dropped: DroppedFrames;
      /** ステレオ区間のモノラルへの再エンコードに失敗し、無音に置き換えた区間がある */
      reencodeFailed: boolean;
    }
  | { kind: "unsupported"; reason: string; io?: boolean };

/** PTS の連続したステレオの並び。まとめてモノラルに再エンコードする */
interface StereoRun {
  sampleRate: number;
  rateIndex: number;
  frames: Uint8Array[];
  pts: number[];
  /** 次のブロックの PTS がこれと違えば別の並びとして切る */
  nextPts: number;
}

/** 1 本の PES を、溜めていた端数と繋いで ADTS のフレームに切る */
class FrameReader {
  private rest = new Uint8Array(0);
  private readonly clock = new AacFrameClock();
  /** 未適用の PES の PTS。offset はいまの `rest` の先頭からの位置 */
  private markers: { offset: number; pts: number }[] = [];
  private aligned = false;
  private droppedCount = 0;
  private droppedSeconds = 0;
  private failedReencode = false;
  private run: StereoRun | null = null;

  constructor(
    private readonly output: string,
    private readonly signal?: AbortSignal,
  ) {}

  get split(): boolean {
    return true;
  }

  get channelConfiguration(): number {
    return 1;
  }

  get dropped(): DroppedFrames {
    return { frames: this.droppedCount, seconds: this.droppedSeconds };
  }

  get reencodeFailed(): boolean {
    return this.failedReencode;
  }

  async feed(
    data: Uint8Array,
    pts: number | null,
  ): Promise<SidecarFrame[] | string> {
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
        if (!(error instanceof UnsupportedStream)) throw error;
        // 録画途中の TS パケット欠けや誤りで同期が崩れたら、溜めたステレオ区間を書いてから次の有効なフレームへ合わせ直す
        const flushed = await this.flushStereo();
        if (typeof flushed === "string") return flushed;
        out.push(...flushed);
        this.aligned = false;
        at += 1;
        continue;
      }
      if (read.kind === "incomplete") break;
      const frame = buffer.subarray(at, read.end);
      const frames = await this.frame(read.header, frame);
      if (typeof frames === "string") return frames;
      out.push(...frames);
      at = read.end;
    }
    this.rest = at === buffer.length ? new Uint8Array(0) : buffer.slice(at);
    this.shiftMarkers(at);
    return out;
  }

  async finish(): Promise<SidecarFrame[] | string> {
    const out: SidecarFrame[] = [];
    let at = 0;
    for (;;) {
      if (!this.aligned && this.rest.length > 0) {
        const scan = findFrameStart(this.rest, at, true);
        if (scan.kind !== "found") break;
        this.aligned = true;
        at = scan.at;
      }
      if (!this.aligned) break;
      this.applyMarkers(at);
      let read;
      try {
        read = readAlignedFrame(this.rest, at);
      } catch (error) {
        if (!(error instanceof UnsupportedStream)) throw error;
        // 末尾の壊れたフレームの前に溜めたステレオ区間を書いてから、次の有効なフレームへ合わせ直す
        const flushed = await this.flushStereo();
        if (typeof flushed === "string") return flushed;
        out.push(...flushed);
        this.aligned = false;
        at += 1;
        continue;
      }
      if (read.kind === "incomplete") break;
      const frame = this.rest.subarray(at, read.end);
      const frames = await this.frame(read.header, frame);
      if (typeof frames === "string") return frames;
      out.push(...frames);
      at = read.end;
    }
    this.rest = this.rest.slice(at);
    this.shiftMarkers(at);
    if (this.aligned && this.rest.length >= 7) {
      this.applyMarkers(0);
      const header = truncatedHeader(this.rest);
      if (header !== null && this.clock.current(header.sampleRate) !== null) {
        const flushed = await this.flushStereo();
        if (typeof flushed === "string") return flushed;
        out.push(...flushed);
        const silence = this.silence(header);
        if (typeof silence === "string") return silence;
        out.push(...silence);
      }
    }
    const flushed = await this.flushStereo();
    if (typeof flushed === "string") return flushed;
    out.push(...flushed);
    this.rest = new Uint8Array(0);
    this.markers = [];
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

  private async frame(
    header: AdtsHeader,
    data: Uint8Array,
  ): Promise<SidecarFrame[] | string> {
    // 最初の PTS が届く前は時刻を付けられないので、フレームを捨てる (落とした数に数えない)
    if (this.pts(header) === null) return [];
    const result = splitDualMonoAdtsMonoFrames(data);
    const out: SidecarFrame[] = [];
    if (result.kind === "stereo") {
      for (const normalized of result.frames) {
        const failure = await this.emitStereoBlock(header, normalized, out);
        if (failure !== null) return failure;
      }
      return out;
    }
    if (result.kind === "split") {
      for (let i = 0; i < result.main.length; i++) {
        const failure = await this.emitSplitBlock(
          header,
          result.main[i]!,
          result.sub[i]!,
          out,
        );
        if (failure !== null) return failure;
      }
      return out;
    }
    if (result.kind === "mono") {
      for (const frame of result.frames) {
        const failure = await this.emitMonoBlock(header, frame, out);
        if (failure !== null) return failure;
      }
      return out;
    }
    if (result.kind === "blocks") {
      for (const block of result.blocks) {
        const failure =
          block.kind === "split"
            ? await this.emitSplitBlock(header, block.main, block.sub, out)
            : block.kind === "stereo"
              ? await this.emitStereoBlock(header, block.frame, out)
              : await this.emitMonoBlock(header, block.frame, out);
        if (failure !== null) return failure;
      }
      return out;
    }
    const flushed = await this.flushStereo();
    if (typeof flushed === "string") return flushed;
    out.push(...flushed);
    const silence = this.silence(header);
    if (typeof silence === "string") return silence;
    out.push(...silence);
    return out;
  }

  private async emitStereoBlock(
    header: AdtsHeader,
    normalized: Uint8Array,
    out: SidecarFrame[],
  ): Promise<string | null> {
    const pts = this.pts(header);
    if (pts === null) return null;
    this.clock.step(1024);
    const nextPts = this.clock.current(header.sampleRate);
    if (nextPts === null) return null;
    const run = this.run;
    if (
      run !== null &&
      (run.sampleRate !== header.sampleRate ||
        run.rateIndex !== header.samplingFrequencyIndex ||
        run.nextPts !== pts ||
        run.frames.length >= stereoRunFrameLimit(run.sampleRate))
    ) {
      const flushed = await this.flushStereo();
      if (typeof flushed === "string") return flushed;
      out.push(...flushed);
    }
    if (this.run === null)
      this.run = {
        sampleRate: header.sampleRate,
        rateIndex: header.samplingFrequencyIndex,
        frames: [],
        pts: [],
        nextPts,
      };
    this.run.frames.push(normalized);
    this.run.pts.push(pts);
    this.run.nextPts = nextPts;
    return null;
  }

  private async emitSplitBlock(
    header: AdtsHeader,
    main: Uint8Array,
    sub: Uint8Array,
    out: SidecarFrame[],
  ): Promise<string | null> {
    const pts = this.pts(header);
    if (pts === null) return null;
    const flushed = await this.flushStereo();
    if (typeof flushed === "string") return flushed;
    out.push(...flushed);
    this.clock.step(1024);
    out.push({ pts, main, sub });
    return null;
  }

  private async emitMonoBlock(
    header: AdtsHeader,
    frame: Uint8Array,
    out: SidecarFrame[],
  ): Promise<string | null> {
    const pts = this.pts(header);
    if (pts === null) return null;
    const flushed = await this.flushStereo();
    if (typeof flushed === "string") return flushed;
    out.push(...flushed);
    this.clock.step(1024);
    out.push({ pts, main: frame, sub: frame });
    return null;
  }

  private async flushStereo(): Promise<SidecarFrame[] | string> {
    const run = this.run;
    if (run === null) return [];
    this.run = null;
    if (this.aborted()) return "aborted";
    if (run.frames.length === 0) return [];
    const result = await encodeStereoRunAsMono(run.frames, {
      ffmpeg: config.ffmpeg,
      sampleRate: run.sampleRate,
      inputPath: `${this.output}.mono-in`,
      ...(this.signal === undefined ? {} : { signal: this.signal }),
    });
    if (!result.ok) {
      if (result.aborted === true || this.aborted()) return "aborted";
      if (result.io === true) throw stereoIoError(result.reason, result.error);
      this.failedReencode = true;
      return this.stereoFallback(run);
    }
    if (result.frames.length !== run.frames.length) {
      this.failedReencode = true;
      return this.stereoFallback(run);
    }
    return run.pts.map((pts, i) => {
      const frame = result.frames[i]!;
      return { pts, main: frame, sub: frame };
    });
  }

  private aborted(): boolean {
    return this.signal?.aborted === true;
  }

  /** 再エンコードできなかった並びを、同じ数の無音のモノラルにする */
  private stereoFallback(run: StereoRun): SidecarFrame[] | string {
    const frame = silentMonoAdtsFrame(run.rateIndex, 1);
    if (frame === null) return "silence template";
    this.droppedCount += run.frames.length;
    this.droppedSeconds += (1024 * run.frames.length) / run.sampleRate;
    return run.pts.map((pts) => ({ pts, main: frame, sub: frame }));
  }

  private pts(header: AdtsHeader): number | null {
    return this.clock.current(header.sampleRate);
  }

  /** 壊れた・写せないフレームの raw_data_block の数だけ無音のモノラルにする */
  private silence(header: AdtsHeader): SidecarFrame[] | string {
    const blocks = header.rawDataBlocks;
    const frame = silentMonoAdtsFrame(header.samplingFrequencyIndex, 1);
    if (frame === null) return "silence template";
    const out: SidecarFrame[] = [];
    for (let i = 0; i < blocks; i++) {
      const pts = this.pts(header);
      if (pts === null) return [];
      this.clock.step(1024);
      out.push({ pts, main: frame, sub: frame });
    }
    this.droppedCount += blocks;
    this.droppedSeconds += (1024 * blocks) / header.sampleRate;
    return out;
  }
}

function stereoIoError(reason: string, cause: unknown): Error {
  if (cause instanceof Error && isIoError(cause)) return cause;
  const error = new Error(reason) as Error & { code?: string };
  error.code = "EIO";
  return error;
}

/** **録画の TS から音声を 1 本選び、2 本のモノラル AAC の音声だけの TS を書く。** */
export async function splitDualMonoAudio(
  source: string,
  output: string,
  audioStream = 0,
  signal?: AbortSignal,
  audioPid: number | null = null,
): Promise<SplitDualMonoAudioResult> {
  const readerRef: { current: FrameReader | null } = { current: null };
  const result = await runSidecar({
    source,
    output,
    audioStream,
    audioPid,
    streamType: STREAM_AAC,
    mainPid: MAIN_PID,
    subPid: SUB_PID,
    ...(signal === undefined ? {} : { signal }),
    openReader: () => {
      const reader = new FrameReader(output, signal);
      readerRef.current = reader;
      return reader;
    },
    flushPending: true,
  });
  if (result.kind === "written")
    return {
      kind: "split",
      path: output,
      frames: result.frames,
      dropped: result.dropped,
      reencodeFailed: readerRef.current?.reencodeFailed === true,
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
