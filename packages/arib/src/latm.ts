/**
 * **LATM/LOAS を外して AAC のフレームと設定を取り出し、デュアルモノの左右の SCE に分ける。**
 * 放送で使う番組 1・層 1・サブフレーム 1・`frameLengthType` 0 の `StreamMuxConfig` を読む。
 * 対応しない入力は例外を投げずに `null` を返す。
 */
import { splitRawDataBlock } from "./aac.js";
import { BitReader } from "./bits.js";
import { ADTS_RATES } from "./pes.js";

/** PCE に書くチャンネル要素の数 */
export interface ChannelLayout {
  frontSce: number;
  frontCpe: number;
  sideSce: number;
  sideCpe: number;
  backSce: number;
  backCpe: number;
  lfe: number;
}

/** AudioSpecificConfig を読んだ結果 */
export interface AacConfig {
  audioSpecificConfig: Uint8Array;
  objectType: number;
  samplingFrequencyIndex: number;
  sampleRate: number;
  channelConfiguration: number;
  channelCount: number;
  layout: ChannelLayout | null;
  /** frameLengthFlag (true なら 960 サンプルフレーム) */
  frameLengthFlag: boolean;
  /** AudioSpecificConfig が SBR/PS を明示している (audioObjectType 5/29) */
  explicitSbrPs: boolean;
  /** 2 つの front SCE だけで、CPE を持たないデュアルモノ */
  dualMono: boolean;
  stereoCpe: boolean;
}

/** LATM から外した AAC のフレーム 1 つ */
export interface LatmFrame {
  config: AacConfig;
  /** AAC のアクセスユニット (raw_data_block。ADTS のヘッダは無い) */
  frame: Uint8Array;
  configChanged: boolean;
}

/** GASpecificConfig を持つ audioObjectType */
const GA_OBJECT_TYPES = new Set([1, 2, 3, 4, 6, 7, 17, 19, 20, 21, 22, 23]);
/** channelConfiguration → チャンネルの数 */
const CHANNELS = [0, 1, 2, 3, 4, 5, 6, 8, 0, 0, 0, 7, 8, 24, 8];

function objectType(bits: BitReader): number {
  const value = bits.bits(5);
  return value === 31 ? 32 + bits.bits(6) : value;
}

function sampleRate(bits: BitReader): number {
  const index = bits.bits(4);
  return index === 15 ? bits.bits(24) : (ADTS_RATES[index] ?? 0);
}

interface ProgramConfig {
  layout: ChannelLayout;
  channelCount: number;
}

/** PCE を読む。要素の数からチャンネル数を数える */
function readProgramConfig(bits: BitReader): ProgramConfig | null {
  bits.skip(4); // element_instance_tag
  bits.skip(2); // object_type
  bits.skip(4); // sampling_frequency_index
  const frontCount = bits.bits(4);
  const sideCount = bits.bits(4);
  const backCount = bits.bits(4);
  const lfeCount = bits.bits(2);
  const assocCount = bits.bits(3);
  const ccCount = bits.bits(4);
  if (bits.bit()) bits.skip(4); // mono_mixdown_element_number
  if (bits.bit()) bits.skip(4); // stereo_mixdown_element_number
  if (bits.bit()) bits.skip(3); // matrix_mixdown_idx・pseudo_surround_enable
  let frontSce = 0;
  let frontCpe = 0;
  for (let i = 0; i < frontCount; i++) {
    if (bits.bit()) frontCpe++;
    else frontSce++;
    bits.skip(4); // front_element_tag_select
  }
  let sideSce = 0;
  let sideCpe = 0;
  for (let i = 0; i < sideCount; i++) {
    if (bits.bit()) sideCpe++;
    else sideSce++;
    bits.skip(4); // side_element_tag_select
  }
  let backSce = 0;
  let backCpe = 0;
  for (let i = 0; i < backCount; i++) {
    if (bits.bit()) backCpe++;
    else backSce++;
    bits.skip(4); // back_element_tag_select
  }
  bits.skip(lfeCount * 4);
  bits.skip(assocCount * 4);
  for (let i = 0; i < ccCount; i++) bits.skip(5); // is_ind_sw・tag
  bits.skip((8 - (bits.at & 7)) & 7); // byte_alignment
  const commentBytes = bits.bits(8);
  bits.skip(commentBytes * 8);
  if (bits.overrun) return null;
  const channelCount =
    frontSce +
    frontCpe * 2 +
    sideSce +
    sideCpe * 2 +
    backSce +
    backCpe * 2 +
    lfeCount;
  if (channelCount <= 0) return null;
  return {
    layout: {
      frontSce,
      frontCpe,
      sideSce,
      sideCpe,
      backSce,
      backCpe,
      lfe: lfeCount,
    },
    channelCount,
  };
}

function readAudioSpecificConfigFields(
  bits: BitReader,
): Omit<AacConfig, "audioSpecificConfig"> | null {
  let type = objectType(bits);
  const explicitSbrPs = type === 5 || type === 29;
  const samplingFrequencyIndex = bits.bits(4);
  const rate =
    samplingFrequencyIndex === 15
      ? bits.bits(24)
      : (ADTS_RATES[samplingFrequencyIndex] ?? 0);
  const channelConfiguration = bits.bits(4);
  if (bits.overrun) return null;
  // SBR・PS を明示したもの (5・29) は、拡張の周波数のあとに元の audioObjectType が来る
  if (type === 5 || type === 29) {
    sampleRate(bits);
    type = objectType(bits);
  }
  if (!GA_OBJECT_TYPES.has(type) || rate === 0) return null;
  const frameLengthFlag = bits.bit() === 1;
  if (bits.bit()) bits.skip(14); // dependsOnCoreCoder → coreCoderDelay
  const extension = bits.bit();
  let layout: ChannelLayout | null = null;
  let channelCount: number;
  if (channelConfiguration === 0) {
    const pce = readProgramConfig(bits);
    if (pce === null) return null;
    layout = pce.layout;
    channelCount = pce.channelCount;
  } else {
    channelCount = CHANNELS[channelConfiguration] ?? 0;
  }
  if (type === 6 || type === 20) bits.skip(3); // layerNr
  if (extension) {
    if (type === 22) bits.skip(16);
    if (type === 17 || type === 19 || type === 20 || type === 23) bits.skip(3);
    bits.skip(1); // extensionFlag3
  }
  if (bits.overrun || channelCount <= 0) return null;
  const only = (frontSce: number, frontCpe: number): boolean =>
    layout !== null &&
    layout.frontSce === frontSce &&
    layout.frontCpe === frontCpe &&
    layout.sideSce === 0 &&
    layout.sideCpe === 0 &&
    layout.backSce === 0 &&
    layout.backCpe === 0 &&
    layout.lfe === 0;
  const dualMono = only(2, 0);
  const stereoCpe = channelConfiguration === 2 || only(0, 1);
  return {
    objectType: type,
    samplingFrequencyIndex,
    sampleRate: rate,
    channelConfiguration,
    channelCount,
    layout,
    frameLengthFlag,
    explicitSbrPs,
    dualMono,
    stereoCpe,
  };
}

/** AudioSpecificConfig のバイト列を読む。channelConfiguration 0 は PCE からチャンネルの並びを読む */
export function parseAudioSpecificConfig(data: Uint8Array): AacConfig | null {
  try {
    const bits = new BitReader(data);
    const fields = readAudioSpecificConfigFields(bits);
    if (fields === null || bits.overrun) return null;
    return { ...fields, audioSpecificConfig: data.slice() };
  } catch {
    return null;
  }
}

/** LatmGetValue (ISO/IEC 14496-3)。長さなどをバイトの並びで読む */
function latmValue(bits: BitReader): number {
  const count = bits.bits(2);
  let value = 0;
  for (let i = 0; i <= count; i++) value = value * 256 + bits.bits(8);
  return value;
}

/** StreamMuxConfig を読む。番組 1・層 1・サブフレーム 1・frameLengthType 0 と audioMuxVersion 0/1 だけ */
function readStreamMuxConfig(bits: BitReader): AacConfig | null {
  const version = bits.bit();
  if (version && bits.bit()) return null; // audioMuxVersionA は 0 だけ
  if (version) latmValue(bits); // taraBufferFullness
  bits.skip(1); // allStreamsSameTimeFraming
  const subFrames = bits.bits(6);
  const programs = bits.bits(4);
  const layers = bits.bits(3);
  if (bits.overrun || subFrames !== 0 || programs !== 0 || layers !== 0)
    return null;
  const declared = version ? latmValue(bits) : null;
  if (bits.overrun) return null;
  const start = bits.at;
  const total = bits.at + bits.left;
  const fields = readAudioSpecificConfigFields(bits);
  if (fields === null) return null;
  const parsed = bits.at - start;
  if (declared !== null) {
    if (declared < parsed || start + declared > total) return null;
    bits.at = start + declared;
  }
  const audioSpecificConfig = bits.slice(start, bits.at - start);
  if (bits.bits(3) !== 0) return null; // frameLengthType は 0 だけ
  bits.skip(8); // latmBufferFullness
  if (bits.bit()) {
    // otherDataPresent
    if (version) latmValue(bits);
    else
      for (let more = 1; more && !bits.overrun;) {
        more = bits.bit();
        bits.skip(8);
      }
  }
  if (bits.bit()) bits.skip(8); // crcCheckPresent
  if (bits.overrun) return null;
  return { ...fields, audioSpecificConfig };
}

/**
 * LATM の AudioMuxElement 1 つから、AAC のフレームを取り出す。設定は来たときだけ変わり、あいだは前のものを使う。
 * MMT の音声はこの単位で、LOAS は TS の経路がヘッダを外してから渡す
 */
export class LatmReader {
  private config: AacConfig | null = null;

  read(element: Uint8Array): LatmFrame | null {
    try {
      const bits = new BitReader(element);
      const configChanged = bits.bit() === 0;
      let config = this.config;
      if (configChanged) {
        config = readStreamMuxConfig(bits);
        if (config === null) return null;
      }
      if (config === null) return null;
      // PayloadLengthInfo: 255 が続くあいだ足す
      let length = 0;
      for (;;) {
        const part = bits.bits(8);
        length += part;
        if (part !== 255 || bits.overrun) break;
      }
      if (bits.overrun || length <= 0 || bits.left < length * 8) return null;
      // PayloadMux はバイトの区切りに揃っていない
      const frame = bits.slice(bits.at, length * 8);
      if (configChanged) this.config = config;
      return { config, frame, configChanged };
    } catch {
      return null;
    }
  }
}

/** モノラルの AudioSpecificConfig を作るもと */
export interface AacFormat {
  objectType: number;
  sampleRate: number;
  samplingFrequencyIndex?: number;
}

/** 大きい桁から順に並べるビット書き出し */
class BitWriter {
  private readonly out: number[] = [];
  private acc = 0;
  private used = 0;

  put(value: number, width: number): void {
    for (let i = width - 1; i >= 0; i--) {
      this.acc = (this.acc << 1) | ((value >>> i) & 1);
      if (++this.used === 8) {
        this.out.push(this.acc);
        this.acc = 0;
        this.used = 0;
      }
    }
  }

  finish(): Uint8Array {
    if (this.used > 0) this.out.push(this.acc << (8 - this.used));
    return Uint8Array.from(this.out);
  }
}

/**
 * モノラルの AudioSpecificConfig を作る。48 kHz の AAC-LC なら `0x11 0x88`。
 * 表に無い周波数は 24 ビットで直接書く。対応しない audioObjectType は `null`
 */
export function monoAudioSpecificConfig(format: AacFormat): Uint8Array | null {
  try {
    if (!GA_OBJECT_TYPES.has(format.objectType)) return null;
    const rate = format.sampleRate;
    if (!Number.isInteger(rate) || rate <= 0 || rate > 0xffffff) return null;
    let index = format.samplingFrequencyIndex;
    if (
      index === undefined ||
      index < 0 ||
      index > 12 ||
      ADTS_RATES[index] !== rate
    ) {
      index = ADTS_RATES.indexOf(rate);
      if (index < 0) index = 15;
    }
    const out = new BitWriter();
    out.put(format.objectType, 5);
    out.put(index, 4);
    if (index === 15) out.put(rate, 24);
    out.put(1, 4); // channelConfiguration = 1 (モノラル)
    out.put(0, 1); // frameLengthFlag
    out.put(0, 1); // dependsOnCoreCoder
    out.put(0, 1); // extensionFlag
    if (format.objectType === 6 || format.objectType === 20) out.put(0, 3); // layerNr
    return out.finish();
  } catch {
    return null;
  }
}

/** デュアルモノを分けた結果 */
export interface DualMonoFrame {
  main: Uint8Array;
  sub: Uint8Array;
  audioSpecificConfig: Uint8Array;
}

/** LATM のフレームをデュアルモノとして見た結果 */
export type LatmDualMonoResult =
  | ({ kind: "split" } & DualMonoFrame)
  | { kind: "stereo"; channelConfiguration: number }
  | { kind: "unsupported"; reason: string }
  | { kind: "corrupt"; reason: string };

/**
 * **デュアルモノの LATM フレーム 1 つを分類し、分けられるときは 2 本のモノラル AAC にする。**
 * スペクトル係数は写すだけで変換せず、分けられないレイアウトと壊れた入力を区別する
 */
export function splitDualMonoFrameDetailed(
  frame: Uint8Array,
  config: AacConfig,
): LatmDualMonoResult {
  try {
    if (!config.dualMono) return { kind: "unsupported", reason: "config" };
    const split = splitRawDataBlock(frame, config.samplingFrequencyIndex, {
      dualMono: true,
    });
    if (split.kind !== "split") return split;
    const audioSpecificConfig = monoAudioSpecificConfig(config);
    if (audioSpecificConfig === null)
      return { kind: "unsupported", reason: "AudioSpecificConfig" };
    return { ...split, audioSpecificConfig };
  } catch {
    return { kind: "corrupt", reason: "parse" };
  }
}
