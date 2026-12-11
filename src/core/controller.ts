// Visitor-facing state machine.
//
// Boot        : fetch exhibits.json + the selected pump's *home* mesh only;
//               draw the first frame; then fetch that pump's impeller
//               fragment in the background (never a sibling's).
// Step change : commit step + labels + guard rail only once the fragment the
//               step needs is resident. While waiting, the outgoing frame
//               keeps its identity and its guard position.
// Pump switch : abort the outgoing pump's in-flight fragment; commit the new
//               pump atomically (mesh, step, labels, presence) when its home
//               mesh lands. Stale bodies can never replace the view.
// Turntable   : drag with inertia + arrow keys; first full turn recorded.

import { parseMesh, type MeshContainer } from "./mesh";
import { Renderer, type RenderState, type Step } from "./renderer";
import { telemetry, type RequestRecord, type ScreenRole } from "./telemetry";
import type { CastScene } from "./cast";

export type PumpId = "A" | "B";

export interface BudgetConfig {
  firstViewBytes: number;
  detailBytes: number;
  firstLapBudgetBytes: number;
}

export interface Exhibit {
  id: PumpId;
  name: string;
  code: string;
  kind: string;
  tagline: string;
  intro: string;
  features: string[];
  description: { guard: string; handle: string; bolts: string; plate: string };
  handle: "horizontal" | "vertical";
  bolts: number;
  blade: { count: number; style: string; name: string };
  steps: { id: number; title: string; hint: string; parts: string[] }[];
  assets: { home: string; detail: string };
}

export interface Catalog {
  venue: string;
  title: string;
  subtitle: string;
  budget: BudgetConfig;
  exhibits: Exhibit[];
}

export interface DisplayedIdentity {
  model: PumpId;
  step: Step;
  bladeCount: number;
  partNames: string[];
}

export interface ViewSnapshot {
  model: PumpId;
  step: Step;
  angle: number;
  displayed: DisplayedIdentity;
  guardOpen: number;
  focus: number;
  selectedPart?: number;
  request: { kind: "step" | "pump"; targetModel: PumpId; targetStep: Step } | undefined;
  interaction: string;
  turnProgress: number;
  bootError?: string;
}

export interface Hooks {
  onSnapshot(snapshot: ViewSnapshot): void;
  onFirstFrame(ms: number): void;
  onError(message: string): void;
  /** Fired whenever the on-screen identity (model/step) actually changes. */
  onIdentity?(identity: { model: PumpId; step: Step; reason: "boot" | "local" | "cast" | "recovery"; seq?: number }): void;
}

const EMPTY_IDENTITY: DisplayedIdentity = { model: "A", step: 0, bladeCount: 0, partNames: ["整机"] };

export class Controller {
  renderer!: Renderer;
  catalog: Catalog | undefined;
  private hooks: Hooks;
  private role: ScreenRole;
  private exhibit: Exhibit | undefined;
  private current: { model: PumpId; step: Step } = { model: "A", step: 0 };
  private displayed: DisplayedIdentity = EMPTY_IDENTITY;
  private angle = 0;
  private guardOpen = 0;
  private presence = 1;
  private focus = 0;
  private selectedPart: number | undefined;
  private interaction = "静止";
  private running = false;
  private raf = 0;
  private settleTicks = 0;
  private lastFrameAt = 0;
  private realDt = 0;
  private pointerUpAt: number | undefined;
  private firstFrameSent = false;
  private meshes = new Map<string, MeshContainer>();
  private request: { kind: "step" | "pump"; targetModel: PumpId; targetStep: Step; guardWasOpen: boolean; startedAt: number; record?: RequestRecord; reason: "boot" | "local" | "cast" | "recovery" } | undefined;
  private detailInFlight = false;
  private drag: { lastX: number; lastT: number } | undefined;
  private velocity = 0;
  private turnStartAngle: number | undefined;
  private turnDoor = false;
  private turnProgress = 0;
  private disposed = false;
  private visited: Set<string> | undefined;
  /** Identity currently on screen vs. the last identity hook fired. */
  private lastIdentityKey = "";
  private pendingCastSeq: number | undefined;
  private castReason: "cast" | "recovery" = "cast";
  bootError: string | undefined;

  /**
   * Instant mode (audience projector): no guard/focus easing — each cast lands
   * directly on its target pose and the render loop sleeps after a couple of
   * frames. The projector must not spend a second animating while the next
   * instruction may already be queued, and skipping the animation removes the
   * SwiftShader frame contention that otherwise starves the cast/ack path.
   */
  private readonly instant: boolean;

  constructor(public canvas: HTMLCanvasElement, hooks: Hooks, role: ScreenRole = "local") {
    this.hooks = hooks;
    this.role = role;
    this.instant = role === "cast";
  }

  private key(model: PumpId, kind: "home" | "detail") {
    return `${model}:${kind}`;
  }

  snapshot(): ViewSnapshot {
    return {
      model: this.current.model,
      step: this.current.step,
      angle: ((this.angle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2),
      displayed: { ...this.displayed, partNames: [...this.displayed.partNames] },
      guardOpen: this.guardOpen,
      focus: this.focus,
      selectedPart: this.selectedPart,
      request: this.request
        ? { kind: this.request.kind, targetModel: this.request.targetModel, targetStep: this.request.targetStep }
        : undefined,
      interaction: this.interaction,
      turnProgress: this.turnProgress,
      bootError: this.bootError,
    };
  }

  notify() {
    this.wake();
    this.hooks.onSnapshot(this.snapshot());
  }

  /**
   * Fire the identity hook exactly once per NEW on-screen identity. The hook
   * (and its paint telemetry) is emitted from the render loop only AFTER the
   * frame carrying that identity was actually presented — never at state commit
   * time. rAF redraws of the same scene never count as a new painting.
   */
  private pendingIdentity: { model: PumpId; step: Step; reason: "boot" | "local" | "cast" | "recovery" } | undefined;

  private markIdentity(model: PumpId, step: Step, reason: "boot" | "local" | "cast" | "recovery") {
    this.pendingIdentity = { model, step, reason };
    if (this.instant) {
      // Headless/background documents throttle rAF and clamp timers to ~1 s,
      // but the incoming BroadcastChannel task and fetch continuations are not
      // throttled. Always present directly from THIS task (even if an rAF
      // chain happens to still be settling), so the projector paints and
      // confirms within the message's own turn instead of waiting on a
      // throttled animation frame. A single draw here costs ~1 ms; any rAF
      // frame that follows simply redraws the same settled identity.
      this.renderOneFrame();
    } else {
      this.wake();
    }
  }

  private flushIdentityIfPainted() {
    const identity = this.pendingIdentity;
    if (!identity) return;
    const key = `${identity.model}:${identity.step}`;
    if (this.lastIdentityKey === key) {
      this.pendingIdentity = undefined;
      this.resolveSceneWaiters(identity.model, identity.step);
      return;
    }
    this.lastIdentityKey = key;
    this.pendingIdentity = undefined;
    const seq = identity.reason === "cast" || identity.reason === "recovery" ? this.pendingCastSeq : undefined;
    telemetry.logPaint(this.role, identity.model, identity.step, identity.reason, seq);
    this.hooks.onIdentity?.({ model: identity.model, step: identity.step, reason: identity.reason, seq });
    this.resolveSceneWaiters(identity.model, identity.step);
  }

  private sceneWaiters = new Set<(scene: { model: PumpId; step: Step }) => void>();

  private resolveSceneWaiters(model: PumpId, step: Step) {
    for (const resolve of [...this.sceneWaiters]) resolve({ model, step });
    this.sceneWaiters.clear();
  }

  /**
   * Audience-screen entry point: bring the on-screen identity to `scene`,
   * resolving only once the renderer has actually presented that identity.
   * A newer call supersedes an older one (the older promise resolves when the
   * newest scene lands, and the caller's generation check drops the stale ack),
   * so intermediate steps are never drawn nor confirmed.
   */
  gotoScene(scene: CastScene, seq: number, reason: "cast" | "recovery" = "cast"): Promise<{ model: PumpId; step: Step }> {
    this.pendingCastSeq = seq;
    this.castReason = reason;
    const already = this.displayed.model === scene.model && this.displayed.step === scene.step;
    if (already) {
      this.markIdentity(scene.model, scene.step, reason);
      // Same-identity resync: still present a fresh frame so the confirmation
      // follows a real painted frame rather than a memory of one.
      this.wake();
      return Promise.resolve({ model: scene.model, step: scene.step });
    }
    const promise = new Promise<{ model: PumpId; step: Step }>((resolve) => this.sceneWaiters.add(resolve));
    if (scene.model !== this.current.model) {
      this.selectPump(scene.model, scene.step, reason);
    } else {
      this.setStep(scene.step, reason);
    }
    this.wake();
    return promise;
  }

  /** Identity of the frame physically on screen right now. */
  drawnScene(): CastScene {
    return { model: this.displayed.model, step: this.displayed.step };
  }

  /** Reason the most recent externally-driven identity change had. */
  get lastCastReason() {
    return this.castReason;
  }

  async boot() {
    if (this.disposed) return;
    try {
      // 1) Manifest is inlined at build time; no extra round trip.
      const inline = document.getElementById("exhibits-data")?.textContent;
      let text: string;
      if (inline) {
        text = inline;
        const rec = telemetry.startRequest("exhibits", "(inline)", "manifest", this.role);
        telemetry.finishRequest(rec, 0);
      } else {
        const manifest = telemetry.startRequest("exhibits", "./assets/exhibits.json", "manifest", this.role);
        const response = await fetch("./assets/exhibits.json", { cache: "no-store" });
        if (!response.ok) throw new Error("无法读取展品资料");
        text = await response.text();
        telemetry.finishRequest(manifest, text.length);
      }
      if (this.disposed) return;
      const catalog = JSON.parse(text) as Catalog;
      this.catalog = catalog;
      const exhibit = catalog.exhibits[0];
      this.exhibit = exhibit;

      // 2) Start the home fragment fetch now; while it is in flight we pay
      // the one-off WebGL2 init cost, so the two overlap instead of serialise.
      const record = telemetry.startRequest(`${exhibit.id}:home`, exhibit.assets.home, "first-view", this.role);
      const homePromise = this.fetchMesh(exhibit.assets.home, record);
      const homeBuffer = await homePromise;
      if (this.disposed) return;
      this.meshes.set(this.key(exhibit.id, "home"), parseMesh(homeBuffer));
      // Build the GL context only once the body is in hand: SwiftShader's
      // context creation blocks the main thread and otherwise stalls the
      // fetch callback behind it under CI emulation.
      this.renderer = new Renderer(this.canvas, this.instant ? 1280 : 0);
      this.bindInput();
      this.current = { model: exhibit.id, step: 0 };
      this.displayed = {
        model: exhibit.id, step: 0, bladeCount: exhibit.blade.count,
        partNames: exhibit.steps[0].parts,
      };
      this.presence = 1;
      this.guardOpen = 0;
      this.renderer.upload({ home: this.meshes.get(this.key(exhibit.id, "home"))! });
      this.startLoop();
      // Background fragment for THIS pump only, after the first frame path
      // has already been unblocked.
      queueMicrotask(() => void this.loadDetail(exhibit.id, "impeller"));
      this.markIdentity(exhibit.id, 0, "boot");
      this.notify();
    } catch (error) {
      this.bootError = error instanceof Error ? error.message : String(error);
      this.hooks.onError(this.bootError);
      this.notify();
    }
  }

  private async fetchMesh(url: string, record: RequestRecord): Promise<ArrayBuffer> {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error(`资源读取失败 ${response.status}`);
    const buffer = await response.arrayBuffer();
    telemetry.finishRequest(record, buffer.byteLength);
    return buffer;
  }

  /** Load the impeller fragment for `model` (at most once). */
  private loadDetail(model: PumpId, purpose: RequestRecord["purpose"]): Promise<MeshContainer | undefined> {
    const key = this.key(model, "detail");
    const resident = this.meshes.get(key);
    if (resident) return Promise.resolve(resident);
    if (this.detailInFlight) return Promise.resolve(undefined);
    const exhibit = this.catalog?.exhibits.find((e) => e.id === model);
    if (!exhibit) return Promise.resolve(undefined);
    this.detailInFlight = true;
    const record = telemetry.startRequest(key, exhibit.assets.detail, purpose, this.role);
    return this.fetchMesh(exhibit.assets.detail, record)
      .then((buffer) => {
        this.detailInFlight = false;
        const mesh = parseMesh(buffer);
        // Cache the CPU copy regardless; it is valid exhibit data and may be
        // wanted later. But NEVER upload it unless it belongs to the pump that
        // is current *right now* — a fragment that arrives after the visitor
        // already switched away must not replace the on-screen pump.
        this.meshes.set(key, mesh);
        const samePump = model === this.current.model;
        if (samePump) {
          const home = this.meshes.get(this.key(model, "home"));
          if (home) {
            this.presence = Math.min(1, this.presence);
            this.renderer.upload({ home, detail: mesh });
          }
          this.reconcileFragment(model);
        }
        return mesh;
      })
      .catch((error) => {
        this.detailInFlight = false;
        telemetry.failRequest(record);
        if (this.request?.kind === "step" && this.request.targetModel === model) {
          this.request = undefined;
          this.notify();
        }
        void error;
        return undefined;
      });
  }

  private reconcileFragment(model: PumpId) {
    const request = this.request;
    if (!request || request.targetModel !== model) return;
    if (model !== this.current.model) return;
    if (!this.meshes.has(this.key(model, "detail")) || !this.meshes.has(this.key(model, "home"))) return;
    this.applyIdentity(model, request.targetStep, request, request.reason);
  }

  /** Commit a step/model change in one atomic identity update. */
  private applyIdentity(model: PumpId, step: Step, request?: Controller["request"],
    reason: "boot" | "local" | "cast" | "recovery" = "local") {
    const exhibit = this.catalog?.exhibits.find((e) => e.id === model);
    const home = this.meshes.get(this.key(model, "home"));
    const detail = this.meshes.get(this.key(model, "detail"));
    // A closed-guard view (step 0) needs only the home fragment.
    if (!exhibit || !home || (step > 0 && !detail)) return;
    // If a newer pump switch has since been requested, a pump commit for the
    // old model must not run — history already moved on.
    if (request?.kind === "pump" && this.request && this.request !== request) {
      if (this.request.kind === "pump" && this.request.targetModel !== model) return;
    }
    const fromCache = false;
    const waited = request?.record ? (request.record.finishedAt ?? performance.now()) - request.record.startedAt : 0;
    this.renderer.upload({ home, detail });
    if (step === 0) {
      // start the impeller fragment for this pump now, so the next step is
      // instant; it is background work and does not mutate the current view.
      queueMicrotask(() => void this.loadDetail(model, "impeller"));
    }
    this.current = { model, step };
    this.exhibit = exhibit;
    this.displayed = {
      model, step, bladeCount: exhibit.blade.count,
      partNames: exhibit.steps[step]?.parts ?? [],
    };
    this.request = undefined;
    this.selectedPart = undefined;
    this.markIdentity(model, step, reason);
    if (request?.kind === "pump") {
      telemetry.logEvent("switch", `切换到 ${model} 型水泵`, request.record?.bytes ?? 0, Math.max(0, performance.now() - request.startedAt));
    }
    const revisit = request === undefined && step === 2 && this.visited?.has(model + ":2");
    if (step === 2) {
      this.visited ??= new Set();
      this.visited.add(model + ":2");
      telemetry.logEvent(revisit ? "revisit" : "open", revisit ? "回看内部" : "首次查看叶轮", 0,
        request ? Math.max(0, performance.now() - request.startedAt) : 0);
    }
    this.notify();
    telemetry.recordStage(
      `${model} · ${exhibit.steps[step].title}`,
      { model, step, bladeCount: exhibit.blade.count, partNames: this.displayed.partNames },
      Math.max(0, waited),
      fromCache,
      request?.startedAt,
    );
  }

  /** Guard motion target: follow the committed step, never run ahead of it. */
  private guardTarget(): number {
    if (this.request && this.request.kind === "step") {
      // hold the outgoing step's guard position until the fragment lands
      return this.request.guardWasOpen ? 1 : 0.35;
    }
    if (this.request && this.request.kind === "pump") {
      return this.request.guardWasOpen ? 1 : 0;
    }
    return this.current.step === 0 ? 0 : 1;
  }

  setStep(step: Step, reason: "boot" | "local" | "cast" | "recovery" = "local") {
    if (!this.exhibit || !this.renderer) return;
    const model = this.current.model;
    // A disassembly instruction freezes the turntable: the operator is asking
    // for a specific view, so residual spin must not change the facing.
    this.velocity = 0;
    if (this.drag === undefined) this.interaction = "静止";
    if (this.request) {
      // A pump switch owns the commit; pending pump targets keep their place.
      if (this.request.kind === "pump") {
        if (step === 0) {
          this.request = undefined;
        } else {
          return;
        }
      } else if (step <= 1) {
        // Closing/opening needs no new bytes; a superseded impeller request
        // is harmless because its late fragment is gated on the current pump.
        this.request = undefined;
      } else {
        return;
      }
    }
    if (step === this.current.step) {
      // replay: same step, same identity; do not reload anything
      this.notify();
      return;
    }
    const target = step;
    if (target === 1 || target === 0) {
      const kind = target === 1 ? "open" : "close";
      telemetry.logEvent(kind, target === 1 ? "打开护罩" : "合回护罩");
    }
    // Steps 1 (guard open) and 2 (impeller close-up) both render impeller
    // parts, so both need the detail fragment. If it is not resident yet,
    // register a pending step and retry the commit when the fragment lands —
    // otherwise the first cast into step 1 during a slow load would be dropped
    // with no later reconciliation.
    if (step > 0 && !this.meshes.has(this.key(model, "detail"))) {
      const record = telemetry.requests.find((r) => r.key === this.key(model, "detail") && r.status === "loading");
      this.request = {
        kind: "step", targetModel: model, targetStep: step,
        guardWasOpen: this.guardOpen >= 0.5, startedAt: performance.now(), record, reason,
      };
      this.notify();
      void this.loadDetail(model, "impeller");
      return;
    }
    // fragment resident or step 0: atomic commit, guard then animates
    this.applyIdentity(model, step, undefined, reason);
  }

  /** Step 1 (guard open) commits now; step 2 might need the fragment. */
  openGuard() { this.setStep(1); }
  closeGuard() { this.setStep(0); }
  studyImpeller() { this.setStep(2); }

  selectPump(model: PumpId, explicitStep?: Step, reason: "boot" | "local" | "cast" | "recovery" = "local") {
    if (!this.catalog || !this.exhibit || !this.renderer) return;
    if (model === this.current.model && !this.request) {
      // A cast may target a different step of the pump already on screen.
      if (explicitStep !== undefined && explicitStep !== this.current.step) this.setStep(explicitStep, reason);
      return;
    }
    if (this.request?.kind === "pump" && this.request.targetModel === model) return;
    // A pump switch supersedes any pending step request; the older fragment,
    // when it lands, is ignored because reconcileFragment keys on the target
    // model.
    if (this.request) this.request = undefined;
    const exhibit = this.catalog.exhibits.find((e) => e.id === model);
    if (!exhibit) return;
    const targetStep: Step = explicitStep ?? (this.current.step === 0 ? 0 : 2);
    this.selectedPart = undefined;
    this.request = {
      kind: "pump", targetModel: model, targetStep,
      guardWasOpen: this.guardOpen >= 0.5, startedAt: performance.now(),
      record: undefined, reason,
    };
    this.notify();
    const existingHome = this.meshes.get(this.key(model, "home"));
    const existingDetail = this.meshes.get(this.key(model, "detail"));
    if (existingHome && (targetStep === 0 || existingDetail)) {
      this.applyIdentity(model, targetStep, this.request, reason);
      return;
    }
    const record = telemetry.startRequest(`${model}:home`, exhibit.assets.home, "sibling", this.role);
    this.request.record = record;
    void this.fetchMesh(exhibit.assets.home, record)
      .then((buffer) => {
        if (this.request?.targetModel !== model) return;
        this.meshes.set(this.key(model, "home"), parseMesh(buffer));
        if (targetStep > 0) {
          return this.loadDetailForSwitch(model).then(() => {
            if (this.request?.targetModel === model) this.applyIdentity(model, targetStep, this.request, reason);
          });
        }
        this.applyIdentity(model, 0, this.request, reason);
      })
      .catch((error) => {
        telemetry.failRequest(record);
        this.request = undefined;
        this.notify();
        void error;
      });
  }

  private loadDetailForSwitch(model: PumpId): Promise<void> {
    const exhibit = this.catalog?.exhibits.find((e) => e.id === model);
    if (!exhibit) return Promise.resolve();
    if (this.meshes.has(this.key(model, "detail"))) return Promise.resolve();
    const record = telemetry.startRequest(`${model}:detail`, exhibit.assets.detail, "sibling", this.role);
    return this.fetchMesh(exhibit.assets.detail, record).then((buffer) => {
      this.meshes.set(this.key(model, "detail"), parseMesh(buffer));
    });
  }

  // ---- turntable ----------------------------------------------------------

  private addAngle(delta: number) {
    if (delta === 0) return;
    if (this.turnStartAngle === undefined) {
      this.turnStartAngle = this.angle;
      this.turnDoor = false;
      this.turnProgress = 0;
      telemetry.markFirstRotate();
    }
    this.angle += delta;
    const span = Math.abs(this.angle - this.turnStartAngle);
    this.turnProgress = Math.min(1, span / (Math.PI * 2));
    if (!this.turnDoor && span >= Math.PI * 2) {
      this.turnDoor = true;
      telemetry.markFirstFullTurn();
      telemetry.logEvent("lap", "外观转满一圈", 0, 0);
      this.interaction = "第一圈完成";
    }
    this.notify();
  }

  nudge(delta: number) { this.addAngle(delta); }

  /** Test/automation helper: set the absolute turntable angle. */
  setAngle(angle: number) {
    if (this.turnStartAngle === undefined) {
      this.turnStartAngle = this.angle;
      telemetry.markFirstRotate();
    }
    this.angle = angle;
    const span = Math.abs(this.angle - this.turnStartAngle);
    this.turnProgress = Math.min(1, span / (Math.PI * 2));
    if (!this.turnDoor && span >= Math.PI * 2) {
      this.turnDoor = true;
      telemetry.markFirstFullTurn();
    }
    this.notify();
  }

  private bindInput() {
    const canvas = this.canvas;
    if (!this.renderer) return;
    canvas.tabIndex = 0;
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", "可旋转的水泵模型：拖动或按左右方向键转动");
    canvas.addEventListener("pointerdown", (event) => {
      this.drag = { lastX: event.clientX, lastT: performance.now() };
      this.velocity = 0;
      this.pointerUpAt = undefined;
      try { canvas.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      this.interaction = "拖动旋转";
      this.wake();
    });
    canvas.addEventListener("pointermove", (event) => {
      if (!this.drag) return;
      const dx = event.clientX - this.drag.lastX;
      const dt = Math.max(1, performance.now() - this.drag.lastT);
      this.drag.lastX = event.clientX;
      this.drag.lastT = performance.now();
      this.velocity = (dx / 240) / (dt / 1000);
      this.addAngle(dx / 240);
    });
    const release = (event: PointerEvent) => {
      if (!this.drag) return;
      this.drag = undefined;
      this.pointerUpAt = performance.now();
      try { canvas.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
      if (Math.abs(this.velocity) > 0.3) this.interaction = "惯性旋转";
      else { this.velocity = 0; this.interaction = "静止"; }
    };
    canvas.addEventListener("pointerup", release);
    canvas.addEventListener("pointercancel", release);
    canvas.addEventListener("keydown", (event) => {
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        this.addAngle(event.key === "ArrowLeft" ? -0.2 : 0.2);
      }
    });
    canvas.addEventListener("click", (event) => {
      const picked = this.renderer.pick(stateOf(this), event.clientX, event.clientY);
      this.selectedPart = picked?.id;
      this.notify();
    });
  }

  private startLoop() {
    if (this.running || !this.renderer) return;
    this.running = true;
    this.lastFrameAt = performance.now();
    if (this.meshes.size) {
      const model = this.current.model;
      const home = this.meshes.get(this.key(model, "home"));
      if (home) this.renderer.upload({ home });
    }
    const tick = (now: number) => {
      if (this.disposed) { this.running = false; return; }
      this.lastFrameAt = now;
      this.renderOneFrame();
      if (this.instant) {
        // Projector: present one frame for the new identity, then sleep until
        // the next cast arrives (event-driven, no idle GL/main-thread load).
        if (this.isSettled()) {
          this.settleTicks += 1;
          if (this.settleTicks >= 1) {
            this.running = false;
            this.raf = 0;
            return;
          }
        } else {
          this.settleTicks = 0;
        }
      }
      // Tablet: keep the continuous loop exactly like the baseline kiosk so
      // drag inertia, guard tweens and frame timing are unchanged.
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  /** Present exactly one frame and release any identity/ack waiting on it. */
  private renderOneFrame() {
    if (!this.renderer) return;
    const now = performance.now();
    const realDt = Math.max(0, (now - this.lastFrameAt) / 1000);
    // Clamped dt keeps a long throttled frame from jumping the animation;
    // realDt is still used below so inertia decays on wall-clock time.
    const dt = Math.min(0.05, realDt);
    this.realDt = realDt;
    this.lastFrameAt = now;
    this.stepSimulation(dt);
    const drawn = this.renderer.draw(this.renderState());
    if (drawn) {
      if (!this.firstFrameSent) {
        this.firstFrameSent = true;
        telemetry.markFirstFrame();
        this.hooks.onFirstFrame(telemetry.marks.firstFrameFromNav ?? performance.now());
      }
      // Identity telemetry/acks are released only after the frame carrying
      // that identity was actually presented by the GL pipeline.
      this.flushIdentityIfPainted();
      this.onFrame?.({ model: this.current.model, step: this.current.step });
    }
  }

  /**
   * Restart presentation after an external state change (cast, input).
   *
   * The tablet runs an rAF loop (drag/guard animation). The projector page is
   * fully event-driven: it never keeps an animation frame alive — every wake is
   * a single synchronous draw inside the triggering message/fetch task. With no
   * background rAF or timer activity, the projector's renderer main thread is
   * idle between casts, so incoming BroadcastChannel messages are dispatched
   * promptly instead of being throttled behind a "busy" background renderer
   * (headless quantizes those to ~0.5–1 s; on a real always-visible kiosk both
   * pages are active and the effect is even smaller).
   */
  wake() {
    if (this.disposed || !this.renderer) return;
    if (this.instant) {
      this.renderOneFrame();
      return;
    }
    if (this.running) return;
    this.settleTicks = 0;
    this.startLoop();
  }

  /**
   * Hook fired from the render loop after a frame was actually presented, so
   * the audience screen can confirm a cast against a real painted frame rather
   * than a mere state commit.
   */
  onFrame?: (state: { model: PumpId; step: Step }) => void;

  private isSettled(): boolean {
    if (this.request) return false;
    if (this.drag !== undefined || Math.abs(this.velocity) > 0.01) return false;
    if (Math.abs(this.guardOpen - this.guardTarget()) > 0.002) return false;
    const focusTarget = this.current.step === 2 ? 1 : 0;
    if (Math.abs(this.focus - focusTarget) > 0.002) return false;
    // While the GL context is lost keep ticking so the restored context is
    // re-uploaded and redrawn without waiting for an input event.
    if (this.renderer.contextLost) return false;
    return true;
  }

  private renderState(): RenderState {
    return {
      model: this.current.model, step: this.current.step, angle: this.angle,
      guardOpen: this.guardOpen, presence: this.presence,
      selectedPart: this.selectedPart, focus: this.focus,
    };
  }

  private stepSimulation(dt: number) {
    const t = this.guardTarget();
    if (this.instant) {
      // Projector presentation is intentionally instantaneous: no hinge/focus
      // tween, so the first frame after a cast already shows the final pose.
      this.guardOpen = t;
      this.focus = this.current.step === 2 ? 1 : 0;
      if (this.drag === undefined) this.velocity = 0;
      return;
    }
    const speed = this.request ? 2.4 : 4.0;
    this.guardOpen += (t - this.guardOpen) * Math.min(1, dt * speed);
    if (Math.abs(t - this.guardOpen) < 0.001) this.guardOpen = t;
    if (this.drag === undefined && Math.abs(this.velocity) > 0.001) {
      const sinceRelease = this.pointerUpAt === undefined ? Infinity : (performance.now() - this.pointerUpAt) / 1000;
      if (this.realDt > 0.1 || sinceRelease > 0.8) {
        // Either a throttled long gap or the normal spin-down window has
        // elapsed: the exhibit reads as stationary to the viewer, so stop
        // cleanly instead of carrying a residual turn into the next step.
        this.velocity = 0;
        this.interaction = "静止";
      } else {
        this.addAngle(this.velocity * dt);
        this.velocity *= Math.pow(0.02, this.realDt);
        if (Math.abs(this.velocity) <= 0.01) {
          this.velocity = 0;
          this.interaction = "静止";
        }
      }
    }
    const focusTarget = this.current.step === 2 ? 1 : 0;
    this.focus += (focusTarget - this.focus) * Math.min(1, dt * 3.4);
  }

  /** Whether both fragments for the current pump are resident. */
  fullyResident(model: PumpId) {
    return this.meshes.has(this.key(model, "home")) && this.meshes.has(this.key(model, "detail"));
  }

  dispose() {
    this.disposed = true;
    this.velocity = 0;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.running = false;
    for (const key of [...this.meshes.keys()]) this.meshes.delete(key);
  }
}

function stateOf(controller: Controller): RenderState {
  return {
    model: controller.snapshot().model,
    step: controller.snapshot().step,
    angle: controller.snapshot().angle,
    guardOpen: controller.snapshot().guardOpen,
    presence: 1,
    selectedPart: controller.snapshot().selectedPart,
    focus: controller.snapshot().focus,
  };
}

/** Empty fragment used before the impeller has been fetched. */
