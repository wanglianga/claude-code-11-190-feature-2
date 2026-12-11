import { useEffect, useMemo, useRef, useState } from "react";
import { Controller, type Catalog, type ViewSnapshot } from "../core/controller";
import { telemetry } from "../core/telemetry";
import { TabletCast, type TabletCastSnapshot } from "../core/cast";
import type { Step } from "../core/renderer";
import { InstrumentPanel } from "./InstrumentPanel";
import { Guide } from "./Guide";
import { CastBar } from "./CastBar";
import { PART_NAMES } from "../core/mesh";

export interface TestApi {
  controller: Controller;
  telemetry: typeof telemetry;
  cast: TabletCast;
  snapshot(): ViewSnapshot;
  catalog(): Catalog | undefined;
  turn(): void;
  open(): void;
  close(): void;
  step(n: number): void;
  pick(model: "A" | "B"): void;
  disconnect(): void;
  reconnect(): void;
  setNetworkLabel(label: string): void;
}

declare global {
  interface Window {
    __pumpTest?: TestApi;
  }
}

const EMPTY: ViewSnapshot = {
  model: "A",
  step: 0,
  angle: 0,
  displayed: { model: "A", step: 0, bladeCount: 0, partNames: ["整机"] },
  guardOpen: 0,
  focus: 0,
  interaction: "准备",
  turnProgress: 0,
  request: undefined,
};

const stageLabel = (step: number) => ["整机外观", "打开护罩", "叶轮特写"][step] ?? "整机外观";

export function TabletApp() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const controllerRef = useRef<Controller | null>(null);
  const castRef = useRef<TabletCast | null>(null);
  const [view, setView] = useState<ViewSnapshot>(EMPTY);
  const [catalog, setCatalog] = useState<Catalog>();
  const [firstFrameMs, setFirstFrameMs] = useState<number>();
  const [error, setError] = useState<string>();
  const [bootPhase, setBootPhase] = useState<"loading" | "shell" | "living" | "error">("loading");
  const [panelOpen, setPanelOpen] = useState(true);
  const [castView, setCastView] = useState<TabletCastSnapshot>();
  const [, setTelemetryTick] = useState(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const controller = new Controller(
      canvas,
      {
        onSnapshot: setView,
        onFirstFrame: (ms) => {
          setFirstFrameMs(ms);
          setBootPhase("living");
        },
        onError: (msg) => {
          setError(msg);
          setBootPhase("error");
        },
      },
      "local",
    );
    const cast = new TabletCast();
    controllerRef.current = controller;
    castRef.current = cast;
    void controller.boot().then(() => {
      setCatalog(controller.catalog ?? undefined);
      if (controller.catalog) setBootPhase((p) => (p === "error" ? p : p === "living" ? p : "shell"));
    });
    const unsubCast = cast.subscribe(() => setCastView(cast.snapshot()));
    setCastView(cast.snapshot());
    const unsubTele = telemetry.subscribe(() => setTelemetryTick((v) => v + 1));
    window.__pumpTest = {
      controller,
      telemetry,
      cast,
      snapshot: () => controller.snapshot(),
      catalog: () => controller.catalog,
      turn: () => controller.nudge(Math.PI * 0.2),
      open: () => issueStep(1),
      close: () => issueStep(0),
      step: (n) => issueStep(n as 0 | 1 | 2),
      pick: (model) => issuePump(model),
      disconnect: () => cast.disconnect(),
      reconnect: () => cast.reconnect(),
      setNetworkLabel: (label) => {
        (window as unknown as { __castNetworkLabel?: string }).__castNetworkLabel = label;
      },
    };
    function issueStep(step: Step) {
      const model = controller.snapshot().model;
      controller.setStep(step);
      cast.issue({ model, step }, `${model} 型 · 步骤 ${step + 1}`);
    }
    function issuePump(model: "A" | "B") {
      const current = controller.snapshot();
      const targetStep = (current.step === 0 ? 0 : 2) as Step;
      controller.selectPump(model, targetStep);
      cast.issue({ model, step: targetStep }, `切到 ${model} 型 · 步骤 ${targetStep + 1}`);
    }
    return () => {
      unsubCast();
      unsubTele();
      cast.dispose();
      controller.dispose();
      delete window.__pumpTest;
    };
  }, []);

  const exhibit = useMemo(() => {
    if (!catalog) return undefined;
    return catalog.exhibits.find((e) => e.id === view.model) ?? catalog.exhibits[0];
  }, [catalog, view.model]);

  const busy = view.request !== undefined;
  const pendingText = view.request
    ? view.request.kind === "pump"
      ? `切换 ${view.request.targetModel} 型水泵…`
      : "等待叶轮资料…"
    : undefined;

  // The operator hint stays hidden until the audience screen has confirmed
  // the newest scene was actually painted.
  const hintLocked = !castView || castView.ackedSeq < castView.latestSeq;

  const issueStep = (step: 0 | 1 | 2) => {
    const controller = controllerRef.current;
    const cast = castRef.current;
    if (!controller || !cast) return;
    const model = controller.snapshot().model;
    controller.setStep(step);
    cast.issue({ model, step }, `${model} 型 · ${exhibit?.steps[step]?.title ?? `步骤 ${step + 1}`}`);
  };

  const issuePump = (model: "A" | "B") => {
    const controller = controllerRef.current;
    const cast = castRef.current;
    if (!controller || !cast) return;
    const current = controller.snapshot();
    const targetStep = (current.step === 0 ? 0 : 2) as Step;
    controller.selectPump(model, targetStep);
    cast.issue({ model, step: targetStep }, `切到 ${model} 型 · 步骤 ${targetStep + 1}`);
  };

  return (
    <main className="kiosk">
      <section className="machine" aria-label="讲解台控制页">
        <div className="viewport">
          <canvas ref={canvasRef} className="model-canvas" data-testid="model-canvas" />
          <div className="boot" aria-hidden={bootPhase !== "loading"}>
            {bootPhase === "loading" && (
              <>
                <span className="spinner" />
                <b>正在装配模型</b>
                <small>仅载入当前的水泵</small>
              </>
            )}
          </div>
          <div className={`readout ${busy ? "is-busy" : ""}`} data-testid="readout">
            <div className="readout-main">
              <span className="tag" data-testid="model-tag">{view.displayed.model} 型水泵（平板预览）</span>
              <strong data-testid="step-title">
                {exhibit && view.displayed.model === view.model
                  ? exhibit.steps[view.displayed.step]?.title
                  : stageLabel(view.displayed.step)}
              </strong>
              <span className="muted" data-testid="parts-line">{view.displayed.partNames.join(" · ")}</span>
              {view.selectedPart && (
                <span className="selected-chip" data-testid="selected-part">
                  已选零件 · {PART_NAMES[view.selectedPart] ?? "未知"}
                </span>
              )}
            </div>
            {busy && <div className="busy-chip" data-testid="pending">{pendingText}</div>}
          </div>
          <div className="turn-chip" data-testid="turn-chip">
            <span className="mono">朝向 {Math.round((view.angle * 180) / Math.PI) % 360}°</span>
            <span className="turn-meter"><i style={{ width: `${Math.round(view.turnProgress * 100)}%` }} /></span>
            <span className="muted">{view.turnProgress >= 1 ? "已转满一圈" : "转一圈看全外观"}</span>
          </div>
        </div>

        <Guide
          exhibit={exhibit}
          view={view}
          busy={busy}
          hintLocked={hintLocked}
          onStep={issueStep}
          onSelectPump={issuePump}
          onNudge={(delta) => controllerRef.current?.nudge(delta)}
        />

        <CastBar cast={castView} catalog={catalog}
          onDisconnect={() => castRef.current?.disconnect()}
          onReconnect={() => castRef.current?.reconnect()} />
      </section>

      {exhibit && (
        <aside className="side">
          <header className="side-head">
            <p className="eyebrow">{catalog?.venue}</p>
            <h1>{catalog?.title}</h1>
            <p className="subtitle">{catalog?.subtitle}</p>
          </header>
          <p className="intro">{exhibit.intro}</p>
          <dl className="facts" data-testid="facts">
            <dt>机型</dt><dd>{exhibit.kind}</dd>
            <dt>护罩握把</dt><dd>{exhibit.description.handle}</dd>
            <dt>护罩螺栓</dt><dd>{exhibit.description.bolts}</dd>
            <dt>铭牌</dt><dd>{exhibit.description.plate}</dd>
            <dt>叶轮</dt><dd>{exhibit.blade.name} · {exhibit.blade.count} 片</dd>
          </dl>
          <div className="panel-toggle">
            <button type="button" onClick={() => setPanelOpen((o) => !o)} aria-expanded={panelOpen}>
              {panelOpen ? "收起验收面板" : "展开验收面板"}
            </button>
          </div>
        </aside>
      )}

      {panelOpen && (
        <InstrumentPanel
          role="local"
          view={view}
          exhibit={exhibit}
          catalog={catalog}
          firstFrameMs={firstFrameMs}
          cast={castView}
        />
      )}

      {error && (
        <div className="fatal" role="alert">
          <h2>展品无法启动</h2>
          <p>{error}</p>
        </div>
      )}
    </main>
  );
}
