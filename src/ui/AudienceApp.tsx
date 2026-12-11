import { useEffect, useRef, useState } from "react";
import { Controller, type Catalog, type ViewSnapshot } from "../core/controller";
import { telemetry } from "../core/telemetry";
import { AudienceCast } from "../core/cast";
import { AudiencePanel } from "./AudiencePanel";

export interface AudienceTestApi {
  controller: Controller;
  telemetry: typeof telemetry;
  cast: AudienceCast;
  snapshot(): ViewSnapshot;
  catalog(): Catalog | undefined;
}

declare global {
  interface Window {
    __pumpAudience?: AudienceTestApi;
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

/**
 * Landscape, audience-only page. It renders exactly one canvas plus a minimal
 * identity caption; there are no controls. While the cast link is down it
 * simply keeps presenting the last fully painted frame — no spinner, no
 * blanking — and jumps straight to the newest scene once the link returns.
 */
export function AudienceApp() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const controllerRef = useRef<Controller | null>(null);
  const castRef = useRef<AudienceCast | null>(null);
  const [view, setView] = useState<ViewSnapshot>(EMPTY);
  const [catalog, setCatalog] = useState<Catalog>();
  const [error, setError] = useState<string>();
  const [linkStatus, setLinkStatus] = useState<"idle" | "connected">("idle");
  const [, setTelemetryTick] = useState(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const controller = new Controller(
      canvas,
      {
        onSnapshot: setView,
        onFirstFrame: () => undefined,
        onError: setError,
      },
      "cast",
    );
    const cast = new AudienceCast(
      (scene, seq, reason) => controller.gotoScene(scene, seq, reason),
      () => controller.drawnScene(),
    );
    // A confirmation is produced only by a frame the GL pipeline actually
    // presented, whose identity matches the newest cast instruction.
    controller.onFrame = () => cast.onPresentedFrame();
    controllerRef.current = controller;
    castRef.current = cast;
    void controller.boot().then(() => {
      setCatalog(controller.catalog ?? undefined);
      // Re-drive any instruction that reached this page while it was still
      // booting, so a late-join audience converges instead of keeping A/0.
      cast.flushDesired();
    });
    const unsubCast = cast.subscribe(() => setLinkStatus(cast.status === "connected" ? "connected" : "idle"));
    const unsubTele = telemetry.subscribe(() => setTelemetryTick((v) => v + 1));
    window.__pumpAudience = {
      controller,
      telemetry,
      cast,
      snapshot: () => controller.snapshot(),
      catalog: () => controller.catalog,
    };
    return () => {
      unsubCast();
      unsubTele();
      cast.dispose();
      controller.dispose();
      delete window.__pumpAudience;
    };
  }, []);

  const exhibit = catalog?.exhibits.find((e) => e.id === view.displayed.model);
  const title = exhibit?.steps[view.displayed.step]?.title ?? stageLabel(view.displayed.step);

  return (
    <main className="audience" data-testid="audience-root">
      <div className="audience-stage">
        <canvas ref={canvasRef} className="model-canvas audience-canvas" data-testid="audience-canvas" />
        <div className="audience-caption" data-testid="audience-caption">
          <span className="tag">{view.displayed.model} 型水泵</span>
          <strong data-testid="audience-title">{title}</strong>
          <span className="muted" data-testid="audience-parts">{view.displayed.partNames.join(" · ")}</span>
        </div>
        <div className={`audience-link ${linkStatus === "connected" ? "is-on" : ""}`} data-testid="audience-link">
          {linkStatus === "connected" ? "投屏已连接" : "等待讲解台"}
        </div>
      </div>
      <AudiencePanel view={view} exhibit={exhibit} catalog={catalog} />
      {error && (
        <div className="fatal" role="alert">
          <h2>观众屏无法启动</h2>
          <p>{error}</p>
        </div>
      )}
    </main>
  );
}
