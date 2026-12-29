/**
 * Which NVIDIA GPU an FFmpeg run decodes (CUDA) and encodes (NVENC) on, when the computer has more than one.
 *
 * Left to itself FFmpeg opens the first GPU for every run: on a server with three, eight preview sections at once all
 * queued on one card's encoder while the other two sat idle. So each run that decodes with CUDA or encodes with NVENC
 * gets the card with the fewest runs on it as it starts (`-hwaccel_device` and `-gpu`, both the same card, so frames
 * never cross between cards), and gives it back when it ends. A card whose encoder got stuck a moment ago is passed over
 * (`chipWatch` rests each card's encoder on its own), and a card that refused another encoding session (GeForce cards
 * have a limit the driver sets) gets no more than it held then. A computer with one GPU, or none, runs as before.
 *
 * The cards are counted once with `nvidia-smi`, as many as `CUDA_VISIBLE_DEVICES` lets FFmpeg see, which is also how to
 * keep the engine to some of them.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { logRender } from "./exec.js";

/** How many CUDA devices FFmpeg can open here. Tests replace it. */
export const cudaDeviceCount = { read: countCudaDevices };

let counted: Promise<number> | undefined;

/** The count, asked once for as long as the engine runs. */
export function cudaDevices(): Promise<number> {
  counted ??= cudaDeviceCount.read().catch(() => 0).then(count => {
    if (count > 1) logRender(`[render] cuda_devices=${count}: hardware renders are spread across them`);
    return count;
  });
  return counted;
}

/** `nvidia-smi -L` lists one `GPU n: …` line a card. CUDA sees only those `CUDA_VISIBLE_DEVICES` names, when it is set. */
export function visibleCudaDevices(listing: string, visible: string | undefined): number {
  const cards = listing.split(/\r?\n/).filter(line => /^GPU \d+:/.test(line.trim())).length;
  if (visible === undefined) return cards;
  // CUDA stops reading the list at the first entry it can't use; "-1" or an empty list hides every card.
  const named = visible.split(",").map(entry => entry.trim());
  const usable = named.findIndex(entry => !/^(\d+|GPU-[0-9a-f-]+|MIG-[\w/-]+)$/i.test(entry));
  return Math.min(cards, usable === -1 ? named.length : usable);
}

async function countCudaDevices(): Promise<number> {
  if (process.platform === "darwin") return 0;
  const { stdout } = await promisify(execFile)("nvidia-smi", ["-L"], { windowsHide: true, timeout: 10_000 });
  return visibleCudaDevices(stdout, process.env.CUDA_VISIBLE_DEVICES);
}

/** NVENC's answer when a card won't open another encoding session (the driver's limit on GeForce cards). */
const SESSION_LIMIT = /OpenEncodeSessionEx failed: (?:out of memory|incompatible client key)|too many (?:concurrent )?sessions/i;

const encodesOnNvidia = (args: readonly string[]) =>
  args.some((arg, i) => (arg === "-c:v" || arg === "-vcodec" || arg === "-codec:v") && /_nvenc$/.test(args[i + 1] ?? ""));
const decodesWithCuda = (args: readonly string[]) => args.some((arg, i) => arg === "-hwaccel" && args[i + 1] === "cuda");

/** Whether this FFmpeg run uses an NVIDIA GPU and leaves the choice of card to FFmpeg. */
export function picksCudaDevice(args: readonly string[]): boolean {
  if (args.some(arg => arg === "-gpu" || arg === "-hwaccel_device" || arg === "-init_hw_device" || arg === "-filter_hw_device")) return false;
  return encodesOnNvidia(args) || decodesWithCuda(args);
}

/** The run's arguments on one card: each CUDA decode and each NVENC encode names it. */
export function onCudaDevice(args: readonly string[], device: number): string[] {
  const placed: string[] = [];
  for (let i = 0; i < args.length; i++) {
    placed.push(args[i]!);
    const next = args[i + 1];
    if (args[i] === "-hwaccel" && next === "cuda") placed.push(next, "-hwaccel_device", String(device));
    else if ((args[i] === "-c:v" || args[i] === "-vcodec" || args[i] === "-codec:v") && /_nvenc$/.test(next ?? "")) placed.push(next!, "-gpu", String(device));
    else continue;
    i++;
  }
  return placed;
}

interface Card { running: number; encoding: number; sessionLimit: number }

/** The cards and what runs on each. */
export class CudaDevicePool {
  private cards: Card[];
  private last = -1;

  constructor(count: number) {
    this.cards = Array.from({ length: count }, () => ({ running: 0, encoding: 0, sessionLimit: Infinity }));
  }

  get size() { return this.cards.length; }

  /**
   * The card for a run: the one with the fewest runs whose encoder isn't resting and, for an encode, has a session left;
   * between equals, the one after the card chosen last. When every card is resting or full, the least busy anyway, so the
   * run fails or waits as it would on one card.
   */
  take(encode: boolean, rests: (device: number) => boolean = () => false): number {
    const order = this.cards.map((_, i) => (this.last + 1 + i) % this.cards.length);
    const fewest = (devices: number[]) => devices.reduce((best, device) => this.cards[device]!.running < this.cards[best]!.running ? device : best);
    const open = order.filter(device => !rests(device) && (!encode || this.cards[device]!.encoding < this.cards[device]!.sessionLimit));
    const device = fewest(open.length ? open : order);
    const card = this.cards[device]!;
    card.running++;
    if (encode) card.encoding++;
    this.last = device;
    return device;
  }

  /** The run on this card ended. A card that refused an encoding session keeps to the sessions it held without it. */
  give(device: number, encode: boolean, refusedSession = false): void {
    const card = this.cards[device];
    if (!card) return;
    if (encode && refusedSession && card.encoding - 1 < card.sessionLimit) {
      card.sessionLimit = Math.max(1, card.encoding - 1);
      logRender(`[render] cuda_device=${device} refused an encoding session; it gets at most ${card.sessionLimit} at once`);
    }
    card.running = Math.max(0, card.running - 1);
    if (encode) card.encoding = Math.max(0, card.encoding - 1);
  }

  /** Runs and encodes now on each card, for the log and tests. */
  load(): Array<{ running: number; encoding: number }> {
    return this.cards.map(({ running, encoding }) => ({ running, encoding }));
  }
}

let pool: CudaDevicePool | undefined;

/** A run placed on a card: its arguments, and what to call when it has ended. */
export interface CudaPlacement {
  args: string[];
  release: (error?: unknown) => void;
}

/**
 * Place an FFmpeg run that uses an NVIDIA GPU on the least busy card. The arguments come back unchanged on a computer with
 * one card or none. `rests` says whether the arguments given would wait for an encoder that got stuck.
 */
export async function placeOnCudaDevice(args: string[], rests: (args: readonly string[]) => boolean): Promise<CudaPlacement> {
  const unchanged = { args, release: () => {} };
  if (!picksCudaDevice(args)) return unchanged;
  const count = await cudaDevices();
  if (count < 2) return unchanged;
  if (pool?.size !== count) pool = new CudaDevicePool(count);
  const cards = pool;
  const encode = encodesOnNvidia(args);
  const device = cards.take(encode, card => rests(onCudaDevice(args, card)));
  let released = false;
  return {
    args: onCudaDevice(args, device),
    release(error) {
      if (released) return;
      released = true;
      const stderr = error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string" ? error.stderr : "";
      cards.give(device, encode, SESSION_LIMIT.test(stderr));
    },
  };
}

/** Forget the count and the cards, as a fresh engine would. For tests. */
export function forgetCudaDevices(): void {
  counted = undefined;
  pool = undefined;
}
