/**
 * **TS の AAC LATM (stream_type 0x11) を、デコードも再エンコードもせず ADTS の音声だけの TS に写す。**
 * デュアルモノの録画では 2 本のステレオ ADTS トラックに写し、PCE の左右のモノラルはそれぞれステレオに写す。
 * 壊れたフレームは無音の AAC-LC に置き換える。
 */
import {
  duplicateSceRawBlockAsStereo,
  makeAdtsFrame,
  parseAdtsHeader,
  repackStereoAdts,
  repackRawDataBlockAsStereo,
} from "@danything/arib/aac";
import {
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

export const LATM_MAIN_PID = 0x110;
export const LATM_SUB_PID = 0x111;
/** 元の TS の PMT で AAC LATM に使う stream_type */
export const STREAM_AAC_LATM = 0x11;

export type LatmDualMonoResult =
  | { kind: "split"; path: string; frames: number; dropped: DroppedFrames }
  | {
      kind: "stereo";
      channelConfiguration: number;
      path: string;
      frames: number;
      dropped: DroppedFrames;
    }
  | { kind: "unsupported"; reason: string; io?: boolean };

/** デュアルモノの録画の LATM を写した結果 (常に 2 本のステレオ) */
export type SplitDualMonoLatmResult =
  | { kind: "split"; path: string; frames: number; dropped: DroppedFrames }
  | { kind: "unsupported"; reason: string; io?: boolean };

/** LOAS の同期 (11 ビットの 0x2B7) か */
function isLoasSync(first: number, second: number): boolean {
  return ((first << 3) | (second >> 5)) === 0x2b7;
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

/** ステレオの ADTS フレームから raw_data_block を取り出す */
function stereoAdtsRaw(frame: Uint8Array): Uint8Array | null {
  const header = parseAdtsHeader(frame);
  if (header === null || header.channelConfiguration !== 2) return null;
  return frame.subarray(header.headerLength);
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

/** デュアルモノで写す間、レイアウトや ASC が変わっても同じステレオのトラックに写せるか */
function sameBaseConfig(a: AacConfig, b: AacConfig): boolean {
  return (
    a.objectType === b.objectType &&
    a.samplingFrequencyIndex === b.samplingFrequencyIndex &&
    a.sampleRate === b.sampleRate &&
    a.frameLengthFlag === b.frameLengthFlag &&
    a.explicitSbrPs === b.explicitSbrPs
  );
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
  private scanning = true;

  constructor(private readonly requested: "normal" | "dualMono") {}

  get split(): boolean {
    return this.requested === "dualMono";
  }

  get channelConfiguration(): number {
    if (this.requested === "dualMono") return 2;
    return this.stereoChannels ?? 2;
  }

  get dropped(): DroppedFrames {
    return { frames: this.droppedCount, seconds: this.droppedSeconds };
  }

  feed(data: Uint8Array, pts: number | null): SidecarFrame[] | string {
    const restLength = this.rest.length;
    let resync = pts !== null && restLength > 0 ? pts : null;
    if (pts !== null && restLength === 0) this.clock.setAnchor(pts);
    const buffer = restLength === 0 ? data : concatBytes([this.rest, data]);
    const out: SidecarFrame[] = [];
    let at = 0;
    while (at < buffer.length) {
      if (resync !== null && at >= restLength) {
        this.clock.setAnchor(resync);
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
          if (new LatmReader().read(buffer.subarray(probe + 3, end)) !== null) {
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
          this.clock.setAnchor(resync);
          resync = null;
        }
        this.scanning = false;
      }
      if (buffer.length - at < 3) break;
      if (!isLoasSync(buffer[at]!, buffer[at + 1]!)) {
        // 録画途中の TS パケット欠けや誤りで同期が崩れたら、壊れた箇所を読み飛ばして次の有効な LOAS へ合わせ直す
        this.scanning = true;
        at += 1;
        continue;
      }
      const length = ((buffer[at + 1]! & 0x1f) << 8) | buffer[at + 2]!;
      if (length === 0) {
        this.scanning = true;
        at += 1;
        continue;
      }
      const end = at + 3 + length;
      if (end > buffer.length) break;
      const read = this.latm.read(buffer.subarray(at + 3, end));
      if (read === null) {
        if (this.lastConfig === null) {
          // 設定を読めていない壊れたフレームは読み飛ばして次の有効な LOAS へ合わせ直す
          this.scanning = true;
          at += 1;
          continue;
        }
        const silent = this.silence(this.lastConfig);
        if (silent !== null) out.push(silent);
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
        // 最初の PTS が届く前は、設定だけ記録してフレームを読み飛ばす
        at = end;
        continue;
      }
      const frames = this.process(read.frame, read.config);
      if (frames === null) {
        // 写せないフレーム (ADTS の長さ上限を超えるフレームなど) は無音に置き換え、
        // 無音を作れない構成 (5.1ch など) では読み飛ばす
        const silent = this.silence(read.config);
        if (silent !== null) out.push(silent);
      } else out.push(...frames);
      at = end;
    }
    if (at < buffer.length && resync !== null && at >= restLength)
      this.clock.setAnchor(resync);
    this.rest = at === buffer.length ? new Uint8Array(0) : buffer.slice(at);
    return out;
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

  /** raw_data_block 2 つを、同じ PTS のステレオ ADTS 2 本にして返す */
  private emitDualStereo(
    config: AacConfig,
    mainRaw: Uint8Array,
    subRaw: Uint8Array,
  ): SidecarFrame | null {
    const pts = this.clock.current(config.sampleRate);
    if (pts === null) return null;
    const main = adtsFrame(config, 2, mainRaw);
    if (main === null) return null;
    const sub = adtsFrame(config, 2, subRaw);
    if (sub === null) return null;
    this.clock.step(1024);
    return { pts, main, sub };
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

  /** デュアルモノの録画の無音フレームを、同じステレオの 2 本で作る (時計と数は進めない) */
  private silentDualAt(config: AacConfig, pts: number): SidecarFrame | null {
    const index = adtsRateIndex(config);
    if (index === null) return null;
    const raw = silentStereoRawBlock(index);
    if (raw === null) return null;
    const main = adtsFrame(config, 2, raw);
    if (main === null) return null;
    const sub = adtsFrame(config, 2, raw);
    return sub === null ? null : { pts, main, sub };
  }

  private silence(config: AacConfig): SidecarFrame | null {
    const pts = this.clock.current(config.sampleRate);
    if (pts === null) return null;
    const frame =
      this.requested === "dualMono"
        ? this.silentDualAt(config, pts)
        : this.silentAt(config, pts);
    // 無音を作れない設定 (5.1ch など) でも時刻を進めて後ろのフレームの時刻をずらさない。
    // 落とした数は実際に無音を書けたフレームだけ数え、全フレームを無音で置き換えたと誤判定させない
    this.clock.step(1024);
    if (frame === null) return null;
    if (this.requested === "normal" && this.stereoChannels === undefined) {
      this.stereoChannels = config.channelCount;
      this.outputMode = "stereo";
    }
    this.droppedCount++;
    this.droppedSeconds += 1024 / config.sampleRate;
    return frame;
  }

  /** 1 フレームを写す (分けられない・壊れたときは無音) */
  private process(raw: Uint8Array, config: AacConfig): SidecarFrame[] | null {
    if (this.requested === "dualMono") return this.dualMonoFrames(raw, config);
    return this.singleFrame(raw, config, this.outputMode === "undecided");
  }

  /** デュアルモノの録画で、2 本のステレオ ADTS トラックに写す */
  private dualMonoFrames(
    raw: Uint8Array,
    config: AacConfig,
  ): SidecarFrame[] | null {
    if (config.dualMono) {
      const rateIndex = adtsRateIndex(config);
      if (rateIndex === null) return this.silentFrames(config);
      const wrapped = makeAdtsFrame(raw, {
        profile: config.objectType - 1,
        samplingFrequencyIndex: rateIndex,
        channelConfiguration: 0,
      });
      if (wrapped === null) return null;
      const layout = repackStereoAdts(wrapped);
      if (layout.kind === "split") {
        const main = stereoAdtsRaw(layout.main);
        const sub = stereoAdtsRaw(layout.sub);
        if (main !== null && sub !== null) {
          const frame = this.emitDualStereo(config, main, sub);
          return frame === null ? null : [frame];
        }
        return this.silentFrames(config);
      }
      if (layout.kind === "stereo") {
        const stereo = stereoAdtsRaw(layout.frame);
        if (stereo !== null) {
          const frame = this.emitDualStereo(config, stereo, stereo);
          return frame === null ? null : [frame];
        }
        return this.silentFrames(config);
      }
      const duplicated = duplicateSceRawBlockAsStereo(
        raw,
        config.samplingFrequencyIndex,
      );
      if (
        duplicated.kind === "stereo" &&
        duplicated.channelConfiguration === 2
      ) {
        const frame = this.emitDualStereo(
          config,
          duplicated.raw,
          duplicated.raw,
        );
        return frame === null ? null : [frame];
      }
      return this.silentFrames(config);
    }
    if (config.channelConfiguration === 2) {
      const frame = this.emitDualStereo(config, raw, raw);
      return frame === null ? null : [frame];
    }
    if (adtsChannelConfiguration(config) === 2) {
      const repacked = repackRawDataBlockAsStereo(
        raw,
        config.samplingFrequencyIndex,
      );
      if (repacked.kind === "stereo" && repacked.channelConfiguration === 2) {
        const frame = this.emitDualStereo(config, repacked.raw, repacked.raw);
        return frame === null ? null : [frame];
      }
      return this.silentFrames(config);
    }
    if (adtsChannelConfiguration(config) === 1) {
      const duplicated = duplicateSceRawBlockAsStereo(
        raw,
        config.samplingFrequencyIndex,
      );
      if (
        duplicated.kind === "stereo" &&
        duplicated.channelConfiguration === 2
      ) {
        const frame = this.emitDualStereo(
          config,
          duplicated.raw,
          duplicated.raw,
        );
        return frame === null ? null : [frame];
      }
      return this.silentFrames(config);
    }
    return this.silentFrames(config);
  }

  private silentFrames(config: AacConfig): SidecarFrame[] | null {
    const silent = this.silence(config);
    return silent === null ? null : [silent];
  }

  /** 1 本のトラックに写す */
  private singleFrame(
    raw: Uint8Array,
    config: AacConfig,
    initial: boolean,
  ): SidecarFrame[] | null {
    if (initial) this.outputMode = "stereo";
    let wanted = this.stereoChannels;
    if (initial) {
      wanted =
        (config.dualMono ? null : adtsChannelConfiguration(config)) ??
        undefined;
      if (wanted !== undefined) {
        this.stereoChannels = wanted;
        return this.single(config, raw, wanted);
      }
      const repacked = repackRawDataBlockAsStereo(
        raw,
        config.samplingFrequencyIndex,
      );
      if (repacked.kind === "stereo") {
        this.stereoChannels = repacked.channelConfiguration;
        return this.single(config, repacked.raw, repacked.channelConfiguration);
      }
      this.stereoChannels = config.channelCount === 1 ? 1 : 2;
      return this.silentFrames(config);
    }
    wanted ??= 2;
    const channel = config.dualMono ? null : adtsChannelConfiguration(config);
    if (channel === wanted) return this.single(config, raw, wanted);
    const repacked = repackRawDataBlockAsStereo(
      raw,
      config.samplingFrequencyIndex,
    );
    if (repacked.kind === "stereo" && repacked.channelConfiguration === wanted)
      return this.single(config, repacked.raw, wanted);
    return this.silentFrames(config);
  }

  /** 末尾に残った LOAS フレーム (ヘッダが読めれば無音にする) */
  finish(): SidecarFrame[] | string {
    const out: SidecarFrame[] = [];
    if (
      this.lastConfig !== null &&
      this.rest.length >= 3 &&
      isLoasSync(this.rest[0]!, this.rest[1]!) &&
      this.clock.current(this.lastConfig.sampleRate) !== null
    ) {
      const length = ((this.rest[1]! & 0x1f) << 8) | this.rest[2]!;
      if (length > this.rest.length - 3) {
        const silent = this.silence(this.lastConfig);
        if (silent !== null) out.push(silent);
      }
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
  const result = await runSidecar({
    source,
    output,
    audioStream: options.audioStream,
    audioPid: options.audioPid,
    streamType: STREAM_AAC_LATM,
    mainPid: LATM_MAIN_PID,
    subPid: LATM_SUB_PID,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    openReader: () => new LatmFrameReader(options.mode),
    flushPending: true,
  });
  if (result.kind === "written") {
    const base = {
      path: output,
      frames: result.frames,
      dropped: result.dropped,
    };
    return result.split
      ? { kind: "split", ...base }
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
 * **デュアルモノの AAC LATM を分類して写す。** 常に 2 本のステレオ ADTS トラックに写し、PCE の
 * デュアルモノは左右のモノラルをそれぞれステレオにする。対応しない設定・入力は `unsupported`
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
