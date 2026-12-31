import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  duplicateSceRawBlockAsStereo,
  makeAdtsFrame,
  parseAdtsHeader,
  repackDualMonoAdtsAsStereo,
  repackStereoAdts,
  repackStereoAdtsFrames,
  repackRawDataBlockAsStereo,
  splitAdtsBlocks,
  splitDualMonoAdtsDetailed,
  splitRawDataBlock,
} from "./aac.js";
import {
  DUAL_ADTS as DUAL,
  MAIN_ADTS as MAIN,
  msCpeAdts,
  msCpeRaw,
  SUB_ADTS as SUB,
  splitAdtsFrames as frames,
  stripAdts,
  withCrc,
} from "./audio-test-fixtures.js";
import { concatBytes, fromBase64 } from "./bytes.js";
import { packetize, patSection, programMap } from "./synth.js";
import { Bits, packetizePes, pes, silentAac } from "./synth-av.js";

const PCE_BEFORE = fromBase64(
  "//FMACh//KCZAAAAAgABUlSZyPE5FPfXzPvOPPjnv7ruXJcLW3JIkRY6+3r7WfHubxqPhfUdR1IBITPTq/agkrmrmBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgZEilNm5ZUSJFLLLLLLLLLLLLLLLLLLLLLLLABABABCFahDVqrWqEAEIVrURRRRIiiIiQhAAiiiiiiiIookIAEUUUUUUUQCqKk1EQLRSqrJ4+tebl/018XcSWyTpuayIDOzs7Ozs7Ozs826b+qj4X1HUzthNXNXM7Owmqm4ABJ2cDExCRnZ2BgYGBgYGBgYGBgYGRIpZTZuWWWWWWWWWWWWWWWWWWWWWXVUGrVUGrVUGrVq1atWrVq1atWrVq1VAatWrVAatWrVq1atWqtQatWrVq1atWrVUGrVq1atWrVq1aqwgc=",
);

const PCE_BETWEEN = fromBase64(
  "//FMACif/AFSVJnI8TkU99fM+848+Oe/uu5clwtbckiRFjr7evtZ8e5vGo+F9R1HUgEhM9Or9qCSuauYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBkSKU2bllRIkUsssssssssssssssssssssssAEAEAEIVqENWqtaoQAQhWtRFFFEiKIiJCEACKKKKKKIiiiQgARRRRRRRRUEyAAAABAAAVRUmoiBaKVVZPH1rzcv+mvi7iS2SdNzWRAZ2dnZ2dnZ2dnm3Tf1UfC+o6mdsJq5q5nZ2E1U3AAJOzgYmISM7OwMDAwMDAwMDAwMDAyJFLKbNyyyyyyyyyyyyyyyyyyyyyy6qg1aqg1aqg1atWrVq1atWrVq1atWqoDVq1aoDVq1atWrVq1VqDVq1atWrVq1aqg1atWrVq1atWrVWEDg",
);

const DSE_BETWEEN = fromBase64(
  "//FMACgf/AFSVJnI8TkU99fM+848+Oe/uu5clwtbckiRFjr7evtZ8e5vGo+F9R1HUgEhM9Or9qCSuauYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBkSKU2bllRIkUsssssssssssssssssssssssAEAEAEIVqENWqtaoQAQhWtRFFFEiKIiJCEACKKKKKKIiiiQgARRRRRRRRQAFVKoCqKk1EQLRSqrJ4+tebl/018XcSWyTpuayIDOzs7Ozs7Ozs826b+qj4X1HUzthNXNXM7Owmqm4ABJ2cDExCRnZ2BgYGBgYGBgYGBgYGRIpZTZuWWWWWWWWWWWWWWWWWWWWWXVUGrVUGrVUGrVq1atWrVq1atWrVq1VAatWrVAatWrVq1atWqtQatWrVq1atWrVUGrVq1atWrVq1aqwgc=",
);

const FIL_BETWEEN = fromBase64(
  "//FMACf//AFSVJnI8TkU99fM+848+Oe/uu5clwtbckiRFjr7evtZ8e5vGo+F9R1HUgEhM9Or9qCSuauYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBkSKU2bllRIkUsssssssssssssssssssssssAEAEAEIVqENWqtaoQAQhWtRFFFEiKIiJCEACKKKKKKIiiiQgARRRRRRRRYqpVAVRUmoiBaKVVZPH1rzcv+mvi7iS2SdNzWRAZ2dnZ2dnZ2dnm3Tf1UfC+o6mdsJq5q5nZ2E1U3AAJOzgYmISM7OwMDAwMDAwMDAwMDAyJFLKbNyyyyyyyyyyyyyyyyyyyyyy6qg1aqg1aqg1atWrVq1atWrVq1atWqoDVq1aoDVq1atWrVq1VqDVq1atWrVq1aqg1atWrVq1atWrVWEDg==",
);

/** TNS の付いたモノラルの ADTS フレーム (48 kHz、ffmpeg で作ったもの) */
const TNS_MONO_ADTS = fromBase64(
  "//FMQC0f/AEENq8QhCiMhCM9/SfvXfwku5EtcdslaO4sonO7aYbiaKMAIT25PlE6crIUQgQn1H1vWRCllCPYuYz/F+8XZQJsjYG3BDewchJqN68QGTvTIYfp/0FmA1j/Hy9+k2h6f+H58/aWCTADaX9zrT7vY4OeP4maf+e9/sHhnD/td9fnKp+38V+IewZn+bxL+hu37H130x9ouH8nZX1zOH0v5fcn3iwf197fXOtPE/l9LfnJh/B6j9M7A139rkb1ikfO8d7o3G/3bXccWzz7jcSdvG4Fps8fBtGcu/QiS58FQTTLkTE6tKoepx5EyGrFQeploMItvsEJlqYC2/ImNx4Kh6m3ImQzz0CaZYJi55TBEstBgLZ2CE24GA030GESxMI6RFswHiB6RG2YP6gDziOkjbAB4BHBoOkw2AU4I+WES3WHxA+t7zesFScKYrhbs/Sa7v6uTVj06d9+/wq88ZxBICoO",
);

/** `channel_configuration` を書き換える */
function setChannelConfiguration(frame: Uint8Array, value: number): Uint8Array {
  const out = frame.slice();
  out[2] = (out[2]! & ~0x01) | ((value >> 2) & 0x01);
  out[3] = (out[3]! & 0x3f) | ((value & 0x03) << 6);
  return out;
}

/** 試験用の ADTS フレーム (AAC-LC・保護なし)。`payload` は raw_data_block */
function adtsFrame(
  payload: Uint8Array,
  channelConfiguration = 0,
  samplingFrequencyIndex = 3,
): Uint8Array {
  const head = new Bits();
  head.put(0xfff, 12);
  head.put(0, 1); // ID = MPEG-4
  head.put(0, 2); // layer
  head.put(1, 1); // protection_absent
  head.put(1, 2); // profile = LC
  head.put(samplingFrequencyIndex, 4);
  head.put(0, 1);
  head.put(channelConfiguration, 3);
  head.put(0, 4);
  head.put(7 + payload.length, 13);
  head.put(0x7ff, 11); // buffer fullness = VBR
  head.put(0, 2); // number_of_raw_data_blocks - 1
  return Uint8Array.from([...head.bytes(), ...payload]);
}

/** 中身を組み立てて ADTS フレームにする */
function frameOf(
  build: (bits: Bits) => void,
  channelConfiguration = 0,
  samplingFrequencyIndex = 3,
): Uint8Array {
  const bits = new Bits();
  build(bits);
  return adtsFrame(bits.bytes(), channelConfiguration, samplingFrequencyIndex);
}

/** SCE の先頭 (element_instance_tag・global_gain・ics_info の max_sfb まで。長い窓) */
function putSceHead(bits: Bits, maxSfb: number, tag = 0): void {
  bits.put(0, 3); // SCE
  bits.put(tag, 4);
  bits.put(100, 8); // global_gain
  bits.put(0, 1); // ics_reserved_bit
  bits.put(0, 2); // window_sequence = ONLY_LONG
  bits.put(0, 1); // window_shape
  bits.put(maxSfb, 6);
  bits.put(0, 1); // predictor_data_present
}

function putSilentSce(bits: Bits, tag = 0): void {
  putSceHead(bits, 0, tag);
  bits.put(0, 3); // pulse / tns / gain_control
}

/** TNS を 1 つ持つ SCE (max_sfb = 0、order = 1)。direction を省略すると 1 ビットずれる */
function putTnsSce(
  bits: Bits,
  options: { tag: number; direction: number; coef: number },
): void {
  putSceHead(bits, 0, options.tag);
  bits.put(0, 1); // pulse_data_present
  bits.put(1, 1); // tns_data_present
  bits.put(1, 2); // n_filt = 1 (長い窓)
  bits.put(0, 1); // coef_res
  bits.put(1, 6); // length
  bits.put(1, 5); // order
  bits.put(options.direction, 1);
  bits.put(0, 1); // coef_compress
  bits.put(options.coef, 3); // coef_length = coef_res + 3 - coef_compress
  bits.put(0, 1); // gain_control_data_present
}

/** PNS (コードブック 13) の帯 2 つと、普通のコードブックの帯 1 つを持つ SCE */
function putPnsSce(bits: Bits, noise: number, tag: number): void {
  putSceHead(bits, 3, tag);
  // section_data: sfb 0〜1 がコードブック 13、sfb 2 がコードブック 1 (長い窓は 5 ビットの長さ)
  bits.put(13, 4);
  bits.put(2, 5);
  bits.put(1, 4);
  bits.put(1, 5);
  // scale_factor_data: 最初のコードブック 13 は 9 ビットの固定値、次のコードブック 13 はハフマン
  bits.put(noise, 9);
  bits.put(0, 1); // スケールファクターのハフマン符号 (差分 0)
  bits.put(0, 1); // 同上 (sfb 2)
  bits.put(0, 3); // pulse / tns / gain_control
  // spectral_data: sfb 2 (幅 4、コードブック 1 は 4 次元) の 0 の組
  bits.put(0, 1);
}

/** コードブック 12〜15 の帯を 1 つ持つ SCE (SCE では 12 と 14・15 が不正) */
function putCodebookSce(bits: Bits, codebook: number, tag: number): void {
  putSceHead(bits, 1, tag);
  bits.put(codebook, 4);
  bits.put(1, 5); // length
  bits.put(0, 1); // scale_factor_data (コードブック 12 のスケールファクター)
  bits.put(0, 3); // pulse / tns / gain_control
}

/** 全帯をコードブック 0 (係数なし) で埋める section_data */
function putZeroSections(bits: Bits, maxSfb: number, short: boolean): void {
  if (maxSfb === 0) return;
  const lenBits = short ? 3 : 5;
  const escape = (1 << lenBits) - 1;
  bits.put(0, 4); // codebook 0
  let left = maxSfb;
  while (left > 0) {
    const part = Math.min(left, escape);
    bits.put(part, lenBits);
    left -= part;
    if (left === 0 && part === escape) bits.put(0, lenBits);
  }
}

/** max_sfb の境界を試す SCE (係数を 1 つも持たない) */
function putBandsSce(
  bits: Bits,
  maxSfb: number,
  options: { tag: number; short?: boolean; grouping?: number },
): void {
  const short = options.short === true;
  const grouping = options.grouping ?? 0;
  bits.put(0, 3); // SCE
  bits.put(options.tag, 4);
  bits.put(100, 8); // global_gain
  bits.put(0, 1); // ics_reserved_bit
  bits.put(short ? 2 : 0, 2); // window_sequence
  bits.put(0, 1); // window_shape
  if (short) {
    bits.put(maxSfb, 4);
    bits.put(grouping, 7);
  } else {
    bits.put(maxSfb, 6);
    bits.put(0, 1); // predictor_data_present
  }
  if (short) {
    let groups = 1;
    for (let i = 0; i < 7; i++) if (((grouping >> (6 - i)) & 1) === 0) groups++;
    for (let group = 0; group < groups; group++)
      putZeroSections(bits, maxSfb, short);
  } else {
    putZeroSections(bits, maxSfb, short);
  }
  bits.put(0, 3); // pulse / tns / gain_control
}

/** FIL (拡張要素)。`payloadBits` の後ろは区切りのバイトまで 0 で埋める */
function putFil(
  bits: Bits,
  extType: number,
  payloadBits = 4,
  payload = 0,
): void {
  const totalBits = 4 + payloadBits;
  const count = Math.ceil(totalBits / 8);
  bits.put(6, 3); // FIL
  if (count < 15) bits.put(count, 4);
  else {
    bits.put(15, 4);
    bits.put(count - 14, 8);
  }
  bits.put(extType, 4);
  if (payloadBits > 0) bits.put(payload, payloadBits);
  const pad = count * 8 - totalBits;
  if (pad > 0) bits.put(0, pad);
}

/** DSE (データ要素)。`align` は `data_byte_align_flag` */
function putDse(
  bits: Bits,
  tag: number,
  align: boolean,
  data: readonly number[],
): void {
  bits.put(4, 3); // DSE
  bits.put(tag, 4);
  bits.put(align ? 1 : 0, 1);
  bits.put(data.length, 8);
  if (align) bits.align();
  for (const byte of data) bits.put(byte, 8);
}

/** 短い窓 (EIGHT_SHORT_SEQUENCE) で pulse_data を持つ SCE */
function putShortPulseSce(bits: Bits, tag: number): void {
  bits.put(0, 3); // SCE
  bits.put(tag, 4);
  bits.put(100, 8); // global_gain
  bits.put(0, 1); // ics_reserved_bit
  bits.put(2, 2); // window_sequence = EIGHT_SHORT_SEQUENCE
  bits.put(0, 1); // window_shape
  bits.put(0, 4); // max_sfb = 0
  bits.put(0, 7); // grouping (1 窓ずつ 8 グループ)
  bits.put(1, 1); // pulse_data_present
  bits.put(0, 2); // number_pulse - 1 = 0 (1 つ)
  bits.put(0, 6); // pulse_start_sfb
  bits.put(0, 5); // pulse_offset
  bits.put(0, 4); // pulse_amp
  bits.put(0, 1); // tns
  bits.put(0, 1); // gain_control
}

/** `raw_data_block` を組み立ててバイト列にする */
function rawBlock(build: (bits: Bits) => void): Uint8Array {
  const bits = new Bits();
  build(bits);
  return bits.bytes();
}

/** 複数の `raw_data_block`、または CRC 付きの ADTS フレームを組み立てる */
function multiFrame(
  blocks: readonly Uint8Array[],
  options: {
    channelConfiguration?: number;
    samplingFrequencyIndex?: number;
    protectionAbsent?: boolean;
  } = {},
): Uint8Array {
  const channelConfiguration = options.channelConfiguration ?? 0;
  const samplingFrequencyIndex = options.samplingFrequencyIndex ?? 3;
  const protectionAbsent = options.protectionAbsent ?? true;
  const count = blocks.length;
  const n = count - 1;
  const hasBlockCrc = !protectionAbsent && n > 0;
  const headerLength = protectionAbsent ? 7 : n === 0 ? 9 : 9 + 2 * n;
  const positions: number[] = [];
  let offset = 0;
  for (let i = 0; i < count; i++) {
    if (i > 0) positions.push(offset);
    offset += blocks[i]!.length + (hasBlockCrc ? 2 : 0);
  }
  const frameLength =
    headerLength +
    blocks.reduce((sum, block) => sum + block.length, 0) +
    (hasBlockCrc ? 2 * count : 0);
  const head = new Bits();
  head.put(0xfff, 12);
  head.put(0, 1); // ID
  head.put(0, 2); // layer
  head.put(protectionAbsent ? 1 : 0, 1);
  head.put(1, 2); // AAC-LC
  head.put(samplingFrequencyIndex, 4);
  head.put(0, 1);
  head.put(channelConfiguration, 3);
  head.put(0, 4);
  head.put(frameLength, 13);
  head.put(0x7ff, 11);
  head.put(n, 2);
  if (!protectionAbsent && n > 0)
    for (const position of positions) head.put(position, 16);
  if (!protectionAbsent) head.put(0xaa55, 16); // header CRC (値は見ない)
  const parts: number[] = [...head.bytes()];
  for (const block of blocks) {
    parts.push(...block);
    if (hasBlockCrc) parts.push(0xaa, 0x55); // raw_data_block CRC (値は見ない)
  }
  return Uint8Array.from(parts);
}

interface IcsBitsOptions {
  globalGain?: number;
  maxSfb?: number;
  codebook?: number;
  noise?: number;
}

/** CPE の 1 チャンネルぶんの ICS。`withIcsInfo` が偽なら共有 `ics_info` を省く */
function putIcsBits(
  bits: Bits,
  options: IcsBitsOptions,
  withIcsInfo: boolean,
): void {
  const maxSfb = options.maxSfb ?? 2;
  const codebook = options.codebook ?? 0;
  bits.put(options.globalGain ?? 100, 8);
  if (withIcsInfo) {
    bits.put(0, 1); // ics_reserved_bit
    bits.put(0, 2); // ONLY_LONG
    bits.put(0, 1); // window_shape
    bits.put(maxSfb, 6);
    bits.put(0, 1); // predictor_data_present
  }
  if (codebook === 0) {
    putZeroSections(bits, maxSfb, false);
  } else if (codebook === 13) {
    bits.put(13, 4);
    bits.put(1, 5); // 1 band
    bits.put(options.noise ?? 0, 9); // first noise band
  } else {
    bits.put(codebook, 4);
    bits.put(1, 5); // 1 band
    bits.put(0, 1); // scalefactor / intensity position delta 0
  }
  bits.put(0, 3); // pulse / tns / gain_control
}

/** CPE を組み立てる */
function putCpeBits(
  bits: Bits,
  options: {
    tag?: number;
    commonWindow: boolean;
    maxSfb?: number;
    msMaskPresent?: 0 | 1 | 2;
    msUsed?: readonly number[];
    left?: IcsBitsOptions;
    right?: IcsBitsOptions;
  },
): void {
  bits.put(1, 3); // CPE
  bits.put(options.tag ?? 0, 4);
  bits.put(options.commonWindow ? 1 : 0, 1);
  if (!options.commonWindow) {
    putIcsBits(bits, options.left ?? {}, true);
    putIcsBits(bits, options.right ?? {}, true);
    return;
  }
  const maxSfb = options.maxSfb ?? 2;
  bits.put(0, 1); // ics_reserved_bit
  bits.put(0, 2); // ONLY_LONG
  bits.put(0, 1); // window_shape
  bits.put(maxSfb, 6);
  bits.put(0, 1); // predictor_data_present
  const msMaskPresent = options.msMaskPresent ?? 0;
  bits.put(msMaskPresent, 2);
  if (msMaskPresent === 1)
    for (let i = 0; i < maxSfb; i++) bits.put(options.msUsed?.[i] ?? 0, 1);
  putIcsBits(bits, { ...options.left, maxSfb }, false);
  putIcsBits(bits, { ...options.right, maxSfb }, false);
}

/** 分けられたときだけ返す (試験の読みやすさのため) */
function splitDualMonoAdts(
  frame: Uint8Array,
): { main: Uint8Array; sub: Uint8Array } | null {
  const result = splitDualMonoAdtsDetailed(frame);
  return result.kind === "split"
    ? { main: result.main, sub: result.sub }
    : null;
}

function expectSplit(
  frame: Uint8Array,
  main: Uint8Array,
  sub: Uint8Array,
  name?: string,
): void {
  const got = splitDualMonoAdtsDetailed(frame);
  expect(got, name).toMatchObject({ kind: "split" });
  if (got.kind !== "split") return;
  expect(got.main, name).toEqual(main);
  expect(got.sub, name).toEqual(sub);
}

const dual = frames(DUAL);
const main = frames(MAIN);
const sub = frames(SUB);

describe("ADTS のヘッダ", () => {
  test("デュアルモノのヘッダを読み、CRC 付きなら 9 バイト", () => {
    expect(parseAdtsHeader(dual[0]!)).toEqual({
      id: 0,
      protectionAbsent: true,
      profile: 1,
      samplingFrequencyIndex: 3,
      sampleRate: 48000,
      channelConfiguration: 0,
      frameLength: 316,
      headerLength: 7,
      rawDataBlocks: 1,
      rawDataBlockPositions: [],
    });
    expect(parseAdtsHeader(withCrc(dual[0]!))).toMatchObject({
      protectionAbsent: false,
      headerLength: 9,
      frameLength: dual[0]!.length + 2,
    });
  });
});

describe("ADTS フレームの 1 ブロック分割", () => {
  test("複数ブロックのモノラル・ステレオを CRC 無しの 1 ブロックずつに分ける", () => {
    const cases = [
      [1, stripAdts(main[0]!)],
      [2, stripAdts(silentAac())],
    ] as const;
    for (const [channelConfiguration, payload] of cases) {
      const rawBlocks = [payload, payload, payload];
      for (const protectionAbsent of [true, false]) {
        const frame = multiFrame(rawBlocks, {
          channelConfiguration,
          protectionAbsent,
        });
        const got = splitAdtsBlocks(frame);
        expect(
          got,
          `${channelConfiguration} ${protectionAbsent}`,
        ).toMatchObject({
          kind: "split",
          channelConfiguration,
        });
        if (got.kind !== "split") continue;
        expect(got.frames).toHaveLength(3);
        for (const out of got.frames) {
          expect(parseAdtsHeader(out)).toMatchObject({
            profile: 1,
            samplingFrequencyIndex: 3,
            channelConfiguration,
            protectionAbsent: true,
            headerLength: 7,
            rawDataBlocks: 1,
            frameLength: out.length,
          });
          expect(out.subarray(7)).toEqual(payload);
        }
      }
    }
  });

  test("1 ブロックのフレームはそのままか CRC だけ外して返し、ほかのレイアウトは unsupported、壊れた入力は corrupt", () => {
    const mono = main[0]!;
    const copied = splitAdtsBlocks(mono);
    expect(copied).toMatchObject({
      kind: "split",
      channelConfiguration: 1,
    });
    if (copied.kind === "split") {
      expect(copied.frames).toHaveLength(1);
      expect(copied.frames[0]).toEqual(mono);
      expect(copied.frames[0]).not.toBe(mono);
    }
    const crc = splitAdtsBlocks(withCrc(mono));
    expect(crc).toMatchObject({ kind: "split", channelConfiguration: 1 });
    if (crc.kind === "split") {
      expect(crc.frames).toHaveLength(1);
      expect(parseAdtsHeader(crc.frames[0]!)).toMatchObject({
        channelConfiguration: 1,
        protectionAbsent: true,
        rawDataBlocks: 1,
      });
      expect(crc.frames[0]!.subarray(7)).toEqual(stripAdts(mono));
    }
    expect(splitAdtsBlocks(setChannelConfiguration(mono, 0))).toMatchObject({
      kind: "unsupported",
    });
    expect(splitAdtsBlocks(new Uint8Array(7))).toMatchObject({
      kind: "corrupt",
    });
  });
});

describe("デュアルモノの AAC を 2 本のモノラルに分ける", () => {
  test("SCE のビット列を写し、ヘッダをモノラル (channel_configuration = 1) に直す", () => {
    for (let i = 0; i < dual.length; i++) {
      const got = splitDualMonoAdts(dual[i]!);
      expect(got).not.toBeNull();
      // 参照の分け方 (別に書いた Python のパーサで分けたもの) とバイトまで同じ
      expect(got!.main).toEqual(main[i]!);
      expect(got!.sub).toEqual(sub[i]!);
      for (const out of [got!.main, got!.sub]) {
        const header = parseAdtsHeader(out)!;
        expect(header).toMatchObject({
          id: 0,
          protectionAbsent: true,
          profile: 1,
          samplingFrequencyIndex: 3,
          sampleRate: 48000,
          channelConfiguration: 1,
          headerLength: 7,
          rawDataBlocks: 1,
        });
        expect(header.frameLength).toBe(out.length);
      }
    }
  });

  test("SCE の間や前に PCE・DSE・FIL があっても分ける", () => {
    for (const [name, data] of [
      ["PCE が前", PCE_BEFORE],
      ["PCE が SCE の間", PCE_BETWEEN],
      ["DSE が SCE の間", DSE_BETWEEN],
      ["FIL が SCE の間", FIL_BETWEEN],
    ] as const) {
      const got = splitDualMonoAdts(data);
      expect(got, name).not.toBeNull();
      expect(got!.main, name).toEqual(main[0]!);
      expect(got!.sub, name).toEqual(sub[0]!);
    }
  });

  test("9 バイトの CRC ヘッダでも分ける (CRC は写さない)", () => {
    const got = splitDualMonoAdts(withCrc(dual[0]!));
    expect(got).not.toBeNull();
    expect(got!.main).toEqual(main[0]!);
    expect(got!.sub).toEqual(sub[0]!);
  });

  test("ID は元のフレームのものを残す", () => {
    const mpeg2 = dual[0]!.slice();
    mpeg2[1] = mpeg2[1]! | 0x08;
    const got = splitDualMonoAdts(mpeg2);
    expect(got).not.toBeNull();
    expect(parseAdtsHeader(got!.main)!.id).toBe(1);
    expect(parseAdtsHeader(got!.sub)!.id).toBe(1);
  });

  test("対応しないストリームと壊れた入力は null", () => {
    // ステレオ (channel_configuration = 2、CPE) は stereo として元を写せる
    expect(splitDualMonoAdts(silentAac())).toBeNull();
    expect(splitDualMonoAdtsDetailed(silentAac())).toMatchObject({
      kind: "stereo",
      channelConfiguration: 2,
    });
    // channel_configuration = 0 の独立した CPE は 2 本に分けられる
    const cpe = setChannelConfiguration(silentAac(), 0);
    const cpeSplit = splitDualMonoAdts(cpe);
    expect(cpeSplit).not.toBeNull();
    expect(cpeSplit!.main).not.toBeNull();
    expect(cpeSplit!.sub).not.toBeNull();
    // CCE と LFE
    for (const id of [2, 3]) {
      const elem = setChannelConfiguration(silentAac(), 0);
      elem[7] = (elem[7]! & 0x1f) | (id << 5);
      expect(splitDualMonoAdts(elem)).toBeNull();
      expect(splitDualMonoAdtsDetailed(elem)).toMatchObject({
        kind: "unsupported",
      });
    }
    // モノラル (SCE が 1 つだけ)
    expect(splitDualMonoAdts(main[0]!)).toBeNull();
    expect(splitDualMonoAdtsDetailed(main[0]!)).toMatchObject({
      kind: "stereo",
      channelConfiguration: 1,
    });
    expect(
      splitDualMonoAdtsDetailed(setChannelConfiguration(main[0]!, 0)),
    ).toMatchObject({ kind: "unsupported" });
    // AAC Main (profile = 0)
    const mainProfile = dual[0]!.slice();
    mainProfile[2] = mainProfile[2]! & 0x3f;
    expect(splitDualMonoAdts(mainProfile)).toBeNull();
    expect(splitDualMonoAdtsDetailed(mainProfile)).toMatchObject({
      kind: "unsupported",
    });
    // raw_data_block が 2 つと書いてあるが 2 つ目が無い
    const multiBlock = dual[0]!.slice();
    multiBlock[6] = (multiBlock[6]! & 0xfc) | 1;
    expect(splitDualMonoAdts(multiBlock)).toBeNull();
    expect(splitDualMonoAdtsDetailed(multiBlock)).toMatchObject({
      kind: "corrupt",
    });
    // 途中で切れたフレーム・同期の壊れ・余分なバイト・でたらめ
    expect(splitDualMonoAdts(new Uint8Array(7))).toBeNull();
    expect(
      splitDualMonoAdts(dual[0]!.slice(0, dual[0]!.length - 1)),
    ).toBeNull();
    const badSync = dual[0]!.slice();
    badSync[0] = 0;
    expect(splitDualMonoAdts(badSync)).toBeNull();
    expect(splitDualMonoAdts(Uint8Array.from([...dual[0]!, 0]))).toBeNull();
    const random = Uint8Array.from(
      { length: 300 },
      (_, i) => (i * 17 + 3) & 0xff,
    );
    expect(splitDualMonoAdts(random)).toBeNull();
  });
});

describe("SCE の構文の細かいところ", () => {
  test("TNS の direction を読んで、2 つの SCE のビット列を写す", () => {
    const first = { tag: 0, direction: 1, coef: 0b101 };
    const second = { tag: 1, direction: 0, coef: 0b110 };
    const frame = frameOf((bits) => {
      putTnsSce(bits, first);
      putTnsSce(bits, second);
      bits.put(7, 3); // ID_END
    });
    const got = splitDualMonoAdts(frame);
    expect(got).not.toBeNull();
    expect(got!.main).toEqual(
      frameOf((bits) => {
        putTnsSce(bits, first);
        bits.put(7, 3);
      }, 1),
    );
    expect(got!.sub).toEqual(
      frameOf((bits) => {
        putTnsSce(bits, second);
        bits.put(7, 3);
      }, 1),
    );
  });

  test("PNS は最初のコードブック 13 の帯を 9 ビットで読み、次からはハフマンで読む", () => {
    const firstNoise = 0b101010101;
    const secondNoise = 0b010101010;
    const frame = frameOf((bits) => {
      putPnsSce(bits, firstNoise, 0);
      putPnsSce(bits, secondNoise, 1);
      bits.put(7, 3);
    });
    const got = splitDualMonoAdts(frame);
    expect(got).not.toBeNull();
    expect(got!.main).toEqual(
      frameOf((bits) => {
        putPnsSce(bits, firstNoise, 0);
        bits.put(7, 3);
      }, 1),
    );
    expect(got!.sub).toEqual(
      frameOf((bits) => {
        putPnsSce(bits, secondNoise, 1);
        bits.put(7, 3);
      }, 1),
    );
  });

  test("短い窓の pulse_data と、SCE の予約・インテンシティのコードブックは null", () => {
    // 短い窓に pulse_data は無い
    const shortPulse = frameOf((bits) => {
      putShortPulseSce(bits, 0);
      putSilentSce(bits, 1);
      bits.put(7, 3);
    });
    expect(splitDualMonoAdts(shortPulse)).toBeNull();
    // 12 は予約、14・15 はインテンシティ (CPE だけ)
    for (const codebook of [12, 14, 15]) {
      const frame = frameOf((bits) => {
        putCodebookSce(bits, codebook, 0);
        putSilentSce(bits, 1);
        bits.put(7, 3);
      });
      expect(splitDualMonoAdts(frame), `codebook ${codebook}`).toBeNull();
    }
  });
});

describe("対応するサンプリング周波数", () => {
  const CASES = [
    { index: 0, rate: 96000, longMax: 41, shortMax: 12 },
    { index: 1, rate: 88200, longMax: 41, shortMax: 12 },
    { index: 2, rate: 64000, longMax: 47, shortMax: 12 },
    { index: 3, rate: 48000, longMax: 49, shortMax: 14 },
    { index: 4, rate: 44100, longMax: 49, shortMax: 14 },
    { index: 5, rate: 32000, longMax: 51, shortMax: 14 },
    { index: 6, rate: 24000, longMax: 47, shortMax: 15 },
    { index: 7, rate: 22050, longMax: 47, shortMax: 15 },
    { index: 8, rate: 16000, longMax: 43, shortMax: 15 },
    { index: 9, rate: 12000, longMax: 43, shortMax: 15 },
    { index: 10, rate: 11025, longMax: 43, shortMax: 15 },
    { index: 11, rate: 8000, longMax: 40, shortMax: 15 },
    { index: 12, rate: 7350, longMax: 40, shortMax: 15 },
  ] as const;

  test("max_sfb は周波数ごとの表の長さまで。超えたら null", () => {
    for (const { index, longMax, shortMax } of CASES) {
      for (const short of [false, true]) {
        const max = short ? shortMax : longMax;
        const build = (maxSfb: number) =>
          frameOf(
            (bits) => {
              putBandsSce(bits, maxSfb, { tag: 0, short });
              putBandsSce(bits, maxSfb, { tag: 1, short });
              bits.put(7, 3);
            },
            0,
            index,
          );
        expect(
          splitDualMonoAdts(build(max)),
          `${index} ${short ? "short" : "long"} max ${max}`,
        ).not.toBeNull();
        if (short && max === 15) {
          // max_sfb は 4 ビットなので 16 は書けない
        } else {
          expect(
            splitDualMonoAdts(build(max + 1)),
            `${index} ${short ? "short" : "long"} > ${max}`,
          ).toBeNull();
        }
      }
    }
  });

  test("予約・禁止のサンプリング周波数 index は corrupt で null", () => {
    for (const index of [13, 14, 15]) {
      const frame = frameOf(
        (bits) => {
          putSilentSce(bits, 0);
          putSilentSce(bits, 1);
          bits.put(7, 3);
        },
        0,
        index,
      );
      expect(splitDualMonoAdtsDetailed(frame)).toMatchObject({
        kind: "corrupt",
      });
    }
  });
});

describe("FIL (SBR) と DSE", () => {
  test("SBR の FIL は直前の SCE に付き、左右のどちらか一方にだけ入る", () => {
    const first = { tag: 0, ext: 13, payload: 0b1010 };
    const second = { tag: 1, ext: 14, payload: 0b0101 };
    const frame = frameOf(
      (bits) => {
        putBandsSce(bits, 2, { tag: first.tag });
        putFil(bits, first.ext, 4, first.payload);
        putBandsSce(bits, 2, { tag: second.tag });
        putFil(bits, second.ext, 4, second.payload);
        bits.put(7, 3);
      },
      0,
      8,
    );
    const got = splitDualMonoAdts(frame);
    expect(got).not.toBeNull();
    expect(got!.main).toEqual(
      frameOf(
        (bits) => {
          putBandsSce(bits, 2, { tag: first.tag });
          putFil(bits, first.ext, 4, first.payload);
          bits.put(7, 3);
        },
        1,
        8,
      ),
    );
    expect(got!.sub).toEqual(
      frameOf(
        (bits) => {
          putBandsSce(bits, 2, { tag: second.tag });
          putFil(bits, second.ext, 4, second.payload);
          bits.put(7, 3);
        },
        1,
        8,
      ),
    );

    // 2 本目の SCE のあとにだけある FIL は 2 本目に付く
    const onlySecond = frameOf(
      (bits) => {
        putBandsSce(bits, 2, { tag: 0 });
        putBandsSce(bits, 2, { tag: 1 });
        putFil(bits, 13, 4, 0b1010);
        bits.put(7, 3);
      },
      0,
      8,
    );
    const gotSecond = splitDualMonoAdts(onlySecond);
    expect(gotSecond).not.toBeNull();
    expect(gotSecond!.main).toEqual(
      frameOf(
        (bits) => {
          putBandsSce(bits, 2, { tag: 0 });
          bits.put(7, 3);
        },
        1,
        8,
      ),
    );
    expect(gotSecond!.sub).toEqual(
      frameOf(
        (bits) => {
          putBandsSce(bits, 2, { tag: 1 });
          putFil(bits, 13, 4, 0b1010);
          bits.put(7, 3);
        },
        1,
        8,
      ),
    );

    // count が 15 以上の FIL (escaped count) もビット列をそのまま写す
    const escaped = frameOf(
      (bits) => {
        putBandsSce(bits, 2, { tag: 0 });
        putFil(bits, 13, 116, 0);
        putBandsSce(bits, 2, { tag: 1 });
        bits.put(7, 3);
      },
      0,
      8,
    );
    const gotEscaped = splitDualMonoAdts(escaped);
    expect(gotEscaped).not.toBeNull();
    expect(gotEscaped!.main).toEqual(
      frameOf(
        (bits) => {
          putBandsSce(bits, 2, { tag: 0 });
          putFil(bits, 13, 116, 0);
          bits.put(7, 3);
        },
        1,
        8,
      ),
    );
    expect(gotEscaped!.sub).toEqual(
      frameOf(
        (bits) => {
          putBandsSce(bits, 2, { tag: 1 });
          bits.put(7, 3);
        },
        1,
        8,
      ),
    );
  });

  test("SBR でない FIL・空の FIL・DSE は飾りとして飛ばす", () => {
    const bands = (tag: number) => (bits: Bits) =>
      putBandsSce(bits, 2, { tag });
    const silent = (tag: number) => (bits: Bits) => putSilentSce(bits, tag);
    const cases = [
      {
        name: "FIL",
        build: (bits: Bits) => {
          bands(0)(bits);
          putFil(bits, 11, 4, 0b1010);
          bands(1)(bits);
          putFil(bits, 0, 4, 0);
          bits.put(7, 3);
        },
        main: bands(0),
        sub: bands(1),
      },
      {
        name: "空の FIL",
        build: (bits: Bits) => {
          silent(0)(bits);
          bits.put(6, 3).put(0, 4);
          silent(1)(bits);
          bits.put(7, 3);
        },
        main: silent(0),
        sub: silent(1),
      },
      {
        name: "DSE",
        build: (bits: Bits) => {
          silent(0)(bits);
          putDse(bits, 3, true, [0xab, 0xcd]);
          silent(1)(bits);
          bits.put(7, 3);
        },
        main: silent(0),
        sub: silent(1),
      },
    ];
    for (const { name, build, main, sub } of cases) {
      const frame = frameOf(build, 0, 3);
      expectSplit(
        frame,
        frameOf(
          (bits) => {
            main(bits);
            bits.put(7, 3);
          },
          1,
          3,
        ),
        frameOf(
          (bits) => {
            sub(bits);
            bits.put(7, 3);
          },
          1,
          3,
        ),
        name,
      );
    }
  });

  test("SBR の付き方があいまい・FIL の数が壊れているときは unsupported で null", () => {
    const unsupported = (name: string, build: (bits: Bits) => void) => {
      const frame = frameOf((bits) => {
        build(bits);
        bits.put(7, 3);
      });
      expect(splitDualMonoAdtsDetailed(frame), name).toMatchObject({
        kind: "unsupported",
      });
    };
    // SCE の前に SBR
    unsupported("before", (bits) => {
      putFil(bits, 13, 4, 0b1010);
      putSilentSce(bits, 0);
      putSilentSce(bits, 1);
    });
    // 同じ SCE に 2 つ
    unsupported("duplicate", (bits) => {
      putSilentSce(bits, 0);
      putFil(bits, 13, 4, 0b1010);
      putFil(bits, 14, 4, 0b0101);
      putSilentSce(bits, 1);
    });
    unsupported("duplicate second", (bits) => {
      putSilentSce(bits, 0);
      putSilentSce(bits, 1);
      putFil(bits, 13, 4, 0b1010);
      putFil(bits, 14, 4, 0b0101);
    });
    // 逃げの数がフレームの外 (切断) は corrupt
    const truncated = frameOf((bits) => {
      putSilentSce(bits, 0);
      bits.put(6, 3); // FIL
      bits.put(15, 4);
      bits.put(0xff, 8);
      putSilentSce(bits, 1);
      bits.put(7, 3);
    });
    expect(splitDualMonoAdtsDetailed(truncated)).toMatchObject({
      kind: "corrupt",
    });
    expect(splitDualMonoAdts(truncated)).toBeNull();
  });
});

describe("CPE (チャンネルペア) の分離", () => {
  const expectedSceFrame = (
    tag: number,
    options: IcsBitsOptions,
    sfi = 3,
  ): Uint8Array =>
    frameOf(
      (bits) => {
        bits.put(0, 3); // SCE
        bits.put(tag, 4);
        putIcsBits(bits, options, true);
        bits.put(7, 3);
      },
      1,
      sfi,
    );

  test("common_window = 0 の独立した 2 チャンネルを SCE に組み直す", () => {
    const frame = frameOf(
      (bits) => {
        putCpeBits(bits, {
          tag: 3,
          commonWindow: false,
          left: { globalGain: 90, maxSfb: 2 },
          right: { globalGain: 120, maxSfb: 3 },
        });
        bits.put(7, 3);
      },
      0,
      3,
    );
    const result = splitDualMonoAdtsDetailed(frame);
    expect(result).toMatchObject({ kind: "split" });
    if (result.kind !== "split") return;
    expect(result.main).toEqual(
      expectedSceFrame(3, { globalGain: 90, maxSfb: 2 }),
    );
    expect(result.sub).toEqual(
      expectedSceFrame(3, { globalGain: 120, maxSfb: 3 }),
    );
  });

  test("common_window = 1 は M/S なし・全ゼロ mask とも同じに分ける", () => {
    for (const [tag, msMaskPresent] of [
      [2, 0],
      [1, 1],
    ] as const) {
      const frame = frameOf(
        (bits) => {
          putCpeBits(bits, {
            tag,
            commonWindow: true,
            maxSfb: 2,
            msMaskPresent,
            ...(msMaskPresent === 1 ? { msUsed: [0, 0] } : {}),
            left: { globalGain: 90 },
            right: { globalGain: 120 },
          });
          bits.put(7, 3);
        },
        0,
        3,
      );
      const result = splitDualMonoAdtsDetailed(frame);
      expect(result).toMatchObject({ kind: "split" });
      if (result.kind !== "split") continue;
      expect(result.main).toEqual(
        expectedSceFrame(tag, { globalGain: 90, maxSfb: 2 }),
      );
      expect(result.sub).toEqual(
        expectedSceFrame(tag, { globalGain: 120, maxSfb: 2 }),
      );
    }
  });

  test("有効な M/S・ms_mask_present = 2・インテンシティ・PNS・SBR は stereo", () => {
    const stereo = (build: (bits: Bits) => void, channelConfiguration = 0) => {
      const frame = frameOf(
        (bits) => {
          build(bits);
          bits.put(7, 3);
        },
        channelConfiguration,
        3,
      );
      expect(splitDualMonoAdtsDetailed(frame)).toMatchObject({
        kind: "stereo",
        channelConfiguration: 2,
      });
    };
    stereo((bits) => {
      putCpeBits(bits, {
        commonWindow: true,
        maxSfb: 2,
        msMaskPresent: 1,
        msUsed: [1, 0],
      });
    });
    stereo((bits) => {
      putCpeBits(bits, { commonWindow: true, maxSfb: 2, msMaskPresent: 2 });
    });
    stereo((bits) => {
      putCpeBits(bits, {
        commonWindow: true,
        maxSfb: 1,
        msMaskPresent: 0,
        right: { maxSfb: 1, codebook: 14 },
      });
    });
    stereo((bits) => {
      putCpeBits(bits, {
        commonWindow: true,
        maxSfb: 1,
        msMaskPresent: 0,
        left: { maxSfb: 1, codebook: 13 },
      });
    });
    stereo((bits) => {
      putCpeBits(bits, { commonWindow: false });
      putFil(bits, 13, 4, 0b1010);
    });
    // 正常なステレオ (channel_configuration = 2) の CPE も stereo
    stereo((bits) => {
      putCpeBits(bits, { commonWindow: true, maxSfb: 2, msMaskPresent: 2 });
    }, 2);
  });
});

describe("複数の raw_data_block を持つ ADTS フレーム", () => {
  const dualBlock = (): Uint8Array =>
    rawBlock((bits) => {
      putSilentSce(bits, 0);
      putSilentSce(bits, 1);
      bits.put(7, 3);
    });
  const monoBlock = (tag: number): Uint8Array =>
    rawBlock((bits) => {
      putSilentSce(bits, tag);
      bits.put(7, 3);
    });

  test("N = 0〜3 (保護なし) を分け、N と各ブロックの ID_END を保つ", () => {
    for (let blocks = 1; blocks <= 4; blocks++) {
      const rawBlocks = Array.from({ length: blocks }, () => dualBlock());
      const frame = multiFrame(rawBlocks, { channelConfiguration: 0 });
      const got = splitDualMonoAdts(frame);
      expect(got, `blocks ${blocks}`).not.toBeNull();
      const expectedMain = multiFrame(
        Array.from({ length: blocks }, () => monoBlock(0)),
        { channelConfiguration: 1 },
      );
      const expectedSub = multiFrame(
        Array.from({ length: blocks }, () => monoBlock(1)),
        { channelConfiguration: 1 },
      );
      expect(got!.main, `main ${blocks}`).toEqual(expectedMain);
      expect(got!.sub, `sub ${blocks}`).toEqual(expectedSub);
      const header = parseAdtsHeader(got!.main)!;
      expect(header).toMatchObject({
        channelConfiguration: 1,
        protectionAbsent: true,
        headerLength: 7,
        rawDataBlocks: blocks,
        rawDataBlockPositions: [],
      });
      expect(header.frameLength).toBe(got!.main.length);
    }
  });

  test("CRC 付き複数ブロックは position と CRC を読み飛ばし、同じモノラルに分ける", () => {
    for (const blocks of [1, 2, 4]) {
      const rawBlocks = Array.from({ length: blocks }, () => dualBlock());
      const unprot = multiFrame(rawBlocks, { channelConfiguration: 0 });
      const prot = multiFrame(rawBlocks, {
        channelConfiguration: 0,
        protectionAbsent: false,
      });
      const header = parseAdtsHeader(prot)!;
      expect(header).toMatchObject({
        protectionAbsent: false,
        headerLength: 9 + 2 * (blocks - 1),
        rawDataBlocks: blocks,
      });
      let offset = 0;
      const expectedPositions: number[] = [];
      for (let i = 0; i < blocks; i++) {
        if (i > 0) expectedPositions.push(offset);
        offset += rawBlocks[i]!.length + (blocks > 1 ? 2 : 0);
      }
      expect(header.rawDataBlockPositions).toEqual(expectedPositions);
      expect(splitDualMonoAdts(prot)).toEqual(splitDualMonoAdts(unprot));
    }
  });

  test("position が壊れている CRC 付き複数ブロックは corrupt", () => {
    const frame = multiFrame([dualBlock(), dualBlock(), dualBlock()], {
      channelConfiguration: 0,
      protectionAbsent: false,
    });
    const bad = frame.slice();
    bad[7] = (bad[7]! + 1) & 0xff;
    expect(splitDualMonoAdtsDetailed(bad)).toMatchObject({
      kind: "corrupt",
    });
  });

  test("混ざったブロックは stereo か unsupported になり、途中までの結果を返さない", () => {
    const stereoBlock = rawBlock((bits) => {
      putCpeBits(bits, { commonWindow: true, maxSfb: 2, msMaskPresent: 2 });
      bits.put(7, 3);
    });
    const mixedStereo = multiFrame([dualBlock(), stereoBlock], {
      channelConfiguration: 0,
    });
    expect(splitDualMonoAdtsDetailed(mixedStereo)).toMatchObject({
      kind: "stereo",
      channelConfiguration: 2,
    });
    const monoOnlyBlock = rawBlock((bits) => {
      putSilentSce(bits, 0);
      bits.put(7, 3);
    });
    const mixedUnsupported = multiFrame([dualBlock(), monoOnlyBlock], {
      channelConfiguration: 0,
    });
    expect(splitDualMonoAdtsDetailed(mixedUnsupported)).toMatchObject({
      kind: "unsupported",
    });
  });

  test("splitRawDataBlock は生の raw_data_block を分け、stereo と corrupt を返す", () => {
    const input = dualBlock();
    const split = splitRawDataBlock(input, 3);
    expect(split).toEqual({
      kind: "split",
      main: monoBlock(0),
      sub: monoBlock(1),
    });
    expect(
      splitRawDataBlock(
        rawBlock((bits) => {
          putCpeBits(bits, {
            commonWindow: true,
            maxSfb: 2,
            msMaskPresent: 2,
          });
          bits.put(7, 3);
        }),
        3,
      ),
    ).toEqual({ kind: "stereo", channelConfiguration: 2 });
    expect(
      splitRawDataBlock(
        rawBlock((bits) => {
          putSilentSce(bits, 0);
          bits.put(7, 3);
        }),
        3,
        { dualMono: true },
      ),
    ).toMatchObject({ kind: "unsupported" });
    expect(splitRawDataBlock(Uint8Array.from([0xff, 0x00]), 3)).toMatchObject({
      kind: "corrupt",
    });
  });

  test("allowSplittableCpe = false なら分けられる CPE を stereo のまま返す", () => {
    for (const commonWindow of [false, true]) {
      const raw = rawBlock((bits) => {
        putCpeBits(bits, {
          commonWindow,
          maxSfb: 2,
          ...(commonWindow ? { msMaskPresent: 0 } : {}),
        });
        bits.put(7, 3);
      });
      expect(
        splitRawDataBlock(raw, 3),
        `commonWindow ${commonWindow}`,
      ).toMatchObject({
        kind: "split",
      });
      expect(
        splitRawDataBlock(raw, 3, { allowSplittableCpe: false }),
        `commonWindow ${commonWindow}`,
      ).toEqual({ kind: "stereo", channelConfiguration: 2 });
    }
    expect(
      splitRawDataBlock(dualBlock(), 3, { allowSplittableCpe: false }),
    ).toMatchObject({ kind: "split" });
  });
});

describe("有効な 2 SCE のフレーム", () => {
  test("全サンプリング周波数・複数の raw_data_block・SBR 付きでもビット列のまま 2 本に分ける", () => {
    for (let index = 0; index <= 12; index++) {
      for (const blocks of [1, 2, 4]) {
        const mainBlock = rawBlock((bits) => {
          putBandsSce(bits, 2, { tag: 0 });
          putFil(bits, 13, 4, 0b1010);
          bits.put(7, 3);
        });
        const subBlock = rawBlock((bits) => {
          putBandsSce(bits, 2, { tag: 1 });
          putFil(bits, 14, 4, 0b0101);
          bits.put(7, 3);
        });
        const dualBlock = rawBlock((bits) => {
          putBandsSce(bits, 2, { tag: 0 });
          putFil(bits, 13, 4, 0b1010);
          putBandsSce(bits, 2, { tag: 1 });
          putFil(bits, 14, 4, 0b0101);
          bits.put(7, 3);
        });
        const frame = multiFrame(
          Array.from({ length: blocks }, () => dualBlock),
          { channelConfiguration: 0, samplingFrequencyIndex: index },
        );
        const result = splitDualMonoAdtsDetailed(frame);
        expect(result, `${index} ${blocks}`).toMatchObject({
          kind: "split",
        });
        if (result.kind !== "split") continue;
        const expectedMain = multiFrame(
          Array.from({ length: blocks }, () => mainBlock),
          { channelConfiguration: 1, samplingFrequencyIndex: index },
        );
        const expectedSub = multiFrame(
          Array.from({ length: blocks }, () => subBlock),
          { channelConfiguration: 1, samplingFrequencyIndex: index },
        );
        expect(result.main, `${index} ${blocks} main`).toEqual(expectedMain);
        expect(result.sub, `${index} ${blocks} sub`).toEqual(expectedSub);
        expect(parseAdtsHeader(result.main)).toMatchObject({
          samplingFrequencyIndex: index,
          channelConfiguration: 1,
          rawDataBlocks: blocks,
        });
      }
    }
  });
});

describe("分けられないフレームの CPE ステレオへの組み直し", () => {
  test("SBR の FIL を含む 2 SCE は組み直さず unsupported にする", () => {
    const frame = frameOf((bits) => {
      putFil(bits, 13, 4, 0b1010);
      putSilentSce(bits, 0);
      putSilentSce(bits, 1);
      bits.put(7, 3);
    });
    expect(splitDualMonoAdtsDetailed(frame)).toMatchObject({
      kind: "unsupported",
    });
    expect(repackDualMonoAdtsAsStereo(frame)).toMatchObject({
      kind: "unsupported",
    });
  });

  test("channel_configuration = 0 の M/S を含む CPE はヘッダだけ channel_configuration = 2 にする", () => {
    const frame = frameOf((bits) => {
      putCpeBits(bits, {
        commonWindow: true,
        maxSfb: 2,
        msMaskPresent: 2,
      });
      bits.put(7, 3);
    });
    expect(splitDualMonoAdtsDetailed(frame)).toMatchObject({
      kind: "stereo",
      channelConfiguration: 2,
    });
    const repacked = repackDualMonoAdtsAsStereo(frame);
    expect(repacked).toMatchObject({
      kind: "stereo",
      channelConfiguration: 2,
    });
    if (repacked.kind !== "stereo") return;
    const header = parseAdtsHeader(repacked.frame)!;
    expect(header.channelConfiguration).toBe(2);
    expect(repacked.frame.subarray(header.headerLength)).toEqual(
      frame.subarray(7),
    );
  });

  test("CPE のあとの SBR の FIL は組み直しでも写す", () => {
    const frame = frameOf((bits) => {
      putCpeBits(bits, { commonWindow: true, maxSfb: 2, msMaskPresent: 2 });
      putFil(bits, 13, 4, 0b1010);
      bits.put(7, 3);
    });
    const repacked = repackDualMonoAdtsAsStereo(frame);
    expect(repacked).toMatchObject({ kind: "stereo" });
    if (repacked.kind !== "stereo") return;
    const header = parseAdtsHeader(repacked.frame)!;
    expect(header.channelConfiguration).toBe(2);
    expect(repacked.frame.subarray(header.headerLength)).toEqual(
      frame.subarray(7),
    );
  });

  test("生の raw_data_block の組み直しも分類を返す", () => {
    expect(repackRawDataBlockAsStereo(msCpeRaw(), 3)).toMatchObject({
      kind: "stereo",
      channelConfiguration: 2,
    });
    expect(
      repackRawDataBlockAsStereo(Uint8Array.from([0xff, 0x00]), 3),
    ).toMatchObject({ kind: "corrupt" });
  });
});

const stereoFromSce = (raw: Uint8Array): Uint8Array => {
  const duplicated = duplicateSceRawBlockAsStereo(raw, 3);
  if (duplicated.kind !== "stereo")
    throw new Error(`SCE をステレオにできない: ${duplicated.kind}`);
  return duplicated.raw;
};

/** 係数の無い SCE を全帯 M/S の CPE に写したもの */
const stereoRawBlock = (
  options: {
    tag?: number;
    maxSfb?: number;
    short?: boolean;
    grouping?: number;
  } = {},
): Uint8Array => {
  const maxSfb = options.maxSfb ?? 2;
  const short = options.short === true;
  const grouping = options.grouping ?? 0;
  let groups = 1;
  if (short)
    for (let i = 0; i < 7; i++) if (((grouping >> (6 - i)) & 1) === 0) groups++;
  const putSections = (bits: Bits) => {
    for (let group = 0; group < groups; group++)
      putZeroSections(bits, maxSfb, short);
  };
  return rawBlock((bits) => {
    bits.put(1, 3); // CPE
    bits.put(options.tag ?? 0, 4);
    bits.put(1, 1); // common_window = 1
    bits.put(0, 1); // ics_reserved_bit
    bits.put(short ? 2 : 0, 2); // window_sequence
    bits.put(0, 1); // window_shape
    if (short) {
      bits.put(maxSfb, 4);
      bits.put(grouping, 7);
    } else {
      bits.put(maxSfb, 6);
      bits.put(0, 1); // predictor_data_present
    }
    bits.put(2, 2); // ms_mask_present = 2
    bits.put(100, 8); // 左 (mid) の global_gain
    putSections(bits);
    bits.put(0, 3); // pulse / tns / gain_control
    bits.put(0, 8); // 右 (side) の global_gain
    putSections(bits);
    bits.put(0, 3); // pulse / tns / gain_control
    bits.put(7, 3);
  });
};

const dualBlock = (): Uint8Array =>
  rawBlock((bits) => {
    putBandsSce(bits, 2, { tag: 0 });
    putBandsSce(bits, 2, { tag: 1 });
    bits.put(7, 3);
  });

const monoBlock = (tag = 0): Uint8Array =>
  rawBlock((bits) => {
    putBandsSce(bits, 2, { tag });
    bits.put(7, 3);
  });

const cpeBlock = (): Uint8Array =>
  rawBlock((bits) => {
    putCpeBits(bits, {
      commonWindow: true,
      maxSfb: 2,
      msMaskPresent: 2,
    });
    bits.put(7, 3);
  });

describe("1 つの SCE をステレオの CPE に写す", () => {
  test("係数の無い SCE を全帯 M/S の CPE に写し、音声を 1 チャンネルぶんだけ持つ", () => {
    const raw = rawBlock((bits) => {
      putBandsSce(bits, 2, { tag: 0 });
      bits.put(7, 3);
    });
    const got = duplicateSceRawBlockAsStereo(raw, 3);
    expect(got).toEqual({
      kind: "stereo",
      raw: stereoRawBlock({ tag: 0, maxSfb: 2 }),
      channelConfiguration: 2,
    });
    expect(got.kind).toBe("stereo");
    if (got.kind !== "stereo") return;
    expect(splitRawDataBlock(got.raw, 3)).toEqual({
      kind: "stereo",
      channelConfiguration: 2,
    });
  });

  test("TNS・PNS を含む SCE は common_window = 0 で両チャンネルに写す", () => {
    const tns = rawBlock((bits) => {
      putTnsSce(bits, { tag: 1, direction: 1, coef: 0b101 });
      bits.put(7, 3);
    });
    const tnsGot = duplicateSceRawBlockAsStereo(tns, 3);
    expect(tnsGot).toMatchObject({
      kind: "stereo",
      channelConfiguration: 2,
    });
    if (tnsGot.kind === "stereo") {
      expect(tnsGot.raw[0]! & 1).toBe(0); // common_window = 0
      expect(splitRawDataBlock(tnsGot.raw, 3)).toEqual({
        kind: "split",
        main: tns,
        sub: tns,
      });
    }
    const tnsReal = stripAdts(TNS_MONO_ADTS);
    const tnsRealGot = duplicateSceRawBlockAsStereo(tnsReal, 3);
    expect(tnsRealGot).toMatchObject({
      kind: "stereo",
      channelConfiguration: 2,
    });
    if (tnsRealGot.kind === "stereo") {
      expect(tnsRealGot.raw[0]! & 1).toBe(0);
      expect(splitRawDataBlock(tnsRealGot.raw, 3)).toEqual({
        kind: "split",
        main: tnsReal,
        sub: tnsReal,
      });
    }
    const pns = rawBlock((bits) => {
      putPnsSce(bits, 0b101010101, 0);
      bits.put(7, 3);
    });
    const pnsGot = duplicateSceRawBlockAsStereo(pns, 3);
    expect(pnsGot).toMatchObject({
      kind: "stereo",
      channelConfiguration: 2,
    });
    if (pnsGot.kind === "stereo") {
      expect(pnsGot.raw[0]! & 1).toBe(0);
      expect(splitRawDataBlock(pnsGot.raw, 3)).toEqual({
        kind: "stereo",
        channelConfiguration: 2,
      });
    }
  });

  test("短い窓・窓のまとまり・長いセクションの max_sfb を写す", () => {
    const short = rawBlock((bits) => {
      putBandsSce(bits, 2, { tag: 2, short: true });
      bits.put(7, 3);
    });
    expect(duplicateSceRawBlockAsStereo(short, 3)).toEqual({
      kind: "stereo",
      raw: stereoRawBlock({ tag: 2, maxSfb: 2, short: true }),
      channelConfiguration: 2,
    });
    const grouped = rawBlock((bits) => {
      putBandsSce(bits, 15, {
        tag: 3,
        short: true,
        grouping: 0b1010000,
      });
      bits.put(7, 3);
    });
    expect(duplicateSceRawBlockAsStereo(grouped, 6)).toEqual({
      kind: "stereo",
      raw: stereoRawBlock({
        tag: 3,
        maxSfb: 15,
        short: true,
        grouping: 0b1010000,
      }),
      channelConfiguration: 2,
    });
    for (const [index, maxSfb] of [
      [5, 51],
      [3, 31],
      [3, 0],
    ] as const) {
      const raw = rawBlock((bits) => {
        putBandsSce(bits, maxSfb, { tag: 0 });
        bits.put(7, 3);
      });
      expect(
        duplicateSceRawBlockAsStereo(raw, index),
        `index ${index} max_sfb ${maxSfb}`,
      ).toEqual({
        kind: "stereo",
        raw: stereoRawBlock({ tag: 0, maxSfb }),
        channelConfiguration: 2,
      });
    }
  });

  test("PCE・DSE・SBR でない FIL を飛ばし、SBR の FIL は unsupported にする", () => {
    const decorated = rawBlock((bits) => {
      bits.put(5, 3); // PCE
      bits.put(0, 4).put(2, 2).put(3, 4); // tag・object_type・sampling_frequency_index
      bits.put(0, 4).put(0, 4).put(0, 4); // front・side・back
      bits.put(0, 2).put(0, 3).put(0, 4); // lfe・assoc・cc
      bits.put(0, 1).put(0, 1).put(0, 1); // mixdown
      bits.align();
      bits.put(0, 8); // comment
      putDse(bits, 3, true, [0xab, 0xcd]);
      putSilentSce(bits, 2);
      putFil(bits, 11, 4, 0b1010);
      bits.put(7, 3);
    });
    expect(duplicateSceRawBlockAsStereo(decorated, 3)).toEqual({
      kind: "stereo",
      raw: stereoRawBlock({ tag: 2, maxSfb: 0 }),
      channelConfiguration: 2,
    });
    for (const extType of [13, 14]) {
      const sbr = rawBlock((bits) => {
        putSilentSce(bits, 0);
        putFil(bits, extType, 4, 0b1010);
        bits.put(7, 3);
      });
      expect(
        duplicateSceRawBlockAsStereo(sbr, 3),
        `extType ${extType}`,
      ).toMatchObject({ kind: "unsupported" });
    }
  });

  test("SCE が 2 つ・CPE がある・壊れたブロックを分類する", () => {
    expect(duplicateSceRawBlockAsStereo(dualBlock(), 3)).toMatchObject({
      kind: "unsupported",
    });
    expect(duplicateSceRawBlockAsStereo(stereoRawBlock(), 3)).toMatchObject({
      kind: "unsupported",
    });
    expect(
      duplicateSceRawBlockAsStereo(Uint8Array.from([0xff, 0x00]), 3),
    ).toMatchObject({ kind: "corrupt" });
  });
});

describe("デコードしないステレオ ADTS の組み直し", () => {
  test("channel_configuration = 2 のステレオは中身を読まずに同じフレームを写す", () => {
    const input = silentAac();
    const got = repackStereoAdts(input);
    expect(got).toMatchObject({ kind: "stereo", channelConfiguration: 2 });
    if (got.kind === "stereo") {
      expect(got.frame).toEqual(input);
      expect(got.frame).not.toBe(input);
    }
    const brokenPayload = adtsFrame(Uint8Array.from([0xff, 0x00]), 2);
    const copied = repackStereoAdts(brokenPayload);
    expect(copied).toMatchObject({ kind: "stereo", channelConfiguration: 2 });
    if (copied.kind === "stereo") expect(copied.frame).toEqual(brokenPayload);
  });

  test("channel_configuration = 2 の CRC 付き・複数ブロックを CRC 無しの 1 ブロックずつに分ける", () => {
    const payload = stripAdts(silentAac());
    const rawBlocks = [payload, payload, payload];
    const crcMulti = multiFrame(rawBlocks, {
      channelConfiguration: 2,
      protectionAbsent: false,
    });
    const frames = repackStereoAdtsFrames(crcMulti);
    expect(frames).toMatchObject({
      kind: "stereo",
      channelConfiguration: 2,
    });
    if (frames.kind !== "stereo") return;
    expect(frames.frames).toHaveLength(3);
    for (const frame of frames.frames) {
      expect(parseAdtsHeader(frame)).toMatchObject({
        id: 0,
        profile: 1,
        samplingFrequencyIndex: 3,
        channelConfiguration: 2,
        protectionAbsent: true,
        headerLength: 7,
        rawDataBlocks: 1,
        rawDataBlockPositions: [],
        frameLength: frame.length,
      });
      expect(frame.subarray(7)).toEqual(payload);
    }
    const wrapper = repackStereoAdts(crcMulti);
    expect(wrapper).toMatchObject({
      kind: "stereo",
      channelConfiguration: 2,
    });
    if (wrapper.kind === "stereo") {
      expect(parseAdtsHeader(wrapper.frame)).toMatchObject({
        channelConfiguration: 2,
        protectionAbsent: true,
        headerLength: 7,
        rawDataBlocks: 3,
        rawDataBlockPositions: [],
      });
      expect(wrapper.frame.subarray(7)).toEqual(concatBytes(rawBlocks));
    }
    const crcFree = multiFrame(rawBlocks, { channelConfiguration: 2 });
    const freeFrames = repackStereoAdtsFrames(crcFree);
    expect(freeFrames).toMatchObject({
      kind: "stereo",
      channelConfiguration: 2,
    });
    if (freeFrames.kind === "stereo") {
      expect(freeFrames.frames).toHaveLength(3);
      for (const frame of freeFrames.frames)
        expect(frame.subarray(7)).toEqual(payload);
    }
    expect(repackStereoAdts(crcFree)).toEqual({
      kind: "stereo",
      frame: crcFree,
      channelConfiguration: 2,
    });
    const crcSingle = withCrc(silentAac());
    const singleFrames = repackStereoAdtsFrames(crcSingle);
    expect(singleFrames).toMatchObject({
      kind: "stereo",
      channelConfiguration: 2,
    });
    if (singleFrames.kind === "stereo") {
      expect(singleFrames.frames).toHaveLength(1);
      expect(parseAdtsHeader(singleFrames.frames[0]!)).toMatchObject({
        channelConfiguration: 2,
        protectionAbsent: true,
        headerLength: 7,
        rawDataBlocks: 1,
      });
      expect(singleFrames.frames[0]!.subarray(7)).toEqual(payload);
    }
  });

  test("channel_configuration = 1 のモノラルを 2 チャンネルに写す", () => {
    const source = main[0]!;
    expect(parseAdtsHeader(source)!.channelConfiguration).toBe(1);
    const expectedRaw = stereoFromSce(stripAdts(source));
    const expected = makeAdtsFrame(expectedRaw, {
      id: 0,
      profile: 1,
      samplingFrequencyIndex: 3,
      channelConfiguration: 2,
      rawDataBlocks: 1,
    })!;
    const got = repackStereoAdts(source);
    expect(got).toEqual({
      kind: "stereo",
      frame: expected,
      channelConfiguration: 2,
    });
    if (got.kind !== "stereo") return;
    expect(parseAdtsHeader(got.frame)).toMatchObject({
      id: 0,
      profile: 1,
      samplingFrequencyIndex: 3,
      channelConfiguration: 2,
      protectionAbsent: true,
      headerLength: 7,
      rawDataBlocks: 1,
      frameLength: got.frame.length,
    });
  });

  test("モノラルの複数ブロックと CRC ヘッダでも CRC 無しのステレオにする", () => {
    const srcBlock = monoBlock(0);
    const expectedBlock = stereoRawBlock({ tag: 0, maxSfb: 2 });
    for (const blocks of [1, 2, 4]) {
      const source = multiFrame(
        Array.from({ length: blocks }, () => srcBlock),
        { channelConfiguration: 1, protectionAbsent: false },
      );
      const got = repackStereoAdts(source);
      expect(got, `blocks ${blocks}`).toMatchObject({
        kind: "stereo",
        channelConfiguration: 2,
      });
      if (got.kind !== "stereo") continue;
      expect(got.frame, `blocks ${blocks}`).toEqual(
        multiFrame(
          Array.from({ length: blocks }, () => expectedBlock),
          { channelConfiguration: 2 },
        ),
      );
      expect(parseAdtsHeader(got.frame)).toMatchObject({
        channelConfiguration: 2,
        protectionAbsent: true,
        headerLength: 7,
        rawDataBlocks: blocks,
      });
    }
  });

  test("config=0 の 2 SCE は左右それぞれを 2 チャンネルに写した 2 本に分ける", () => {
    const source = dual[0]!;
    const got = repackStereoAdts(source);
    expect(got).toMatchObject({ kind: "split" });
    if (got.kind !== "split") return;
    const mono = splitDualMonoAdtsDetailed(source);
    expect(mono).toMatchObject({ kind: "split" });
    if (mono.kind !== "split") return;
    for (const [name, frame, monoFrame] of [
      ["main", got.main, mono.main],
      ["sub", got.sub, mono.sub],
    ] as const) {
      const expected = makeAdtsFrame(stereoFromSce(stripAdts(monoFrame)), {
        id: 0,
        profile: 1,
        samplingFrequencyIndex: 3,
        channelConfiguration: 2,
        rawDataBlocks: 1,
      })!;
      expect(frame, name).toEqual(expected);
      expect(parseAdtsHeader(frame), name).toMatchObject({
        id: 0,
        profile: 1,
        samplingFrequencyIndex: 3,
        channelConfiguration: 2,
        protectionAbsent: true,
        headerLength: 7,
        rawDataBlocks: 1,
        frameLength: frame.length,
      });
    }
  });

  test("全サンプリング周波数と複数ブロックの 2 SCE を分ける", () => {
    const srcBlock = dualBlock();
    const expectedMain = stereoRawBlock({ tag: 0, maxSfb: 2 });
    const expectedSub = stereoRawBlock({ tag: 1, maxSfb: 2 });
    for (let index = 0; index <= 12; index++) {
      for (const blocks of [1, 2, 4]) {
        const source = multiFrame(
          Array.from({ length: blocks }, () => srcBlock),
          { channelConfiguration: 0, samplingFrequencyIndex: index },
        );
        const got = repackStereoAdts(source);
        expect(got, `${index} ${blocks}`).toMatchObject({ kind: "split" });
        if (got.kind !== "split") continue;
        expect(got.main, `${index} ${blocks} main`).toEqual(
          multiFrame(
            Array.from({ length: blocks }, () => expectedMain),
            { channelConfiguration: 2, samplingFrequencyIndex: index },
          ),
        );
        expect(got.sub, `${index} ${blocks} sub`).toEqual(
          multiFrame(
            Array.from({ length: blocks }, () => expectedSub),
            { channelConfiguration: 2, samplingFrequencyIndex: index },
          ),
        );
        expect(parseAdtsHeader(got.main)).toMatchObject({
          samplingFrequencyIndex: index,
          channelConfiguration: 2,
          rawDataBlocks: blocks,
          protectionAbsent: true,
          headerLength: 7,
        });
      }
    }
  });

  test("2 SCE の CRC 付き複数ブロックも CRC 無しで分ける", () => {
    const srcBlock = dualBlock();
    for (const blocks of [1, 2, 4]) {
      const rawBlocks = Array.from({ length: blocks }, () => srcBlock);
      const unprot = multiFrame(rawBlocks, { channelConfiguration: 0 });
      const prot = multiFrame(rawBlocks, {
        channelConfiguration: 0,
        protectionAbsent: false,
      });
      const gotUnprot = repackStereoAdts(unprot);
      const gotProt = repackStereoAdts(prot);
      expect(gotProt, `blocks ${blocks}`).toEqual(gotUnprot);
      expect(gotProt, `blocks ${blocks}`).toMatchObject({ kind: "split" });
      if (gotProt.kind !== "split") continue;
      expect(parseAdtsHeader(gotProt.main)).toMatchObject({
        protectionAbsent: true,
        headerLength: 7,
        rawDataBlocks: blocks,
        channelConfiguration: 2,
      });
      expect(parseAdtsHeader(gotProt.sub)).toMatchObject({
        protectionAbsent: true,
        headerLength: 7,
        rawDataBlocks: blocks,
        channelConfiguration: 2,
      });
    }
  });

  test("元のフレームの ID と複数ブロック数を残す", () => {
    const source = multiFrame([dualBlock(), dualBlock()], {
      channelConfiguration: 0,
    });
    source[1] = source[1]! | 0x08; // ID = MPEG-2
    const got = repackStereoAdts(source);
    expect(got).toMatchObject({ kind: "split" });
    if (got.kind !== "split") return;
    for (const frame of [got.main, got.sub]) {
      expect(parseAdtsHeader(frame)).toMatchObject({
        id: 1,
        profile: 1,
        samplingFrequencyIndex: 3,
        channelConfiguration: 2,
        rawDataBlocks: 2,
      });
    }
  });

  test("config=0 の CPE は 1 本のステレオにまとめる", () => {
    const sbrCpe = frameOf((bits) => {
      putCpeBits(bits, {
        commonWindow: true,
        maxSfb: 2,
        msMaskPresent: 2,
      });
      putFil(bits, 13, 4, 0b1010);
      bits.put(7, 3);
    });
    const multiCpe = multiFrame([cpeBlock(), cpeBlock()], {
      channelConfiguration: 0,
    });
    for (const [name, source] of [
      ["M/S", msCpeAdts(3)],
      ["SBR 付き CPE", sbrCpe],
      ["複数ブロックの CPE", multiCpe],
    ] as const) {
      const expected = repackDualMonoAdtsAsStereo(source);
      expect(expected, name).toMatchObject({
        kind: "stereo",
        channelConfiguration: 2,
      });
      if (expected.kind !== "stereo") continue;
      const got = repackStereoAdts(source);
      expect(got, name).toEqual({
        kind: "stereo",
        frame: expected.frame,
        channelConfiguration: 2,
      });
      if (got.kind !== "stereo") continue;
      expect(parseAdtsHeader(got.frame), name).toMatchObject({
        channelConfiguration: 2,
      });
    }
  });

  test("config=0 の 1 つの SCE は 2 チャンネルに写し、複数ブロックも 1 ブロックずつにする", () => {
    const plain = monoBlock(0);
    const tns = rawBlock((bits) => {
      putTnsSce(bits, { tag: 1, direction: 1, coef: 0b101 });
      bits.put(7, 3);
    });
    const pns = rawBlock((bits) => {
      putPnsSce(bits, 0b101010101, 0);
      bits.put(7, 3);
    });
    const real = stripAdts(main[0]!);
    const cases = [
      ["plain 1 block", [plain]],
      ["plain multi block", [plain, monoBlock(1)]],
      ["TNS", [tns]],
      ["PNS", [pns]],
      ["real", [real]],
    ] as const;
    for (const [name, blocks] of cases) {
      const source = multiFrame([...blocks], { channelConfiguration: 0 });
      const expected = blocks.map((block) =>
        makeAdtsFrame(stereoFromSce(block), {
          id: 0,
          profile: 1,
          samplingFrequencyIndex: 3,
          channelConfiguration: 2,
          rawDataBlocks: 1,
        })!,
      );
      const got = repackStereoAdtsFrames(source);
      expect(got, name).toEqual({
        kind: "stereo",
        frames: expected,
        channelConfiguration: 2,
      });
      for (const frame of got.kind === "stereo" ? got.frames : [])
        expect(parseAdtsHeader(frame), name).toMatchObject({
          channelConfiguration: 2,
          protectionAbsent: true,
          headerLength: 7,
          rawDataBlocks: 1,
        });
      expect(repackStereoAdts(source), name).toEqual({
        kind: "stereo",
        frame: multiFrame(
          blocks.map((block) => stereoFromSce(block)),
          { channelConfiguration: 2 },
        ),
        channelConfiguration: 2,
      });
    }
  });

  test("config=0 の 1 つの SCE は CRC 付き複数ブロックも CRC 無しの 1 ブロックずつにする", () => {
    const blocks = [monoBlock(0), monoBlock(1)];
    const source = multiFrame(blocks, {
      channelConfiguration: 0,
      protectionAbsent: false,
    });
    expect(parseAdtsHeader(source)).toMatchObject({
      protectionAbsent: false,
      rawDataBlocks: 2,
    });
    const got = repackStereoAdtsFrames(source);
    const expected = blocks.map((block) =>
      makeAdtsFrame(stereoFromSce(block), {
        id: 0,
        profile: 1,
        samplingFrequencyIndex: 3,
        channelConfiguration: 2,
        rawDataBlocks: 1,
      })!,
    );
    expect(got).toEqual({
      kind: "stereo",
      frames: expected,
      channelConfiguration: 2,
    });
    for (const frame of got.kind === "stereo" ? got.frames : [])
      expect(parseAdtsHeader(frame)).toMatchObject({
        id: 0,
        profile: 1,
        samplingFrequencyIndex: 3,
        channelConfiguration: 2,
        protectionAbsent: true,
        headerLength: 7,
        rawDataBlocks: 1,
        frameLength: frame.length,
      });
  });

  test("config=0 の SBR 付き 1 SCE は unsupported にする", () => {
    for (const extType of [13, 14]) {
      const frame = frameOf((bits) => {
        putSilentSce(bits, 0);
        putFil(bits, extType, 4, 0b1010);
        bits.put(7, 3);
      }, 0);
      expect(repackStereoAdtsFrames(frame), `extType ${extType}`).toEqual({
        kind: "unsupported",
        reason: "sbr",
      });
    }
  });

  test("config=0 の 2 SCE と 1 SCE が混ざるフレームは mixed layout で unsupported にする", () => {
    const source = multiFrame([dualBlock(), monoBlock(1)], {
      channelConfiguration: 0,
    });
    expect(repackStereoAdtsFrames(source)).toEqual({
      kind: "unsupported",
      reason: "mixed layout",
    });
    expect(repackStereoAdts(source)).toEqual({
      kind: "unsupported",
      reason: "mixed layout",
    });
  });

  test("ブロックごとにレイアウトが混ざるフレームは unsupported にする", () => {
    const cases = [
      [
        "2 SCE と CPE",
        multiFrame([dualBlock(), cpeBlock()], { channelConfiguration: 0 }),
      ],
      [
        "2 SCE とモノラル",
        multiFrame([dualBlock(), monoBlock(0)], { channelConfiguration: 0 }),
      ],
      [
        "CPE とモノラル",
        multiFrame([cpeBlock(), monoBlock(0)], { channelConfiguration: 0 }),
      ],
      [
        "config=1 に CPE",
        multiFrame([monoBlock(0), cpeBlock()], { channelConfiguration: 1 }),
      ],
    ] as const;
    for (const [name, frame] of cases)
      expect(repackStereoAdts(frame), name).toMatchObject({
        kind: "unsupported",
      });
  });

  test("SBR 付きの 2 SCE とモノラルは unsupported、splitDualMonoAdtsDetailed は 2 SCE を分ける", () => {
    const frame = frameOf(
      (bits) => {
        putBandsSce(bits, 2, { tag: 0 });
        putFil(bits, 13, 4, 0b1010);
        putBandsSce(bits, 2, { tag: 1 });
        putFil(bits, 14, 4, 0b0101);
        bits.put(7, 3);
      },
      0,
      8,
    );
    expect(repackStereoAdts(frame)).toMatchObject({
      kind: "unsupported",
    });
    expect(splitDualMonoAdtsDetailed(frame)).toMatchObject({ kind: "split" });
    const mono = frameOf(
      (bits) => {
        putBandsSce(bits, 2, { tag: 0 });
        putFil(bits, 13, 4, 0b1010);
        bits.put(7, 3);
      },
      1,
      8,
    );
    expect(repackStereoAdts(mono)).toMatchObject({
      kind: "unsupported",
    });
  });

  test("対応しないヘッダと壊れたフレームを unsupported・corrupt に分ける", () => {
    for (const channelConfiguration of [3, 4, 7]) {
      const frame = setChannelConfiguration(silentAac(), channelConfiguration);
      expect(
        repackStereoAdts(frame),
        `channel_configuration ${channelConfiguration}`,
      ).toMatchObject({ kind: "unsupported" });
    }
    const mainProfile = dual[0]!.slice();
    mainProfile[2] = mainProfile[2]! & 0x3f;
    expect(repackStereoAdts(mainProfile)).toMatchObject({
      kind: "unsupported",
    });
    expect(repackStereoAdts(new Uint8Array(7))).toMatchObject({
      kind: "corrupt",
    });
    expect(
      repackStereoAdts(dual[0]!.slice(0, dual[0]!.length - 1)),
    ).toMatchObject({ kind: "corrupt" });
    const badSync = dual[0]!.slice();
    badSync[0] = 0;
    expect(repackStereoAdts(badSync)).toMatchObject({
      kind: "corrupt",
    });
    const badMono = frameOf((bits) => {
      putSilentSce(bits, 0);
    }, 1);
    expect(repackStereoAdts(badMono)).toMatchObject({
      kind: "corrupt",
    });
    const badCrc = multiFrame([dualBlock(), dualBlock(), dualBlock()], {
      channelConfiguration: 0,
      protectionAbsent: false,
    });
    badCrc[7] = (badCrc[7]! + 1) & 0xff;
    expect(repackStereoAdts(badCrc)).toMatchObject({
      kind: "corrupt",
    });
    const stereoPayload = stripAdts(silentAac());
    const badStereoCrc = multiFrame(
      [stereoPayload, stereoPayload, stereoPayload],
      { channelConfiguration: 2, protectionAbsent: false },
    );
    badStereoCrc[7] = (badStereoCrc[7]! + 1) & 0xff;
    expect(repackStereoAdtsFrames(badStereoCrc)).toMatchObject({
      kind: "corrupt",
    });
  });
});

const ffmpeg = Bun.which("ffmpeg");
test.skipIf(ffmpeg === null)(
  "新しく作ったステレオの CPE を ffmpeg でデコードすると左右が同じになる",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "denpa-aac-repack-"));
    try {
      const decode = (name: string, frame: Uint8Array): Buffer => {
        const path = join(dir, `${name}.ts`);
        const parts = [
          packetize(0, patSection([[1, 0x100]])),
          packetize(0x100, programMap(1, 0x1fff, [[0x0f, 0x110]])),
        ];
        let counter = 0;
        for (let i = 0; i < 4; i++) {
          const sent = packetizePes(
            0x110,
            pes(0xc0, 90_000 + i * 1920, frame),
            counter,
          );
          counter = sent.counter;
          parts.push(sent.packets);
        }
        writeFileSync(path, concatBytes(parts));
        const done = Bun.spawnSync([
          ffmpeg!,
          "-v",
          "error",
          "-f",
          "mpegts",
          "-i",
          path,
          "-f",
          "s16le",
          "-",
        ]);
        if (done.exitCode !== 0) console.error(done.stderr.toString());
        expect(done.exitCode, name).toBe(0);
        return Buffer.from(done.stdout);
      };
      const split = repackStereoAdts(dual[0]!);
      expect(split).toMatchObject({ kind: "split" });
      if (split.kind !== "split") return;
      const mono = repackStereoAdts(main[0]!);
      expect(mono).toMatchObject({
        kind: "stereo",
        channelConfiguration: 2,
      });
      if (mono.kind !== "stereo") return;
      const tns = repackStereoAdts(TNS_MONO_ADTS);
      expect(tns).toMatchObject({ kind: "stereo", channelConfiguration: 2 });
      if (tns.kind !== "stereo") return;
      const pnsSource = frameOf((bits) => {
        putPnsSce(bits, 0b101010101, 0);
        bits.put(7, 3);
      }, 1);
      const pns = repackStereoAdts(pnsSource);
      expect(pns).toMatchObject({ kind: "stereo", channelConfiguration: 2 });
      if (pns.kind !== "stereo") return;
      for (const [name, frame, monoFrame, samePcm] of [
        ["main", split.main, main[0]!, true],
        ["sub", split.sub, sub[0]!, true],
        ["mono", mono.frame, main[0]!, true],
        ["tns", tns.frame, TNS_MONO_ADTS, true],
        ["pns", pns.frame, pnsSource, false],
      ] as const) {
        const pcm = decode(name, frame);
        expect(pcm.length, name).toBeGreaterThanOrEqual(1024 * 2 * 2);
        let maxDiff = 0;
        let maxLeft = 0;
        let maxRight = 0;
        for (let at = 0; at + 3 < pcm.length; at += 4) {
          const left = pcm.readInt16LE(at);
          const right = pcm.readInt16LE(at + 2);
          maxLeft = Math.max(maxLeft, Math.abs(left));
          maxRight = Math.max(maxRight, Math.abs(right));
          maxDiff = Math.max(maxDiff, Math.abs(left - right));
        }
        if (samePcm) expect(maxDiff, name).toBe(0);
        else {
          expect(maxLeft, name).toBeGreaterThan(0);
          expect(maxRight, name).toBeGreaterThan(0);
        }
        const monoPcm = decode(`${name}-source`, monoFrame);
        const count = Math.min(monoPcm.length / 2, pcm.length / 4);
        let maxSourceDiff = 0;
        let maxSourceAbs = 0;
        for (let i = 0; i < count; i++) {
          const sample = monoPcm.readInt16LE(i * 2);
          maxSourceAbs = Math.max(maxSourceAbs, Math.abs(sample));
          maxSourceDiff = Math.max(
            maxSourceDiff,
            Math.abs(pcm.readInt16LE(i * 4) - sample),
            Math.abs(pcm.readInt16LE(i * 4 + 2) - sample),
          );
        }
        expect(count, name).toBeGreaterThanOrEqual(1024);
        if (samePcm) expect(maxSourceDiff, name).toBe(0);
        expect(maxSourceAbs, name).toBeGreaterThan(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(ffmpeg === null)(
  "config=2 の CRC 付き複数ブロックのステレオを Matroska にコピーしてデコードできる",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "denpa-aac-stereo-crc-"));
    try {
      const payload = stripAdts(silentAac());
      const source = multiFrame([payload, payload, payload], {
        channelConfiguration: 2,
        protectionAbsent: false,
      });
      const result = repackStereoAdtsFrames(source);
      expect(result).toMatchObject({
        kind: "stereo",
        channelConfiguration: 2,
      });
      if (result.kind !== "stereo") return;
      expect(result.frames).toHaveLength(3);
      const tsPath = join(dir, "stereo.ts");
      const mkvPath = join(dir, "stereo.mkv");
      const parts = [
        packetize(0, patSection([[1, 0x100]])),
        packetize(0x100, programMap(1, 0x1fff, [[0x0f, 0x110]])),
      ];
      let counter = 0;
      for (let round = 0; round < 2; round++) {
        for (let i = 0; i < result.frames.length; i++) {
          const pts = 90_000 + (round * result.frames.length + i) * 1920;
          const sent = packetizePes(
            0x110,
            pes(0xc0, pts, result.frames[i]!),
            counter,
          );
          counter = sent.counter;
          parts.push(sent.packets);
        }
      }
      writeFileSync(tsPath, concatBytes(parts));
      const copy = Bun.spawnSync([
        ffmpeg!,
        "-v",
        "warning",
        "-f",
        "mpegts",
        "-i",
        tsPath,
        "-c:a",
        "copy",
        "-f",
        "matroska",
        mkvPath,
      ]);
      if (copy.exitCode !== 0) console.error(copy.stderr.toString());
      expect(copy.exitCode).toBe(0);
      expect(copy.stderr.toString()).not.toContain("More than one AAC RDB");
      const done = Bun.spawnSync([
        ffmpeg!,
        "-v",
        "error",
        "-f",
        "matroska",
        "-i",
        mkvPath,
        "-f",
        "s16le",
        "-",
      ]);
      if (done.exitCode !== 0) console.error(done.stderr.toString());
      expect(done.exitCode).toBe(0);
      expect(Buffer.from(done.stdout).length).toBeGreaterThanOrEqual(
        1024 * 2 * 2 * 6,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
