/** **音声だけの TS を扱う試験の共通の小道具。** */

import { concatBytes } from "@danything/arib/bytes";
import { RecordingPesDemuxer } from "@danything/arib/pes-recording";
import { packetize, patSection, programMap } from "@danything/arib/synth";
import { packetizePes, pes } from "@danything/arib/synth-av";

export const TEST_SERVICE = 1024;
export const TEST_PMT_PID = 0x1f0;

/** PTS の無い PES */
export function pesNoPts(streamId: number, data: Uint8Array): Uint8Array {
  const length = 3 + data.length;
  return Uint8Array.from([
    0,
    0,
    1,
    streamId,
    (length >> 8) & 0xff,
    length & 0xff,
    0x80,
    0x00,
    0x00,
    ...data,
  ]);
}

/** TS に書く PES 1 本 */
export interface InputPes {
  pid: number;
  /** PTS (90kHz)。null なら PTS の無い PES */
  pts: number | null;
  data: Uint8Array;
  /** PES の長さを実際のデータより大きくする (途中で切れた PES) */
  declaredExtra?: number;
  /** PES の stream_id。既定は 0xc0 (音声) */
  streamId?: number;
  /** 最初の TS パケットに載せる PCR */
  pcr?: number | null;
}

/** PAT と PMT、そのあとに PES を並べた TS */
export function buildTs(
  streams: readonly [number, number][],
  packets: readonly InputPes[],
  pcrPid = 0x1fff,
): Uint8Array {
  const counters = new Map<number, number>();
  const parts: Uint8Array[] = [
    packetize(0, patSection([[TEST_SERVICE, TEST_PMT_PID]])),
    packetize(
      TEST_PMT_PID,
      programMap(
        TEST_SERVICE,
        pcrPid,
        streams.map(([type, pid]) => [type, pid]),
      ),
    ),
  ];
  for (const input of packets) {
    const streamId = input.streamId ?? 0xc0;
    let body =
      input.pts === null
        ? pesNoPts(streamId, input.data)
        : pes(streamId, input.pts, input.data);
    if (input.declaredExtra !== undefined) {
      body = body.slice();
      const length = ((body[4]! << 8) | body[5]!) + input.declaredExtra;
      body[4] = (length >> 8) & 0xff;
      body[5] = length & 0xff;
    }
    const sent = packetizePes(
      input.pid,
      body,
      counters.get(input.pid) ?? 0,
      input.pcr ?? null,
    );
    counters.set(input.pid, sent.counter);
    parts.push(sent.packets);
  }
  return concatBytes(parts);
}

/** 書き出した音声だけの TS から、選んだ音声のストリームと PES を読む */
export function readPes(data: Uint8Array, audioIndex = 0) {
  const demuxer = new RecordingPesDemuxer();
  demuxer.audioIndex = audioIndex;
  const { pes: packets } = demuxer.feed(data);
  return { streams: demuxer.streams, packets };
}

export async function outputOf(path: string): Promise<Uint8Array> {
  return new Uint8Array(await Bun.file(path).arrayBuffer());
}

export interface ProbedStream {
  codec_type: string;
  codec_name?: string;
  channels?: number;
  tags?: { title?: string };
}

export function probeStreams(ffprobe: string, file: string): ProbedStream[] {
  const probed = Bun.spawnSync([
    ffprobe,
    "-v",
    "error",
    "-show_entries",
    "stream=codec_type,codec_name,channels:stream_tags=title",
    "-of",
    "json",
    file,
  ]);
  return (JSON.parse(probed.stdout.toString()) as { streams: ProbedStream[] })
    .streams;
}

export function packetTimes(
  ffprobe: string,
  file: string,
  stream: string,
): number[] {
  const probed = Bun.spawnSync([
    ffprobe,
    "-v",
    "error",
    "-select_streams",
    stream,
    "-show_entries",
    "packet=pts_time",
    "-of",
    "csv=p=0",
    file,
  ]);
  return probed.stdout
    .toString()
    .split("\n")
    .map((line) => line.trim().replace(/,$/, ""))
    .filter((line) => line !== "")
    .map(Number)
    .filter(Number.isFinite);
}
