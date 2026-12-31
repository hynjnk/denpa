import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { concatBytes } from "@danything/arib/bytes";
import {
  DUAL_ADTS as DUAL,
  splitAdtsFrames,
} from "@danything/arib/audio-test-fixtures";
import { WRAP } from "@danything/arib/pes";
import { PACKET, packetPid, PID_PAT } from "@danything/arib/psi";
import { packetize, patSection, programMap } from "@danything/arib/synth";
import {
  AUDIO_TICKS,
  FRAME_TICKS,
  mpeg2Frame,
  packetizePes,
  pes,
  silentAac,
} from "@danything/arib/synth-av";

import { config } from "./config";
import {
  AUDIO_MIN_PES,
  type AudioEs,
  findLateAudio,
  type LateAudio,
  lateAudio,
  lateOffset,
  prepareLateAudio,
  type PreparedLateAudio,
  scanAudioEs,
  sinceStart,
  usableAudio,
} from "./late-audio";

const SERVICE = 1024;
const PMT_PID = 0x1f0;
const VIDEO_PID = 0x100;
const MAIN_PID = 0x110;
const SUB_PID = 0x111;
/** 時刻の始まり (90kHz)。放送の PTS は 0 から始まらない */
const BASE = 10 * 90_000;

const dir = mkdtempSync(join(tmpdir(), "denpa-late-audio-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;

/**
 * **途中から副音声が始まる録画** (偽の TS)。映像 (MPEG-2) と主音声 (AAC) は先頭から、副音声は `subFrom` 秒から。
 * 副音声が始まるときに PMT を作り直して ES を足す (バージョンを上げる)。PAT と PMT は 3 コマ (約 100 ms) ごと
 */
function recording(
  seconds: number,
  subFrom: number,
  /** 副音声の PES を、中身が ADTS ではない壊れたものにして、この数だけ送る (#3618)。0 なら PMT に挙げるだけ */
  broken?: number,
): Uint8Array {
  const counters = new Map<number, number>();
  const out: Uint8Array[] = [];
  const put = (pid: number, data: Uint8Array, pcr: number | null = null) => {
    const { packets, counter } = packetizePes(
      pid,
      data,
      counters.get(pid) ?? 0,
      pcr,
    );
    counters.set(pid, counter);
    out.push(packets);
  };
  const audio = (tag: number): number[] => [0x52, 0x01, tag];
  const frames = Math.round((seconds * 90_000) / FRAME_TICKS);
  let mainAt = 0;
  let subAt = Math.round((subFrom * 90_000) / AUDIO_TICKS) * AUDIO_TICKS;
  let left = broken ?? Number.POSITIVE_INFINITY;
  for (let n = 0; n < frames; n++) {
    const at = n * FRAME_TICKS;
    const withSub = at >= subFrom * 90_000;
    if (n % 3 === 0) {
      out.push(packetize(PID_PAT, patSection([[SERVICE, PMT_PID]])));
      out.push(
        packetize(
          PMT_PID,
          programMap(SERVICE, VIDEO_PID, [
            [0x02, VIDEO_PID],
            [0x0f, MAIN_PID, audio(0x10)],
            ...(withSub
              ? [[0x0f, SUB_PID, audio(0x11)] as [number, number, number[]]]
              : []),
          ]),
        ),
      );
    }
    put(VIDEO_PID, pes(0xe0, BASE + at, mpeg2Frame(n)), BASE + at - 9_000);
    for (; mainAt <= at; mainAt += AUDIO_TICKS)
      put(MAIN_PID, pes(0xc0, BASE + mainAt, silentAac()));
    if (withSub)
      for (; subAt <= at && left > 0; subAt += AUDIO_TICKS, left--)
        put(
          SUB_PID,
          pes(
            0xc0,
            BASE + subAt,
            broken === undefined ? silentAac() : new Uint8Array(32).fill(0x5a),
          ),
        );
  }
  return concatBytes(out);
}

function es(overrides: Partial<AudioEs>): AudioEs {
  return {
    pid: SUB_PID,
    index: 1,
    tags: [0x10, 0x11],
    resume: 0,
    first: BASE,
    last: BASE,
    pes: AUDIO_MIN_PES,
    ...overrides,
  };
}

describe("録画全体から音声の ES を探す", () => {
  test("途中で PMT に足された副音声も、現れた位置と時刻が分かる", async () => {
    const path = join(dir, "scan.ts");
    const data = recording(4, 2);
    writeFileSync(path, data);
    const { found, empty } = await scanAudioEs(path);

    expect(empty).toEqual([]);
    expect(found.map((e) => [e.pid, e.index])).toEqual([
      [MAIN_PID, 0],
      [SUB_PID, 1],
    ]);
    const [main, sub] = found as [AudioEs, AudioEs];
    expect(main.first).toBe(BASE);
    expect(main.resume).toBe(0);
    expect(sub.tags).toEqual([0x10, 0x11]);
    // 副音声の 1 フレーム目は 2 秒に近い AAC のフレームの切れ目
    expect(Math.abs(sub.first - (BASE + 2 * 90_000))).toBeLessThan(AUDIO_TICKS);
    expect(sub.last).toBeGreaterThan(sub.first);
    // 読み始める位置は PAT のパケット。そこから先に副音声の最初のパケットがある
    expect(packetPid(data.subarray(sub.resume, sub.resume + PACKET))).toBe(
      PID_PAT,
    );
    let firstSub = -1;
    for (let at = 0; at < data.length; at += PACKET)
      if (packetPid(data.subarray(at, at + PACKET)) === SUB_PID) {
        firstSub = at;
        break;
      }
    expect(sub.resume).toBeGreaterThan(0);
    expect(sub.resume).toBeLessThan(firstSub);
  });

  test("188 バイトの並びでなければ何も見つけない", async () => {
    const path = join(dir, "noise.ts");
    writeFileSync(path, new Uint8Array(PACKET * 10).fill(0x11));
    expect(await scanAudioEs(path)).toEqual({ found: [], empty: [] });
  });

  test("PMT に挙がっているのに中身の無い ES (壊れたパケットが少しだけ来る) を返す (#3618)", async () => {
    const path = join(dir, "empty.ts");
    writeFileSync(path, recording(4, 0, 3));
    const { found, empty } = await scanAudioEs(path);
    expect(empty).toEqual([SUB_PID]);
    // PES は来ているので現れた位置は分かるが、数が足りない
    expect(found.find((e) => e.pid === SUB_PID)?.pes).toBe(3);
    expect(found.find((e) => e.pid === MAIN_PID)!.pes).toBeGreaterThan(
      AUDIO_MIN_PES,
    );
  });

  test("PES が 1 つも来ない ES も、中身の無い ES として返す (#3618)", async () => {
    const path = join(dir, "none.ts");
    writeFileSync(path, recording(4, 0, 0));
    const { found, empty } = await scanAudioEs(path);
    expect(empty).toEqual([SUB_PID]);
    expect(found.map((e) => e.pid)).toEqual([MAIN_PID]);
  });

  test("中身が ADTS のヘッダで始まらない PES も数える (#3618)", async () => {
    const path = join(dir, "unaligned.ts");
    // 副音声の PES はどれも ADTS のヘッダで始まらないが、主音声と同じ数だけ来る
    writeFileSync(path, recording(4, 0, Number.POSITIVE_INFINITY));
    const { found, empty } = await scanAudioEs(path);
    expect(empty).toEqual([]);
    expect(found.find((e) => e.pid === SUB_PID)!.pes).toBeGreaterThan(
      AUDIO_MIN_PES,
    );
  });

  test("読むバイト数を絞ると、その範囲だけで中身を数える", async () => {
    const path = join(dir, "head.ts");
    const data = recording(4, 0);
    writeFileSync(path, data);
    const whole = await scanAudioEs(path);
    const head = await scanAudioEs(
      path,
      undefined,
      Math.floor(data.length / 10),
    );
    expect(whole.empty).toEqual([]);
    expect(head.empty).toEqual([MAIN_PID, SUB_PID]);
    expect(head.found[0]!.pes).toBeLessThan(whole.found[0]!.pes);
  });

  test("中身が 1 秒ぶんに届かない ES も、中身の無い ES とみなす", async () => {
    const path = join(dir, "short.ts");
    // 副音声は最後の 0.5 秒だけ (AAC 約 23 フレーム)
    writeFileSync(path, recording(4, 3.5));
    const { found, empty } = await scanAudioEs(path);
    expect(found.find((e) => e.pid === SUB_PID)!.pes).toBeLessThan(
      AUDIO_MIN_PES,
    );
    expect(empty).toEqual([SUB_PID]);
  });
});

describe("エンコードする ffmpeg に渡す音声", () => {
  const live = [
    { index: 0, pid: MAIN_PID },
    { index: 1, pid: SUB_PID },
  ];

  test("先頭の探りで中身があっても、録画全体で中身の無い ES は外す", () => {
    expect(usableAudio(live, { found: [], empty: [SUB_PID] })).toEqual([
      { index: 0, pid: MAIN_PID },
    ]);
  });

  test("PID が分からない音声と、録画全体を読めなかったときは先頭の探りのまま", () => {
    expect(usableAudio(live, { found: [], empty: [] })).toEqual(live);
    expect(
      usableAudio([{ index: 0, pid: null }], {
        found: [],
        empty: [MAIN_PID],
      }),
    ).toEqual([{ index: 0, pid: null }]);
  });

  test("全部が中身の無い ES なら空 (音声なしでエンコードする)", () => {
    expect(
      usableAudio(live, { found: [], empty: [MAIN_PID, SUB_PID] }),
    ).toEqual([]);
  });
});

describe("足す ES を選ぶ", () => {
  const span = { formatStart: BASE / 90_000, programStart: 0, programEnd: 60 };

  test("先頭の探りで中身のあった ES は足さない", () => {
    const found = [
      es({ pid: MAIN_PID, index: 0 }),
      es({ first: BASE + 90_000 * 30 }),
    ];
    expect(lateAudio(found, [MAIN_PID], span).map((e) => e.pid)).toEqual([
      SUB_PID,
    ]);
    expect(lateAudio(found, [MAIN_PID, SUB_PID], span)).toEqual([]);
  });

  test("番組が終わってから現れる ES (次の番組の副音声) は足さない", () => {
    const next = es({ first: BASE + 90_000 * 61, last: BASE + 90_000 * 70 });
    expect(lateAudio([next], [MAIN_PID], span)).toEqual([]);
  });

  test("番組が始まる前に消えた ES (前の番組の副音声) は足さない", () => {
    const before = es({ first: BASE, last: BASE + 90_000 * 5 });
    expect(
      lateAudio([before], [MAIN_PID], { ...span, programStart: 10 }),
    ).toEqual([]);
  });

  test("録画全体で中身が 1 秒ぶんに届かない ES は足さない", () => {
    const hollow = es({
      first: BASE + 90_000 * 30,
      pes: AUDIO_MIN_PES - 1,
    });
    expect(lateAudio([hollow], [MAIN_PID], span)).toEqual([]);
  });

  test("録画の先頭の時刻が分からなければ足さない", () => {
    expect(
      lateAudio([es({})], [MAIN_PID], { ...span, formatStart: NaN }),
    ).toEqual([]);
  });

  test("録画の途中で PTS が 1 周しても、先頭より後ろとして数える", () => {
    const start = (WRAP - 90_000 * 10) / 90_000;
    expect(sinceStart(90_000 * 5, start)).toBeCloseTo(15, 6);
    expect(sinceStart(WRAP - 90_000 * 4, start)).toBeCloseTo(6, 6);
  });
});

describe("足すときのずらし幅", () => {
  test("本編の 0 秒 (録画の先頭から skip 秒) に合わせる", () => {
    expect(lateOffset(es({ first: BASE + 90_000 }), 10, 0.5)).toBeCloseTo(
      -10.5,
      6,
    );
  });

  test("録画の先頭より後で 1 周していたら 1 周を足す", () => {
    const start = (WRAP - 90_000 * 10) / 90_000;
    expect(lateOffset(es({ first: 90_000 * 5 }), start, 0)).toBeCloseTo(
      WRAP / 90_000 - start,
      6,
    );
  });
});

describe("途中から現れる音声を探す", () => {
  const audios = [
    { componentType: 3, componentTag: 0x10, text: "主音声" },
    { componentType: 9, componentTag: 0x11, text: "副音声" },
  ];
  const path = join(dir, "find.ts");
  writeFileSync(path, recording(4, 2));
  const options = {
    formatStart: BASE / 90_000,
    programStart: 0,
    programEnd: 4,
    audios,
  };

  test("名前とチャンネル数は部品タグで番組表と突き合わせる", async () => {
    const found = findLateAudio(await scanAudioEs(path), {
      ...options,
      live: [{ index: 0, pid: MAIN_PID }],
    });
    expect(found.map((f) => [f.es.pid, f.title, f.channels])).toEqual([
      [SUB_PID, "副音声", 6],
    ]);
  });

  test("デュアルモノの音声は主音声と副音声の 2 本の名前になり、dualMono を立てる", async () => {
    const found = findLateAudio(await scanAudioEs(path), {
      ...options,
      live: [{ index: 0, pid: MAIN_PID }],
      audios: [
        { componentType: 3, componentTag: 0x10, text: "主音声" },
        {
          componentType: 2,
          componentTag: 0x11,
          langs: ["jpn", "eng"],
        },
      ],
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      title: "音声 2 主音声 (日本語)",
      dualMono: true,
      dualTitles: ["音声 2 主音声 (日本語)", "音声 2 副音声 (英語)"],
      channels: undefined,
    });
  });

  test("先頭の探りで PID が読めなければ探さない", async () => {
    const scan = await scanAudioEs(path);
    expect(
      findLateAudio(scan, {
        ...options,
        live: [{ index: 0, pid: null }],
      }),
    ).toEqual([]);
  });

  test("先頭で中身が足りずにエンコードから外した音声も、あとで中身が来ていれば足す", async () => {
    // 主音声を外した (エンコードする ffmpeg が使う音声が無い) ときも、録画全体で中身のある ES を探す
    const found = findLateAudio(await scanAudioEs(path), {
      ...options,
      live: [],
    });
    expect(found.map((f) => f.es.pid)).toEqual([MAIN_PID, SUB_PID]);
  });

  test("中身の無い副音声は足さない", async () => {
    const hollow = join(dir, "find-empty.ts");
    writeFileSync(hollow, recording(4, 2, 3));
    expect(
      findLateAudio(await scanAudioEs(hollow), {
        ...options,
        live: [{ index: 0, pid: MAIN_PID }],
      }),
    ).toEqual([]);
  });
});

/** 音声 1 本だけの TS (途中から現れる音声を写す試験用) */
function lateSource(data: Uint8Array, t0: number): string {
  const path = join(dir, `late-source-${files++}.ts`);
  const sent = packetizePes(SUB_PID, pes(0xc0, t0, data), 0);
  const parts = [
    packetize(PID_PAT, patSection([[SERVICE, PMT_PID]])),
    packetize(PMT_PID, programMap(SERVICE, 0x1fff, [[0x0f, SUB_PID]])),
    sent.packets,
  ];
  writeFileSync(path, concatBytes(parts));
  return path;
}

async function prepareLateFrom(
  source: string,
  dualMono: boolean,
  title = "音声 2 主音声 (日本語)",
): Promise<PreparedLateAudio | null> {
  const es = (await scanAudioEs(source)).found.find(
    (audio) => audio.pid === SUB_PID,
  );
  if (es === undefined) throw new Error("対象の音声が見つからない");
  const late: LateAudio = {
    es,
    title,
    dualTitles: ["音声 2 主音声 (日本語)", "音声 2 副音声 (英語)"],
    dualMono,
    channels: undefined,
  };
  return prepareLateAudio(late, {
    source,
    output: `${source}.out.mka`,
    offset: 0,
  });
}

describe("途中から現れる音声を写して本編に足す形式にする", () => {
  test("デュアルモノは 2 本のモノラルトラックに分け、reencodeFailed は false", async () => {
    const frames = splitAdtsFrames(DUAL).slice(0, 2);
    const source = lateSource(concatBytes(frames), BASE);
    const prepared = await prepareLateFrom(source, true);
    expect(prepared).toEqual({
      path: `${source}.out.mka`,
      reencodeFailed: false,
      replacedAll: false,
      tracks: [
        {
          path: `${source}.out.mka`,
          stream: 0,
          title: "音声 2 主音声 (日本語)",
          language: "jpn",
        },
        {
          path: `${source}.out.mka`,
          stream: 1,
          title: "音声 2 副音声 (英語)",
          language: "und",
        },
      ],
    });
  });

  test("1 本のトラックのときは stream と言語を付けない", async () => {
    const source = lateSource(silentAac(), BASE);
    const prepared = await prepareLateFrom(source, false, "副音声");
    expect(prepared).toEqual({
      path: `${source}.out.mka`,
      reencodeFailed: false,
      replacedAll: false,
      tracks: [{ path: `${source}.out.mka`, title: "副音声" }],
    });
  });

  test("ステレオ区間のモノラルへの再エンコードに失敗すると reencodeFailed を立てる", async () => {
    const dual = splitAdtsFrames(DUAL);
    const source = lateSource(
      concatBytes([dual[0]!, silentAac(), dual[1]!]),
      BASE,
    );
    const saved = config.ffmpeg;
    config.ffmpeg = "/no/such/ffmpeg";
    try {
      const prepared = await prepareLateFrom(source, true);
      expect(prepared?.reencodeFailed).toBe(true);
      expect(prepared?.tracks).toHaveLength(2);
    } finally {
      config.ffmpeg = saved;
    }
  });

  test("壊れた 1 フレームを無音に置き換えても reencodeFailed は false", async () => {
    const good = splitAdtsFrames(DUAL)[0]!;
    const broken = new Uint8Array(good);
    broken.fill(0, 7);
    const source = lateSource(concatBytes([good, broken]), BASE);
    const prepared = await prepareLateFrom(source, true);
    expect(prepared?.reencodeFailed).toBe(false);
    expect(prepared?.replacedAll).toBe(false);
    expect(prepared?.tracks).toHaveLength(2);
  });

  test("書いたフレームがすべて無音への置き換えなら replacedAll を立てる", async () => {
    const broken = new Uint8Array(splitAdtsFrames(DUAL)[0]!);
    broken.fill(0xff, 7);
    const source = lateSource(broken, BASE);
    const prepared = await prepareLateFrom(source, true);
    expect(prepared).toMatchObject({
      reencodeFailed: false,
      replacedAll: true,
    });
    expect(prepared?.tracks).toHaveLength(2);
  });
});
