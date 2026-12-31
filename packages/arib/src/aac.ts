/**
 * **デュアルモノの AAC-LC を、音をデコードせずに組み替える。** `raw_data_block` や ADTS フレームを
 * 左右のモノラルに分け、独立した `CPE` や 2 つの `SCE` を 1 本のステレオ (`CPE`) にまとめる。
 * 複数の `raw_data_block`・CRC 付き・SBR の `FIL` に対応する。構文は ISO/IEC 14496-3、符号表は [aac-tables.ts](aac-tables.ts)。
 */
import { concatBytes } from "./bytes.js";
import { ADTS_RATES } from "./pes.js";
import {
  CODEBOOK_VECTOR_02,
  CODEBOOK_VECTOR_6,
  CODEBOOK_VECTOR_8,
  CODEBOOK_VECTOR_10,
  SCALEFACTOR_BITS,
  SCALEFACTOR_CODES,
  SPECTRAL_BITS,
  SPECTRAL_CODES,
  SWB_OFFSET_1024_16,
  SWB_OFFSET_1024_24,
  SWB_OFFSET_1024_32,
  SWB_OFFSET_1024_48,
  SWB_OFFSET_1024_64,
  SWB_OFFSET_1024_8,
  SWB_OFFSET_1024_96,
  SWB_OFFSET_128_16,
  SWB_OFFSET_128_24,
  SWB_OFFSET_128_48,
  SWB_OFFSET_128_8,
  SWB_OFFSET_128_96,
} from "./aac-tables.js";

/** ADTS のヘッダ (ISO/IEC 13818-7 / 14496-3)。`protection_absent = 0` なら CRC が続く */
export interface AdtsHeader {
  id: number;
  protectionAbsent: boolean;
  profile: number;
  samplingFrequencyIndex: number;
  sampleRate: number;
  channelConfiguration: number;
  frameLength: number;
  headerLength: number;
  rawDataBlocks: number;
  /** CRC 付き複数ブロックの raw_data_block_position[1..N]。それ以外は空 */
  rawDataBlockPositions: number[];
}

/** ADTS のヘッダを読む。7 バイトに満たない・同期が無い・長さがヘッダより短いときは null */
export function parseAdtsHeader(data: Uint8Array): AdtsHeader | null {
  if (data.length < 7) return null;
  if (data[0] !== 0xff || (data[1]! & 0xf6) !== 0xf0) return null;
  const protectionAbsent = (data[1]! & 0x01) === 1;
  const profile = (data[2]! >> 6) & 0x03;
  const samplingFrequencyIndex = (data[2]! >> 2) & 0x0f;
  const sampleRate = ADTS_RATES[samplingFrequencyIndex] ?? 0;
  if (sampleRate === 0) return null;
  const channelConfiguration = ((data[2]! & 0x01) << 2) | (data[3]! >> 6);
  const frameLength =
    ((data[3]! & 0x03) << 11) | (data[4]! << 3) | (data[5]! >> 5);
  const rawDataBlocks = (data[6]! & 0x03) + 1;
  const headerLength = protectionAbsent
    ? 7
    : rawDataBlocks === 1
      ? 9
      : 9 + 2 * (rawDataBlocks - 1);
  if (frameLength < headerLength || data.length < headerLength) return null;
  const rawDataBlockPositions: number[] = [];
  if (!protectionAbsent && rawDataBlocks > 1) {
    for (let i = 0; i < rawDataBlocks - 1; i++) {
      const at = 7 + 2 * i;
      rawDataBlockPositions.push((data[at]! << 8) | data[at + 1]!);
    }
  }
  return {
    id: (data[1]! >> 3) & 1,
    protectionAbsent,
    profile,
    samplingFrequencyIndex,
    sampleRate,
    channelConfiguration,
    frameLength,
    headerLength,
    rawDataBlocks,
    rawDataBlockPositions,
  };
}

class AacError extends Error {}
class AacUnsupported extends AacError {}

/** 標本化周波数ごとのスケールファクタ帯の境目 (長い窓と短い窓) */
interface SwbTables {
  long: readonly number[];
  short: readonly number[];
}

const SWB_BY_INDEX: Readonly<Record<number, SwbTables | undefined>> = {
  0: { long: SWB_OFFSET_1024_96, short: SWB_OFFSET_128_96 }, // 96 kHz
  1: { long: SWB_OFFSET_1024_96, short: SWB_OFFSET_128_96 }, // 88.2 kHz
  2: { long: SWB_OFFSET_1024_64, short: SWB_OFFSET_128_96 }, // 64 kHz
  3: { long: SWB_OFFSET_1024_48, short: SWB_OFFSET_128_48 }, // 48 kHz
  4: { long: SWB_OFFSET_1024_48, short: SWB_OFFSET_128_48 }, // 44.1 kHz
  5: { long: SWB_OFFSET_1024_32, short: SWB_OFFSET_128_48 }, // 32 kHz
  6: { long: SWB_OFFSET_1024_24, short: SWB_OFFSET_128_24 }, // 24 kHz
  7: { long: SWB_OFFSET_1024_24, short: SWB_OFFSET_128_24 }, // 22.05 kHz
  8: { long: SWB_OFFSET_1024_16, short: SWB_OFFSET_128_16 }, // 16 kHz
  9: { long: SWB_OFFSET_1024_16, short: SWB_OFFSET_128_16 }, // 12 kHz
  10: { long: SWB_OFFSET_1024_16, short: SWB_OFFSET_128_16 }, // 11.025 kHz
  11: { long: SWB_OFFSET_1024_8, short: SWB_OFFSET_128_8 }, // 8 kHz
  12: { long: SWB_OFFSET_1024_8, short: SWB_OFFSET_128_8 }, // 7.35 kHz
};

/** 大きい桁が先のビット読み取り。範囲を越えたら `AacError` */
class AacBitReader {
  pos: number;

  constructor(
    private readonly data: Uint8Array,
    start: number,
    private readonly end: number,
  ) {
    this.pos = start;
  }

  get left(): number {
    return this.end - this.pos;
  }

  read(count: number): number {
    if (count < 0 || count > 31) throw new AacError();
    if (this.pos + count > this.end) throw new AacError();
    let at = this.pos;
    let rest = count;
    let value = 0;
    while (rest > 0) {
      const bit = at & 7;
      const take = Math.min(rest, 8 - bit);
      const byte = this.data[at >> 3]!;
      value =
        (value << take) | ((byte >> (8 - bit - take)) & ((1 << take) - 1));
      at += take;
      rest -= take;
    }
    this.pos = at;
    return value;
  }

  bit(): number {
    return this.read(1);
  }

  skip(count: number): void {
    if (count < 0 || this.pos + count > this.end) throw new AacError();
    this.pos += count;
  }

  /** 次に読む位置から `count` ビット (16 まで) を、終わりの外を 0 として見る (位置は進めない) */
  peek(count: number): number {
    if (count === 0) return 0;
    const at = this.pos;
    const byte = at >> 3;
    const shift = at & 7;
    const w =
      (((this.data[byte] ?? 0) << 24) |
        ((this.data[byte + 1] ?? 0) << 16) |
        ((this.data[byte + 2] ?? 0) << 8) |
        (this.data[byte + 3] ?? 0)) >>>
      0;
    return ((w << shift) >>> (32 - count)) & ((1 << count) - 1);
  }

  /** バイトの切れ目まで読み飛ばす (`byte_alignment`。中身は見ない) */
  align(): void {
    const rest = (8 - (this.pos & 7)) & 7;
    if (rest > 0) this.skip(rest);
  }
}

/** 高速な引き当て (12 ビット) と、長い符号語の地引き */
const FAST_BITS = 12;
const FAST_SIZE = 1 << FAST_BITS;
const SLOW_SCALE = 1 << 20;

interface HuffmanTable {
  /** 12 ビットの先頭で引いた (記号 << 5) | 長さ。無ければ -1 */
  fast: Int32Array;
  /** 12 ビットより長い符号語の (長さ << 20) | 符号語 → 記号 */
  slow: Map<number, number>;
  maxLength: number;
}

function compileHuffman(
  codes: readonly number[],
  bits: readonly number[],
): HuffmanTable {
  const fast = new Int32Array(FAST_SIZE).fill(-1);
  const slow = new Map<number, number>();
  let maxLength = 0;
  for (let symbol = 0; symbol < codes.length; symbol++) {
    const code = codes[symbol]!;
    const length = bits[symbol]!;
    if (length > maxLength) maxLength = length;
    if (length <= FAST_BITS) {
      const shift = FAST_BITS - length;
      const from = code << shift;
      const to = (code + 1) << shift;
      const value = (symbol << 5) | length;
      for (let i = from; i < to; i++) fast[i] = value;
    } else {
      slow.set(length * SLOW_SCALE + code, symbol);
    }
  }
  return { fast, slow, maxLength };
}

const SCALEFACTOR_TABLE = compileHuffman(SCALEFACTOR_CODES, SCALEFACTOR_BITS);
/** コードブック 1〜11 (添字 0 は使わない) */
const SPECTRAL_TABLES: (HuffmanTable | undefined)[] = [undefined];
for (let i = 1; i <= 11; i++)
  SPECTRAL_TABLES.push(compileHuffman(SPECTRAL_CODES[i]!, SPECTRAL_BITS[i]!));

function decodeHuffman(reader: AacBitReader, table: HuffmanTable): number {
  const entry = table.fast[reader.peek(FAST_BITS)]!;
  if (entry >= 0) {
    const length = entry & 0x1f;
    if (length > reader.left) throw new AacError();
    reader.skip(length);
    return entry >>> 5;
  }
  let code = 0;
  for (let length = 1; length <= table.maxLength; length++) {
    code = (code << 1) | reader.read(1);
    const symbol = table.slow.get(length * SLOW_SCALE + code);
    if (symbol !== undefined) return symbol;
  }
  throw new AacError();
}

interface IcsInfo {
  /** 0 = ONLY_LONG、1 = LONG_START、2 = EIGHT_SHORT、3 = LONG_STOP */
  windowSequence: number;
  maxSfb: number;
  /** 窓をまとめたグループごとの窓の数 */
  groupLengths: number[];
  /** スケールファクタ帯の境目 (係数の番号) */
  swb: readonly number[];
}

/** `ics_info`。予測 (Main/LTP) は LC に無いので、あれば unsupported */
function parseIcsInfo(reader: AacBitReader, tables: SwbTables): IcsInfo {
  reader.read(1); // ics_reserved_bit
  const windowSequence = reader.read(2);
  reader.read(1); // window_shape
  if (windowSequence === 2) {
    const maxSfb = reader.read(4);
    const grouping = reader.read(7);
    const groupLengths: number[] = [1];
    for (let i = 0; i < 7; i++) {
      if (((grouping >> (6 - i)) & 1) !== 0)
        groupLengths[groupLengths.length - 1]!++;
      else groupLengths.push(1);
    }
    if (maxSfb > tables.short.length - 1) throw new AacError();
    return {
      windowSequence,
      maxSfb,
      groupLengths,
      swb: tables.short,
    };
  }
  const maxSfb = reader.read(6);
  const predictorDataPresent = reader.read(1);
  if (predictorDataPresent !== 0) throw new AacError();
  if (maxSfb > tables.long.length - 1) throw new AacError();
  return {
    windowSequence,
    maxSfb,
    groupLengths: [1],
    swb: tables.long,
  };
}

/** `section_data`。グループ×sfb ごとのコードブック番号を返す */
function parseSectionData(reader: AacBitReader, info: IcsInfo): number[][] {
  const sections: number[][] = info.groupLengths.map(() =>
    new Array<number>(info.maxSfb).fill(0),
  );
  const lenBits = info.windowSequence === 2 ? 3 : 5;
  const escape = (1 << lenBits) - 1;
  for (let group = 0; group < info.groupLengths.length; group++) {
    let sfb = 0;
    while (sfb < info.maxSfb) {
      const codebook = reader.read(4);
      if (codebook === 12) throw new AacError(); // 予約
      let length = 0;
      for (;;) {
        const part = reader.read(lenBits);
        length += part;
        if (part !== escape) break;
      }
      if (length <= 0 || sfb + length > info.maxSfb) throw new AacError();
      for (let i = 0; i < length; i++) sections[group]![sfb + i] = codebook;
      sfb += length;
    }
  }
  return sections;
}

function parseScaleFactorData(
  reader: AacBitReader,
  info: IcsInfo,
  sections: number[][],
): void {
  // noise_pcm_flag は最初のノイズ (コードブック 13) の帯だけ 9 ビットの固定値で、あとはハフマン
  let noisePcm = true;
  for (let group = 0; group < info.groupLengths.length; group++) {
    for (let sfb = 0; sfb < info.maxSfb; sfb++) {
      const codebook = sections[group]![sfb]!;
      if (codebook === 0) continue;
      if (codebook === 13 && noisePcm) {
        noisePcm = false;
        reader.read(9);
      } else {
        decodeHuffman(reader, SCALEFACTOR_TABLE);
      }
    }
  }
}

function parsePulseData(reader: AacBitReader, info: IcsInfo): boolean {
  if (reader.read(1) === 0) return false;
  if (info.windowSequence === 2) throw new AacError(); // 短い窓に pulse_data は無い
  const count = reader.read(2) + 1;
  reader.read(6); // pulse_start_sfb
  for (let i = 0; i < count; i++) {
    reader.read(5); // pulse_offset
    reader.read(4); // pulse_amp
  }
  return true;
}

function parseTnsData(reader: AacBitReader, info: IcsInfo): boolean {
  if (reader.read(1) === 0) return false;
  const short = info.windowSequence === 2;
  const windows = short ? 8 : 1;
  for (let w = 0; w < windows; w++) {
    const filters = reader.read(short ? 1 : 2);
    if (filters === 0) continue;
    const coefRes = reader.read(1);
    for (let f = 0; f < filters; f++) {
      reader.read(short ? 4 : 6); // length
      const order = reader.read(short ? 3 : 5);
      if (order === 0) continue;
      reader.read(1); // direction
      const coefCompress = reader.read(1);
      const coefLength = coefRes + 3 - coefCompress;
      reader.skip(order * coefLength);
    }
  }
  return true;
}

function parseSpectralData(
  reader: AacBitReader,
  info: IcsInfo,
  sections: number[][],
): void {
  for (let group = 0; group < info.groupLengths.length; group++) {
    const windows = info.groupLengths[group]!;
    for (let sfb = 0; sfb < info.maxSfb; sfb++) {
      const codebook = sections[group]![sfb]!;
      // 0 は係数無し、13〜15 はノイズ (PNS)・インテンシティでスペクトルのビットを持たない
      if (codebook === 0 || codebook >= 13) continue;
      const width = info.swb[sfb + 1]! - info.swb[sfb]!;
      const total = width * windows;
      const dimension = codebook <= 4 ? 4 : 2;
      if (total % dimension !== 0) throw new AacError();
      const tuples = total / dimension;
      const table = SPECTRAL_TABLES[codebook]!;
      for (let i = 0; i < tuples; i++) {
        const symbol = decodeHuffman(reader, table);
        if (
          codebook === 1 ||
          codebook === 2 ||
          codebook === 5 ||
          codebook === 6
        )
          continue;
        if (codebook === 3 || codebook === 4) {
          reader.skip((CODEBOOK_VECTOR_02[symbol]! >>> 8) & 0x0f);
        } else if (codebook <= 10) {
          const vector = codebook <= 8 ? CODEBOOK_VECTOR_6 : CODEBOOK_VECTOR_8;
          reader.skip((vector[symbol]! >>> 8) & 0x0f);
        } else {
          const value = CODEBOOK_VECTOR_10[symbol]!;
          const escape = (value >>> 8) & 0x0f;
          reader.skip((value >>> 12) & 0x0f);
          for (let k = 0; k < 2; k++) {
            if (((escape >>> k) & 1) === 0) continue;
            let ones = 0;
            while (ones < 9 && reader.read(1) === 1) ones++;
            if (ones > 8) throw new AacError();
            reader.skip(ones + 4);
          }
        }
      }
    }
  }
}

interface IcsStream {
  /** `global_gain` の先頭ビット */
  start: number;
  /** `global_gain` の直後 */
  globalGainEnd: number;
  /** スペクトルの符号の直後 */
  end: number;
  /** このストリーム自身が読んだ `ics_info` のビット範囲。共有 `ics_info` を読んだときは 0 */
  infoStart: number;
  infoEnd: number;
  /** `pulse_data_present = 1` */
  pulsePresent: boolean;
  /** `tns_data_present = 1` */
  tnsPresent: boolean;
  info: IcsInfo;
  sections: number[][];
}

/** 1 つの `individual_channel_stream` (`global_gain` からスペクトルの符号まで) を読む */
function parseIcsStream(
  reader: AacBitReader,
  tables: SwbTables,
  commonWindow: boolean,
  sharedInfo?: IcsInfo,
): IcsStream {
  const start = reader.pos;
  reader.read(8); // global_gain
  const globalGainEnd = reader.pos;
  let infoStart = 0;
  let infoEnd = 0;
  let info: IcsInfo;
  if (commonWindow && sharedInfo !== undefined) {
    info = sharedInfo;
  } else {
    infoStart = reader.pos;
    info = parseIcsInfo(reader, tables);
    infoEnd = reader.pos;
  }
  const sections = parseSectionData(reader, info);
  if (!commonWindow) {
    for (const group of sections)
      for (const codebook of group)
        if (codebook === 14 || codebook === 15) throw new AacError(); // インテンシティは CPE だけ
  }
  parseScaleFactorData(reader, info, sections);
  const pulsePresent = parsePulseData(reader, info);
  const tnsPresent = parseTnsData(reader, info);
  if (reader.read(1) !== 0) throw new AacUnsupported(); // gain_control_data_present (SSR)
  parseSpectralData(reader, info, sections);
  return {
    start,
    globalGainEnd,
    end: reader.pos,
    infoStart,
    infoEnd,
    pulsePresent,
    tnsPresent,
    info,
    sections,
  };
}

/** 1 つの `SCE` (個別チャンネル要素) を、スペクトルの符号まで読み切る */
function parseSce(
  reader: AacBitReader,
  tables: SwbTables,
): { tag: number; ics: IcsStream } {
  const tag = reader.read(4); // element_instance_tag
  return { tag, ics: parseIcsStream(reader, tables, false) };
}

interface CpeInfo {
  /** `element_instance_tag` */
  tag: number;
  commonWindow: boolean;
  /** `common_window = 1` のときの共有 `ics_info` のビット位置 */
  icsInfoRange?: { start: number; end: number };
  /** `common_window = 1` のときの `ms_mask_present` (0, 1, 2) */
  msMaskPresent?: number;
  /** `ms_mask_present = 1` のときの `ms_used[g][sfb]` */
  msUsed?: boolean[];
  ch0: IcsStream;
  ch1: IcsStream;
}

/** `CPE` (チャンネルペア要素) を読む */
function parseCpe(reader: AacBitReader, tables: SwbTables): CpeInfo {
  const tag = reader.read(4);
  const commonWindow = reader.read(1) === 1;
  if (!commonWindow) {
    const ch0 = parseIcsStream(reader, tables, false);
    const ch1 = parseIcsStream(reader, tables, false);
    return { tag, commonWindow, ch0, ch1 };
  }
  const infoStart = reader.pos;
  const info = parseIcsInfo(reader, tables);
  const infoEnd = reader.pos;
  const msMaskPresent = reader.read(2);
  if (msMaskPresent === 3) throw new AacError(); // 予約
  let msUsed: boolean[] | undefined;
  if (msMaskPresent === 1) {
    const count = info.groupLengths.length * info.maxSfb;
    msUsed = new Array<boolean>(count);
    for (let i = 0; i < count; i++) msUsed[i] = reader.read(1) === 1;
  }
  const ch0 = parseIcsStream(reader, tables, true, info);
  const ch1 = parseIcsStream(reader, tables, true, info);
  return {
    tag,
    commonWindow,
    icsInfoRange: { start: infoStart, end: infoEnd },
    msMaskPresent,
    ...(msUsed !== undefined ? { msUsed } : {}),
    ch0,
    ch1,
  };
}

function skipDse(reader: AacBitReader): void {
  reader.read(4); // element_instance_tag
  const align = reader.read(1); // data_byte_align_flag
  let count = reader.read(8);
  if (count === 255) count += reader.read(8);
  if (align !== 0) reader.align();
  reader.skip(count * 8);
}

function skipPce(reader: AacBitReader): void {
  reader.read(4); // element_instance_tag
  reader.read(2); // object_type
  reader.read(4); // sampling_frequency_index
  const front = reader.read(4);
  const side = reader.read(4);
  const back = reader.read(4);
  const lfe = reader.read(2);
  const assoc = reader.read(3);
  const cc = reader.read(4);
  if (reader.read(1) !== 0) reader.read(4); // mono_mixdown_element_number
  if (reader.read(1) !== 0) reader.read(4); // stereo_mixdown_element_number
  if (reader.read(1) !== 0) {
    reader.read(2); // matrix_mixdown_idx
    reader.read(1); // pseudo_surround_enable
  }
  reader.skip(front * 5 + side * 5 + back * 5);
  reader.skip(lfe * 4 + assoc * 4 + cc * 5);
  reader.align();
  const commentBytes = reader.read(8);
  reader.skip(commentBytes * 8);
}

/**
 * `FIL` を読み、extension_type (最初の 4 ビット) を返す。中身は読まずに飛ばす。
 * 数が 0 の空の FIL は拡張の種類を持たないので null。数や長さが壊れているときは unsupported
 */
function parseFil(reader: AacBitReader): number | null {
  if (reader.left < 4) throw new AacError("fil");
  let count = reader.read(4);
  if (count === 15) {
    if (reader.left < 8) throw new AacError("fil");
    count += reader.read(8) - 1;
  }
  if (count === 0) return null;
  if (reader.left < count * 8) throw new AacError("fil");
  const extType = reader.read(4);
  reader.skip(count * 8 - 4);
  return extType;
}

/** ADTS のヘッダに書く値 */
export interface AdtsFrameSpec {
  /** ID (0 = MPEG-4、1 = MPEG-2)。既定は 0 */
  id?: number;
  profile: number;
  samplingFrequencyIndex: number;
  channelConfiguration: number;
  rawDataBlocks?: number;
}

/** ADTS の 7 バイトのヘッダを書く */
export function writeAdtsHeader(
  out: Uint8Array,
  spec: AdtsFrameSpec,
  frameLength: number,
): void {
  const blocks = spec.rawDataBlocks ?? 1;
  out[0] = 0xff;
  out[1] = 0xf0 | (((spec.id ?? 0) & 0x01) << 3) | 0x01;
  out[2] =
    ((spec.profile & 0x03) << 6) |
    ((spec.samplingFrequencyIndex & 0x0f) << 2) |
    ((spec.channelConfiguration >> 2) & 0x01);
  out[3] =
    ((spec.channelConfiguration & 0x03) << 6) | ((frameLength >> 11) & 0x03);
  out[4] = (frameLength >> 3) & 0xff;
  out[5] = ((frameLength & 0x07) << 5) | 0x1f;
  out[6] = 0xfc | ((blocks - 1) & 0x03);
}

/** raw_data_block の並びに ADTS のヘッダを付けたフレームを作る。対応しない値は `null` */
export function makeAdtsFrame(
  raw: Uint8Array,
  spec: AdtsFrameSpec,
): Uint8Array | null {
  const blocks = spec.rawDataBlocks ?? 1;
  if (
    !Number.isInteger(spec.profile) ||
    spec.profile < 0 ||
    spec.profile > 3 ||
    !Number.isInteger(spec.samplingFrequencyIndex) ||
    spec.samplingFrequencyIndex < 0 ||
    spec.samplingFrequencyIndex > 12 ||
    !Number.isInteger(spec.channelConfiguration) ||
    spec.channelConfiguration < 0 ||
    spec.channelConfiguration > 7 ||
    !Number.isInteger(blocks) ||
    blocks < 1 ||
    blocks > 4
  )
    return null;
  const frameLength = 7 + raw.length;
  if (frameLength > 0x1fff) return null;
  const out = new Uint8Array(frameLength);
  writeAdtsHeader(out, spec, frameLength);
  out.set(raw, 7);
  return out;
}

/** `source` の `[start, start + count)` ビットを `out` の `outStart` ビット目に写す */
function copyBits(
  source: Uint8Array,
  start: number,
  count: number,
  out: Uint8Array,
  outStart: number,
): void {
  let written = 0;
  while (written < count) {
    const take = Math.min(8, count - written);
    const at = start + written;
    const byteAt = at >> 3;
    const shift = at & 7;
    const word = ((source[byteAt] ?? 0) << 8) | (source[byteAt + 1] ?? 0);
    const value = ((word << shift) & 0xffff) >>> (16 - take);
    const outPos = outStart + written;
    const outByte = outPos >> 3;
    const outShift = outPos & 7;
    const shifted = value << (16 - outShift - take);
    out[outByte] = (out[outByte] ?? 0) | (shifted >> 8);
    if (outShift + take > 8)
      out[outByte + 1] = (out[outByte + 1] ?? 0) | (shifted & 0xff);
    written += take;
  }
}

type BitSegment =
  { fixed: number; bits: number } | { start: number; end: number };

/** 1 つのモノラルの `raw_data_block` を、ビット列の断片から組み立てる */
function monoRawBlock(
  source: Uint8Array,
  segments: readonly BitSegment[],
): Uint8Array {
  let bits = 0;
  for (const segment of segments)
    bits += "fixed" in segment ? segment.bits : segment.end - segment.start;
  const out = new Uint8Array((bits + 3 + 7) >> 3);
  let outBit = 0;
  for (const segment of segments) {
    if ("fixed" in segment) {
      for (let i = segment.bits - 1; i >= 0; i--) {
        if (((segment.fixed >> i) & 1) !== 0)
          out[outBit >> 3]! |= 0x80 >> (outBit & 7);
        outBit++;
      }
    } else {
      const count = segment.end - segment.start;
      copyBits(source, segment.start, count, out, outBit);
      outBit += count;
    }
  }
  // ID_END (111) を要素の直後から置く
  for (let i = 0; i < 3; i++) {
    const pos = bits + i;
    out[pos >> 3]! |= 0x80 >> (pos & 7);
  }
  return out;
}

function adtsFrameForChannel(
  source: AdtsHeader,
  payload: Uint8Array,
  channelConfiguration: number,
  rawDataBlocks: number,
): Uint8Array {
  const frame = makeAdtsFrame(payload, {
    id: source.id,
    profile: source.profile,
    samplingFrequencyIndex: source.samplingFrequencyIndex,
    channelConfiguration,
    rawDataBlocks,
  });
  if (frame === null) throw new AacUnsupported("frame too long");
  return frame;
}

function monoAdtsFrame(
  source: AdtsHeader,
  payload: Uint8Array,
  rawDataBlocks: number,
): Uint8Array {
  return adtsFrameForChannel(source, payload, 1, rawDataBlocks);
}

function stereoAdtsFrame(
  source: AdtsHeader,
  payload: Uint8Array,
  rawDataBlocks: number,
): Uint8Array {
  return adtsFrameForChannel(source, payload, 2, rawDataBlocks);
}

type ParsedElement =
  | { type: "SCE"; start: number; end: number; tag: number; ics: IcsStream }
  | { type: "CPE"; start: number; end: number; cpe: CpeInfo }
  | { type: "DSE" }
  | { type: "PCE" }
  | { type: "FIL"; start: number; end: number; extType: number | null };

interface ParsedRawBlock {
  elements: ParsedElement[];
  /** バイトの切れ目まで詰めたあとの位置 (ビット) */
  end: number;
}

/** 1 つの `raw_data_block` を `ID_END` まで読む */
function parseRawDataBlock(
  reader: AacBitReader,
  tables: SwbTables,
): ParsedRawBlock {
  const elements: ParsedElement[] = [];
  for (;;) {
    if (reader.left < 3) throw new AacError();
    const start = reader.pos;
    const id = reader.read(3);
    switch (id) {
      case 0: {
        const { tag, ics } = parseSce(reader, tables);
        elements.push({ type: "SCE", start, end: reader.pos, tag, ics });
        break;
      }
      case 1: {
        const cpe = parseCpe(reader, tables);
        elements.push({ type: "CPE", start, end: reader.pos, cpe });
        break;
      }
      case 4:
        skipDse(reader);
        elements.push({ type: "DSE" });
        break;
      case 5:
        skipPce(reader);
        elements.push({ type: "PCE" });
        break;
      case 6: {
        const extType = parseFil(reader);
        elements.push({ type: "FIL", start, end: reader.pos, extType });
        break;
      }
      case 7: {
        const padding = (8 - (reader.pos & 7)) & 7;
        if (padding > 0 && reader.read(padding) !== 0) throw new AacError();
        return { elements, end: reader.pos };
      }
      default:
        throw new AacUnsupported("element");
    }
  }
}

type RawBlockOutcome =
  | { kind: "split"; main: BitSegment[]; sub: BitSegment[] }
  | { kind: "stereo"; channelConfiguration: number }
  | { kind: "unsupported"; detail: string };

function hasTools(cpe: CpeInfo): boolean {
  return [cpe.ch0, cpe.ch1].some((ics) =>
    ics.sections.some((group) => group.some((codebook) => codebook >= 13)),
  );
}

function cpeSplittable(
  cpe: CpeInfo,
  elements: readonly ParsedElement[],
): boolean {
  if (hasSbrFil(elements) || hasTools(cpe)) return false;
  if (!cpe.commonWindow || cpe.msMaskPresent === 0) return true;
  return cpe.msMaskPresent === 1 && cpe.msUsed?.every((used) => !used) === true;
}

function cpeChannelSegments(cpe: CpeInfo, channel: 0 | 1): BitSegment[] {
  const ics = channel === 0 ? cpe.ch0 : cpe.ch1;
  const segments: BitSegment[] = [
    { fixed: 0, bits: 3 },
    { fixed: cpe.tag, bits: 4 },
  ];
  if (!cpe.commonWindow) {
    segments.push({ start: ics.start, end: ics.end });
    return segments;
  }
  const info = cpe.icsInfoRange!;
  segments.push({ start: ics.start, end: ics.globalGainEnd });
  segments.push({ start: info.start, end: info.end });
  segments.push({ start: ics.globalGainEnd, end: ics.end });
  return segments;
}

function classifyRawBlock(
  block: ParsedRawBlock,
  dualMono: boolean,
  allowSplittableCpe = true,
): RawBlockOutcome {
  const sces: { start: number; end: number }[] = [];
  const cpes: CpeInfo[] = [];
  for (const element of block.elements) {
    if (element.type === "SCE")
      sces.push({ start: element.start, end: element.end });
    else if (element.type === "CPE") cpes.push(element.cpe);
  }
  if (cpes.length === 1 && sces.length === 0) {
    const cpe = cpes[0]!;
    if (!allowSplittableCpe || !cpeSplittable(cpe, block.elements))
      return { kind: "stereo", channelConfiguration: 2 };
    return {
      kind: "split",
      main: cpeChannelSegments(cpe, 0),
      sub: cpeChannelSegments(cpe, 1),
    };
  }
  if (sces.length === 2 && cpes.length === 0) {
    const sbr: ({ start: number; end: number } | undefined)[] = [
      undefined,
      undefined,
    ];
    let lastSce = -1;
    for (const element of block.elements) {
      if (element.type === "SCE") lastSce++;
      else if (
        element.type === "FIL" &&
        (element.extType === 13 || element.extType === 14)
      ) {
        // SBR は直前の SCE に付く。前の SCE が無い・同じ SCE に 2 つは分けられない
        if (lastSce < 0 || sbr[lastSce] !== undefined)
          throw new AacUnsupported("sbr");
        sbr[lastSce] = { start: element.start, end: element.end };
      }
    }
    const main: BitSegment[] = [{ start: sces[0]!.start, end: sces[0]!.end }];
    if (sbr[0] !== undefined) main.push(sbr[0]);
    const sub: BitSegment[] = [{ start: sces[1]!.start, end: sces[1]!.end }];
    if (sbr[1] !== undefined) sub.push(sbr[1]);
    return { kind: "split", main, sub };
  }
  if (!dualMono && sces.length === 1 && cpes.length === 0)
    return { kind: "stereo", channelConfiguration: 1 };
  throw new AacUnsupported("layout");
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : fallback;
}

function parseCompleteRawBlock(
  rawDataBlock: Uint8Array,
  samplingFrequencyIndex: number,
): ParsedRawBlock {
  const tables = SWB_BY_INDEX[samplingFrequencyIndex];
  if (tables === undefined) throw new AacUnsupported("sampling frequency");
  const reader = new AacBitReader(rawDataBlock, 0, rawDataBlock.length * 8);
  const block = parseRawDataBlock(reader, tables);
  if (reader.pos !== rawDataBlock.length * 8)
    throw new AacError("trailing bytes");
  return block;
}

/** 1 つの `raw_data_block` を分けた結果 */
export type RawDataBlockSplitResult =
  | { kind: "split"; main: Uint8Array; sub: Uint8Array }
  | { kind: "stereo"; channelConfiguration: number }
  | { kind: "unsupported"; reason: string }
  | { kind: "corrupt"; reason: string };

/** `splitRawDataBlock` の動きを変える指定 */
export interface SplitRawDataBlockOptions {
  /** `SCE` が 1 つだけのブロックを unsupported にする。既定は false */
  dualMono?: boolean;
  /** 分けられる `CPE` を 2 つの `SCE` に分けるか。false なら stereo (channel_configuration = 2) のままにする。既定は true */
  allowSplittableCpe?: boolean;
}

/**
 * **1 つの `raw_data_block` を、左右 2 本のモノラルの `raw_data_block` に分ける。**
 * `dualMono = true` なら `SCE` が 1 つだけのブロックを unsupported にする。
 * `allowSplittableCpe = false` なら 1 つの `CPE` だけのブロックを分けずに stereo で返す
 */
export function splitRawDataBlock(
  rawDataBlock: Uint8Array,
  samplingFrequencyIndex: number,
  options?: SplitRawDataBlockOptions,
): RawDataBlockSplitResult {
  try {
    const block = parseCompleteRawBlock(rawDataBlock, samplingFrequencyIndex);
    const outcome = classifyRawBlock(
      block,
      options?.dualMono === true,
      options?.allowSplittableCpe ?? true,
    );
    if (outcome.kind === "split") {
      return {
        kind: "split",
        main: monoRawBlock(rawDataBlock, outcome.main),
        sub: monoRawBlock(rawDataBlock, outcome.sub),
      };
    }
    if (outcome.kind === "stereo")
      return {
        kind: "stereo",
        channelConfiguration: outcome.channelConfiguration,
      };
    return { kind: "unsupported", reason: outcome.detail };
  } catch (error) {
    if (error instanceof AacUnsupported)
      return { kind: "unsupported", reason: errorText(error, "unsupported") };
    return { kind: "corrupt", reason: errorText(error, "corrupt") };
  }
}

/** デュアルモノの ADTS フレームを分けた結果 */
export type DualMonoFrameResult =
  | { kind: "split"; main: Uint8Array; sub: Uint8Array }
  | { kind: "stereo"; channelConfiguration: number }
  | { kind: "unsupported"; detail: string }
  | { kind: "corrupt"; detail: string };

/** 1 つの ADTS フレームの `raw_data_block` を順に読む (CRC 付き複数ブロックの position・CRC を確かめる) */
function walkFrameBlocks(
  frame: Uint8Array,
  header: AdtsHeader,
  tables: SwbTables,
  visit: (block: ParsedRawBlock, raw: Uint8Array) => void,
): void {
  const reader = new AacBitReader(
    frame,
    header.headerLength * 8,
    frame.length * 8,
  );
  const firstBlockByte = header.headerLength;
  for (let i = 0; i < header.rawDataBlocks; i++) {
    if (!header.protectionAbsent && header.rawDataBlocks > 1 && i > 0) {
      const offset = (reader.pos >> 3) - firstBlockByte;
      if (offset !== header.rawDataBlockPositions[i - 1])
        throw new AacError("raw_data_block_position");
    }
    const blockStart = reader.pos >> 3;
    const block = parseRawDataBlock(reader, tables);
    const blockEnd = reader.pos >> 3;
    visit(block, frame.subarray(blockStart, blockEnd));
    if (!header.protectionAbsent && header.rawDataBlocks > 1) {
      if (reader.pos + 16 > frame.length * 8)
        throw new AacError("raw_data_block crc");
      reader.skip(16);
    }
  }
  if (reader.pos !== frame.length * 8) throw new AacError("trailing bytes");
}

function parseDualFrame(frame: Uint8Array): {
  header: AdtsHeader;
  tables: SwbTables;
} {
  const header = parseAdtsHeader(frame);
  if (header === null) throw new AacError("header");
  if (header.frameLength !== frame.length) throw new AacError("frame length");
  if (header.profile !== 1) throw new AacUnsupported("profile");
  const tables = SWB_BY_INDEX[header.samplingFrequencyIndex];
  if (tables === undefined) throw new AacUnsupported("sampling frequency");
  return { header, tables };
}

/**
 * **デュアルモノの ADTS フレーム 1 つを、左右 2 本のモノラル ADTS フレームに分ける。**
 * 複数ブロック・CRC 付きに対応し、写せるステレオは `stereo`、分けられないレイアウトは
 * `unsupported`、壊れたフレームは `corrupt` を返す
 */
export function splitDualMonoAdtsDetailed(
  frame: Uint8Array,
): DualMonoFrameResult {
  try {
    const { header, tables } = parseDualFrame(frame);
    if (header.channelConfiguration !== 0)
      return {
        kind: "stereo",
        channelConfiguration: header.channelConfiguration,
      };
    const splits: { main: Uint8Array; sub: Uint8Array }[] = [];
    let stereoChannel: number | undefined;
    let unsupportedDetail: string | undefined;
    walkFrameBlocks(frame, header, tables, (block) => {
      const outcome = classifyRawBlock(block, true);
      if (outcome.kind === "split") {
        splits.push({
          main: monoRawBlock(frame, outcome.main),
          sub: monoRawBlock(frame, outcome.sub),
        });
      } else if (outcome.kind === "stereo") {
        if (stereoChannel === undefined)
          stereoChannel = outcome.channelConfiguration;
      } else if (unsupportedDetail === undefined) {
        unsupportedDetail = outcome.detail;
      }
    });
    if (unsupportedDetail !== undefined)
      return { kind: "unsupported", detail: unsupportedDetail };
    if (stereoChannel !== undefined)
      return { kind: "stereo", channelConfiguration: stereoChannel };
    const main = monoAdtsFrame(
      header,
      concatBytes(splits.map((split) => split.main)),
      header.rawDataBlocks,
    );
    const sub = monoAdtsFrame(
      header,
      concatBytes(splits.map((split) => split.sub)),
      header.rawDataBlocks,
    );
    return { kind: "split", main, sub };
  } catch (error) {
    if (error instanceof AacUnsupported)
      return { kind: "unsupported", detail: errorText(error, "unsupported") };
    return { kind: "corrupt", detail: errorText(error, "corrupt") };
  }
}

function repackParsedBlock(
  source: Uint8Array,
  block: ParsedRawBlock,
): { raw: Uint8Array; channelConfiguration: number } {
  const sces = block.elements.filter((element) => element.type === "SCE");
  const cpes = block.elements.filter((element) => element.type === "CPE");
  const sbr = block.elements.filter(
    (element): element is Extract<ParsedElement, { type: "FIL" }> =>
      element.type === "FIL" &&
      (element.extType === 13 || element.extType === 14),
  );
  /** 要素のあとに続く SBR の FIL を写す (要素より前にあるものは付き先が決まらないので unsupported) */
  const withSbr = (
    element: { start: number; end: number },
    segments: BitSegment[],
  ): BitSegment[] => {
    if (sbr.some((fil) => fil.start < element.end))
      throw new AacUnsupported("sbr");
    return [
      ...segments,
      ...sbr.map((fil) => ({ start: fil.start, end: fil.end })),
    ];
  };
  if (cpes.length === 1 && sces.length === 0) {
    const cpe = cpes[0]!;
    return {
      raw: monoRawBlock(
        source,
        withSbr(cpe, [{ start: cpe.start, end: cpe.end }]),
      ),
      channelConfiguration: 2,
    };
  }
  if (sces.length === 2 && cpes.length === 0) {
    const first = sces[0]!;
    const second = sces[1]!;
    if (sbr.length > 0) throw new AacUnsupported("sbr");
    return {
      raw: monoRawBlock(source, [
        { fixed: 1, bits: 3 }, // CPE
        { fixed: first.tag, bits: 4 },
        { fixed: 0, bits: 1 }, // common_window = 0
        { start: first.ics.start, end: first.ics.end },
        { start: second.ics.start, end: second.ics.end },
      ]),
      channelConfiguration: 2,
    };
  }
  if (sces.length === 1 && cpes.length === 0) {
    const sce = sces[0]!;
    return {
      raw: monoRawBlock(
        source,
        withSbr(sce, [{ start: sce.start, end: sce.end }]),
      ),
      channelConfiguration: 1,
    };
  }
  throw new AacUnsupported("layout");
}

function hasSbrFil(elements: readonly ParsedElement[]): boolean {
  return elements.some(
    (element) =>
      element.type === "FIL" &&
      (element.extType === 13 || element.extType === 14),
  );
}

/** 1 つの `raw_data_block` を写せるステレオ/モノラルに直した結果 */
export type RawBlockRepackResult =
  | { kind: "stereo"; raw: Uint8Array; channelConfiguration: number }
  | { kind: "unsupported"; reason: string }
  | { kind: "corrupt"; reason: string };

/** 2 つの `SCE` を 1 つのステレオ `CPE` (`common_window = 0`) に組み直す。`FIL` などは写さない */
export function repackRawDataBlockAsStereo(
  rawDataBlock: Uint8Array,
  samplingFrequencyIndex: number,
): RawBlockRepackResult {
  try {
    const block = parseCompleteRawBlock(rawDataBlock, samplingFrequencyIndex);
    return { kind: "stereo", ...repackParsedBlock(rawDataBlock, block) };
  } catch (error) {
    if (error instanceof AacUnsupported)
      return { kind: "unsupported", reason: errorText(error, "unsupported") };
    return { kind: "corrupt", reason: errorText(error, "corrupt") };
  }
}

/** ADTS フレームを写せるステレオ/モノラルに組み直した結果 */
export type AdtsStereoRepackResult =
  | { kind: "stereo"; frame: Uint8Array; channelConfiguration: number }
  | { kind: "unsupported"; reason: string }
  | { kind: "corrupt"; reason: string };

/**
 * **デュアルモノ (`channel_configuration = 0`) の ADTS フレームを、写せるステレオ/モノラルの
 * ADTS フレームに組み直す。** 2 つの `SCE` は `CPE` にまとめ、ヘッダを付け直す
 */
export function repackDualMonoAdtsAsStereo(
  frame: Uint8Array,
): AdtsStereoRepackResult {
  try {
    const { header, tables } = parseDualFrame(frame);
    if (header.channelConfiguration !== 0)
      return {
        kind: "stereo",
        frame: frame.slice(),
        channelConfiguration: header.channelConfiguration,
      };
    const blocks: Uint8Array[] = [];
    let channelConfiguration: number | undefined;
    walkFrameBlocks(frame, header, tables, (block) => {
      const repacked = repackParsedBlock(frame, block);
      if (channelConfiguration === undefined)
        channelConfiguration = repacked.channelConfiguration;
      else if (channelConfiguration !== repacked.channelConfiguration)
        throw new AacUnsupported("mixed layout");
      blocks.push(repacked.raw);
    });
    const channel = channelConfiguration ?? 2;
    const out = makeAdtsFrame(concatBytes(blocks), {
      id: header.id,
      profile: header.profile,
      samplingFrequencyIndex: header.samplingFrequencyIndex,
      channelConfiguration: channel,
      rawDataBlocks: header.rawDataBlocks,
    });
    if (out === null) throw new AacUnsupported("frame too long");
    return { kind: "stereo", frame: out, channelConfiguration: channel };
  } catch (error) {
    if (error instanceof AacUnsupported)
      return { kind: "unsupported", reason: errorText(error, "unsupported") };
    return { kind: "corrupt", reason: errorText(error, "corrupt") };
  }
}

/** 1 つの ADTS フレームを CRC 無しの 1 ブロックずつのフレームに分けた結果 */
export type AdtsBlockSplitResult =
  | { kind: "split"; frames: Uint8Array[]; channelConfiguration: 1 | 2 }
  | { kind: "unsupported"; reason: string }
  | { kind: "corrupt"; reason: string };

/**
 * **ADTS フレームを、`raw_data_block` ごとの CRC 無しの 1 ブロックの ADTS フレームに分ける。**
 * `channel_configuration = 1` (モノラル) と `2` (ステレオ) のレイアウトはそのまま残す
 */
export function splitAdtsBlocks(frame: Uint8Array): AdtsBlockSplitResult {
  try {
    const { header, tables } = parseDualFrame(frame);
    if (header.channelConfiguration !== 1 && header.channelConfiguration !== 2)
      throw new AacUnsupported("channel configuration");
    const channelConfiguration: 1 | 2 =
      header.channelConfiguration === 1 ? 1 : 2;
    const blockFrame =
      channelConfiguration === 1 ? monoAdtsFrame : stereoAdtsFrame;
    if (header.protectionAbsent && header.rawDataBlocks === 1)
      return {
        kind: "split",
        frames: [frame.slice()],
        channelConfiguration,
      };
    if (header.rawDataBlocks === 1)
      return {
        kind: "split",
        frames: [blockFrame(header, frame.subarray(header.headerLength), 1)],
        channelConfiguration,
      };
    const frames: Uint8Array[] = [];
    walkFrameBlocks(frame, header, tables, (_block, raw) => {
      frames.push(blockFrame(header, raw, 1));
    });
    return { kind: "split", frames, channelConfiguration };
  } catch (error) {
    if (error instanceof AacUnsupported)
      return { kind: "unsupported", reason: errorText(error, "unsupported") };
    return { kind: "corrupt", reason: errorText(error, "corrupt") };
  }
}

/** 1 つの ADTS フレームの 1 ブロックを、モノラル/ステレオのトラックに使うフレームへ分けた結果 */
export type DualMonoMonoBlock =
  | { kind: "split"; main: Uint8Array; sub: Uint8Array }
  | { kind: "stereo"; frame: Uint8Array }
  | { kind: "mono"; frame: Uint8Array };

/** 1 つの ADTS フレームを、モノラル/ステレオのトラックに使うフレームへ分けた結果 */
export type DualMonoMonoFramesResult =
  | { kind: "split"; main: Uint8Array[]; sub: Uint8Array[] }
  | { kind: "stereo"; frames: Uint8Array[] }
  | { kind: "mono"; frames: Uint8Array[] }
  | { kind: "blocks"; blocks: DualMonoMonoBlock[] }
  | { kind: "unsupported"; reason: string }
  | { kind: "corrupt"; reason: string };

/**
 * **1 つの ADTS フレームを、デュアルモノの 2 本のモノラルトラックに使う形へ分ける。**
 * `channel_configuration = 0` のフレームは `raw_data_block` ごとに分ける。2 つの `SCE` は
 * 左右のモノラル ADTS フレーム (`split`、CRC 無しの 7 バイトヘッダ)、`CPE` はステレオのまま
 * (`stereo`)、1 つの `SCE` はモノラル (`mono`) にし、ブロックごとにレイアウトが混ざるときは
 * `blocks` で順に返す。`channel_configuration = 1` は `mono`、`2` は `stereo` として
 * 1 ブロックずつに分ける。分けられないレイアウトは `unsupported`、壊れたフレームは `corrupt` を返す
 */
export function splitDualMonoAdtsMonoFrames(
  frame: Uint8Array,
): DualMonoMonoFramesResult {
  try {
    const header = parseAdtsHeader(frame);
    if (header === null) throw new AacError("header");
    if (header.frameLength !== frame.length) throw new AacError("frame length");
    if (header.profile !== 1) throw new AacUnsupported("profile");
    const tables = SWB_BY_INDEX[header.samplingFrequencyIndex];
    if (tables === undefined) throw new AacUnsupported("sampling frequency");
    if (header.channelConfiguration === 1) {
      if (header.protectionAbsent && header.rawDataBlocks === 1) {
        walkFrameBlocks(frame, header, tables, () => {});
        return { kind: "mono", frames: [frame.slice()] };
      }
      const frames: Uint8Array[] = [];
      walkFrameBlocks(frame, header, tables, (_block, raw) => {
        frames.push(monoAdtsFrame(header, raw, 1));
      });
      return { kind: "mono", frames };
    }
    if (header.channelConfiguration === 2) {
      const result = splitAdtsBlocks(frame);
      if (result.kind !== "split") return result;
      return { kind: "stereo", frames: result.frames };
    }
    if (header.channelConfiguration !== 0)
      throw new AacUnsupported("channel configuration");
    const blocks: DualMonoMonoBlock[] = [];
    walkFrameBlocks(frame, header, tables, (block) => {
      const outcome = classifyRawBlock(block, false, false);
      if (outcome.kind === "split") {
        blocks.push({
          kind: "split",
          main: monoAdtsFrame(header, monoRawBlock(frame, outcome.main), 1),
          sub: monoAdtsFrame(header, monoRawBlock(frame, outcome.sub), 1),
        });
        return;
      }
      if (outcome.kind !== "stereo") throw new AacUnsupported(outcome.detail);
      const repacked = repackParsedBlock(frame, block);
      if (repacked.channelConfiguration === 2)
        blocks.push({
          kind: "stereo",
          frame: stereoAdtsFrame(header, repacked.raw, 1),
        });
      else if (repacked.channelConfiguration === 1)
        blocks.push({
          kind: "mono",
          frame: monoAdtsFrame(header, repacked.raw, 1),
        });
      else throw new AacUnsupported("layout");
    });
    if (blocks.length === 0) throw new AacUnsupported("layout");
    if (blocks.every((block) => block.kind === "split")) {
      const splits = blocks as Extract<DualMonoMonoBlock, { kind: "split" }>[];
      return {
        kind: "split",
        main: splits.map((block) => block.main),
        sub: splits.map((block) => block.sub),
      };
    }
    if (blocks.every((block) => block.kind === "stereo")) {
      const stereos = blocks as Extract<
        DualMonoMonoBlock,
        { kind: "stereo" }
      >[];
      return { kind: "stereo", frames: stereos.map((block) => block.frame) };
    }
    if (blocks.every((block) => block.kind === "mono")) {
      const monos = blocks as Extract<DualMonoMonoBlock, { kind: "mono" }>[];
      return { kind: "mono", frames: monos.map((block) => block.frame) };
    }
    return { kind: "blocks", blocks };
  } catch (error) {
    if (error instanceof AacUnsupported)
      return { kind: "unsupported", reason: errorText(error, "unsupported") };
    return { kind: "corrupt", reason: errorText(error, "corrupt") };
  }
}
