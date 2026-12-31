/**
 * **AAC-LC の無音フレーム (モノラル・ステレオ)。** 壊れたフレームを無音に置き換えるときに使う。
 * 無音の `raw_data_block` は 1 つずつで、サンプリング周波数は ADTS の index 0〜12。
 */
import { makeAdtsFrame, type AdtsFrameSpec } from "./aac.js";

/** 係数を持たない無音のモノラル raw_data_block (SCE 1 つ) */
const MONO_RAW = Uint8Array.from([0x00, 0x00, 0x20, 0x07]);
/** 係数を持たない無音のステレオ raw_data_block (CPE 1 つ) */
const STEREO_RAW = Uint8Array.from([0x21, 0x10, 0x00, 0x00, 0x00, 0x1c]);

function validRate(samplingFrequencyIndex: number): boolean {
  return (
    Number.isInteger(samplingFrequencyIndex) &&
    samplingFrequencyIndex >= 0 &&
    samplingFrequencyIndex <= 12
  );
}

function silentFrame(
  channelConfiguration: 1 | 2,
  samplingFrequencyIndex: number,
  rawDataBlocks: number,
): Uint8Array | null {
  if (
    !validRate(samplingFrequencyIndex) ||
    !Number.isInteger(rawDataBlocks) ||
    rawDataBlocks < 1 ||
    rawDataBlocks > 4
  )
    return null;
  const raw = channelConfiguration === 1 ? MONO_RAW : STEREO_RAW;
  const payload = new Uint8Array(raw.length * rawDataBlocks);
  for (let i = 0; i < rawDataBlocks; i++) payload.set(raw, i * raw.length);
  const spec: AdtsFrameSpec = {
    profile: 1,
    samplingFrequencyIndex,
    channelConfiguration,
    rawDataBlocks,
  };
  return makeAdtsFrame(payload, spec);
}

/** **無音のモノラル AAC-LC ADTS フレーム** (channel_configuration = 1) */
export function silentMonoAdtsFrame(
  samplingFrequencyIndex: number,
  rawDataBlocks = 1,
): Uint8Array | null {
  return silentFrame(1, samplingFrequencyIndex, rawDataBlocks);
}

/** **無音のステレオ AAC-LC ADTS フレーム** (channel_configuration = 2) */
export function silentStereoAdtsFrame(
  samplingFrequencyIndex: number,
  rawDataBlocks = 1,
): Uint8Array | null {
  return silentFrame(2, samplingFrequencyIndex, rawDataBlocks);
}

/** 無音のモノラルの `raw_data_block` (LATM のフレームに埋める。ADTS ヘッダは無い) */
export function silentMonoRawBlock(
  samplingFrequencyIndex: number,
): Uint8Array | null {
  return validRate(samplingFrequencyIndex) ? MONO_RAW.slice() : null;
}

/** 無音のステレオの `raw_data_block` (LATM のフレームに埋める。ADTS ヘッダは無い) */
export function silentStereoRawBlock(
  samplingFrequencyIndex: number,
): Uint8Array | null {
  return validRate(samplingFrequencyIndex) ? STEREO_RAW.slice() : null;
}
