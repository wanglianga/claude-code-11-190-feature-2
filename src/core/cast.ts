// Dual-screen cast protocol.
//
// The two screens are independent documents in the same browser: the tablet
// (control page) owns the operator's selections, the landscape audience page
// owns the projector canvas. They talk over a BroadcastChannel — there is no
// server-side session, so either page can be opened or reloaded on its own.
//
// Delivery rules implemented here:
//   * every director action gets a monotonic seq; the audience only ever
//     chases the NEWEST seq (older messages are discarded, never replayed);
//   * while the link is "down" the tablet keeps queued selections locally and
//     sends nothing; on resume it transmits exactly one resync show carrying
//     the latest scene, so steps passed through offline can never be back-filled
//     onto the audience screen;
//   * a confirmation ("painted") is emitted only after the audience renderer
//     has actually drawn a frame whose identity matches that seq; the tablet
//     gates the operator hint on that confirmation.

import type { PumpId } from "./controller";
import type { Step } from "./renderer";
import { telemetry } from "./telemetry";

export interface CastScene {
  model: PumpId;
  step: Step;
}

export type CastMessage =
  | { type: "show"; seq: number; scene: CastScene; resync: boolean }
  | { type: "hello"; from: "tablet" | "audience"; seq?: number; scene?: CastScene }
  | { type: "painted"; seq: number; scene: CastScene; drawnAt: number; audienceSeq: number };

export const CAST_CHANNEL = "pump-cast-v2";

export type LinkStatus = "idle" | "connected" | "offline";

export interface CastRowState {
  seq: number;
  scene: CastScene;
  status: "queued" | "sent" | "acked" | "superseded";
  phase: "online" | "offline";
  detail: string;
}

export interface TabletCastSnapshot {
  status: LinkStatus;
  offline: boolean;
  latestSeq: number;
  latestScene: CastScene;
  ackedSeq: number;
  /** Seq whose painted confirmation is currently lighting the operator hint. */
  confirmedSeq: number;
  audiencePresent: boolean;
  audienceScene?: CastScene;
  rows: CastRowState[];
}

const networkLabel = () =>
  (window as unknown as { __castNetworkLabel?: string }).__castNetworkLabel ??
  "5 Mbps / 100 ms RTT（沿用中断前条件）";

function sameScene(a: CastScene | undefined, b: CastScene | undefined) {
  return !!a && !!b && a.model === b.model && a.step === b.step;
}

/** Tablet-side state machine. */
export class TabletCast {
  private channel: BroadcastChannel;
  private seq = 0;
  private latest: { seq: number; scene: CastScene } = { seq: 0, scene: { model: "A", step: 0 } };
  private rows = new Map<number, CastRowState>();
  private offline = false;
  private audiencePresent = false;
  private audienceScene: CastScene | undefined;
  private ackedSeq = -1;
  private reconnectAt: number | undefined;
  private helloTimer: number | undefined;
  private listeners = new Set<() => void>();

  constructor() {
    this.channel = new BroadcastChannel(CAST_CHANNEL);
    this.channel.onmessage = (event: MessageEvent<CastMessage>) => this.onMessage(event.data);
    // In case the audience page was opened first.
    this.channel.postMessage({ type: "hello", from: "tablet" } satisfies CastMessage);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }

  /** Operator pressed a button (or an automation API drove the same path). */
  issue(scene: CastScene, detail: string) {
    this.seq += 1;
    const seq = this.seq;
    const samePump = scene.model === this.latest.scene.model;
    const phase = this.offline ? "offline" : "online";
    telemetry.logCast(seq, scene.model, scene.step, detail, phase, samePump);
    const row: CastRowState = { seq, scene, status: phase === "offline" ? "queued" : "sent", phase, detail };
    this.rows.set(seq, row);
    // Anything older that has not been confirmed is now overtaken.
    for (const [olderSeq, older] of this.rows) {
      if (olderSeq < seq && older.status !== "acked") older.status = "superseded";
    }
    telemetry.supersedeBefore(seq);
    this.latest = { seq, scene };
    if (this.offline) {
      telemetry.noteOfflineCast(seq);
    } else {
      this.postShow(seq, scene, false);
    }
    this.emit();
  }

  private postShow(seq: number, scene: CastScene, resync: boolean) {
    this.channel.postMessage({ type: "show", seq, scene, resync } satisfies CastMessage);
    telemetry.markCastSent(seq);
    const row = this.rows.get(seq);
    if (row && row.status === "queued") row.status = "sent";
  }

  disconnect() {
    if (this.offline) return;
    this.offline = true;
    this.audiencePresent = false;
    telemetry.openOfflineWindow(networkLabel());
    if (this.helloTimer) window.clearInterval(this.helloTimer);
    this.emit();
  }

  reconnect() {
    if (!this.offline) return;
    this.offline = false;
    this.reconnectAt = performance.now();
    telemetry.closeOfflineWindow();
    // Handshake: find the audience, then push the single latest scene.
    this.channel.postMessage({ type: "hello", from: "tablet" } satisfies CastMessage);
    this.helloTimer = window.setInterval(() => {
      if (this.audiencePresent || this.offline) {
        window.clearInterval(this.helloTimer);
        this.helloTimer = undefined;
        return;
      }
      this.channel.postMessage({ type: "hello", from: "tablet" } satisfies CastMessage);
    }, 400);
    this.emit();
  }

  get isOffline() {
    return this.offline;
  }

  private onMessage(msg: CastMessage) {
    if (msg.type === "hello" && msg.from === "audience") {
      this.audiencePresent = true;
      this.audienceScene = msg.scene;
      if (this.helloTimer) {
        window.clearInterval(this.helloTimer);
        this.helloTimer = undefined;
      }
      if (!this.offline) {
        // Either a fresh audience joined or the reconnect handshake completed:
        // always converge it to the newest scene in one resync message.
        this.postShow(this.latest.seq, this.latest.scene, true);
      }
      this.emit();
      return;
    }
    if (msg.type === "painted") {
      const row = this.rows.get(msg.seq);
      const expected = row?.scene ?? this.latest.scene;
      // The confirmation is only trustworthy if the drawn identity is the
      // scene this seq asked for — a stale/mismatched ack is dropped.
      if (!sameScene(msg.scene, expected)) return;
      const recoveryWait = this.reconnectAt !== undefined
        ? performance.now() - this.reconnectAt
        : undefined;
      telemetry.logAck(
        msg.seq,
        { model: msg.scene.model, step: msg.scene.step },
        { model: msg.scene.model, step: msg.scene.step, at: msg.drawnAt },
        recoveryWait,
      );
      if (recoveryWait !== undefined) {
        telemetry.markRecovery(msg.seq, recoveryWait);
        this.reconnectAt = undefined;
      }
      if (msg.seq > this.ackedSeq) this.ackedSeq = msg.seq;
      if (row) row.status = "acked";
      this.audienceScene = msg.scene;
      this.emit();
    }
  }

  /** The hint may light only once the newest scene has been confirmed. */
  hintConfirmed(): boolean {
    return this.ackedSeq >= this.latest.seq;
  }

  snapshot(): TabletCastSnapshot {
    return {
      status: this.offline ? "offline" : this.audiencePresent ? "connected" : "idle",
      offline: this.offline,
      latestSeq: this.latest.seq,
      latestScene: { ...this.latest.scene },
      ackedSeq: this.ackedSeq,
      confirmedSeq: Math.min(this.ackedSeq, this.latest.seq),
      audiencePresent: this.audiencePresent,
      audienceScene: this.audienceScene ? { ...this.audienceScene } : undefined,
      rows: [...this.rows.values()].map((r) => ({ ...r, scene: { ...r.scene } })),
    };
  }

  dispose() {
    if (this.helloTimer) window.clearInterval(this.helloTimer);
    this.channel.close();
    this.listeners.clear();
  }
}

/** Audience-side state machine: chase the newest seq, confirm real paints. */
export class AudienceCast {
  private channel: BroadcastChannel;
  private audienceSeq = 0;
  private desired: { seq: number; scene: CastScene } | undefined;
  private lastAckedSeq = -1;
  private onScreenModel: PumpId = "A";
  private receipts = new Map<number, { at: number; samePump: boolean; recovery: boolean }>();
  private listeners = new Set<() => void>();
  status: LinkStatus = "idle";

  /**
   * @param drive apply a scene to the local renderer; may be async (mesh fetch)
   * @param drawn identity of the frame currently on screen
   */
  constructor(
    private drive: (scene: CastScene, seq: number, reason: "cast" | "recovery") => Promise<unknown> | void,
    private drawn: () => CastScene,
  ) {
    this.channel = new BroadcastChannel(CAST_CHANNEL);
    this.channel.onmessage = (event: MessageEvent<CastMessage>) => this.onMessage(event.data);
    this.channel.postMessage({ type: "hello", from: "audience", seq: 0, scene: this.drawn() } satisfies CastMessage);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }

  private onMessage(msg: CastMessage) {
    if (msg.type === "hello" && msg.from === "tablet") {
      this.status = "connected";
      this.channel.postMessage({
        type: "hello", from: "audience", seq: this.desired?.seq ?? 0, scene: this.drawn(),
      } satisfies CastMessage);
      this.emit();
      return;
    }
    if (msg.type !== "show") return;
    // Newest-seq-wins: a newer show invalidates any in-flight older one.
    if (this.desired && msg.seq < this.desired.seq) return;
    const reason: "cast" | "recovery" = msg.resync ? "recovery" : "cast";
    this.receipts.set(msg.seq, {
      at: performance.now(),
      samePump: msg.scene.model === this.onScreenModel,
      recovery: msg.resync,
    });
    this.desired = { seq: msg.seq, scene: msg.scene };
    this.status = "connected";
    this.emit();
    // Driving only updates the scene; the confirmation is emitted later from
    // the renderer's presented-frame hook (see Controller.onFrame), never
    // before a matching frame has actually been painted.
    void this.drive(msg.scene, msg.seq, reason);
  }

  /**
   * Invoked from the audience Controller's presented-frame hook. Confirms the
   * newest desired scene only once a matching frame is physically on screen and
   * this seq has not been confirmed yet.
   */
  onPresentedFrame() {
    this.confirmIfDrawn();
  }

  /**
   * Confirm the newest desired scene once the frame physically on screen
   * matches it and this seq is not yet acked. No arguments: the truth comes
   * from the renderer's drawn() identity, not from the caller's expectation.
   */
  private confirmIfDrawn() {
    if (!this.desired) return;
    const wantSeq = this.desired.seq;
    const onScreen = this.drawn();
    const want = this.desired.scene;
    if (!sameScene(onScreen, want)) return;
    if (wantSeq === this.lastAckedSeq) return;
    this.lastAckedSeq = wantSeq;
    this.onScreenModel = want.model;
    const receipt = this.receipts.get(wantSeq);
    if (receipt) {
      telemetry.logPresentWait(
        wantSeq, want.model, want.step,
        Math.max(0, performance.now() - receipt.at),
        receipt.samePump, receipt.recovery,
      );
    }
    this.audienceSeq += 1;
    this.channel.postMessage({
      type: "painted", seq: wantSeq, scene: want,
      drawnAt: performance.now(), audienceSeq: this.audienceSeq,
    } satisfies CastMessage);
    this.emit();
  }

  get desiredScene(): CastScene | undefined {
    return this.desired ? { ...this.desired.scene } : undefined;
  }

  /**
   * Re-apply the newest desired scene after the audience renderer finished
   * booting. A resync can arrive during boot (the hello is sent early), before
   * the Controller can accept steps; without this flush that first instruction
   * would be silently dropped and the projector would keep its boot identity.
   */
  flushDesired() {
    if (!this.desired) return;
    void this.drive(this.desired.scene, this.desired.seq, "cast");
  }

  dispose() {
    this.channel.close();
    this.listeners.clear();
  }
}
