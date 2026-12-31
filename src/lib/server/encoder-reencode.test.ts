import { afterEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { makeAdtsFrame } from "@danything/arib/aac";
import { concatBytes } from "@danything/arib/bytes";
import { packetize, patSection, programMap } from "@danything/arib/synth";
import { Bits, silentAac } from "@danything/arib/synth-av";
import { eq, sql } from "drizzle-orm";

import { buildTs, type InputPes } from "./audio-test-support";

/**
 * **再エンコードは出来上がってから前のものと置き換える** (`encoder.runJob`、#3238)。偽 ffmpeg (`tests/fake/ffmpeg.sh`) で通す。
 * 失敗・元の TS が見つからないときは、前のエンコード済みと録画の行をそのまま残す
 */
const root = mkdtempSync(join(tmpdir(), "denpa-reencode-"));
const failFile = join(root, "fail");
/** 置いてあれば、偽 ffmpeg は何も出さずに失敗する */
const silentFile = join(root, "silent");
/** 置いてあれば、偽 ffmpeg はエンコードするときに進み具合を 1 回だけ出し、自分の PID をここに書いて動き続ける */
const hangFile = join(root, "hang");
/** 置いてあれば、偽 ffmpeg は音声やチャプターを書き足す ffmpeg (-copyts で呼ぶ) に失敗する */
const mergeFailFile = join(root, "merge-fail");
/** 偽 ffmpeg が受けたエンコードの引数 */
const encodeArgsFile = join(root, "encode-args");
/*
 * 偽 ffmpeg に失敗の目印 (`FAKE_FFMPEG_FAIL_FILE`) を渡す包み。Bun.spawn は、テストの中で足した `process.env` を子に渡さない
 */
const ffmpeg = join(root, "ffmpeg.sh");
writeFileSync(
  ffmpeg,
  `#!/bin/sh\n[ -f '${silentFile}' ] && exit 1\nif [ -f '${mergeFailFile}' ]; then case "$*" in *-copyts*) exit 1;; esac; fi\nif [ -f '${hangFile}' ]; then case "$*" in *.encoding*) echo $$ > '${hangFile}'; printf 'frame=1\\nprogress=continue\\n' >&3; exec sleep 600;; esac; fi\nFAKE_FFMPEG_ENCODE_ARGS_FILE='${encodeArgsFile}' FAKE_FFMPEG_FAIL_FILE='${failFile}' exec '${join(process.cwd(), "tests/fake/ffmpeg.sh")}' "$@"\n`,
  { mode: 0o755 },
);
const { config } = await import("./config");
config.dbPath = join(root, "denpa.db");
config.cmLogoDir = join(root, "logos");
config.rawDir = join(root, "raw");
config.encodedDir = join(root, "encoded");
config.ffmpeg = ffmpeg;
config.ffprobe = join(root, "no-ffprobe");
mkdirSync(config.rawDir, { recursive: true });

const { orm } = await import("./db");
const { encodeJobs, recordings } = await import("./schema");
const { enqueue, pump } = await import("./encoder");
const { encodedPath } = await import("./library");
const { sidecarPaths } = await import("./metadata");
const { saveSettings } = await import("./settings");

const now = Date.now();
const ts = join(config.rawDir, "番組-1.m2ts");
const name = {
  id: 1,
  series: "番組",
  subtitle: "",
  start_at: now,
};
const av1 = encodedPath(name, "av1");
const h264 = encodedPath(name, "h264");
const PREVIOUS = "前のエンコード済み";

/** TS の null パケット (中身は読まない。偽 ffmpeg が読んだことにする) */
function writeTs(): void {
  const packet = new Uint8Array(188);
  packet[0] = 0x47;
  packet[1] = 0x1f;
  packet[2] = 0xff;
  packet[3] = 0x10;
  writeFileSync(
    ts,
    Buffer.concat(Array.from({ length: 64 }, () => Buffer.from(packet))),
  );
}

/** 音声の ES を宣言するだけで中身 (PES) が無い TS */
function writeDeclaredAudioTs(): void {
  writeFileSync(
    ts,
    concatBytes([
      packetize(0, patSection([[1, 0x100]])),
      packetize(
        0x100,
        programMap(1, 0x1fff, [
          [0x02, 0x200],
          [0x0f, 0x110],
        ]),
      ),
    ]),
  );
}

/** 試験用のデュアルモノの AAC フレーム (48 kHz)。`corrupt` なら 2 つ目の SCE を壊す */
function craftedDualFrame(corrupt = false): Uint8Array {
  const bits = new Bits();
  const sce = (tag: number, bad: boolean) => {
    bits
      .put(0, 3)
      .put(tag, 4)
      .put(100, 8)
      .put(0, 1)
      .put(0, 2)
      .put(0, 1)
      .put(bad ? 1 : 0, 6)
      .put(0, 1);
    if (bad) bits.put(12, 4).put(1, 5);
    else bits.put(0, 3);
  };
  sce(0, false);
  sce(1, corrupt);
  bits.put(7, 3);
  return makeAdtsFrame(bits.bytes(), {
    profile: 1,
    samplingFrequencyIndex: 3,
    channelConfiguration: 0,
  })!;
}

/** PAT と PMT、映像 1 本と音声 (PID 0x110) の PES を並べた TS */
function writeAudioTs(frame: (index: number) => Uint8Array): void {
  const count = 48;
  writeFileSync(
    ts,
    buildTs(
      [
        [0x02, 0x200],
        [0x0f, 0x110],
      ],
      Array.from({ length: count }, (_, i) => ({
        pid: 0x110,
        pts: 10 * 90_000 + i * 1920,
        data: frame(i),
      })),
      0x200,
    ),
  );
}

/** 偽 ffmpeg が受けた引数のうち、エンコードするものだけ (`.encoding` を含む) */
function encodeArgs(file: string): string[][] {
  return readFileSync(file, "utf8")
    .split("---\n")
    .filter((block) => block.trim() !== "")
    .map((block) => block.split("\n").filter((line) => line !== ""))
    .filter((args) => args.includes("-progress"));
}

/** 偽 ffmpeg が受けた引数すべて */
function recordedArgs(file: string): string[][] {
  return readFileSync(file, "utf8")
    .split("---\n")
    .filter((block) => block.trim() !== "")
    .map((block) => block.split("\n").filter((line) => line !== ""));
}

/** ffprobe が音声 1 本 (PID 0x110) を返す偽物 */
function audioProbe(codec: string): string {
  const path = join(root, `ffprobe-${codec}.sh`);
  writeFileSync(
    path,
    `#!/bin/sh
case "$*" in
  *"-select_streams a"*) printf '{"streams":[{"channels":2,"id":"0x110","codec_name":"${codec}"}]}\n' ;;
  *"format=duration"*) printf 'duration=1.0\nstart_time=0.0\n' ;;
  *) printf 'avg_frame_rate=30/1\nwidth=320\nheight=180\nstart_time=0.0\nsample_aspect_ratio=1:1\n' ;;
esac
`,
    { mode: 0o755 },
  );
  return path;
}

/** 前にエンコードし終えた録画。置き場に前のものを置いて、行がそれを指す */
function seed(previous: { alt?: boolean } = {}): void {
  orm().delete(recordings).run();
  orm().delete(encodeJobs).run();
  writeTs();
  mkdirSync(dirname(av1), { recursive: true });
  writeFileSync(av1, PREVIOUS);
  if (previous.alt === true) writeFileSync(h264, PREVIOUS);
  orm()
    .insert(recordings)
    .values({
      id: 1,
      service_id: 1,
      name: "番組",
      series: "番組",
      start_at: now,
      end_at: now + 600_000,
      finished_at: now + 600_000,
      ts_path: ts,
      library_path: av1,
      alt_path: previous.alt === true ? h264 : null,
      created_at: now,
      updated_at: now,
    })
    .run();
}

function row() {
  return orm().select().from(recordings).where(eq(recordings.id, 1)).get()!;
}

async function finished(jobId: number) {
  for (;;) {
    const job = orm()
      .select()
      .from(encodeJobs)
      .where(eq(encodeJobs.id, jobId))
      .get()!;
    if (job.state !== "queued" && job.state !== "running") return job;
    await Bun.sleep(50);
  }
}

async function reencode() {
  const jobId = enqueue(1);
  pump();
  return finished(jobId);
}

afterEach(() => {
  rmSync(failFile, { force: true });
  rmSync(silentFile, { force: true });
  rmSync(hangFile, { force: true });
  rmSync(mergeFailFile, { force: true });
  rmSync(encodeArgsFile, { force: true });
  saveSettings({ codecs: ["av1"], keepOriginal: true });
}, 60_000);
saveSettings({ codecs: ["av1"], keepOriginal: true });

test("出来上がったら同じ名前の前のものを置き換える", async () => {
  seed();
  // 前のもののデータ放送の変化ログ。新しいもの (データ放送の無い TS) には書かれないので、残っていてはいけない
  const bml = av1.replace(/\.mkv$/, ".bml.jsonl");
  writeFileSync(bml, "{}\n");
  const job = await reencode();
  expect(job.error).toBeNull();
  expect(job.state).toBe("done");
  expect(row().library_path).toBe(av1);
  // 偽 ffmpeg が書いたものに入れ替わっている
  expect(readFileSync(av1, "utf8")).not.toBe(PREVIOUS);
  // 作業ファイルは残らない
  expect(existsSync(`${av1}.${job.id}.av1.encoding`)).toBe(false);
  expect(existsSync(bml)).toBe(false);
}, 60_000);

test("元の TS を置くのを待っていた録画は、エンコードできたら待つのをやめる (エンコードしたものの列を元の TS で上書きしない)", async () => {
  seed();
  orm().update(recordings).set({ place_pending: true }).run();
  const job = await reencode();
  expect(job.state).toBe("done");
  expect(row().place_pending).toBe(false);
  expect(row().library_path).toBe(av1);
  expect(row().ts_path).toBe(ts);
}, 60_000);

test("もう一方の隣にサムネイルを複製できなくても、置いた動画を行に書いて終える", async () => {
  seed();
  saveSettings({ codecs: ["av1", "h264"], keepOriginal: true });
  // 複製先の名前がフォルダなので、書き込みが例外になる
  const blocked = sidecarPaths(h264).thumbnail;
  mkdirSync(blocked, { recursive: true });
  try {
    const job = await reencode();
    expect(job.error).toBeNull();
    expect(job.state).toBe("done");
    expect(existsSync(sidecarPaths(av1).thumbnail)).toBe(true);
    expect(row().library_path).toBe(av1);
    expect(row().alt_path).toBe(h264);
  } finally {
    rmSync(blocked, { recursive: true, force: true });
  }
}, 60_000);

test("エンコードが失敗したら、前のものと行をそのまま残す", async () => {
  seed();
  writeFileSync(failFile, "1");
  const job = await reencode();
  expect(job.state).toBe("failed");
  // エンコードする ffmpeg まで進んでから落ちた (前のものを消していた所より後ろ)
  expect(job.error).toContain("Error initializing the encoder");
  expect(readFileSync(av1, "utf8")).toBe(PREVIOUS);
  expect(row().library_path).toBe(av1);
}, 60_000);

test("ffmpeg が何も出さずに失敗しても、失敗の理由を空にしない", async () => {
  seed();
  writeFileSync(silentFile, "1");
  const job = await reencode();
  expect(job.state).toBe("failed");
  expect(job.error).toBe("エンコードできませんでした");
  expect(readFileSync(av1, "utf8")).toBe(PREVIOUS);
}, 60_000);

test("進み具合を DB に書けずに失敗したら、動いている ffmpeg を止めてから終える", async () => {
  seed();
  writeFileSync(hangFile, "");
  orm().run(
    sql`CREATE TRIGGER full BEFORE UPDATE OF percent ON encode_jobs WHEN NEW.log LIKE 'frame:%' BEGIN SELECT RAISE(ABORT, 'full'); END`,
  );
  try {
    const job = await reencode();
    expect(job.state).toBe("failed");
    const pid = Number(readFileSync(hangFile, "utf8"));
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(existsSync(`${av1}.${job.id}.av1.encoding`)).toBe(false);
    expect(readFileSync(av1, "utf8")).toBe(PREVIOUS);
  } finally {
    orm().run(sql`DROP TRIGGER full`);
  }
}, 60_000);

test("エンコードしたものを録画の行に書けなければ、元の TS を消さない", async () => {
  seed();
  saveSettings({ codecs: ["av1"], keepOriginal: false });
  orm().run(
    sql`CREATE TRIGGER full BEFORE UPDATE OF encode_skip ON recordings BEGIN SELECT RAISE(ABORT, 'full'); END`,
  );
  try {
    const job = await reencode();
    expect(job.state).toBe("failed");
    expect(existsSync(ts)).toBe(true);
    expect(row().ts_path).toBe(ts);
  } finally {
    orm().run(sql`DROP TRIGGER full`);
  }
  // 書けるようになれば、エンコードし直して元の TS を消す
  expect((await reencode()).state).toBe("done");
  expect(existsSync(ts)).toBe(false);
  expect(row().ts_path).toBeNull();
}, 60_000);

test("復号している間に録画が消されたら、復号した TS を残さずに中止で終える", async () => {
  seed();
  // 掛かったままの TS (transport_scrambling_control を立てる)
  const scrambled = readFileSync(ts);
  for (let i = 3; i < scrambled.length; i += 188) scrambled[i] = 0xd0;
  writeFileSync(ts, scrambled);
  const descramble = spyOn(
    await import("./scramble"),
    "descramble",
  ).mockImplementationOnce(async (input, output) => {
    writeFileSync(output, "復号した TS");
    rmSync(input);
    orm().update(recordings).set({ deleted_at: now, ts_path: null }).run();
    return { ok: true, error: "" };
  });
  try {
    expect((await reencode()).state).toBe("canceled");
    expect(descramble).toHaveBeenCalledTimes(1);
    expect(existsSync(ts)).toBe(false);
    expect(existsSync(`${ts}.decoded.m2ts`)).toBe(false);
  } finally {
    descramble.mockRestore();
  }
}, 60_000);

test("エンコードしている間に録画が消されたら、エンコードしたものを置かずに中止で終える", async () => {
  seed();
  // 削除は前のエンコード済みも消す
  rmSync(av1);
  // エンコードする ffmpeg が進み具合を出したところで、録画の行を削除済みにする
  orm().run(
    sql`CREATE TRIGGER gone AFTER UPDATE OF percent ON encode_jobs WHEN NEW.log LIKE 'frame:%' BEGIN UPDATE recordings SET deleted_at = 1, ts_path = NULL, library_path = NULL; END`,
  );
  // 置いたあとの処理。置いていなければ呼ばれない
  const saveBml = spyOn(await import("./recorded-bml"), "saveRecordedBml");
  try {
    const job = await reencode();
    expect(job.state).toBe("canceled");
    expect(row().deleted_at).toBe(1);
    expect(row().library_path).toBeNull();
    expect(saveBml).not.toHaveBeenCalled();
    expect(existsSync(av1)).toBe(false);
    expect(existsSync(`${av1}.${job.id}.av1.encoding`)).toBe(false);
  } finally {
    saveBml.mockRestore();
    orm().run(sql`DROP TRIGGER gone`);
  }
}, 60_000);

test("元の TS が見つからなければ始めず、前のものを残す", async () => {
  seed();
  rmSync(ts);
  const job = await reencode();
  expect(job.state).toBe("failed");
  expect(job.error).toBe("元の TS が見つかりません");
  expect(readFileSync(av1, "utf8")).toBe(PREVIOUS);
  expect(row().library_path).toBe(av1);
  expect(row().ts_path).toBe(ts);
}, 60_000);

test("選ぶコーデックを減らしたら、置き換わらなかった前のものは行を書き換えてから消す", async () => {
  seed({ alt: true });
  const job = await reencode();
  expect(job.state).toBe("done");
  const rec = row();
  expect(rec.library_path).toBe(av1);
  expect(rec.alt_path).toBeNull();
  expect(existsSync(h264)).toBe(false);
  expect(readFileSync(av1, "utf8")).not.toBe(PREVIOUS);
}, 60_000);

test("音声が分からないときは全部の音声を写し、デュアルモノの metadata でも例外にしない", async () => {
  seed();
  saveSettings({ codecs: ["av1"], keepOriginal: false });
  orm().update(recordings).set({ audio_type: 2 }).run();
  const job = await reencode();
  expect(job.state).toBe("done");
  expect(existsSync(av1)).toBe(true);
  const args = encodeArgs(encodeArgsFile).at(-1)!;
  expect(args[args.indexOf("-c:a") + 1]).toBe("copy");
  expect(args).toContain("0:a");
  expect(existsSync(ts)).toBe(false);
  expect(row().ts_path).toBeNull();
}, 60_000);

test("音声を宣言するだけで中身が無い録画は、確認できた音声なしとして映像だけを書く", async () => {
  seed();
  saveSettings({ codecs: ["av1"], keepOriginal: false });
  writeDeclaredAudioTs();
  const savedProbe = config.ffprobe;
  config.ffprobe = audioProbe("aac");
  try {
    const job = await reencode();
    expect(job.state).toBe("done");
    expect(existsSync(av1)).toBe(true);
    const args = encodeArgs(encodeArgsFile).at(-1)!;
    expect(args).not.toContain("-c:a");
    expect(args).not.toContain("0:a");
    expect(existsSync(ts)).toBe(false);
    expect(row().ts_path).toBeNull();
  } finally {
    config.ffprobe = savedProbe;
  }
}, 60_000);

test("AAC LATM を写せない録画は、音声なしの MKV にして元の TS を残す", async () => {
  seed();
  saveSettings({ codecs: ["av1"], keepOriginal: false });
  const savedProbe = config.ffprobe;
  config.ffprobe = audioProbe("aac_latm");
  try {
    const job = await reencode();
    expect(job.state).toBe("done");
    expect(existsSync(av1)).toBe(true);
    expect(readFileSync(av1, "utf8")).not.toBe(PREVIOUS);
    const args = encodeArgs(encodeArgsFile).at(-1)!;
    expect(args).not.toContain("-c:a");
    expect(args).not.toContain("0:a");
    expect(existsSync(ts)).toBe(true);
    expect(row().ts_path).toBe(ts);
    expect(existsSync(`${av1}.${job.id}.av1.encoding`)).toBe(false);
  } finally {
    config.ffprobe = savedProbe;
  }
}, 60_000);

test("普通の AAC は音声だけの TS に写してから使い、終わったら消す", async () => {
  seed();
  saveSettings({ codecs: ["av1"], keepOriginal: false });
  writeAudioTs(() => silentAac());
  const savedProbe = config.ffprobe;
  config.ffprobe = audioProbe("aac");
  try {
    const job = await reencode();
    expect(job.state).toBe("done");
    expect(existsSync(av1)).toBe(true);
    const args = encodeArgs(encodeArgsFile).at(-1)!;
    expect(args[args.indexOf("-c:a") + 1]).toBe("copy");
    const sidecar = args.find((arg) => arg.endsWith(".aac.audio"))!;
    expect(sidecar).toBe(`${ts}.aac.audio`);
    expect(args).toContain("1:a:0");
    expect(existsSync(sidecar)).toBe(false);
    expect(existsSync(ts)).toBe(false);
    expect(row().ts_path).toBeNull();
  } finally {
    config.ffprobe = savedProbe;
  }
}, 60_000);

test("デュアルモノの全フレームを無音に置き換えたら、元の TS を残す", async () => {
  seed();
  saveSettings({ codecs: ["av1"], keepOriginal: false });
  orm().update(recordings).set({ audio_type: 2 }).run();
  writeAudioTs(() => craftedDualFrame(true));
  const savedProbe = config.ffprobe;
  config.ffprobe = audioProbe("aac");
  try {
    const job = await reencode();
    expect(job.state).toBe("done");
    expect(existsSync(ts)).toBe(true);
    expect(row().ts_path).toBe(ts);
    const args = encodeArgs(encodeArgsFile).at(-1)!;
    expect(args[args.indexOf("-c:a") + 1]).toBe("copy");
    expect(args).toContain("1:a:0");
    expect(args).toContain("1:a:1");
    expect(args).toContain("language=jpn");
    expect(args).toContain("language=und");
    expect(existsSync(`${ts}.dual-mono.audio`)).toBe(false);
  } finally {
    config.ffprobe = savedProbe;
  }
}, 60_000);

test("途中から現れるデュアルモノは 2 本のステレオ AAC として足し、作業ファイルを残さない", async () => {
  seed();
  saveSettings({ codecs: ["av1"], keepOriginal: false });
  const count = 48;
  const packets: InputPes[] = [];
  for (let i = 0; i < count; i++) {
    packets.push({
      pid: 0x110,
      pts: 10 * 90_000 + i * 1920,
      data: silentAac(),
    });
    packets.push({
      pid: 0x111,
      pts: 10 * 90_000 + i * 1920,
      data: craftedDualFrame(),
    });
  }
  writeFileSync(
    ts,
    buildTs(
      [
        [0x02, 0x200],
        [0x0f, 0x110],
        [0x0f, 0x111],
      ],
      packets,
      0x200,
    ),
  );
  orm()
    .update(recordings)
    .set({
      audios: [
        { componentType: 3, text: "主音声" },
        { componentType: 2, langs: ["jpn", "eng"] },
      ],
    })
    .run();
  const savedProbe = config.ffprobe;
  config.ffprobe = audioProbe("aac");
  try {
    const job = await reencode();
    expect(job.state).toBe("done");
    expect(readFileSync(av1, "utf8")).not.toBe(PREVIOUS);
    const merge = recordedArgs(encodeArgsFile).find((args) =>
      args.some((arg) => arg.includes(".audio-273-")),
    );
    expect(merge).toBeDefined();
    expect(merge).toContain("1:a:0");
    expect(merge).toContain("1:a:1");
    expect(merge).toContain("language=jpn");
    expect(merge).toContain("language=und");
    expect(merge).toContain("title=音声 2 主音声 (日本語)");
    expect(merge).toContain("title=音声 2 副音声 (英語)");
    const latePath = merge!.find((arg) => arg.includes(".audio-273-"))!;
    expect(existsSync(latePath)).toBe(false);
    expect(existsSync(ts)).toBe(false);
  } finally {
    config.ffprobe = savedProbe;
  }
}, 60_000);

test("途中から現れる音声を写せなければ、keepOriginal が false でも元の TS を残す", async () => {
  seed();
  saveSettings({ codecs: ["av1"], keepOriginal: false });
  const count = 48;
  const packets: InputPes[] = [];
  const broken = Uint8Array.from({ length: 64 }, () => 0);
  for (let i = 0; i < count; i++) {
    packets.push({
      pid: 0x110,
      pts: 10 * 90_000 + i * 1920,
      data: silentAac(),
    });
    packets.push({
      pid: 0x111,
      pts: 10 * 90_000 + i * 1920,
      data: broken,
    });
  }
  writeFileSync(
    ts,
    buildTs(
      [
        [0x02, 0x200],
        [0x0f, 0x110],
        [0x0f, 0x111],
      ],
      packets,
      0x200,
    ),
  );
  orm()
    .update(recordings)
    .set({
      audios: [
        { componentType: 3, text: "主音声" },
        { componentType: 3, text: "副音声" },
      ],
    })
    .run();
  const savedProbe = config.ffprobe;
  config.ffprobe = audioProbe("aac");
  const errors = spyOn(console, "error");
  try {
    const job = await reencode();
    expect(job.state).toBe("done");
    expect(readFileSync(av1, "utf8")).not.toBe(PREVIOUS);
    expect(existsSync(ts)).toBe(true);
    expect(row().ts_path).toBe(ts);
    expect(
      errors.mock.calls.some(([line]) =>
        String(line).includes("元の TS を残します"),
      ),
    ).toBe(true);
  } finally {
    errors.mockRestore();
    config.ffprobe = savedProbe;
  }
}, 60_000);

test("途中から現れる音声を書き足せなければ、keepOriginal が false でも元の TS を残す", async () => {
  seed();
  saveSettings({ codecs: ["av1"], keepOriginal: false });
  const count = 48;
  const packets: InputPes[] = [];
  for (let i = 0; i < count; i++) {
    packets.push({
      pid: 0x110,
      pts: 10 * 90_000 + i * 1920,
      data: silentAac(),
    });
    packets.push({
      pid: 0x111,
      pts: 10 * 90_000 + i * 1920,
      data: craftedDualFrame(),
    });
  }
  writeFileSync(
    ts,
    buildTs(
      [
        [0x02, 0x200],
        [0x0f, 0x110],
        [0x0f, 0x111],
      ],
      packets,
      0x200,
    ),
  );
  orm()
    .update(recordings)
    .set({
      audios: [
        { componentType: 3, text: "主音声" },
        { componentType: 2, langs: ["jpn", "eng"] },
      ],
    })
    .run();
  writeFileSync(mergeFailFile, "1");
  const savedProbe = config.ffprobe;
  config.ffprobe = audioProbe("aac");
  const errors = spyOn(console, "error");
  try {
    const job = await reencode();
    expect(job.state).toBe("done");
    expect(readFileSync(av1, "utf8")).not.toBe(PREVIOUS);
    expect(existsSync(ts)).toBe(true);
    expect(row().ts_path).toBe(ts);
    expect(
      errors.mock.calls.some(([line]) =>
        String(line).includes("元の TS を残します"),
      ),
    ).toBe(true);
  } finally {
    errors.mockRestore();
    config.ffprobe = savedProbe;
  }
}, 60_000);

test("途中から現れる音声の全フレームが無音になったら、keepOriginal が false でも元の TS を残す", async () => {
  seed();
  saveSettings({ codecs: ["av1"], keepOriginal: false });
  const count = 48;
  const packets: InputPes[] = [];
  for (let i = 0; i < count; i++) {
    packets.push({
      pid: 0x110,
      pts: 10 * 90_000 + i * 1920,
      data: silentAac(),
    });
    packets.push({
      pid: 0x111,
      pts: 10 * 90_000 + i * 1920,
      data: craftedDualFrame(true),
    });
  }
  writeFileSync(
    ts,
    buildTs(
      [
        [0x02, 0x200],
        [0x0f, 0x110],
        [0x0f, 0x111],
      ],
      packets,
      0x200,
    ),
  );
  orm()
    .update(recordings)
    .set({
      audios: [
        { componentType: 3, text: "主音声" },
        { componentType: 3, text: "副音声" },
      ],
    })
    .run();
  const savedProbe = config.ffprobe;
  config.ffprobe = audioProbe("aac");
  const warnings = spyOn(console, "warn");
  try {
    const job = await reencode();
    expect(job.state).toBe("done");
    expect(readFileSync(av1, "utf8")).not.toBe(PREVIOUS);
    expect(existsSync(ts)).toBe(true);
    expect(row().ts_path).toBe(ts);
    expect(
      warnings.mock.calls.some(([line]) =>
        String(line).includes(
          "の全フレームを無音に置き換えたため、元の TS を残します",
        ),
      ),
    ).toBe(true);
  } finally {
    warnings.mockRestore();
    config.ffprobe = savedProbe;
  }
}, 60_000);

test("途中から現れる音声を探せなければ、keepOriginal が false でも元の TS を残す", async () => {
  seed();
  saveSettings({ codecs: ["av1"], keepOriginal: false });
  writeAudioTs(() => silentAac());
  const savedProbe = config.ffprobe;
  config.ffprobe = audioProbe("aac");
  const lateAudio = await import("./late-audio");
  const original = lateAudio.scanAudioEs;
  const scan = spyOn(lateAudio, "scanAudioEs").mockImplementation(
    async (path: string, signal?: AbortSignal, limit?: number) => {
      if (limit === undefined) throw new Error("録画全体を読めない");
      return original(path, signal, limit);
    },
  );
  const errors = spyOn(console, "error");
  try {
    const job = await reencode();
    expect(job.state).toBe("done");
    expect(readFileSync(av1, "utf8")).not.toBe(PREVIOUS);
    expect(existsSync(ts)).toBe(true);
    expect(row().ts_path).toBe(ts);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(
      errors.mock.calls.some(([line]) =>
        String(line).includes(
          "途中から現れる音声を探せませんでした。足さずに置き、元の TS を残します",
        ),
      ),
    ).toBe(true);
  } finally {
    errors.mockRestore();
    scan.mockRestore();
    config.ffprobe = savedProbe;
  }
}, 60_000);
