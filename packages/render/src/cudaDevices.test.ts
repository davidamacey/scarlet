import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CudaDevicePool, cudaDeviceCount, forgetCudaDevices, onCudaDevice, picksCudaDevice, placeOnCudaDevice, visibleCudaDevices } from "./cudaDevices.js";
import { runCapture } from "./exec.js";

const read = cudaDeviceCount.read;
const cards = (count: number) => { forgetCudaDevices(); cudaDeviceCount.read = async () => count; };
afterEach(() => { cudaDeviceCount.read = read; forgetCudaDevices(); });

const SMI = "GPU 0: NVIDIA RTX A6000 (UUID: GPU-aaaa)\nGPU 1: NVIDIA GeForce RTX 3080 Ti (UUID: GPU-bbbb)\nGPU 2: NVIDIA RTX A6000 (UUID: GPU-cccc)\n";

describe("counting NVIDIA cards", () => {
  it("counts the cards nvidia-smi lists", () => {
    expect(visibleCudaDevices(SMI, undefined)).toBe(3);
    expect(visibleCudaDevices("", undefined)).toBe(0);
  });

  it("counts only the cards CUDA_VISIBLE_DEVICES lets FFmpeg see", () => {
    expect(visibleCudaDevices(SMI, "0,2")).toBe(2);
    expect(visibleCudaDevices(SMI, "GPU-bbbb")).toBe(1);
    expect(visibleCudaDevices(SMI, "")).toBe(0);
    expect(visibleCudaDevices(SMI, "-1")).toBe(0);
    // CUDA stops at the first entry it can't use.
    expect(visibleCudaDevices(SMI, "1,-1,2")).toBe(1);
    expect(visibleCudaDevices(SMI, "0,1,2,3,4")).toBe(3);
  });
});

describe("a run's card", () => {
  it("is chosen only for a CUDA decode or an NVENC encode that names none", () => {
    expect(picksCudaDevice(["-hwaccel", "cuda", "-i", "a.mp4", "-c:v", "libx264", "b.mp4"])).toBe(true);
    expect(picksCudaDevice(["-i", "a.mp4", "-c:v", "hevc_nvenc", "b.mp4"])).toBe(true);
    expect(picksCudaDevice(["-hwaccel", "videotoolbox", "-i", "a.mp4", "-c:v", "h264_videotoolbox", "b.mp4"])).toBe(false);
    expect(picksCudaDevice(["-i", "a.mp4", "-c:v", "libx264", "b.mp4"])).toBe(false);
    expect(picksCudaDevice(["-i", "a.mp4", "-c:v", "h264_nvenc", "-gpu", "1", "b.mp4"])).toBe(false);
    expect(picksCudaDevice(["-hwaccel", "cuda", "-hwaccel_device", "1", "-i", "a.mp4", "b.mp4"])).toBe(false);
  });

  it("is named by each CUDA decode and each NVENC encode, the same card for both", () => {
    expect(onCudaDevice(["-hwaccel", "cuda", "-hwaccel_output_format", "cuda", "-i", "a.mp4", "-hwaccel", "cuda", "-i", "b.mp4", "-c:v", "h264_nvenc", "-preset", "p2", "c.mp4"], 2))
      .toEqual(["-hwaccel", "cuda", "-hwaccel_device", "2", "-hwaccel_output_format", "cuda", "-i", "a.mp4", "-hwaccel", "cuda", "-hwaccel_device", "2", "-i", "b.mp4",
        "-c:v", "h264_nvenc", "-gpu", "2", "-preset", "p2", "c.mp4"]);
  });
});

describe("the cards", () => {
  it("take each run on the least busy, in turn between equals", () => {
    const pool = new CudaDevicePool(3);
    expect([pool.take(true), pool.take(true), pool.take(true), pool.take(false)]).toEqual([0, 1, 2, 0]);
    pool.give(1, true);
    expect(pool.take(true)).toBe(1);
    expect(pool.load()).toEqual([{ running: 2, encoding: 1 }, { running: 1, encoding: 1 }, { running: 1, encoding: 1 }]);
  });

  it("pass over a card whose encoder rests, unless every one does", () => {
    const pool = new CudaDevicePool(3);
    expect([pool.take(true, card => card === 0), pool.take(true, card => card === 0), pool.take(true, card => card === 0)]).toEqual([1, 2, 1]);
    expect(pool.take(true, () => true)).toBe(0);
  });

  it("give a card that refused an encoding session no more than it held without it", () => {
    const pool = new CudaDevicePool(2);
    for (let i = 0; i < 6; i++) pool.take(true);
    // Card 1 held two sessions and refused its third.
    pool.give(1, true, true);
    expect(pool.load()[1]).toEqual({ running: 2, encoding: 2 });
    // Decodes still go there; encodes only once a session ends.
    expect([pool.take(true), pool.take(true), pool.take(false)]).toEqual([0, 0, 1]);
    pool.give(1, true);
    expect(pool.take(true)).toBe(1);
  });
});

describe("placing a run", () => {
  const args = ["-hwaccel", "cuda", "-i", "a.mp4", "-c:v", "h264_nvenc", "b.mp4"];

  it("leaves it as it is with one card or none", async () => {
    for (const count of [0, 1]) {
      cards(count);
      const placed = await placeOnCudaDevice(args, () => false);
      expect(placed.args).toEqual(args);
    }
  });

  it("spreads runs across three cards and frees a card when its run ends", async () => {
    cards(3);
    const placed = await Promise.all([1, 2, 3].map(() => placeOnCudaDevice(args, () => false)));
    expect(placed.map(({ args }) => args[args.indexOf("-gpu") + 1])).toEqual(["0", "1", "2"]);
    placed[1]!.release();
    placed[1]!.release();
    const next = await placeOnCudaDevice(args, () => false);
    expect(next.args[next.args.indexOf("-gpu") + 1]).toBe("1");
  });
});

describe.skipIf(process.platform === "win32")("FFmpeg runs on a computer with three NVIDIA cards", () => {
  let dir: string;
  beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "scarlet-cuda-")); });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  it("go to different cards, each decoding and encoding on its own", async () => {
    cards(3);
    const ffmpegPath = join(dir, "ffmpeg");
    await writeFile(ffmpegPath, `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\nsetTimeout(() => process.exit(0), 300);\n`, { mode: 0o755 });
    const runs = await Promise.all([1, 2, 3].map(() =>
      runCapture(ffmpegPath, ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda", "-i", "a.mp4", "-c:v", "h264_nvenc", "-f", "null", "-"])));
    const seen = runs.map(run => JSON.parse(run.stdout.toString("utf8")) as string[]);
    const card = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];
    expect(seen.map(argv => card(argv, "-gpu")).sort()).toEqual(["0", "1", "2"]);
    for (const argv of seen) expect(card(argv, "-hwaccel_device")).toBe(card(argv, "-gpu"));
  });
});
