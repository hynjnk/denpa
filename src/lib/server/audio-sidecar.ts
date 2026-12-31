/** **音声だけの TS を書く共通の部品。** デュアルモノ・AAC LATM・普通の AAC・途中から現れる音声が使う。 */
import { type FileHandle, open } from "node:fs/promises";

import { concatBytes } from "@danything/arib/bytes";
import { RecordingPesDemuxer } from "@danything/arib/pes-recording";
import { PACKET, PID_PAT, STREAM_AAC } from "@danything/arib/psi";
import { packetize, patSection, programMap } from "@danything/arib/synth";
import { packetizePes, pes as makePes } from "@danything/arib/synth-av";

import { removeIfExists } from "./fsx";
import { openRecording } from "./recording-io";

/** 1 回に読む大きさ (約 1 MB) */
export const READ_CHUNK = PACKET * 5577;
const WRITE_CHUNK = 256 * 1024;
const PMT_PID = 0x1f0;
const SERVICE_ID = 1;
/** PAT と PMT を置き直す間隔 (フレーム数。48 kHz で約 1 秒) */
const SECTION_EVERY = 50;

/** ファイルの読み書きなど I/O の失敗か (対応しない形式の失敗と分ける) */
export function isIoError(error: unknown): boolean {
  return (
    error instanceof Error &&
    typeof (error as { code?: unknown }).code === "string"
  );
}

export interface DroppedFrames {
  frames: number;
  seconds: number;
}

/** 音声だけの TS に書く 1 フレーム。`sub` があれば 2 本 */
export interface SidecarFrame {
  pts: number;
  main: Uint8Array;
  sub?: Uint8Array;
}

/** ファイルへ順に書く (小さな塊を溜めてから 1 回で書く) */
export class BufferedWriter {
  private parts: Uint8Array[] = [];
  private size = 0;

  constructor(private readonly file: FileHandle) {}

  async write(data: Uint8Array): Promise<void> {
    this.parts.push(data);
    this.size += data.length;
    if (this.size >= WRITE_CHUNK) await this.flush();
  }

  async flush(): Promise<void> {
    if (this.size === 0) return;
    const data = concatBytes(this.parts);
    this.parts = [];
    this.size = 0;
    let at = 0;
    while (at < data.length) {
      const { bytesWritten } = await this.file.write(
        data,
        at,
        data.length - at,
      );
      if (bytesWritten <= 0) {
        const error = new Error("音声だけの TS を書き込めません") as Error & {
          code?: string;
        };
        error.code = "EIO";
        throw error;
      }
      at += bytesWritten;
    }
  }
}

/** 音声だけの TS に PAT・PMT と PES を書く (PAT・PMT は `SECTION_EVERY` フレームごと) */
export class SidecarTsWriter {
  private readonly patBytes = patSection([[SERVICE_ID, PMT_PID]]);
  private readonly sectionPackets = (section: Uint8Array) =>
    Math.ceil((1 + section.length) / (PACKET - 4));
  private pat = 0;
  private pmt = 0;
  private mainCounter = 0;
  private subCounter = 0;
  private frames = 0;

  constructor(
    private readonly writer: BufferedWriter,
    private readonly mainPid: number,
    private readonly subPid: number,
  ) {}

  get count(): number {
    return this.frames;
  }

  async write(frame: SidecarFrame): Promise<void> {
    if (this.frames % SECTION_EVERY === 0) {
      const pmtBytes = programMap(
        SERVICE_ID,
        0x1fff,
        frame.sub === undefined
          ? [[STREAM_AAC, this.mainPid]]
          : [
              [STREAM_AAC, this.mainPid],
              [STREAM_AAC, this.subPid],
            ],
      );
      await this.writer.write(packetize(PID_PAT, this.patBytes, this.pat));
      this.pat = (this.pat + this.sectionPackets(this.patBytes)) & 0x0f;
      await this.writer.write(packetize(PMT_PID, pmtBytes, this.pmt));
      this.pmt = (this.pmt + this.sectionPackets(pmtBytes)) & 0x0f;
    }
    const main = packetizePes(
      this.mainPid,
      makePes(0xc0, frame.pts, frame.main),
      this.mainCounter,
    );
    this.mainCounter = main.counter & 0x0f;
    await this.writer.write(main.packets);
    if (frame.sub !== undefined) {
      const sub = packetizePes(
        this.subPid,
        makePes(0xc0, frame.pts, frame.sub),
        this.subCounter,
      );
      this.subCounter = sub.counter & 0x0f;
      await this.writer.write(sub.packets);
    }
    this.frames++;
  }
}

/** 音声だけの TS に写す側の読み取り */
export interface SidecarReader {
  readonly split: boolean;
  readonly channelConfiguration: number;
  readonly dropped: DroppedFrames;
  /** 1 本の PES を読む。対応しない入力は理由の文字列 (時間のかかる読み取りは Promise でもよい) */
  feed(
    data: Uint8Array,
    pts: number | null,
  ): SidecarFrame[] | string | Promise<SidecarFrame[] | string>;
  /** 末尾に残ったフレーム。対応しない入力は理由の文字列 */
  finish(): SidecarFrame[] | string | Promise<SidecarFrame[] | string>;
  /** 読み取りが終わったあと (中止・失敗も含む) の後始末 */
  close?(): void | Promise<void>;
}

export interface SidecarRun {
  source: string;
  output: string;
  audioStream: number;
  audioPid: number | null;
  /** PMT で選ぶ音声の stream_type */
  streamType: number;
  mainPid: number;
  subPid: number;
  signal?: AbortSignal;
  openReader: () => SidecarReader;
  /** 終端で組み立てかけの PES も読むか (LATM は末尾のフレームを無音にする) */
  flushPending?: boolean;
}

export type SidecarRunResult =
  | {
      kind: "written";
      frames: number;
      split: boolean;
      channelConfiguration: number;
      dropped: DroppedFrames;
    }
  | { kind: "unsupported"; reason: string }
  | { kind: "failed"; error: unknown };

/** 選んだ音声の PES を読み、`SidecarReader` が返すフレームを音声だけの TS に書く (書けなければ消す) */
export async function runSidecar(
  options: SidecarRun,
): Promise<SidecarRunResult> {
  if (!Number.isInteger(options.audioStream) || options.audioStream < 0)
    return { kind: "unsupported", reason: "audio stream" };
  if (
    options.audioPid !== null &&
    (!Number.isInteger(options.audioPid) || options.audioPid < 0)
  )
    return { kind: "unsupported", reason: "audio pid" };
  const stopped = (): boolean => options.signal?.aborted === true;
  let input: Awaited<ReturnType<typeof openRecording>> | null = null;
  let file: FileHandle | null = null;
  let reader: SidecarReader | null = null;
  let ok = false;
  try {
    removeIfExists(options.output);
    file = await open(options.output, "w");
    input = await openRecording(options.source);
    const buffered = new BufferedWriter(file);
    const writer = new SidecarTsWriter(
      buffered,
      options.mainPid,
      options.subPid,
    );
    const demuxer = new RecordingPesDemuxer();
    if (options.audioPid !== null)
      demuxer.selectAudioPid(options.audioPid, options.streamType);
    else demuxer.selectAudioStream(options.audioStream, options.streamType);
    const sidecarReader = options.openReader();
    reader = sidecarReader;
    let selectedPid: number | null = options.audioPid;
    let sawAudio = false;
    const buffer = new Uint8Array(READ_CHUNK);
    let position = 0;

    const writeFrames = async (
      frames: SidecarFrame[] | string | Promise<SidecarFrame[] | string>,
    ): Promise<string | null> => {
      const resolved = await frames;
      if (typeof resolved === "string") return resolved;
      for (const frame of resolved) {
        if (stopped()) return "aborted";
        await writer.write(frame);
      }
      return null;
    };

    const feedPacket = async (packet: {
      data: Uint8Array;
      pts: number | null;
    }): Promise<string | null> =>
      writeFrames(sidecarReader.feed(packet.data, packet.pts));

    for (;;) {
      if (stopped()) return { kind: "unsupported", reason: "aborted" };
      const { bytesRead } = await input.read(buffer, 0, READ_CHUNK, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      const { pes } = demuxer.feed(buffer.subarray(0, bytesRead));
      // PMT が変わっても、選んだ音声の PID と stream_type が同じなら続ける
      if (demuxer.audioPidChanges > 0)
        return { kind: "unsupported", reason: "audio pid changed" };
      if (demuxer.pmtAudio.length > 0 || sawAudio) {
        if (demuxer.audioPid === null)
          return { kind: "unsupported", reason: "audio pid" };
        if (selectedPid === null) selectedPid = demuxer.audioPid;
        else if (demuxer.audioPid !== selectedPid)
          return { kind: "unsupported", reason: "audio pid changed" };
        sawAudio = true;
      }
      for (const packet of pes) {
        if (stopped()) return { kind: "unsupported", reason: "aborted" };
        if (packet.pid !== demuxer.audioPid) continue;
        const failure = await feedPacket(packet);
        if (failure !== null) return { kind: "unsupported", reason: failure };
      }
    }
    if (stopped()) return { kind: "unsupported", reason: "aborted" };
    if (options.flushPending === true && demuxer.audioPid !== null) {
      for (const packet of demuxer.flushPendingAudio()) {
        if (stopped()) return { kind: "unsupported", reason: "aborted" };
        const failure = await feedPacket(packet);
        if (failure !== null) return { kind: "unsupported", reason: failure };
      }
    }
    const failure = await writeFrames(sidecarReader.finish());
    if (failure !== null) return { kind: "unsupported", reason: failure };
    if (writer.count === 0) return { kind: "unsupported", reason: "no frames" };
    await buffered.flush();
    ok = true;
    return {
      kind: "written",
      frames: writer.count,
      split: sidecarReader.split,
      channelConfiguration: sidecarReader.channelConfiguration,
      dropped: sidecarReader.dropped,
    };
  } catch (error) {
    return { kind: "failed", error };
  } finally {
    try {
      await reader?.close?.();
    } catch {
      // 後始末の失敗で結果を変えない
    }
    await input?.close().catch(() => {});
    await file?.close().catch(() => {});
    if (!ok) {
      try {
        removeIfExists(options.output);
      } catch {
        // 後始末に失敗しても結果は返す
      }
    }
  }
}
