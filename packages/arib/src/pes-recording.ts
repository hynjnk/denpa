/**
 * **録画の TS から、選んだ音声の PES を取り出す。** ライブ・再生の `PesDemuxer` (`pes.ts`) を
 * そのまま使うと、AAC 以外の音声を選べず、PMT が変わったときに組み立てかけの PES を捨てる。
 * 録画では音声を ffmpeg の `0:a:<n>` と同じ並びで選び、PMT が変わっても続きを組み立てる。
 *
 * 音声のフレームを割るときの時刻も、録画の写しでは PES の PTS に合わせ直して端数を溜める
 * (`RecordingAdtsSplitter`)。ライブ・再生の `AdtsSplitter` (`pes.ts`) とは別に持つ。
 */

import { concatBytes, u16 } from "./bytes.js";
import {
  ADTS_RATES,
  type AdtsFrame,
  CLOCK,
  type Pes,
  parsePes,
  type Streams,
} from "./pes.js";
import {
  PACKET,
  packetPid,
  PacketStream,
  PID_PAT,
  pmtStreams,
  PmtTracker,
  STREAM_AAC,
} from "./psi.js";

/** PMT の stream_type。**放送の映像は MPEG-2、音声は ADTS の AAC** (ARIB STD-B32。AAC は psi.ts の `STREAM_AAC`) */
const STREAM_MPEG2 = 0x02;
/** PMT の音声の stream_type (MPEG-1・MPEG-2 の音声、ADTS と LATM の AAC)。ffmpeg が音声として開くもの */
const AUDIO_STREAM_TYPES: ReadonlySet<number> = new Set([
  0x03, 0x04, 0x0f, 0x11,
]);

/** PMT に挙がった音声の ES 1 本 (`stream_type` と PID) */
export interface AudioStream {
  type: number;
  pid: number;
}

/** 長さの分からない PES (映像) のバッファの最初の大きさ。1 コマの多くはこれに収まる */
const PES_START = 64 * 1024;

/**
 * 組み立てかけの PES。**1 つのバッファに続けてコピーする** (パケットごとにコピーして最後に繋ぐと、1 コマで 2 回コピーするうえ、
 * 184 バイトの切れ端を何百も作る)。足りなくなったら倍に広げる
 */
interface Partial {
  buffer: Uint8Array;
  size: number;
  /** 書いてある長さ (先頭の 6 バイトを含む)。0 なら次の PES の先頭まで */
  expected: number;
}

/**
 * **録画の TS から、PES を取り出す。** 音声を PMT の並びで選び、PMT が変わっても
 * 選んだ音声の PID が同じなら組み立てかけの PES を捨てない。
 *
 * 映像は長さ 0 (次の PES の先頭で終わりが分かる) なので 1 フレームぶん遅れて出るが、受け側が貯めるぶんに収まる。
 * 音声は長さが書いてあるので揃った時点で出す
 */
export class RecordingPesDemuxer {
  private readonly packets = new PacketStream();
  /** 絞ってあるので局は 1 つだけのはず。万一複数あっても先頭を採る */
  private readonly pmt = new PmtTracker();
  private readonly partial = new Map<number, Partial>();
  /** いま分かっている ES。**変わったら `feed` の戻り値 (`changed`) で知らせる** */
  streams: Streams = { video: null, audio: [] };
  /**
   * PMT に挙がった音声の ES。**AAC 以外も含め、`ffmpeg` の `0:a:<n>` と同じ並び**で持つ
   * (ライブの音声は `streams.audio` の AAC だけを数える)
   */
  pmtAudio: AudioStream[] = [];
  /** PMT が変わった回数 (最初に読んだときと、並びが変わったとき) */
  pmtChanges = 0;
  /** 選んだ音声の PID が変わった回数 (最初に決まったときは数えない) */
  audioPidChanges = 0;
  /** デコードする音声の PID。**選ばれた 1 本だけ**組み立てる (他は捨てる) */
  audioPid: number | null = null;
  /** 何本目の音声を取り出すか (`AudioTrack.stream`)。無ければ先頭の音声にする */
  audioIndex = 0;
  /** false は AAC だけ、true は PMT の音声 ES をすべて数える (`0:a:<n>` と同じ) */
  private audioAll = false;
  /** 音声を PID で固定する。null なら `audioIndex` で選ぶ */
  private fixedAudioPid: number | null = null;
  /** 選ぶ音声の stream_type。既定は ADTS の AAC (`0x0F`)。LATM (`0x11`) も選べる */
  private audioType = STREAM_AAC;
  /** PMT を待たず、この PID の音声だけを組み立てる (録画の途中から読むとき) */
  private direct = false;

  feed(chunk: Uint8Array): { pes: Pes[]; changed: boolean } {
    const out: Pes[] = [];
    let changed = false;
    for (const packet of this.packets.feed(chunk)) {
      // 誤りの印が立っているもの・スクランブルが残っているものは読まない
      if (packet[1]! & 0x80 || packet[3]! & 0xc0) continue;
      const pid = packetPid(packet);
      if (pid === PID_PAT || pid === this.pmt.pid) {
        if (!this.direct)
          for (const section of this.pmt.feed(packet, pid))
            changed = this.readPmt(section) || changed;
        continue;
      }
      if (pid === this.streams.video) this.collect(packet, pid, "video", out);
      else if (pid === this.audioPid) this.collect(packet, pid, "audio", out);
    }
    return { pes: out, changed };
  }

  /** 音声を選び直す。**組み立てかけのものは捨てる** (前の音声の続きになる) */
  selectAudio(index: number): void {
    this.audioIndex = index;
    this.selectAudioStreamMode(false, null, STREAM_AAC);
  }

  /**
   * PMT のすべての音声 ES を数えて `index` 本目を選ぶ (ffmpeg の `0:a:<index>` と同じ)。
   * 選んだものが `type` (既定は AAC `0x0F`) でなければ `audioPid` は null になる
   */
  selectAudioStream(index: number, type = STREAM_AAC): void {
    this.audioIndex = index;
    this.selectAudioStreamMode(true, null, type);
  }

  /** 音声を PMT の PID で固定する。PMT に `type` (既定は AAC `0x0F`) として無ければ `audioPid` は null になる */
  selectAudioPid(pid: number, type = STREAM_AAC): void {
    this.selectAudioStreamMode(true, pid, type);
  }

  private selectAudioStreamMode(
    all: boolean,
    fixedPid: number | null,
    type: number,
  ): void {
    this.audioAll = all;
    this.fixedAudioPid = fixedPid;
    this.audioType = type;
    this.applyAudio();
  }

  /** PMT を待たずに、この PID の音声だけを組み立てる (録画の途中から読むとき) */
  selectDirectAudio(pid: number): void {
    this.direct = true;
    this.audioPid = pid;
  }

  /** その PID の PES を組み立てかけのまま (書いてある長さに届いていない) か */
  hasPending(pid: number): boolean {
    return this.partial.has(pid);
  }

  /** 選んだ音声の組み立てかけの PES を、届いている範囲で仕上げて返す (録画の終端) */
  flushPendingAudio(): Pes[] {
    const out: Pes[] = [];
    if (this.audioPid !== null) this.finish(this.audioPid, "audio", out);
    return out;
  }

  private applyAudio(): void {
    let next: number | null;
    if (this.fixedAudioPid !== null) {
      const stream = this.pmtAudio.find(
        (audio) => audio.pid === this.fixedAudioPid,
      );
      next = stream?.type === this.audioType ? stream.pid : null;
    } else if (this.audioAll) {
      const stream = this.pmtAudio[this.audioIndex];
      next = stream?.type === this.audioType ? stream.pid : null;
    } else {
      next =
        this.streams.audio[this.audioIndex] ?? this.streams.audio[0] ?? null;
    }
    if (next !== this.audioPid && this.audioPid !== null) {
      this.audioPidChanges++;
      this.partial.delete(this.audioPid);
    }
    this.audioPid = next;
  }

  private readPmt(section: Uint8Array): boolean {
    let video: number | null = null;
    const audio: number[] = [];
    const all: AudioStream[] = [];
    for (const [type, pid] of pmtStreams(section)) {
      if (type === STREAM_MPEG2 && video === null) video = pid;
      if (AUDIO_STREAM_TYPES.has(type)) {
        all.push({ type, pid });
        if (type === STREAM_AAC) audio.push(pid);
      }
    }
    const recording = this.audioAll || this.fixedAudioPid !== null;
    const same =
      video === this.streams.video &&
      audio.length === this.streams.audio.length &&
      audio.every((pid, i) => pid === this.streams.audio[i]) &&
      (!recording ||
        (all.length === this.pmtAudio.length &&
          all.every(
            (stream, i) =>
              stream.type === this.pmtAudio[i]!.type &&
              stream.pid === this.pmtAudio[i]!.pid,
          )));
    if (same) return false;
    this.streams = { video, audio };
    this.pmtAudio = all;
    this.pmtChanges++;
    if (!this.audioAll && this.fixedAudioPid === null) {
      // 音声を選ぶ前は、前の PMT の続きを捨てる
      this.partial.clear();
      this.applyAudio();
      return true;
    }
    // 録画は、届いている途中の PES を捨てない (選んだ音声の PID が同じなら続きを組み立てる)。
    // 消えた PID の続きだけ捨てる
    const active = new Set<number>();
    if (video !== null) active.add(video);
    for (const stream of all) active.add(stream.pid);
    for (const pid of this.partial.keys())
      if (!active.has(pid)) this.partial.delete(pid);
    this.applyAudio();
    return true;
  }

  private collect(
    packet: Uint8Array,
    pid: number,
    kind: Pes["kind"],
    out: Pes[],
  ): void {
    const control = (packet[3]! >> 4) & 0x03;
    if (control === 0 || control === 2) return;
    let offset = 4;
    if (control === 3) offset += 1 + packet[4]!;
    if (offset >= PACKET) return;
    const payload = packet.subarray(offset);

    if (packet[1]! & 0x40) {
      // 次の PES の先頭が来た。**長さ 0 の PES (映像) はここで終わりが分かる**
      this.finish(pid, kind, out);
      const expected = payload.length >= 6 ? 6 + u16(payload, 4) : 0;
      const known = expected === 6 ? 0 : expected;
      // 長さが書いてあればちょうどの大きさ (音声はほぼこれ)、無ければ映像向けに大きめ
      const buffer = new Uint8Array(
        Math.max(known > 0 ? known : PES_START, payload.length),
      );
      // 溜めるものはコピーする。パケットは届いたチャンクの一部を指し、チャンクのバッファは使い回される (psi.ts の PacketStream)
      buffer.set(payload);
      this.partial.set(pid, { buffer, size: payload.length, expected: known });
    } else {
      const partial = this.partial.get(pid);
      // 先頭を見ていない続きは捨てる (途中から受け取った)
      if (partial === undefined) return;
      const end = partial.size + payload.length;
      if (end > partial.buffer.length) {
        const wider = new Uint8Array(Math.max(end, partial.buffer.length * 2));
        wider.set(partial.buffer.subarray(0, partial.size));
        partial.buffer = wider;
      }
      partial.buffer.set(payload, partial.size);
      partial.size = end;
    }
    const partial = this.partial.get(pid);
    if (
      partial !== undefined &&
      partial.expected > 0 &&
      partial.size >= partial.expected
    ) {
      this.finish(pid, kind, out);
    }
  }

  private finish(pid: number, kind: Pes["kind"], out: Pes[]): void {
    const partial = this.partial.get(pid);
    if (partial === undefined) return;
    this.partial.delete(pid);
    // 余りが大きければ詰めて返す。返したものはキューに積まれたり worker へ送られたりするので、
    // 広げたバッファの余り (最大で倍近く) まで抱えさせない
    const { buffer, size } = partial;
    const parsed = parsePes(
      size * 1.25 < buffer.length
        ? buffer.slice(0, size)
        : buffer.subarray(0, size),
    );
    if (parsed === null || parsed.data.length === 0) return;
    out.push({ pid, kind, ...parsed });
  }
}

/**
 * **AAC のサンプル数ぶんの 90kHz の時刻。** PES の PTS を基準にして、基準からの
 * サンプル数で丸めて出す (`anchorPts + round(samples * 90000 / sampleRate)`)。
 * フレームごとに端数を丸めて足すと、44.1 kHz や 22.05 kHz で長い録画の間にずれる
 */
export class AacFrameClock {
  private anchor: number | null = null;
  private samples = 0;
  private rate: number | null = null;

  /** 現在フレームの時刻をこの PTS に合わせ直す */
  setAnchor(pts: number): void {
    this.anchor = pts;
    this.samples = 0;
    this.rate = null;
  }

  /** いまのフレームの時刻。基準がまだ無ければ `null` */
  current(sampleRate: number): number | null {
    if (this.anchor === null) return null;
    if (this.rate !== null && this.rate !== sampleRate) {
      this.anchor += Math.round((this.samples * CLOCK) / this.rate);
      this.samples = 0;
    }
    this.rate = sampleRate;
    return this.anchor + Math.round((this.samples * CLOCK) / sampleRate);
  }

  /** サンプル数ぶん進める (飛ばしたフレームも数える) */
  step(samples = 1024): void {
    this.samples += samples;
  }

  reset(): void {
    this.anchor = null;
    this.samples = 0;
    this.rate = null;
  }
}

/**
 * **録画の PES の中身を ADTS のフレームに割る。** フレームは PES をまたぐことがあるので、余りは持ち越す。
 *
 * `exactClock` が true のときは、PES の PTS を基準にサンプル数で時刻を出し、この PES から始まる
 * 最初のフレームで PTS に合わせ直す (録画の写し用)。false のときはライブ・再生の `AdtsSplitter` と同じく
 * 1 フレームぶんの長さを足していく
 */
export class RecordingAdtsSplitter {
  private rest = new Uint8Array(0);
  private readonly clock = new AacFrameClock();
  /** 端数の丸めを貯めて時刻を出し、PES の PTS に合わせ直す (録画の写し用。既定はライブと同じ進め方) */
  private readonly exactClock: boolean;
  private next: number | null = null;

  constructor(options: { exactClock?: boolean } = {}) {
    this.exactClock = options.exactClock === true;
  }

  feed(data: Uint8Array, pts: number | null): AdtsFrame[] {
    const restLength = this.rest.length;
    // 端数から始まるフレームは前の PES の続きなので前の時刻のまま。
    // この PES から始まる最初のフレームだけ、この PES の PTS に合わせ直す (exactClock)
    let resync = this.exactClock && pts !== null && restLength > 0 ? pts : null;
    if (this.exactClock) {
      if (pts !== null && restLength === 0) this.clock.setAnchor(pts);
    } else if (pts !== null && restLength === 0) {
      this.next = pts;
    }
    const buffer = restLength === 0 ? data : concatBytes([this.rest, data]);
    const out: AdtsFrame[] = [];
    let at = 0;
    while (at + 7 <= buffer.length) {
      if (buffer[at] !== 0xff || (buffer[at + 1]! & 0xf6) !== 0xf0) {
        at++;
        continue;
      }
      const length =
        ((buffer[at + 3]! & 0x03) << 11) |
        (buffer[at + 4]! << 3) |
        (buffer[at + 5]! >> 5);
      if (length < 7) {
        at++;
        continue;
      }
      if (this.exactClock && resync !== null && at >= restLength) {
        this.clock.setAnchor(resync);
        resync = null;
      }
      if (at + length > buffer.length) break;
      const rate = ADTS_RATES[(buffer[at + 2]! >> 2) & 0x0f] ?? 48000;
      const channels = ((buffer[at + 2]! & 0x01) << 2) | (buffer[at + 3]! >> 6);
      const samples = this.exactClock
        ? 1024 * ((buffer[at + 6]! & 0x03) + 1)
        : 1024;
      const duration = Math.round((samples * CLOCK) / rate);
      const framePts = this.exactClock ? this.clock.current(rate) : this.next;
      if (framePts !== null) {
        out.push({
          data: buffer.slice(at, at + length),
          pts: framePts,
          sampleRate: rate,
          // 0 は「中身に書いてある」(PCE)。放送のデュアルモノはここに来るので、2 チャンネルとみなす
          channels: channels === 0 ? 2 : channels,
          duration,
        });
        if (this.exactClock) this.clock.step(samples);
        else this.next = framePts + duration;
      }
      at += length;
    }
    if (
      this.exactClock &&
      at < buffer.length &&
      resync !== null &&
      at >= restLength
    )
      this.clock.setAnchor(resync);
    this.rest = buffer.slice(at);
    if (this.rest.length > 8192) this.rest = new Uint8Array(0);
    if (pts !== null && this.rest.length === 0 && out.length === 0) {
      if (this.exactClock) this.clock.setAnchor(pts);
      else this.next = pts;
    }
    return out;
  }

  reset(): void {
    this.rest = new Uint8Array(0);
    this.next = null;
    this.clock.reset();
  }
}
