import { describe, expect, test } from "bun:test";

import {
  LatmReader,
  monoAudioSpecificConfig,
  parseAudioSpecificConfig,
} from "./latm.js";
import { Bits } from "./synth-av.js";
import { latmElement } from "./synth-mmt.js";

interface PceSpec {
  front?: boolean[];
  side?: boolean[];
  back?: boolean[];
  lfe?: number;
  assoc?: number;
  cc?: number;
  objectType?: number;
  samplingFrequencyIndex?: number;
}

/** channelConfiguration = 0 で PCE を持つ AudioSpecificConfig を組み立てる */
function ascWithPce(spec: PceSpec): Uint8Array {
  const bits = new Bits();
  const objectType = spec.objectType ?? 2;
  const rateIndex = spec.samplingFrequencyIndex ?? 3;
  const front = spec.front ?? [false];
  const side = spec.side ?? [];
  const back = spec.back ?? [];
  const lfe = spec.lfe ?? 0;
  const assoc = spec.assoc ?? 0;
  const cc = spec.cc ?? 0;
  bits.put(objectType, 5);
  bits.put(rateIndex, 4);
  bits.put(0, 4); // channelConfiguration = 0 (PCE)
  bits.put(0, 1); // frameLengthFlag
  bits.put(0, 1); // dependsOnCoreCoder
  bits.put(0, 1); // extensionFlag
  bits.put(0, 4); // element_instance_tag
  bits.put(1, 2); // object_type (LC)
  bits.put(rateIndex, 4);
  bits.put(front.length, 4);
  bits.put(side.length, 4);
  bits.put(back.length, 4);
  bits.put(lfe, 2);
  bits.put(assoc, 3);
  bits.put(cc, 4);
  bits.put(0, 1).put(0, 1).put(0, 1); // mixdowns
  for (const [i, cpe] of front.entries()) {
    bits.put(cpe ? 1 : 0, 1);
    bits.put(i, 4);
  }
  for (const [i, cpe] of side.entries()) {
    bits.put(cpe ? 1 : 0, 1);
    bits.put(i, 4);
  }
  for (const [i, cpe] of back.entries()) {
    bits.put(cpe ? 1 : 0, 1);
    bits.put(i, 4);
  }
  for (let i = 0; i < lfe + assoc; i++) bits.put(i & 0xf, 4);
  for (let i = 0; i < cc; i++) bits.put(0, 1).put(i & 0xf, 4);
  bits.align();
  bits.put(0, 8); // comment_field_bytes = 0
  return bits.bytes();
}

interface Version1Options {
  ascLen?: number;
  audioMuxVersionA?: number;
  subFrames?: number;
  programs?: number;
  layers?: number;
  frameLengthType?: number;
  otherDataPresent?: boolean;
  crcCheckPresent?: boolean;
}

/** audioMuxVersion = 1 の StreamMuxConfig を持つ AudioMuxElement */
function version1Element(
  frame: Uint8Array,
  asc: Uint8Array,
  options: Version1Options = {},
): Uint8Array {
  const bits = new Bits();
  bits.put(0, 1); // useSameStreamMux = 0
  bits.put(1, 1); // audioMuxVersion = 1
  bits.put(options.audioMuxVersionA ?? 0, 1);
  bits.put(0, 2).put(0, 8); // taraBufferFullness (latmGetValue)
  bits.put(1, 1); // allStreamsSameTimeFraming
  bits.put(options.subFrames ?? 0, 6);
  bits.put(options.programs ?? 0, 4);
  bits.put(options.layers ?? 0, 3);
  bits.put(0, 2);
  bits.put(options.ascLen ?? asc.length * 8, 8);
  for (const byte of asc) bits.put(byte, 8);
  bits.put(options.frameLengthType ?? 0, 3);
  bits.put(0xff, 8);
  bits.put(options.otherDataPresent ? 1 : 0, 1);
  if (options.otherDataPresent) bits.put(0, 2).put(0, 8);
  bits.put(options.crcCheckPresent ? 1 : 0, 1);
  if (options.crcCheckPresent) bits.put(0, 8);
  let left = frame.length;
  for (; left >= 255; left -= 255) bits.put(255, 8);
  bits.put(left, 8);
  for (const byte of frame) bits.put(byte, 8);
  return bits.bytes();
}

const STEREO_ASC = Uint8Array.from([0x11, 0x90]);
const MONO_ASC = Uint8Array.from([0x11, 0x88]);

describe("AudioSpecificConfig と PCE", () => {
  test("AAC-LC 48 kHz ステレオの ASC を読む", () => {
    const config = parseAudioSpecificConfig(STEREO_ASC)!;
    expect(config).toMatchObject({
      objectType: 2,
      samplingFrequencyIndex: 3,
      sampleRate: 48000,
      channelConfiguration: 2,
      channelCount: 2,
      layout: null,
      dualMono: false,
      stereoCpe: true,
    });
    expect([...config.audioSpecificConfig]).toEqual([...STEREO_ASC]);
  });

  test("モノラルの ASC と、モノラルの ASC を作る", () => {
    const config = parseAudioSpecificConfig(MONO_ASC)!;
    expect(config).toMatchObject({
      channelConfiguration: 1,
      channelCount: 1,
      dualMono: false,
      stereoCpe: false,
    });
    expect(
      monoAudioSpecificConfig({ objectType: 2, sampleRate: 48000 }),
    ).toEqual(MONO_ASC);
    // 別の周波数も samplingFrequencyIndex から作る
    const rate44100 = monoAudioSpecificConfig({
      objectType: 2,
      sampleRate: 44100,
    })!;
    expect(parseAudioSpecificConfig(rate44100)).toMatchObject({
      objectType: 2,
      samplingFrequencyIndex: 4,
      sampleRate: 44100,
      channelConfiguration: 1,
      channelCount: 1,
    });
    // ADTS の表に無い周波数は、周波数を直接書く
    const unusual = monoAudioSpecificConfig({
      objectType: 2,
      sampleRate: 12345,
    })!;
    expect(parseAudioSpecificConfig(unusual)).toMatchObject({
      objectType: 2,
      samplingFrequencyIndex: 15,
      sampleRate: 12345,
      channelCount: 1,
    });
    expect(
      monoAudioSpecificConfig({ objectType: 8, sampleRate: 48000 }),
    ).toBeNull();
    expect(
      monoAudioSpecificConfig({ objectType: 2, sampleRate: 0 }),
    ).toBeNull();
  });

  test("channelConfiguration 0 の 2 つの front SCE をデュアルモノと読む", () => {
    const asc = ascWithPce({ front: [false, false] });
    const config = parseAudioSpecificConfig(asc)!;
    expect(config).toMatchObject({
      objectType: 2,
      sampleRate: 48000,
      channelConfiguration: 0,
      channelCount: 2,
      layout: {
        frontSce: 2,
        frontCpe: 0,
        sideSce: 0,
        sideCpe: 0,
        backSce: 0,
        backCpe: 0,
        lfe: 0,
      },
      dualMono: true,
      stereoCpe: false,
    });
    expect([...config.audioSpecificConfig]).toEqual([...asc]);
    expect(monoAudioSpecificConfig(config)).toEqual(MONO_ASC);
  });

  test("PCE の front CPE 1 つをステレオと読み、ほかの並びと分ける", () => {
    const stereo = parseAudioSpecificConfig(ascWithPce({ front: [true] }))!;
    expect(stereo).toMatchObject({
      channelCount: 2,
      dualMono: false,
      stereoCpe: true,
    });
    expect(stereo.layout).toMatchObject({ frontSce: 0, frontCpe: 1 });

    const mono = parseAudioSpecificConfig(ascWithPce({ front: [false] }))!;
    expect(mono).toMatchObject({
      channelCount: 1,
      dualMono: false,
      stereoCpe: false,
    });

    const surround = parseAudioSpecificConfig(
      ascWithPce({ front: [false, true], side: [true], lfe: 1 }),
    )!;
    expect(surround).toMatchObject({
      channelCount: 6,
      dualMono: false,
      stereoCpe: false,
      layout: {
        frontSce: 1,
        frontCpe: 1,
        sideSce: 0,
        sideCpe: 1,
        backSce: 0,
        backCpe: 0,
        lfe: 1,
      },
    });

    // SCE が 2 つあっても CPE が混ざればデュアルモノではない
    expect(
      parseAudioSpecificConfig(ascWithPce({ front: [false, false, true] })),
    ).toMatchObject({ channelCount: 4, dualMono: false });
  });

  test("対応しない・壊れた ASC は null", () => {
    // 非 GA (AAC-CELP など)
    expect(parseAudioSpecificConfig(Uint8Array.from([0x41, 0x90]))).toBeNull();
    // チャンネル数の無い channelConfiguration
    const invalidChannel = new Bits();
    invalidChannel.put(2, 5).put(3, 4).put(8, 4).put(0, 3);
    expect(parseAudioSpecificConfig(invalidChannel.bytes())).toBeNull();
    expect(parseAudioSpecificConfig(new Uint8Array(0))).toBeNull();
    expect(parseAudioSpecificConfig(Uint8Array.from([0x11]))).toBeNull();
    expect(
      parseAudioSpecificConfig(
        ascWithPce({ front: [false, false] }).slice(0, -1),
      ),
    ).toBeNull();
    expect(parseAudioSpecificConfig(ascWithPce({ front: [] }))).toBeNull();
  });
});

describe("LatmReader (MMT の AudioMuxElement)", () => {
  test("設定を読み、あいだの「前と同じ」にも同じ設定を付ける", () => {
    const latm = new LatmReader();
    const first = latm.read(latmElement([1, 2, 3], STEREO_ASC))!;
    expect(first.config).toMatchObject({
      objectType: 2,
      sampleRate: 48000,
      channelCount: 2,
      stereoCpe: true,
    });
    expect([...first.config.audioSpecificConfig]).toEqual([...STEREO_ASC]);
    expect([...first.frame]).toEqual([1, 2, 3]);
    expect(first.configChanged).toBe(true);
    const next = latm.read(latmElement([4, 5]))!;
    expect(next.config).toEqual(first.config);
    expect(next.configChanged).toBe(false);
    expect([...next.frame]).toEqual([4, 5]);
    // 設定が変わったら configChanged が立つ
    const changed = latm.read(latmElement([6], MONO_ASC))!;
    expect(changed.configChanged).toBe(true);
    expect(changed.config.channelCount).toBe(1);
    expect([...changed.frame]).toEqual([6]);
    const afterChange = latm.read(latmElement([7]))!;
    expect(afterChange.config).toEqual(changed.config);
    expect(afterChange.configChanged).toBe(false);
    expect([...afterChange.frame]).toEqual([7]);
  });

  test("audioMuxVersion 1 の StreamMuxConfig を読む", () => {
    const frame = Uint8Array.from([0xaa, 0xbb, 0xcc]);
    const read = new LatmReader().read(version1Element(frame, STEREO_ASC))!;
    expect([...read.frame]).toEqual([...frame]);
    expect(read.config).toMatchObject({
      objectType: 2,
      sampleRate: 48000,
      channelCount: 2,
      stereoCpe: true,
    });
    // otherData と CRC の印があっても、そのぶんを読み飛ばす
    const withTrailers = new LatmReader().read(
      version1Element(frame, STEREO_ASC, {
        otherDataPresent: true,
        crcCheckPresent: true,
      }),
    )!;
    expect([...withTrailers.frame]).toEqual([...frame]);
    expect(withTrailers.config.audioSpecificConfig).toEqual(STEREO_ASC);
  });

  test("255 バイトを越える長さ", () => {
    const frame = Array.from({ length: 600 }, (_, i) => i & 0xff);
    const read = new LatmReader().read(latmElement(frame, STEREO_ASC))!;
    expect([...read.frame]).toEqual(frame);
  });

  test("壊れた設定の更新は前の設定を残す", () => {
    const latm = new LatmReader();
    expect(latm.read(latmElement([1], STEREO_ASC))).not.toBeNull();
    expect(
      latm.read(
        version1Element(Uint8Array.from([2]), STEREO_ASC, {
          frameLengthType: 1,
        }),
      ),
    ).toBeNull();
    const next = latm.read(latmElement([3]))!;
    expect(next.configChanged).toBe(false);
    expect(next.config.audioSpecificConfig).toEqual(STEREO_ASC);
    expect([...next.frame]).toEqual([3]);
  });

  test("設定が変わってもフレームが読めなければ前の設定を残す", () => {
    const latm = new LatmReader();
    expect(latm.read(latmElement([1], STEREO_ASC))).not.toBeNull();
    const changed = latmElement([2, 3], MONO_ASC);
    expect(latm.read(changed.subarray(0, changed.length - 2))).toBeNull();
    const next = latm.read(latmElement([4]))!;
    expect(next.config.audioSpecificConfig).toEqual(STEREO_ASC);
    expect([...next.frame]).toEqual([4]);
  });

  test("frameLengthFlag と明示の SBR/PS を読む", () => {
    const bits = new Bits();
    bits.put(2, 5).put(3, 4).put(2, 4).put(1, 1).put(0, 1).put(0, 1);
    expect(parseAudioSpecificConfig(bits.bytes())).toMatchObject({
      objectType: 2,
      frameLengthFlag: true,
      explicitSbrPs: false,
    });
    const sbr = new Bits();
    sbr.put(5, 5).put(3, 4).put(2, 4).put(3, 4).put(2, 5);
    sbr.put(0, 1).put(0, 1).put(0, 1);
    expect(parseAudioSpecificConfig(sbr.bytes())).toMatchObject({
      objectType: 2,
      frameLengthFlag: false,
      explicitSbrPs: true,
    });
  });

  test("対応しない形式と壊れた入力は null", () => {
    const frame = Uint8Array.from([1, 2, 3]);
    // 設定が来るまでのフレーム
    expect(new LatmReader().read(latmElement(frame))).toBeNull();
    // audioMuxVersionA = 1・サブフレーム・番組・層が 1 つでない・frameLengthType が 0 でない
    expect(
      new LatmReader().read(
        version1Element(frame, STEREO_ASC, { audioMuxVersionA: 1 }),
      ),
    ).toBeNull();
    for (const options of [
      { subFrames: 1 },
      { programs: 1 },
      { layers: 1 },
      { frameLengthType: 1 },
    ]) {
      expect(
        new LatmReader().read(version1Element(frame, STEREO_ASC, options)),
        JSON.stringify(options),
      ).toBeNull();
    }
    // ASC の長さが実際より短い
    expect(
      new LatmReader().read(version1Element(frame, STEREO_ASC, { ascLen: 8 })),
    ).toBeNull();
    // 切れたフレーム・長さの無いフレーム・でたらめ
    const element = latmElement(frame, STEREO_ASC);
    expect(
      new LatmReader().read(element.subarray(0, element.length - 1)),
    ).toBeNull();
    expect(new LatmReader().read(latmElement([], STEREO_ASC))).toBeNull();
    expect(new LatmReader().read(new Uint8Array(0))).toBeNull();
    expect(new LatmReader().read(Uint8Array.from([0xff, 0xff]))).toBeNull();
  });
});
