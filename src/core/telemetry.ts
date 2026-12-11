// Telemetry: exact response bodies, stage waits, displayed-scene identity,
// cast/ack sequencing and offline-window accounting. The React panels and the
// automated harness read this same store.
//
// Two screens live in two documents, so each page owns its own Telemetry
// instance; the acceptance harness merges the two snapshots to report what
// each screen fetched and which fetches were duplicated across screens.

export type ScreenRole = "local" | "cast";

export interface RequestRecord {
  id: number;
  key: string;
  url: string;
  bytes: number;
  startedAt: number;
  finishedAt?: number;
  status: "loading" | "ok" | "error" | "aborted";
  purpose: "manifest" | "first-view" | "impeller" | "sibling" | "other";
  fromCache?: boolean;
  /** Which screen fetched this body: tablet (local) or audience (cast). */
  role: ScreenRole;
}

export interface EventRecord {
  id: number;
  at: number;
  kind: "lap" | "open" | "close" | "revisit" | "switch" | "rapid";
  detail: string;
  bytes: number;
  waitMs: number;
}

export interface StageRecord {
  id: number;
  name: string;
  startedAt: number;
  endedAt?: number;
  model: string;
  step: number;
  bladeCount: number;
  partNames: string[];
  waitedBytes: number;
  fromCache: boolean;
}

/** One director action (button press) that must reach the audience screen. */
export interface CastRecord {
  id: number;
  seq: number;
  model: string;
  step: number;
  detail: string;
  /** Timestamp of the button press on the tablet. */
  issuedAt: number;
  /** Timestamp the show message actually left the tablet (online only). */
  sentAt?: number;
  /** Timestamp the matching ack arrived back at the tablet. */
  ackedAt?: number;
  /** sentAt -> ackedAt: the audience-visible round trip. */
  ackWaitMs?: number;
  /** issuedAt -> ackedAt: operator-perceived wait. */
  pressToAckMs?: number;
  /** "online" casts go out immediately; "offline" casts queue on the tablet. */
  phase: "online" | "offline";
  status: "queued" | "sent" | "acked" | "superseded";
  /** Same pump as the previous cast — feeds the 95 % / 200 ms statistic. */
  samePump: boolean;
}

/** One confirmation, always pointing at the scene the audience actually drew. */
export interface AckRecord {
  id: number;
  seq: number;
  model: string;
  step: number;
  at: number;
  /** Identity of the frame that was actually on screen when the ack fired. */
  drawnModel: string;
  drawnStep: number;
  /** Audience-side paint timestamp (clock of the audience document). */
  drawnAt: number;
  /** Reconnect-relative wait when this ack is the recovery first-new-frame. */
  recoveryWaitMs?: number;
}

/**
 * A real identity paint (model/step change) — not a rAF redraw of the same
 * scene. The renderer redraws every frame; this list counts only frames whose
 * displayed identity changed, which is what "实际绘制的次数" means here.
 */
export interface PaintRecord {
  id: number;
  role: ScreenRole;
  model: string;
  step: number;
  at: number;
  /** Cast seq that caused this paint; undefined for local/boot paints. */
  seq?: number;
  reason: "boot" | "local" | "cast" | "recovery";
}

/**
 * Audience-side presentation wait: from the moment the cast instruction
 * reached this document to the moment the matching correct frame was actually
 * presented. This is the faithful "观众看到正确部件" latency — independent of
 * how long the (possibly busy) tablet takes to process the confirmation.
 */
export interface PresentWaitRecord {
  seq: number;
  model: string;
  step: number;
  waitMs: number;
  samePump: boolean;
  recovery: boolean;
}

export interface OfflineWindow {
  id: number;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  /** Network condition in force when the window opened; restored unchanged. */
  network: string;
  /** Cast seqs issued while the link was down. */
  issuedSeqs: number[];
  /** Seq of the first NEW identity the audience painted after reconnect. */
  firstNewSeq?: number;
  /** reconnect click -> first new frame acked on the tablet. */
  restoreWaitMs?: number;
}

export interface Marks {
  bootAt: number;
  navStart?: number;
  firstFrameFromNav?: number;
  firstFrameAt?: number;
  panelAt?: number;
  firstRotateAt?: number;
  firstFullTurnAt?: number;
}

const listeners = new Set<() => void>();
let emitScheduled = false;

function emit() {
  if (emitScheduled) return;
  emitScheduled = true;
  queueMicrotask(() => {
    emitScheduled = false;
    for (const fn of listeners) fn();
  });
}

class Telemetry {
  bootAt = performance.now();
  requests: RequestRecord[] = [];
  stages: StageRecord[] = [];
  events: EventRecord[] = [];
  casts: CastRecord[] = [];
  acks: AckRecord[] = [];
  paints: PaintRecord[] = [];
  presentWaits: PresentWaitRecord[] = [];
  offlineWindows: OfflineWindow[] = [];
  marks: Marks = { bootAt: performance.now() };
  private nextEvent = 1;
  private nextRequest = 1;
  private nextStage = 1;
  private nextCast = 1;
  private nextAck = 1;
  private nextPaint = 1;
  private nextWindow = 1;

  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  reset() {
    this.requests = [];
    this.stages = [];
    this.events = [];
    this.casts = [];
    this.acks = [];
    this.paints = [];
    this.presentWaits = [];
    this.offlineWindows = [];
    this.marks = { bootAt: this.bootAt };
    emit();
  }

  startRequest(key: string, url: string, purpose: RequestRecord["purpose"], role: ScreenRole = "local"): RequestRecord {
    const record: RequestRecord = {
      id: this.nextRequest++, key, url, bytes: 0, startedAt: performance.now(),
      status: "loading", purpose, role,
    };
    this.requests.push(record);
    emit();
    return record;
  }

  finishRequest(record: RequestRecord, bytes: number) {
    record.bytes = bytes;
    record.finishedAt = performance.now();
    record.status = "ok";
    emit();
    return record;
  }

  failRequest(record: RequestRecord) {
    record.finishedAt = performance.now();
    record.status = "error";
    emit();
  }

  /** Fetches of the same resource key inside one screen (cache would prevent). */
  repeatedFetches(): { key: string; count: number }[] {
    const counts = new Map<string, number>();
    for (const r of this.requests) counts.set(r.key, (counts.get(r.key) ?? 0) + 1);
    return [...counts.entries()]
      .filter(([, count]) => count > 1)
      .map(([key, count]) => ({ key, count }));
  }

  receivedBytes(): number {
    return this.requests.reduce((sum, r) => (r.status === "ok" ? sum + r.bytes : sum), 0);
  }

  /** Bytes whose body finished before `until` (for first-lap accounting). */
  receivedBytesBefore(until: number | undefined): number {
    if (until === undefined) return this.receivedBytes();
    return this.requests.reduce(
      (sum, r) => (r.status === "ok" && (r.finishedAt ?? Infinity) <= until ? sum + r.bytes : sum), 0);
  }

  bytesForSuffix(suffix: string): number {
    return this.requests.reduce(
      (sum, r) => (r.status === "ok" && r.key.endsWith(suffix) ? sum + r.bytes : sum), 0);
  }

  loading(): RequestRecord[] {
    return this.requests.filter((r) => r.status === "loading");
  }

  /** Record the identity of a frame the visitor can actually see. */
  logEvent(kind: EventRecord["kind"], detail: string, bytes = 0, waitMs = 0) {
    this.events.push({ id: this.nextEvent++, at: performance.now(), kind, detail, bytes, waitMs });
    if (this.events.length > 200) this.events.shift();
    emit();
  }

  recordStage(name: string, identity: { model: string; step: number; bladeCount: number; partNames: string[] },
    waitedBytes: number, fromCache: boolean, since?: number): StageRecord {
    const stage: StageRecord = {
      id: this.nextStage++, name, startedAt: since ?? performance.now(),
      endedAt: performance.now(),
      model: identity.model, step: identity.step, bladeCount: identity.bladeCount,
      partNames: identity.partNames, waitedBytes, fromCache,
    };
    this.stages.push(stage);
    if (identity.partNames.length) emit();
    return stage;
  }

  // ---- cast / ack / paint bookkeeping ------------------------------------

  logCast(seq: number, model: string, step: number, detail: string,
    phase: CastRecord["phase"], samePump: boolean): CastRecord {
    const cast: CastRecord = {
      id: this.nextCast++, seq, model, step, detail,
      issuedAt: performance.now(), phase,
      status: phase === "offline" ? "queued" : "sent",
      samePump,
    };
    this.casts.push(cast);
    emit();
    return cast;
  }

  markCastSent(seq: number) {
    const cast = this.casts.find((c) => c.seq === seq);
    if (!cast || cast.sentAt !== undefined) return;
    cast.sentAt = performance.now();
    cast.status = "sent";
    emit();
  }

  /** Mark queued casts that never got an individual ack because a newer
   *  cast overtook them while the link was down. */
  supersedeBefore(latestSeq: number) {
    for (const cast of this.casts) {
      if (cast.seq < latestSeq && cast.status !== "acked" && cast.status !== "superseded") {
        cast.status = "superseded";
      }
    }
    emit();
  }

  logAck(seq: number, scene: { model: string; step: number }, drawn: { model: string; step: number; at: number },
    recoveryWaitMs?: number): AckRecord {
    const ack: AckRecord = {
      id: this.nextAck++, seq, model: scene.model, step: scene.step,
      at: performance.now(), drawnModel: drawn.model, drawnStep: drawn.step,
      drawnAt: drawn.at, recoveryWaitMs,
    };
    this.acks.push(ack);
    const cast = this.casts.find((c) => c.seq === seq);
    if (cast) {
      cast.ackedAt = ack.at;
      cast.status = "acked";
      if (cast.sentAt !== undefined) cast.ackWaitMs = ack.at - cast.sentAt;
      cast.pressToAckMs = ack.at - cast.issuedAt;
    }
    emit();
    return ack;
  }

  logPaint(role: ScreenRole, model: string, step: number, reason: PaintRecord["reason"], seq?: number): PaintRecord {
    const paint: PaintRecord = {
      id: this.nextPaint++, role, model, step, at: performance.now(), seq, reason,
    };
    this.paints.push(paint);
    if (this.paints.length > 300) this.paints.shift();
    emit();
    return paint;
  }

  logPresentWait(seq: number, model: string, step: number, waitMs: number,
    samePump: boolean, recovery: boolean) {
    this.presentWaits.push({ seq, model, step, waitMs, samePump, recovery });
    if (this.presentWaits.length > 300) this.presentWaits.shift();
    emit();
  }

  /**
   * The acceptance statistic, measured ON THE AUDIENCE SCREEN: online,
   * same-pump step operations whose correct frame was presented within 200 ms
   * of the instruction reaching that screen.
   */
  audiencePresentLatency() {
    const samples = this.presentWaits
      .filter((w) => w.samePump && !w.recovery)
      .map((w) => w.waitMs)
      .sort((a, b) => a - b);
    if (!samples.length) return { count: 0, under200: 0, ratio: 1, p95: 0, samples };
    const under200 = samples.filter((ms) => ms < 200).length;
    const p95Index = Math.min(samples.length - 1, Math.ceil(0.95 * samples.length) - 1);
    return { count: samples.length, under200, ratio: under200 / samples.length, p95: samples[p95Index], samples };
  }

  openOfflineWindow(network: string): OfflineWindow {
    const window: OfflineWindow = {
      id: this.nextWindow++, startedAt: performance.now(), network, issuedSeqs: [],
    };
    this.offlineWindows.push(window);
    emit();
    return window;
  }

  noteOfflineCast(seq: number) {
    const window = this.offlineWindows[this.offlineWindows.length - 1];
    if (window && window.endedAt === undefined && !window.issuedSeqs.includes(seq)) {
      window.issuedSeqs.push(seq);
      emit();
    }
  }

  closeOfflineWindow(): OfflineWindow | undefined {
    const window = this.offlineWindows[this.offlineWindows.length - 1];
    if (!window || window.endedAt !== undefined) return window;
    window.endedAt = performance.now();
    window.durationMs = window.endedAt - window.startedAt;
    emit();
    return window;
  }

  markRecovery(firstNewSeq: number, restoreWaitMs: number) {
    const window = this.offlineWindows[this.offlineWindows.length - 1];
    if (window && window.endedAt !== undefined) {
      window.firstNewSeq = firstNewSeq;
      window.restoreWaitMs = restoreWaitMs;
      emit();
    }
  }

  /**
   * The acceptance statistic: online, same-pump step operations whose audience
   * round trip (sent -> acked after a real audience paint) beat 200 ms.
   */
  onlineSamePumpLatency() {
    const samples = this.casts
      .filter((c) => c.phase === "online" && c.samePump && c.ackWaitMs !== undefined)
      .map((c) => c.ackWaitMs as number)
      .sort((a, b) => a - b);
    if (!samples.length) return { count: 0, under200: 0, ratio: 1, p95: 0, samples };
    const under200 = samples.filter((ms) => ms < 200).length;
    const p95Index = Math.min(samples.length - 1, Math.ceil(0.95 * samples.length) - 1);
    return { count: samples.length, under200, ratio: under200 / samples.length, p95: samples[p95Index], samples };
  }

  markFirstFrame() {
    if (this.marks.firstFrameAt === undefined) {
      // Navigation-relative: the kiosk's requirement is about the visitor's
      // wait from page open, not from React mount.
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      const t = performance.now();
      this.marks.firstFrameAt = t;
      this.marks.navStart = nav?.startTime ?? 0;
      this.marks.firstFrameFromNav = t;
      emit();
    }
  }

  markFirstRotate() {
    if (this.marks.firstRotateAt === undefined) {
      this.marks.firstRotateAt = performance.now();
      emit();
    }
  }

  markFirstFullTurn() {
    if (this.marks.firstFullTurnAt === undefined) {
      this.marks.firstFullTurnAt = performance.now();
      emit();
    }
  }

  snapshot() {
    return {
      bootAt: this.bootAt,
      receivedBytes: this.receivedBytes(),
      requests: this.requests.map((r) => ({ ...r })),
      stages: this.stages.map((s) => ({ ...s })),
      events: this.events.map((e) => ({ ...e })),
      casts: this.casts.map((c) => ({ ...c })),
      acks: this.acks.map((a) => ({ ...a })),
      paints: this.paints.map((p) => ({ ...p })),
      presentWaits: this.presentWaits.map((w) => ({ ...w })),
      presentLatency: this.audiencePresentLatency(),
      ackLatency: this.onlineSamePumpLatency(),
      offlineWindows: this.offlineWindows.map((w) => ({ ...w, issuedSeqs: [...w.issuedSeqs] })),
      latency: this.onlineSamePumpLatency(),
      marks: { ...this.marks },
      impellerBytes: this.bytesForSuffix(":detail"),
      firstLapBytes: this.receivedBytesBefore(this.marks.firstFullTurnAt),
      siblingHomeBytes: this.requests
        .filter((r) => r.purpose === "sibling" && r.status === "ok")
        .reduce((sum, r) => sum + r.bytes, 0),
    };
  }
}

export const telemetry = new Telemetry();
