/** **AAC の試験で使う共通の素材と小道具。** */

import { makeAdtsFrame, parseAdtsHeader } from "./aac.js";
import { fromBase64 } from "./bytes.js";
import { Bits } from "./synth-av.js";

export const DUAL_ADTS = fromBase64(
  "//FMACef/AFSVJnI8TkU99fM+848+Oe/uu5clwtbckiRFjr7evtZ8e5vGo+F9R1HUgEhM9Or9qCSuauYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBkSKU2bllRIkUsssssssssssssssssssssssAEAEAEIVqENWqtaoQAQhWtRFFFEiKIiJCEACKKKKKKIiiiQgARRRRRRRRAKoqTURAtFKqsnj615uX/TXxdxJbJOm5rIgM7Ozs7Ozs7Ozzbpv6qPhfUdTO2E1c1czs7CaqbgAEnZwMTEJGdnYGBgYGBgYGBgYGBgZEillNm5ZZZZZZZZZZZZZZZZZZZZZdVQatVQatVQatWrVq1atWrVq1atWrVUBq1atUBq1atWrVq1aq1Bq1atWrVq1atVQatWrVq1atWrVqrCB//xTAAVH/wBSo/e0pFgbTEYfe+J+2tdL4FeaFo6yz3+PIcdCSIXGa+KDv/Ny9k9o2DYCI6F9kWLVP+x1TuaZwpeTZp4cJ9RWvgpz4JQClv1P5IJgTATAKlH7iYLIWxskYItn37+PPt/GHtfsJKS2ZrV/lA2ZmcUI2feMiaw3igEAYUBhDOXsbuGf0Gr6iMsXWN++g1fFP9Iq1/lA7MNa/qvh1QBBAYUHP/xTAAhv/wBKvStzDIwyZN/6/jhen7P88ul3ayXJJLRKaoKUZT1PUWY8NwVGl8fA8q7q+zd1aOpqmnUrIXbGM8zyKDLXGPUPaVL+19d4txXyYOJszYzMiff30D4+Mw9/fQMnw2Pf30MX8YniH8QKfxH8BEZCgXAXAXAe+BUXAvIpGIUAKhcAKBcRCAAJh6TFszGkKFGQdG/+nt4fi19+/1ftdl3Ja5IkXQJ68MMMMO1XNc3MX271r8EMM1TWn5eeWMzM3mxmZCd3d3EDZmZjKeP/n6uCgoKacFBTTigo640FNMX8YniH8QKfxH8BhJeIDL/AphFgJeICWARJeIrhJe8RAqFgAqFgJYCsRYH",
);

/** 分けたあとの主音声のフレーム (参照の分け方) */

export const MAIN_ADTS = fromBase64(
  "//FMQBPf/AFSVJnI8TkU99fM+848+Oe/uu5clwtbckiRFjr7evtZ8e5vGo+F9R1HUgEhM9Or9qCSuauYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBkSKU2bllRIkUsssssssssssssssssssssssAEAEAEIVqENWqtaoQAQhWtRFFFEiKIiJCEACKKKKKKIiiiQgARRRRRRRRf/8UxACv/8AUqP3tKRYG0xGH3viftrXS+BXmhaOss9/jyHHQkiFxmvig7/zcvZPaNg2AiOhfZFi1T/sdU7mmcKXk2aeHCfUVr4Kc+CUApb9T+SCYEwE3D/8UxAEZ/8ASr0rcwyMMmTf+v44Xp+z/PLpd2slySS0SmqClGU9T1FmPDcFRpfHwPKu6vs3dWjqapp1KyF2xjPM8igy1xj1D2lS/tfXeLcV8mDibM2MzIn399A+PjMPf30DJ8Nj399DF/GJ4h/ECn8R/ARGQoFwFwFwHvgVFwLyKRiFACoXACgXEQgHA==",
);

/** 分けたあとの副音声のフレーム (参照の分け方) */

export const SUB_ADTS = fromBase64(
  "//FMQBTf/AFUVJqIgWilVWTx9a83L/pr4u4ktknTc1kQGdnZ2dnZ2dnZ5t039VHwvqOpnbCauauZ2dhNVNwACTs4GJiEjOzsDAwMDAwMDAwMDAwMiRSymzcsssssssssssssssssssssuqoNWqoNWqoNWrVq1atWrVq1atWrVqqA1atWqA1atWrVq1atVag1atWrVq1atWqoNWrVq1atWrVq1VhA4P/xTEALP/wBUo/cTBZC2NkjBFs+/fx59v4w9r9hJSWzNav8oGzMzihGz7xkTWG8UAgDCgMIZy9jdwz+g1fURli6xv30Gr4p/pFWv8oHZhrX9V8OqAIIDCg4//FMQBE//AEw9Ji2ZjSFCjIOjf/T28Pxa+/f6v2uy7ktckSLoE9eGGGGHarmubmL7d61+CGGaprT8vPLGZmbzYzMhO7u7iBszMxlPH/z9XBQUFNOCgppxQUdcaCmmL+MTxD+IFP4j+AwkvEBl/gUwiwEvEBLAIkvEVwkveIgVCwAVCwEsBWIsDg=",
);

/** ADTS の並びを 1 フレームずつに切る */
export function splitAdtsFrames(data: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at < data.length;) {
    const header = parseAdtsHeader(data.subarray(at));
    if (header === null) throw new Error(`ADTS を読めない位置: ${at}`);
    out.push(data.subarray(at, at + header.frameLength));
    at += header.frameLength;
  }
  return out;
}

/** ADTS のヘッダを除いた中身 */
export function stripAdts(frame: Uint8Array): Uint8Array {
  const header = parseAdtsHeader(frame);
  if (header === null) throw new Error("ADTS を読めない");
  return frame.slice(header.headerLength);
}

/** `protection_absent = 0` の 9 バイトのヘッダにする (CRC の 2 バイトをヘッダのあとに挟む) */
export function withCrc(frame: Uint8Array): Uint8Array {
  const length = frame.length + 2;
  const out = new Uint8Array(length);
  out.set(frame.subarray(0, 7));
  out[1] = out[1]! & ~0x01;
  out[3] = (out[3]! & 0xfc) | ((length >> 11) & 0x03);
  out[4] = (length >> 3) & 0xff;
  out[5] = (out[5]! & 0x1f) | ((length & 0x07) << 5);
  out[7] = 0xaa;
  out[8] = 0x55;
  out.set(frame.subarray(7), 9);
  return out;
}

/** channel_configuration = 0 の M/S を含む CPE の raw_data_block */
export function msCpeRaw(): Uint8Array {
  const bits = new Bits();
  bits.put(1, 3).put(0, 4).put(1, 1); // CPE・tag・common_window
  bits.put(0, 1).put(0, 2).put(0, 1).put(0, 6).put(0, 1); // ics_info
  bits.put(2, 2); // ms_mask_present = 2
  for (let ch = 0; ch < 2; ch++) bits.put(100, 8).put(0, 3);
  bits.put(7, 3);
  return bits.bytes();
}

/** channel_configuration = 0 の M/S を含む CPE (ヘッダを 2 に直して 1 本で写す) */
export function msCpeAdts(samplingFrequencyIndex = 3): Uint8Array {
  return makeAdtsFrame(msCpeRaw(), {
    profile: 1,
    samplingFrequencyIndex,
    channelConfiguration: 0,
  })!;
}

/** デュアルモノ用の AudioSpecificConfig (PCE の front SCE 2 つ) */
export function dualMonoAsc(samplingFrequencyIndex = 3): Uint8Array {
  const bits = new Bits();
  bits.put(2, 5).put(samplingFrequencyIndex, 4).put(0, 4);
  bits.put(0, 1).put(0, 1).put(0, 1);
  bits.put(0, 4).put(1, 2).put(samplingFrequencyIndex, 4);
  bits.put(2, 4).put(0, 4).put(0, 4).put(0, 2).put(0, 3).put(0, 4);
  bits.put(0, 1).put(0, 1).put(0, 1);
  for (let i = 0; i < 2; i++) bits.put(0, 1).put(i, 4);
  bits.align();
  bits.put(0, 8);
  return bits.bytes();
}

/** frameLengthFlag = 1 (960 サンプル) の AudioSpecificConfig */
export function frameLengthAsc(sfi = 3): Uint8Array {
  const bits = new Bits();
  bits.put(2, 5).put(sfi, 4).put(2, 4).put(1, 1).put(0, 1).put(0, 1);
  return bits.bytes();
}

/** SBR を明示した AudioSpecificConfig (audioObjectType 5) */
export function explicitSbrAsc(sfi = 3): Uint8Array {
  const bits = new Bits();
  bits.put(5, 5).put(sfi, 4).put(2, 4).put(sfi, 4).put(2, 5);
  bits.put(0, 1).put(0, 1).put(0, 1);
  return bits.bytes();
}
