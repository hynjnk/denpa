/**
 * **録画の TS から普通の AAC (ADTS) を 1 本選び、音声だけの TS に写す。**
 * 録画の先頭は ADTS フレームの途中から始まることが多いので、読める最初のフレームまで
 * 読み飛ばしてから、元の ADTS フレームをデコードも再エンコードもせずに書く。
 * 複数ブロックのフレームは 1 ブロックずつに分け、壊れたフレームや要素を読めないフレーム、
 * 分けられない複数ブロックのフレームに当たったときは、読み飛ばして次の有効なフレームへ
 * 同期を取り直す。末尾の途中のフレームは捨てる。
 */
import { type FileHandle, open } from "node:fs/promises";

import {
  type AdtsHeader,
  repackDualMonoAdtsAsStereo,
  splitAdtsBlocks,
  splitDualMonoAdtsDetailed,
} from "@danything/arib/aac";
import { concatBytes } from "@danything/arib/bytes";
import {
  AacFrameClock,
  RecordingPesDemuxer,
} from "@danything/arib/pes-recording";

import {
  findFrameStart,
  readAlignedFrame,
  UnsupportedStream,
} from "./adts-framing";
import {
  BufferedWriter,
  isIoError,
  READ_CHUNK,
  type SidecarFrame,
  type SidecarReader,
  SidecarTsWriter,
} from "./audio-sidecar";
import { removeIfExists } from "./fsx";
import { openRecording } from "./recording-io";

export const AAC_PID = 0x110;

export type CopyAacAudioResult =
  | { kind: "copied"; path: string; frames: number; resyncs: number }
  | { kind: "unsupported"; reason: string; io?: boolean };

type ConvertResult =
  | { kind: "frames"; frames: Uint8Array[] }
  | { kind: "skip" }
  | { kind: "resync" };

/** PES の中身を、先頭にある途中のフレームを読み飛ばしながら有効な ADTS フレームに切る */
class AacCopyReader implements SidecarReader {
  private rest = new Uint8Array(0);
  private readonly clock = new AacFrameClock();
  private markers: { offset: number; pts: number }[] = [];
  private aligned = false;
  private resyncCount = 0;

  get resyncs(): number {
    return this.resyncCount;
  }

  get split(): boolean {
    return true;
  }

  get channelConfiguration(): number {
    return 0;
  }

  get dropped() {
    return { frames: 0, seconds: 0 };
  }

  feed(data: Uint8Array, pts: number | null): SidecarFrame[] {
    const restLength = this.rest.length;
    if (pts !== null) this.addMarker(restLength, pts);
    const buffer = restLength === 0 ? data : concatBytes([this.rest, data]);
    const { out, consumed } = this.drain(buffer, false);
    this.rest =
      consumed === buffer.length ? new Uint8Array(0) : buffer.slice(consumed);
    this.shiftMarkers(consumed);
    return out;
  }

  finish(): SidecarFrame[] {
    if (this.rest.length === 0) {
      this.markers = [];
      return [];
    }
    const { out } = this.drain(this.rest, true);
    this.rest = new Uint8Array(0);
    this.markers = [];
    return out;
  }

  private drain(
    buffer: Uint8Array,
    eof: boolean,
  ): { out: SidecarFrame[]; consumed: number } {
    const out: SidecarFrame[] = [];
    let at = 0;
    while (at < buffer.length) {
      if (!this.aligned) {
        const scan = findFrameStart(buffer, at, eof);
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
          this.resyncCount++;
          at += 1;
          continue;
        }
        throw error;
      }
      if (read.kind === "incomplete") {
        if (!eof) break;
        // 末尾で長さが合わないヘッダの後ろに、有効なフレームと次のフレームヘッダがあるときは同期を取り直す
        const hidden = findFrameStart(buffer, at + 1, false);
        if (hidden.kind === "found") {
          this.aligned = true;
          this.resyncCount++;
          at = hidden.at;
          continue;
        }
        break;
      }
      const frame = buffer.subarray(at, read.end);
      const converted = this.convert(read.header, frame);
      if (converted.kind === "resync") {
        // 壊れたフレームや要素を読めないフレーム、分けられない複数ブロックのフレームは時刻を進めず、1 バイト先から同期を取り直す
        this.aligned = false;
        this.resyncCount++;
        at += 1;
        continue;
      }
      if (converted.kind === "skip") {
        // 分けられる複数ブロックの SBR 付き config0 は出力せず、PTS があればブロック数ぶん時刻を進める
        if (this.clock.current(read.header.sampleRate) !== null)
          this.clock.step(1024 * read.header.rawDataBlocks);
        at = read.end;
        continue;
      }
      // 最初の PTS が届く前のフレームは出力せず、時刻も進めない
      if (this.clock.current(read.header.sampleRate) === null) {
        at = read.end;
        continue;
      }
      for (const outFrame of converted.frames) {
        const pts = this.clock.current(read.header.sampleRate)!;
        this.clock.step(1024);
        out.push({ pts, main: outFrame });
      }
      at = read.end;
    }
    return { out, consumed: at };
  }

  private convert(header: AdtsHeader, frame: Uint8Array): ConvertResult {
    if (header.channelConfiguration === 0) {
      // デュアルモノは 1 本のトラックとして写せる形式へ組み直してから、ブロックごとに分ける
      const repacked = repackDualMonoAdtsAsStereo(frame);
      if (repacked.kind === "stereo") {
        if (header.rawDataBlocks === 1) {
          return { kind: "frames", frames: [repacked.frame] };
        }
        const split = splitAdtsBlocks(repacked.frame);
        return split.kind === "split"
          ? { kind: "frames", frames: split.frames }
          : { kind: "resync" };
      }
      if (repacked.kind === "corrupt" || repacked.reason === "element") {
        return { kind: "resync" };
      }
      if (repacked.reason === "sbr") {
        if (splitDualMonoAdtsDetailed(frame).kind !== "split") {
          return { kind: "resync" };
        }
        // 1 ブロックの SBR 付き config0 はそのまま写し、複数ブロックは出力せず時刻だけを進める
        return header.rawDataBlocks === 1
          ? { kind: "frames", frames: [frame.slice()] }
          : { kind: "skip" };
      }
      if (header.rawDataBlocks === 1) {
        // 組み直せない 1 ブロックのフレームはそのまま写し、録画全体の音声を失わないようにする
        return { kind: "frames", frames: [frame.slice()] };
      }
      return { kind: "resync" };
    }
    if (header.rawDataBlocks === 1) {
      // 1 ブロックのフレームは CRC 付きでもバイト列をそのまま写す
      return { kind: "frames", frames: [frame.slice()] };
    }
    const split = splitAdtsBlocks(frame);
    return split.kind === "split"
      ? { kind: "frames", frames: split.frames }
      : { kind: "resync" };
  }

  private addMarker(offset: number, pts: number): void {
    this.markers = this.markers.filter((marker) => marker.offset !== offset);
    this.markers.push({ offset, pts });
  }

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
}

/**
 * **録画の TS から選んだ普通の AAC を、1 本の ADTS の音声だけの TS に写す。**
 * 先頭のフレームの途中を読み飛ばし、読めるフレームの ADTS をそのまま書く。
 * 音声の PID を直接読み、途中の PMT の変化では止めない。
 * 読めない・対応しないときは `unsupported`、入出力の失敗は `io` を付けて返す。
 */
export async function copyAacAudio(
  source: string,
  output: string,
  audioPid: number,
  signal?: AbortSignal,
): Promise<CopyAacAudioResult> {
  if (!Number.isInteger(audioPid) || audioPid < 0)
    return { kind: "unsupported", reason: "audio pid" };
  const stopped = (): boolean => signal?.aborted === true;
  let input: Awaited<ReturnType<typeof openRecording>> | null = null;
  let file: FileHandle | null = null;
  let ok = false;
  try {
    removeIfExists(output);
    file = await open(output, "w");
    input = await openRecording(source);
    const buffered = new BufferedWriter(file);
    const writer = new SidecarTsWriter(buffered, AAC_PID, AAC_PID);
    const demuxer = new RecordingPesDemuxer();
    demuxer.selectDirectAudio(audioPid);
    const reader = new AacCopyReader();
    const buffer = new Uint8Array(READ_CHUNK);
    let position = 0;

    const writeFrames = async (
      frames: SidecarFrame[],
    ): Promise<string | null> => {
      for (const frame of frames) {
        if (stopped()) return "aborted";
        await writer.write(frame);
      }
      return null;
    };

    for (;;) {
      if (stopped()) return { kind: "unsupported", reason: "aborted" };
      const { bytesRead } = await input.read(buffer, 0, READ_CHUNK, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      const { pes } = demuxer.feed(buffer.subarray(0, bytesRead));
      for (const packet of pes) {
        if (packet.pid !== audioPid) continue;
        const failure = await writeFrames(reader.feed(packet.data, packet.pts));
        if (failure !== null) return { kind: "unsupported", reason: failure };
      }
    }
    if (stopped()) return { kind: "unsupported", reason: "aborted" };
    for (const packet of demuxer.flushPendingAudio()) {
      if (packet.pid !== audioPid) continue;
      if (stopped()) return { kind: "unsupported", reason: "aborted" };
      const failure = await writeFrames(reader.feed(packet.data, packet.pts));
      if (failure !== null) return { kind: "unsupported", reason: failure };
    }
    const finished = await writeFrames(reader.finish());
    if (finished !== null) return { kind: "unsupported", reason: finished };
    if (stopped()) return { kind: "unsupported", reason: "aborted" };
    if (writer.count === 0) return { kind: "unsupported", reason: "no frames" };
    await buffered.flush();
    ok = true;
    return {
      kind: "copied",
      path: output,
      frames: writer.count,
      resyncs: reader.resyncs,
    };
  } catch (error) {
    if (stopped()) return { kind: "unsupported", reason: "aborted" };
    return {
      kind: "unsupported",
      reason: error instanceof Error ? error.message : String(error),
      ...(isIoError(error) ? { io: true } : {}),
    };
  } finally {
    await input?.close().catch(() => {});
    await file?.close().catch(() => {});
    if (!ok) {
      try {
        removeIfExists(output);
      } catch {
        // 後始末の失敗で結果を変えない
      }
    }
  }
}
