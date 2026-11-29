/**
 * NTP-style clock offset estimation over the data channel.
 *
 *   t0 = local send time, t1 = remote receive/reply time, t2 = local receive time
 *   rtt    = t2 - t0
 *   offset = t1 - (t0 + t2) / 2      (remote clock ≈ local clock + offset)
 *
 * The sample with the lowest RTT among recent samples is the most accurate.
 */
export class ClockSync {
  private samples: Array<{ offset: number; rtt: number }> = [];

  constructor(private readonly window = 8) {}

  addSample(t0: number, t1: number, t2: number): void {
    const rtt = t2 - t0;
    if (!(rtt >= 0) || rtt > 30_000) return;
    this.samples.push({ offset: t1 - (t0 + t2) / 2, rtt });
    if (this.samples.length > this.window) this.samples.shift();
  }

  /** Remote clock minus local clock, in ms. 0 until the first sample arrives. */
  get offsetMs(): number {
    return this.best()?.offset ?? 0;
  }

  get rttMs(): number | null {
    return this.best()?.rtt ?? null;
  }

  /** Converts a timestamp from the peer's clock into the local clock. */
  toLocal(remoteTs: number): number {
    return remoteTs - this.offsetMs;
  }

  reset(): void {
    this.samples = [];
  }

  private best() {
    let best: { offset: number; rtt: number } | undefined;
    for (const s of this.samples) if (!best || s.rtt < best.rtt) best = s;
    return best;
  }
}
