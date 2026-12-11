import type { Catalog, Exhibit, ViewSnapshot } from "../core/controller";
import { telemetry } from "../core/telemetry";

interface Props {
  view: ViewSnapshot;
  exhibit: Exhibit | undefined;
  catalog: Catalog | undefined;
}

const KiB = 1024;
const STEP_NAME = ["整机", "拆开护罩", "叶轮"];
const requestLabel = (key: string) => {
  if (key === "exhibits") return "exhibits.json";
  const [model, kind] = key.split(":");
  return kind === "home" ? `${model}-home.bin` : `${model}-impeller.bin`;
};

/**
 * Audience-screen telemetry strip. It deliberately stays small and dim so the
 * projector image dominates, but exposes everything the acceptance drill needs
 * from THIS screen: which materials it fetched itself, each identity paint,
 * and the step every confirmation refers to.
 */
export function AudiencePanel({ view }: Props) {
  const snap = telemetry.snapshot();
  const bytes = snap.requests.filter((r) => r.status === "ok").reduce((n, r) => n + r.bytes, 0);
  const identityPaints = snap.paints.filter((p) => p.reason === "cast" || p.reason === "recovery");
  const present = snap.presentLatency;
  void view;
  return (
    <section className="audience-panel" aria-label="观众屏遥测" data-testid="audience-panel">
      <div className="ap-latency" data-testid="audience-latency">
        <b>收到指令→正确部件上屏</b>
        <span className="mono">
          {present.count === 0 ? "—" : `${Math.round(present.ratio * 100)}% < 200ms（${present.under200}/${present.count}，P95 ${Math.round(present.p95)}ms）`}
        </span>
        <small>仅统计在线同泵切步；跨泵与恢复等待另列</small>
      </div>
      <div className="ap-col">
        <h4>本屏取得的资料（{bytes === 0 ? "—" : `${(bytes / KiB).toFixed(1)} KiB`}）</h4>
        <ul data-testid="audience-requests">
          {snap.requests.map((r) => (
            <li key={r.id} className={r.status}>
              <span className="mono">{requestLabel(r.key)}</span>
              <span className="mono">{r.status === "ok" ? `${(r.bytes / KiB).toFixed(2)} KiB` : r.status}</span>
            </li>
          ))}
          {snap.requests.length === 0 && <li className="muted">尚无资料请求</li>}
        </ul>
      </div>
      <div className="ap-col">
        <h4>实际绘制（身份变更 {identityPaints.length} 次，不含同画面重绘）</h4>
        <ul data-testid="audience-paints">
          {snap.paints.map((p) => (
            <li key={p.id}>
              <span className="mono">{p.seq === undefined ? "—" : `#${p.seq}`}</span>
              <span>{p.model} 型 · {STEP_NAME[p.step] ?? p.step}</span>
              <span className={`r-${p.reason}`}>{p.reason === "recovery" ? "恢复首幅" : p.reason}</span>
            </li>
          ))}
          {snap.paints.length === 0 && <li className="muted">等待首个投屏</li>}
        </ul>
      </div>
      <div className="ap-col">
        <h4>发出的确认（指向实际画出的步骤）</h4>
        <ul data-testid="audience-acks">
          {snap.acks.map((a) => (
            <li key={a.id}>
              <span className="mono">#{a.seq}</span>
              <span>{a.drawnModel} 型 · {STEP_NAME[a.drawnStep] ?? a.drawnStep}</span>
              {a.recoveryWaitMs !== undefined && <span className="r-recovery">恢复 {a.recoveryWaitMs.toFixed(0)} ms</span>}
            </li>
          ))}
          {snap.acks.length === 0 && <li className="muted">尚无确认</li>}
        </ul>
      </div>
    </section>
  );
}
