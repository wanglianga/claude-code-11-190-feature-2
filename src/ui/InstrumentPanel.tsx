import type { Catalog, Exhibit, ViewSnapshot } from "../core/controller";
import { telemetry } from "../core/telemetry";
import type { TabletCastSnapshot } from "../core/cast";

interface Props {
  role: "local" | "cast";
  view: ViewSnapshot;
  exhibit: Exhibit | undefined;
  catalog: Catalog | undefined;
  firstFrameMs: number | undefined;
  cast?: TabletCastSnapshot;
}

const KiB = 1024;

function requestLabel(key: string) {
  if (key === "exhibits") return "exhibits.json";
  const [model, kind] = key.split(":");
  if (kind === "home") return `${model}-home.bin`;
  if (kind === "detail") return `${model}-impeller.bin`;
  return key;
}

function fmt(ms: number | undefined) {
  if (ms === undefined) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

const STEP_NAME = ["整机", "拆开护罩", "叶轮"];

export function InstrumentPanel({ role, view, exhibit, catalog, firstFrameMs, cast }: Props) {
  const snap = telemetry.snapshot();
  const sibling = snap.requests.filter((r) => r.purpose === "sibling");
  const exhibitBytes = snap.requests
    .filter((r) => r.purpose !== "sibling" && (r.key === "A:home" || r.key === "B:home" || r.key.endsWith(":detail")))
    .reduce((n, r) => (r.status === "ok" ? n + r.bytes : n), 0);
  const budget = catalog?.budget.firstLapBudgetBytes ?? 256 * KiB;
  const detailBytes = snap.impellerBytes;
  const homeBytes = snap.requests
    .filter((r) => r.purpose === "first-view" && r.status === "ok")
    .reduce((n, r) => n + r.bytes, 0);
  const idle = snap.requests.filter((r) => r.status === "loading");
  const displayedOk = view.displayed.model === view.model;
  const latency = snap.latency;

  return (
    <section className="panel" aria-label="验收面板" data-testid="instrument-panel">
      <header className="panel-head">
        <h2>验收面板（{role === "local" ? "平板控制页" : "观众横屏"}）</h2>
        <span className={`badge ${displayedOk ? "ok" : "warn"}`} data-testid="identity-badge">
          画面：{view.displayed.model} · {exhibit?.steps[view.displayed.step]?.title ?? "—"} · {view.displayed.bladeCount} 叶
        </span>
      </header>

      <dl className="metrics" data-testid="metrics">
        <div>
          <dt>首帧</dt>
          <dd data-testid="metric-first-frame">{firstFrameMs !== undefined ? fmt(firstFrameMs) : "—"}</dd>
          <small>展品首个可旋转画面</small>
        </div>
        <div>
          <dt>展品资源响应体</dt>
          <dd data-testid="metric-bytes" className={exhibitBytes > budget ? "over" : ""}>
            {(exhibitBytes / KiB).toFixed(1)} KiB<span className="cap"> / {Math.round(budget / KiB)} KiB</span>
          </dd>
          <small>本屏取得的水泵资料（不含应用代码）</small>
        </div>
        <div>
          <dt>另一台泵</dt>
          <dd data-testid="metric-sibling">{sibling.length === 0 ? "未下载" : sibling.reduce((n, r) => n + r.bytes, 0).toFixed(0) + " B 已请求"}</dd>
          <small>{view.model === "A" ? "B 型" : "A 型"} 按需才触发</small>
        </div>
        <div>
          <dt>同泵确认往返</dt>
          <dd data-testid="metric-latency" className={latency.ratio >= 0.95 ? "" : "over"}>
            {latency.count === 0 ? "—" : `${Math.round(latency.ratio * 100)}%`}
            <span className="cap"> / {latency.count} 次 · P95 {Math.round(latency.p95)}ms</span>
          </dd>
          <small>sent→收到 painted（含本屏动画）；200ms 上屏时限见观众屏面板</small>
        </div>
      </dl>

      {role === "local" && cast && (
        <div className="cast-metrics" data-testid="cast-metrics">
          <h3>投屏指令与上屏确认（确认跟随观众端实际画出的图）</h3>
          <ol className="ack-ledger" data-testid="ack-ledger">
            {[...snap.casts].reverse().slice(0, 10).map((c) => (
              <li key={c.id} className={`${c.status} ${c.phase}`} data-testid={`ack-cast-${c.seq}`}>
                <span className="mono seq">#{c.seq}</span>
                <span>{c.model} 型 · {STEP_NAME[c.step] ?? c.step}</span>
                <span className="phase">{c.phase === "offline" ? "中断期" : "在线"}{c.samePump ? " · 同泵" : " · 跨泵"}</span>
                <span className="mono wait" data-testid={`ack-wait-${c.seq}`}>
                  {c.ackWaitMs === undefined ? "未确认" : `${c.ackWaitMs.toFixed(0)} ms`}
                </span>
                <span className="row-status">{c.status === "acked" ? "已上屏" : c.status === "queued" ? "暂存" : c.status === "sent" ? "等待" : "已覆盖"}</span>
              </li>
            ))}
            {snap.casts.length === 0 && <li className="muted">还没有投屏指令</li>}
          </ol>
          <div className="window-list" data-testid="window-list">
            {snap.offlineWindows.map((w) => (
              <div key={w.id} className="window-row" data-testid={`window-${w.id}`}>
                <b>中断窗口 #{w.id}</b>
                <span className="mono">{fmt(w.durationMs)}</span>
                <span className="muted">网络：{w.network}</span>
                <span className="muted">中断期指令：{w.issuedSeqs.length ? w.issuedSeqs.map((s) => `#${s}`).join(" ") : "无"}</span>
                <span className="mono" data-testid={`window-restore-${w.id}`}>
                  {w.restoreWaitMs === undefined ? "恢复等待 —" : `恢复上屏 ${w.restoreWaitMs.toFixed(0)} ms（首幅新图 #${w.firstNewSeq}）`}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="panel-cols">
        <div className="req-list">
          <h3>资源请求 · 本屏（{role === "local" ? "平板" : "观众"}，已收 {fmtCount(homeBytes, detailBytes)}）</h3>
          <ul data-testid="request-list">
            {snap.requests.map((r) => (
              <li key={r.id} className={r.status}>
                <span className="mono name">{requestLabel(r.key)}</span>
                <span className="mono bytes">{r.status === "ok" ? `${(r.bytes / KiB).toFixed(2)} KiB` : r.status}</span>
                <span className="mono time">
                  {r.finishedAt ? `${(r.finishedAt - r.startedAt).toFixed(0)} ms` : "…"}
                </span>
                <span className={`purpose p-${r.purpose}`}>{r.purpose}</span>
              </li>
            ))}
          </ul>
          {!snap.requests.length && <p className="muted">尚未开始请求</p>}
          <p className="muted repeat-note" data-testid="repeat-note">
            本屏重复取得：{telemetry.repeatedFetches().length
              ? telemetry.repeatedFetches().map((f) => `${requestLabel(f.key)} ×${f.count}`).join("，")
              : "无（同一资料只取一次）"}
          </p>
        </div>
        <div className="stage-list">
          <h3>已显示的身份（实际绘制 {snap.paints.filter((p) => p.reason !== "boot").length} 次）</h3>
          {snap.stages.length === 0 && <p className="muted">切换步骤或换泵后，身份会出现在这里。</p>}
          <ul data-testid="stage-list">
            {snap.stages.map((s) => (
              <li key={s.id}>
                <span>{s.model} 型 · {STEP_NAME[s.step] ?? s.step}</span>
                <span className="mono">{s.bladeCount} 片</span>
                <span className="mono">{s.fromCache ? "缓存" : `+${(s.waitedBytes / KiB).toFixed(1)} KiB`}</span>
                <span className="mono time">{s.endedAt ? `${(s.endedAt - s.startedAt).toFixed(0)} ms` : "…"}</span>
              </li>
            ))}
          </ul>
          <h3 className="paint-head">身份级绘制记录（不含同画面重绘）</h3>
          <ul className="paint-list" data-testid="paint-list">
            {snap.paints.slice(-12).map((p) => (
              <li key={p.id}>
                <span className="mono seq">{p.seq === undefined ? "—" : `#${p.seq}`}</span>
                <span>{p.model} 型 · {STEP_NAME[p.step] ?? p.step}</span>
                <span className={`phase reason r-${p.reason}`}>{p.reason}</span>
              </li>
            ))}
            {snap.paints.length === 0 && <li className="muted">尚无绘制</li>}
          </ul>
        </div>
      </div>

      <div className="event-log">
        <h3>操作与实测记录</h3>
        {snap.events.length === 0 && <p className="muted">转圈、开罩、回看、换泵都会记录在这里。</p>}
        <ol data-testid="event-list">
          {snap.events.map((e) => (
            <li key={e.id}>
              <span className={`ev ev-${e.kind}`}>{e.kind}</span>
              <span>{e.detail}</span>
              {e.bytes > 0 && <span className="mono">{(e.bytes / KiB).toFixed(1)} KiB</span>}
              {e.waitMs > 0 && <span className="mono">{e.waitMs.toFixed(0)} ms</span>}
            </li>
          ))}
        </ol>
      </div>

      <footer className="panel-foot">
        <span className="mono">
          当前请求 {view.request ? `${view.request.kind} → ${view.request.targetModel} · ${view.request.targetStep}` : "空闲"}
        </span>
        <span className="mono">在途 {idle.length} 条 · 界面状态：{view.interaction}</span>
        <span className="mono">本屏资料 {fmtK(exhibitBytes)}</span>
      </footer>
    </section>
  );
}

function fmtK(bytes: number) {
  return `${(bytes / KiB).toFixed(1)} KiB`;
}

function fmtCount(home: number, detail: number) {
  return `${(home / KiB).toFixed(1)} + ${(detail / KiB).toFixed(1)} KiB`;
}
