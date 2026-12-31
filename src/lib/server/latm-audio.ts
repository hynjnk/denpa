/**
 * **TS の AAC LATM (stream_type 0x11) を ADTS の音声だけの TS に写す。**
 * 通常の録画では 1 本の ADTS に写す。デュアルモノの録画では 2 本のモノラル ADTS トラックに写し、
 * 2 つの SCE で表すデュアルモノの左右はモノラルのまま分ける。ステレオ区間はデコードして
 * モノラルに再エンコードし、同じ音を 2 本に写す。壊れたフレームは無音の AAC-LC に置き換える。
 */
import {
  makeAdtsFrame,
  repackRawDataBlockAsStereo,
  splitRawDataBlock,
} from "@danything/arib/aac";
import {
  silentMonoAdtsFrame,
  silentMonoRawBlock,
  silentStereoRawBlock,
} from "@danything/arib/aac-silence";
import { concatBytes } from "@danything/arib/bytes";
import { type AacConfig, LatmReader } from "@danything/arib/latm";
import { ADTS_RATES } from "@danything/arib/pes";
import { AacFrameClock } from "@danything/arib/pes-recording";

import {
  type DroppedFrames,
  isIoError,
  runSidecar,
  type SidecarFrame,
} from "./audio-sidecar";
import { config } from "./config";
import { removeIfExists } from "./fsx";
import { encodeStereoRunAsMono, stereoRunFrameLimit } from "./mono-aac";

export const LATM_MAIN_PID = 0x110;
export const LATM_SUB_PID = 0x111;
/** 元の TS の PMT で AAC LATM に使う stream_type */
export const STREAM_AAC_LATM = 0x11;

export type LatmDualMonoResult =
  | {
      kind: "split";
      path: string;
      frames: number;
      dropped: DroppedFrames;
      /** ステレオ区間のモノラルへの再エンコードに失敗し、無音に置き換えた区間がある */
      reencodeFailed: boolean;
    }
  | {
      kind: "stereo";
      channelConfiguration: number;
      path: string;
      frames: number;
      dropped: DroppedFrames;
    }
  | { kind: "unsupported"; reason: string; io?: boolean };

/** デュアルモノの録画の LATM を写した結果 (常に 2 本のモノラル) */
export type SplitDualMonoLatmResult =
  | {
      kind: "split";
      path: string;
      frames: number;
      dropped: DroppedFrames;
      /** ステレオ区間のモノラルへの再エンコードに失敗し、無音に置き換えた区間がある */
      reencodeFailed: boolean;
    }
  | { kind: "unsupported"; reason: string; io?: boolean };

function latmIoError(reason: string, cause: unknown): Error {
  if (cause instanceof Error && isIoError(cause)) return cause;
  const error = new Error(reason) as Error & { code?: string };
  error.code = "EIO";
  return error;
}

/** LOAS の同期 (11 ビットの 0x2B7) か */
function isLoasSync(first: number, second: number): boolean {
  return ((first << 3) | (second >> 5)) === 0x2b7;
}

/**
 * 設定を書かない AudioMuxElement (configChanged = 0) の長さの欄と中身が、枠に収まっているか。
 * 設定を持たない新しい `LatmReader` では読めないので、再同期で候補を確かめるときに使う
 */
function hasLatmFramePayload(element: Uint8Array): boolean {
  const bitAt = (position: number): number =>
    (element[position >> 3]! >> (7 - (position & 7))) & 1;
  let at = 1;
  let length = 0;
  for (;;) {
    if (element.length * 8 - at < 8) return false;
    let part = 0;
    for (let i = 0; i < 8; i++) part = (part << 1) | bitAt(at + i);
    at += 8;
    length += part;
    if (part !== 255) break;
  }
  return length > 0 && element.length * 8 - at >= length * 8;
}

/** ADTS に書けるチャンネル構成 (PCE のデュアルモノなどは null) */
function adtsChannelConfiguration(config: AacConfig): number | null {
  if (config.channelConfiguration >= 1 && config.channelConfiguration <= 6)
    return config.channelConfiguration;
  if (config.channelConfiguration !== 0 || config.dualMono) return null;
  if (config.stereoCpe) return 2;
  const layout = config.layout;
  if (
    layout !== null &&
    layout.frontSce === 1 &&
    layout.frontCpe === 0 &&
    layout.sideSce === 0 &&
    layout.sideCpe === 0 &&
    layout.backSce === 0 &&
    layout.backCpe === 0 &&
    layout.lfe === 0
  )
    return 1;
  return null;
}

/** ADTS に書ける sampling_frequency_index */
function adtsRateIndex(config: AacConfig): number | null {
  const index = config.samplingFrequencyIndex;
  if (index >= 0 && index <= 12 && ADTS_RATES[index] === config.sampleRate)
    return index;
  const found = ADTS_RATES.indexOf(config.sampleRate);
  return found >= 0 && found <= 12 ? found : null;
}

/** raw_data_block に ADTS のヘッダを付ける */
function adtsFrame(
  config: AacConfig,
  channelConfiguration: number,
  raw: Uint8Array,
): Uint8Array | null {
  const rateIndex = adtsRateIndex(config);
  if (rateIndex === null) return null;
  return makeAdtsFrame(raw, {
    profile: config.objectType - 1,
    samplingFrequencyIndex: rateIndex,
    channelConfiguration,
  });
}

/** TS の LATM→ADTS で正しく写せる設定か (AAC-LC・960 以外・明示 SBR/PS でない) */
function supportedConfig(config: AacConfig): boolean {
  return (
    config.objectType === 2 &&
    !config.frameLengthFlag &&
    !config.explicitSbrPs &&
    adtsRateIndex(config) !== null
  );
}

/** 設定が同じか */
function sameConfig(a: AacConfig, b: AacConfig): boolean {
  if (
    a.objectType !== b.objectType ||
    a.sampleRate !== b.sampleRate ||
    a.channelConfiguration !== b.channelConfiguration ||
    a.channelCount !== b.channelCount ||
    a.dualMono !== b.dualMono ||
    a.stereoCpe !== b.stereoCpe ||
    a.audioSpecificConfig.length !== b.audioSpecificConfig.length
  )
    return false;
  for (let i = 0; i < a.audioSpecificConfig.length; i++)
    if (a.audioSpecificConfig[i] !== b.audioSpecificConfig[i]) return false;
  const la = a.layout;
  const lb = b.layout;
  if (la === null || lb === null) return la === lb;
  return (
    la.frontSce === lb.frontSce &&
    la.frontCpe === lb.frontCpe &&
    la.sideSce === lb.sideSce &&
    la.sideCpe === lb.sideCpe &&
    la.backSce === lb.backSce &&
    la.backCpe === lb.backCpe &&
    la.lfe === lb.lfe
  );
}

/** デュアルモノで写す間、レイアウトや ASC が変わっても同じモノラルのトラックに写せるか */
function sameBaseConfig(a: AacConfig, b: AacConfig): boolean {
  return (
    a.objectType === b.objectType &&
    a.samplingFrequencyIndex === b.samplingFrequencyIndex &&
    a.sampleRate === b.sampleRate &&
    a.frameLengthFlag === b.frameLengthFlag &&
    a.explicitSbrPs === b.explicitSbrPs
  );
}

interface LatmReaderOptions {
  ffmpeg: string;
  /** ステレオ区間をまとめてエンコードするときの一時入力 */
  inputPath: string;
  signal?: AbortSignal;
}

interface StereoRunEntry {
  pts: number;
  frame: Uint8Array;
  rateIndex: number;
  sampleRate: number;
}

/** PES の中身 (LOAS の並び) を LATM のフレームに切り、PTS を付ける */
class LatmFrameReader {
  private rest = new Uint8Array(0);
  private readonly clock = new AacFrameClock();
  private readonly latm = new LatmReader();
  private lastConfig: AacConfig | null = null;
  private outputMode: "undecided" | "stereo" = "undecided";
  private stereoChannels: number | undefined;
  private droppedCount = 0;
  private droppedSeconds = 0;
  private failedReencode = false;
  private scanning = true;
  /** デュアルモノの録画で、連続するステレオ区間のフレーム */
  private stereoRun: StereoRunEntry[] = [];

  constructor(
    private readonly requested: "normal" | "dualMono",
    private readonly options: LatmReaderOptions,
  ) {}

  get split(): boolean {
    return this.requested === "dualMono";
  }

  get channelConfiguration(): number {
    if (this.requested === "dualMono") return 1;
    return this.stereoChannels ?? 2;
  }

  get dropped(): DroppedFrames {
    return { frames: this.droppedCount, seconds: this.droppedSeconds };
  }

  get reencodeFailed(): boolean {
    return this.failedReencode;
  }

  /** 一時入力の後始末 (runSidecar が終わるときに呼ぶ) */
  close(): void {
    try {
      removeIfExists(this.options.inputPath);
    } catch {
      // 後始末に失敗しても結果は返す
    }
  }

  async feed(
    data: Uint8Array,
    pts: number | null,
  ): Promise<SidecarFrame[] | string> {
    const out: SidecarFrame[] = [];
    const restLength = this.rest.length;
    let resync = pts !== null && restLength > 0 ? pts : null;
    if (pts !== null && restLength === 0) {
      const failure = await this.reanchor(pts, out);
      if (failure !== null) return failure;
    }
    const buffer = restLength === 0 ? data : concatBytes([this.rest, data]);
    let at = 0;
    while (at < buffer.length) {
      if (resync !== null && at >= restLength) {
        const failure = await this.reanchor(resync, out);
        if (failure !== null) return failure;
        resync = null;
      }
      if (this.scanning) {
        let found = -1;
        let partial = -1;
        for (let probe = at; probe + 2 < buffer.length; probe++) {
          if (!isLoasSync(buffer[probe]!, buffer[probe + 1]!)) continue;
          const length =
            ((buffer[probe + 1]! & 0x1f) << 8) | buffer[probe + 2]!;
          if (length === 0) continue;
          const end = probe + 3 + length;
          if (end > buffer.length) {
            if (partial < 0) partial = probe;
            continue;
          }
          const element = buffer.subarray(probe + 3, end);
          const valid =
            this.lastConfig !== null && (element[0]! & 0x80) !== 0
              ? hasLatmFramePayload(element)
              : new LatmReader().read(element) !== null;
          if (valid) {
            found = probe;
            break;
          }
        }
        if (found < 0) {
          at = partial >= 0 ? partial : Math.max(at, buffer.length - 2);
          break;
        }
        at = found;
        if (resync !== null && at >= restLength) {
          const failure = await this.reanchor(resync, out);
          if (failure !== null) return failure;
          resync = null;
        }
        this.scanning = false;
      }
      if (buffer.length - at < 3) break;
      const length = ((buffer[at + 1]! & 0x1f) << 8) | buffer[at + 2]!;
      if (!isLoasSync(buffer[at]!, buffer[at + 1]!) || length === 0) {
        // TS パケット欠けなどで同期が崩れたら、壊れた箇所を読み飛ばして次の有効な LOAS フレームへ合わせ直す
        if (this.requested === "dualMono" && this.stereoRun.length > 0) {
          const flushed = await this.flushStereoRun();
          if (typeof flushed === "string") return flushed;
          out.push(...flushed);
        }
        this.scanning = true;
        at += 1;
        continue;
      }
      const end = at + 3 + length;
      if (end > buffer.length) break;
      const read = this.latm.read(buffer.subarray(at + 3, end));
      if (read === null) {
        if (this.lastConfig === null) {
          if (this.requested === "dualMono" && this.stereoRun.length > 0) {
            const flushed = await this.flushStereoRun();
            if (typeof flushed === "string") return flushed;
            out.push(...flushed);
          }
          // 最初の設定が読めるまでは、壊れたフレームの長さを使わず、次の有効な LOAS フレームを探す
          this.scanning = true;
          at += 1;
          continue;
        }
        const silent = await this.flushThenSilence(this.lastConfig);
        if (typeof silent === "string") return silent;
        out.push(...silent);
        at = end;
        continue;
      }
      if (!supportedConfig(read.config)) return "latm";
      if (
        this.lastConfig !== null &&
        (this.requested === "dualMono"
          ? !sameBaseConfig(this.lastConfig, read.config)
          : !sameConfig(this.lastConfig, read.config))
      )
        return "latm";
      this.lastConfig = read.config;
      if (this.clock.current(read.config.sampleRate) === null) {
        // 最初の PTS が届く前は、出力の形式も決めずにフレームを捨てる
        at = end;
        continue;
      }
      const frames = await this.process(read.frame, read.config);
      if (typeof frames === "string") return frames;
      out.push(...frames);
      at = end;
    }
    if (at < buffer.length && resync !== null && at >= restLength) {
      const failure = await this.reanchor(resync, out);
      if (failure !== null) return failure;
    }
    this.rest = at === buffer.length ? new Uint8Array(0) : buffer.slice(at);
    return out;
  }

  /**
   * PTS を合わせ直す。デュアルモノでステレオ区間を溜めていて PTS が飛ぶときは、
   * 前の区間を先にエンコードして書き出す
   */
  private async reanchor(
    pts: number,
    out: SidecarFrame[],
  ): Promise<string | null> {
    if (this.requested === "dualMono" && this.stereoRun.length > 0) {
      const rate = this.stereoRun[0]!.sampleRate;
      const expected = this.clock.current(rate);
      if (expected === null || Math.abs(pts - expected) > 2) {
        const flushed = await this.flushStereoRun();
        if (typeof flushed === "string") return flushed;
        out.push(...flushed);
      }
    }
    this.clock.setAnchor(pts);
    return null;
  }

  /** 溜めたステレオ区間をモノラルに再エンコードして返す (失敗したら無音で埋める) */
  private async flushStereoRun(): Promise<SidecarFrame[] | string> {
    const run = this.stereoRun;
    this.stereoRun = [];
    if (run.length === 0) return [];
    const result = await encodeStereoRunAsMono(
      run.map((entry) => entry.frame),
      {
        ffmpeg: this.options.ffmpeg,
        sampleRate: run[0]!.sampleRate,
        inputPath: this.options.inputPath,
        ...(this.options.signal === undefined
          ? {}
          : { signal: this.options.signal }),
      },
    );
    if (this.options.signal?.aborted === true) return "aborted";
    if (!result.ok) {
      if (result.aborted === true || result.reason === "aborted")
        return "aborted";
      if (result.io === true) throw latmIoError(result.reason, result.error);
      this.failedReencode = true;
      return this.fallbackMono(run);
    }
    if (result.frames.length !== run.length) {
      this.failedReencode = true;
      return this.fallbackMono(run);
    }
    return result.frames.map((frame, i) => ({
      pts: run[i]!.pts,
      main: frame,
      sub: frame.slice(),
    }));
  }

  /** 再エンコードできなかったステレオ区間を、同じ時刻のモノラル無音に置き換える */
  private fallbackMono(
    run: readonly StereoRunEntry[],
  ): SidecarFrame[] | string {
    const out: SidecarFrame[] = [];
    for (const entry of run) {
      const frame = silentMonoAdtsFrame(entry.rateIndex);
      if (frame === null) return "latm";
      out.push({ pts: entry.pts, main: frame, sub: frame.slice() });
      this.noteDropped(entry.sampleRate);
    }
    return out;
  }

  private noteDropped(sampleRate: number): void {
    this.droppedCount++;
    this.droppedSeconds += 1024 / sampleRate;
  }

  /** raw_data_block を ADTS フレームにして返す */
  private emit(
    config: AacConfig,
    raw: Uint8Array,
    channelConfiguration = 1,
  ): SidecarFrame | null {
    const pts = this.clock.current(config.sampleRate);
    if (pts === null) return null;
    const main = adtsFrame(config, channelConfiguration, raw);
    if (main === null) return null;
    this.clock.step(1024);
    return { pts, main };
  }

  /** デュアルモノのモノラル raw_data_block を、同じ PTS のモノラル ADTS 2 本にする */
  private async emitDualMono(
    config: AacConfig,
    mainRaw: Uint8Array,
    subRaw: Uint8Array,
  ): Promise<SidecarFrame[] | string> {
    const flushed = await this.flushStereoRun();
    if (typeof flushed === "string") return flushed;
    const pts = this.clock.current(config.sampleRate);
    const main = pts === null ? null : adtsFrame(config, 1, mainRaw);
    const sub = main === null ? null : adtsFrame(config, 1, subRaw);
    if (pts === null || main === null || sub === null)
      return [...flushed, ...this.silenceOrSkip(config)];
    this.clock.step(1024);
    return [...flushed, { pts, main, sub }];
  }

  /** デュアルモノの録画で、1 つのモノラルフレームを 2 本とも同じにする */
  private async emitMonoFrame(
    config: AacConfig,
    raw: Uint8Array,
  ): Promise<SidecarFrame[] | string> {
    const flushed = await this.flushStereoRun();
    if (typeof flushed === "string") return flushed;
    const pts = this.clock.current(config.sampleRate);
    const main = pts === null ? null : adtsFrame(config, 1, raw);
    if (pts === null || main === null)
      return [...flushed, ...this.silenceOrSkip(config)];
    this.clock.step(1024);
    return [...flushed, { pts, main, sub: main.slice() }];
  }

  private single(
    config: AacConfig,
    raw: Uint8Array,
    channelConfiguration: number,
  ): SidecarFrame[] | null {
    const frame = this.emit(config, raw, channelConfiguration);
    return frame === null ? null : [frame];
  }

  /** 通常の録画の無音フレームを作る (時計と数は進めない) */
  private silentAt(config: AacConfig, pts: number): SidecarFrame | null {
    const index = adtsRateIndex(config);
    if (index === null) return null;
    const channels = this.stereoChannels ?? config.channelCount;
    if (channels !== 1 && channels !== 2) return null;
    const raw =
      channels === 1 ? silentMonoRawBlock(index) : silentStereoRawBlock(index);
    if (raw === null) return null;
    const main = adtsFrame(config, channels, raw);
    return main === null ? null : { pts, main };
  }

  /** デュアルモノの録画の無音フレームを、同じモノラルの 2 本で作る (時計と数は進めない) */
  private silentDualAt(config: AacConfig, pts: number): SidecarFrame | null {
    const index = adtsRateIndex(config);
    if (index === null) return null;
    const main = silentMonoAdtsFrame(index);
    if (main === null) return null;
    return { pts, main, sub: main.slice() };
  }

  private silence(config: AacConfig): SidecarFrame | null {
    const pts = this.clock.current(config.sampleRate);
    if (pts === null) return null;
    const frame =
      this.requested === "dualMono"
        ? this.silentDualAt(config, pts)
        : this.silentAt(config, pts);
    this.clock.step(1024);
    if (frame === null) return null;
    if (this.requested === "normal" && this.stereoChannels === undefined) {
      this.stereoChannels = config.channelCount;
      this.outputMode = "stereo";
    }
    this.noteDropped(config.sampleRate);
    return frame;
  }

  /** 1 フレームを写す (分けられない・壊れたときは無音) */
  private async process(
    raw: Uint8Array,
    config: AacConfig,
  ): Promise<SidecarFrame[] | string> {
    if (this.requested === "dualMono") return this.dualMonoFrames(raw, config);
    return this.singleFrame(raw, config, this.outputMode === "undecided");
  }

  /** デュアルモノの録画で、2 本のモノラル ADTS トラックに写す */
  private async dualMonoFrames(
    raw: Uint8Array,
    config: AacConfig,
  ): Promise<SidecarFrame[] | string> {
    if (config.dualMono) {
      const layout = splitRawDataBlock(raw, config.samplingFrequencyIndex, {
        dualMono: true,
        allowSplittableCpe: false,
      });
      if (layout.kind === "split")
        return this.emitDualMono(config, layout.main, layout.sub);
      if (layout.kind === "stereo") {
        const frame = adtsFrame(config, 2, raw);
        if (frame === null) return this.flushThenSilence(config);
        return this.queueStereo(config, frame);
      }
      const single = splitRawDataBlock(raw, config.samplingFrequencyIndex, {
        allowSplittableCpe: false,
      });
      if (single.kind === "stereo" && single.channelConfiguration === 1)
        return this.emitMonoFrame(config, raw);
      return this.flushThenSilence(config);
    }
    if (config.channelConfiguration === 2) {
      const frame = adtsFrame(config, 2, raw);
      if (frame === null) return this.flushThenSilence(config);
      return this.queueStereo(config, frame);
    }
    if (adtsChannelConfiguration(config) === 2) {
      const repacked = repackRawDataBlockAsStereo(
        raw,
        config.samplingFrequencyIndex,
      );
      if (repacked.kind === "stereo" && repacked.channelConfiguration === 2) {
        const frame = adtsFrame(config, 2, repacked.raw);
        if (frame === null) return this.flushThenSilence(config);
        return this.queueStereo(config, frame);
      }
      return this.flushThenSilence(config);
    }
    if (adtsChannelConfiguration(config) === 1) {
      const single = splitRawDataBlock(raw, config.samplingFrequencyIndex, {
        allowSplittableCpe: false,
      });
      if (single.kind === "stereo" && single.channelConfiguration === 1)
        return this.emitMonoFrame(config, raw);
      return this.flushThenSilence(config);
    }
    return this.flushThenSilence(config);
  }

  /** ステレオのフレームを溜める (後でまとめてモノラルに再エンコードする) */
  private async queueStereo(
    config: AacConfig,
    frame: Uint8Array,
  ): Promise<SidecarFrame[] | string> {
    const pts = this.clock.current(config.sampleRate);
    if (pts === null) return [];
    const rateIndex = adtsRateIndex(config);
    if (rateIndex === null) return [];
    const out: SidecarFrame[] = [];
    if (this.stereoRun.length >= stereoRunFrameLimit(config.sampleRate)) {
      const flushed = await this.flushStereoRun();
      if (typeof flushed === "string") return flushed;
      out.push(...flushed);
    }
    this.clock.step(1024);
    this.stereoRun.push({
      pts,
      frame,
      rateIndex,
      sampleRate: config.sampleRate,
    });
    return out;
  }

  /** 手前のステレオ区間を書き出してから、このフレームを無音にする */
  private async flushThenSilence(
    config: AacConfig,
  ): Promise<SidecarFrame[] | string> {
    const flushed = await this.flushStereoRun();
    if (typeof flushed === "string") return flushed;
    return [...flushed, ...this.silenceOrSkip(config)];
  }

  /** 無音に置き換える。無音のフレームを作れない構成 (5.1ch など) では出力しない */
  private silenceOrSkip(config: AacConfig): SidecarFrame[] {
    const silent = this.silence(config);
    return silent === null ? [] : [silent];
  }

  /** 1 本のトラックに写す */
  private singleFrame(
    raw: Uint8Array,
    config: AacConfig,
    initial: boolean,
  ): SidecarFrame[] {
    if (initial) this.outputMode = "stereo";
    let wanted = this.stereoChannels;
    if (initial) {
      wanted =
        (config.dualMono ? null : adtsChannelConfiguration(config)) ??
        undefined;
      if (wanted !== undefined) {
        this.stereoChannels = wanted;
        return this.single(config, raw, wanted) ?? this.silenceOrSkip(config);
      }
      const repacked = repackRawDataBlockAsStereo(
        raw,
        config.samplingFrequencyIndex,
      );
      if (repacked.kind === "stereo") {
        this.stereoChannels = repacked.channelConfiguration;
        return (
          this.single(config, repacked.raw, repacked.channelConfiguration) ??
          this.silenceOrSkip(config)
        );
      }
      this.stereoChannels = config.channelCount === 1 ? 1 : 2;
      return this.silenceOrSkip(config);
    }
    wanted ??= 2;
    const channel = config.dualMono ? null : adtsChannelConfiguration(config);
    if (channel === wanted)
      return this.single(config, raw, wanted) ?? this.silenceOrSkip(config);
    const repacked = repackRawDataBlockAsStereo(
      raw,
      config.samplingFrequencyIndex,
    );
    if (repacked.kind === "stereo" && repacked.channelConfiguration === wanted)
      return (
        this.single(config, repacked.raw, wanted) ?? this.silenceOrSkip(config)
      );
    return this.silenceOrSkip(config);
  }

  /** 末尾に残った LOAS フレーム (ヘッダが読めれば無音にする) */
  async finish(): Promise<SidecarFrame[] | string> {
    const out: SidecarFrame[] = [];
    const flushed = await this.flushStereoRun();
    if (typeof flushed === "string") return flushed;
    out.push(...flushed);
    if (
      this.lastConfig === null ||
      this.clock.current(this.lastConfig.sampleRate) === null
    ) {
      this.rest = new Uint8Array(0);
      return out;
    }
    if (this.rest.length >= 3 && isLoasSync(this.rest[0]!, this.rest[1]!)) {
      const length = ((this.rest[1]! & 0x1f) << 8) | this.rest[2]!;
      if (length > this.rest.length - 3)
        out.push(...this.silenceOrSkip(this.lastConfig));
    }
    this.rest = new Uint8Array(0);
    return out;
  }
}

interface SidecarOptions {
  mode: "normal" | "dualMono";
  audioStream: number;
  audioPid: number | null;
  signal?: AbortSignal;
}

async function writeLatmSidecar(
  source: string,
  output: string,
  options: SidecarOptions & { mode: "normal" },
): Promise<LatmDualMonoResult>;
async function writeLatmSidecar(
  source: string,
  output: string,
  options: SidecarOptions & { mode: "dualMono" },
): Promise<SplitDualMonoLatmResult>;
async function writeLatmSidecar(
  source: string,
  output: string,
  options: SidecarOptions,
): Promise<LatmDualMonoResult> {
  const readerRef: { current: LatmFrameReader | null } = { current: null };
  const result = await runSidecar({
    source,
    output,
    audioStream: options.audioStream,
    audioPid: options.audioPid,
    streamType: STREAM_AAC_LATM,
    mainPid: LATM_MAIN_PID,
    subPid: LATM_SUB_PID,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    openReader: () => {
      const reader = new LatmFrameReader(options.mode, {
        ffmpeg: config.ffmpeg,
        inputPath: `${output}.mono-in`,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      readerRef.current = reader;
      return reader;
    },
    flushPending: true,
  });
  if (result.kind === "written") {
    const base = {
      path: output,
      frames: result.frames,
      dropped: result.dropped,
    };
    return result.split
      ? {
          kind: "split",
          ...base,
          reencodeFailed: readerRef.current?.reencodeFailed === true,
        }
      : {
          kind: "stereo",
          channelConfiguration: result.channelConfiguration,
          ...base,
        };
  }
  if (result.kind === "unsupported")
    return { kind: "unsupported", reason: result.reason };
  return {
    kind: "unsupported",
    reason: result.error instanceof Error ? result.error.message : "unknown",
    ...(isIoError(result.error) ? { io: true } : {}),
  };
}

/** **通常の AAC LATM を 1 本の ADTS の音声だけの TS に写す。** 対応しない設定・入力は `null` */
export async function extractLatmAudio(
  source: string,
  output: string,
  audioStream = 0,
  signal?: AbortSignal,
  audioPid: number | null = null,
): Promise<
  | { path: string; frames: number; dropped?: DroppedFrames }
  | { ioError: string }
  | null
> {
  const result = await writeLatmSidecar(source, output, {
    mode: "normal",
    audioStream,
    audioPid,
    ...(signal === undefined ? {} : { signal }),
  });
  if (result.kind === "unsupported")
    return result.io === true ? { ioError: result.reason } : null;
  if (result.kind === "stereo")
    return result.dropped.frames > 0
      ? { path: result.path, frames: result.frames, dropped: result.dropped }
      : { path: result.path, frames: result.frames };
  return null;
}

/**
 * **デュアルモノの AAC LATM を分類して写す。** 常に 2 本のモノラル ADTS トラックに写し、
 * 2 つの SCE で表すデュアルモノは左右のモノラルをモノラルのまま分ける。ステレオ区間は
 * デコードしてモノラルに再エンコードし、失敗したときは無音にする。対応しない設定・入力は
 * `unsupported`
 */
export async function splitDualMonoLatm(
  source: string,
  output: string,
  audioStream = 0,
  signal?: AbortSignal,
  audioPid: number | null = null,
): Promise<SplitDualMonoLatmResult> {
  return writeLatmSidecar(source, output, {
    mode: "dualMono",
    audioStream,
    audioPid,
    ...(signal === undefined ? {} : { signal }),
  });
}
