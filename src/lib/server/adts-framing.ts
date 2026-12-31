/** 録画の PES の中の ADTS フレームを、先頭の途中からでも切れるようにする部品。 */
import { type AdtsHeader, parseAdtsHeader } from "@danything/arib/aac";

/** その位置の ADTS ヘッダを読む。同期が違う・ヘッダが壊れているなら invalid、届いていなければ incomplete */
export type HeaderCheck =
  | { kind: "ok"; header: AdtsHeader }
  | { kind: "incomplete" }
  | { kind: "invalid" };

export function checkHeader(buffer: Uint8Array, at: number): HeaderCheck {
  if (at >= buffer.length) return { kind: "incomplete" };
  if (buffer[at] !== 0xff) return { kind: "invalid" };
  if (buffer.length - at >= 2 && (buffer[at + 1]! & 0xf6) !== 0xf0)
    return { kind: "invalid" };
  if (buffer.length - at < 7) return { kind: "incomplete" };
  const protectionAbsent = (buffer[at + 1]! & 0x01) === 1;
  const blocks = (buffer[at + 6]! & 0x03) + 1;
  const headerLength = protectionAbsent
    ? 7
    : blocks === 1
      ? 9
      : 9 + 2 * (blocks - 1);
  if (buffer.length - at < headerLength) return { kind: "incomplete" };
  const header = parseAdtsHeader(buffer.subarray(at));
  if (header === null || header.profile === 3) return { kind: "invalid" };
  return { kind: "ok", header };
}

export type FrameRead =
  | { kind: "complete"; header: AdtsHeader; end: number }
  | { kind: "incomplete" };

/** 揃った位置のフレームを 1 つ読む。同期やヘッダが壊れていれば `UnsupportedStream` */
export function readAlignedFrame(buffer: Uint8Array, at: number): FrameRead {
  if (buffer.length - at < 7) return { kind: "incomplete" };
  if (buffer[at] !== 0xff || (buffer[at + 1]! & 0xf6) !== 0xf0)
    throw new UnsupportedStream("sync");
  const protectionAbsent = (buffer[at + 1]! & 0x01) === 1;
  const blocks = (buffer[at + 6]! & 0x03) + 1;
  const headerLength = protectionAbsent
    ? 7
    : blocks === 1
      ? 9
      : 9 + 2 * (blocks - 1);
  if (buffer.length - at < headerLength) return { kind: "incomplete" };
  const header = parseAdtsHeader(buffer.subarray(at));
  if (header === null || header.profile === 3)
    throw new UnsupportedStream("header");
  if (header.frameLength > buffer.length - at) return { kind: "incomplete" };
  return { kind: "complete", header, end: at + header.frameLength };
}

/** 先頭にある途中のフレームを捨てて、ヘッダが読めて全体が揃った最初の ADTS フレームを探す */
export type AlignmentScan =
  { kind: "found"; at: number } | { kind: "pending"; at: number };

/**
 * 見つけた候補の終端位置に、次のフレームヘッダがあるときだけ確定する。
 * 次のフレームヘッダの ID とプロファイルが候補と同じときだけ確定する。
 * 終端では、後ろに続くフレームが無い 1 つのフレームも確定する
 */
export function findFrameStart(
  buffer: Uint8Array,
  from: number,
  eof: boolean,
): AlignmentScan {
  let pending = -1;
  const keepPending = (at: number): void => {
    if (pending < 0) pending = at;
  };
  for (let at = from; at < buffer.length; at++) {
    const header = checkHeader(buffer, at);
    if (header.kind === "incomplete") {
      keepPending(at);
      continue;
    }
    if (header.kind === "invalid") continue;
    const next = at + header.header.frameLength;
    if (next > buffer.length) {
      keepPending(at);
      continue;
    }
    if (next === buffer.length) {
      if (eof) return { kind: "found", at };
      keepPending(at);
      continue;
    }
    const nextHeader = checkHeader(buffer, next);
    if (
      nextHeader.kind === "ok" &&
      header.header.id === nextHeader.header.id &&
      header.header.profile === nextHeader.header.profile
    )
      return { kind: "found", at };
    if (nextHeader.kind === "incomplete") {
      if (eof) return { kind: "found", at };
      keepPending(at);
      continue;
    }
  }
  return { kind: "pending", at: pending >= 0 ? pending : buffer.length };
}

/** 途中で切れたフレームのヘッダだけを読む (CRC や position は 0 で埋める) */
export function truncatedHeader(data: Uint8Array): AdtsHeader | null {
  const padded = new Uint8Array(Math.max(15, data.length));
  padded.set(data);
  const header = parseAdtsHeader(padded);
  if (
    header === null ||
    header.profile === 3 ||
    header.frameLength <= data.length
  )
    return null;
  return header;
}

/** 録画の ADTS の並びが壊れている・対応しないときの理由 */
export class UnsupportedStream extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
