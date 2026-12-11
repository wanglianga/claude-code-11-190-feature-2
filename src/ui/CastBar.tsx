import type { Catalog } from "../core/controller";
import type { TabletCastSnapshot } from "../core/cast";

interface Props {
  cast: TabletCastSnapshot | undefined;
  catalog: Catalog | undefined;
  onDisconnect(): void;
  onReconnect(): void;
}

const stepTitle = (catalog: Catalog | undefined, model: string, step: number) =>
  catalog?.exhibits.find((e) => e.id === model)?.steps[step]?.title ?? `步骤 ${step + 1}`;

const STATUS_TEXT: Record<string, string> = {
  queued: "平板暂存",
  sent: "等待上屏",
  acked: "已上屏",
  superseded: "被更新覆盖",
};

/**
 * Cast link control + per-seq confirmation ledger. The operator can only see
 * "已上屏" here once the audience page confirms a real painted frame; the
 * disconnect/reconnect buttons drive the interruption drill.
 */
export function CastBar({ cast, catalog, onDisconnect, onReconnect }: Props) {
  if (!cast) return null;
  const offline = cast.offline;
  const confirmed = cast.ackedSeq >= cast.latestSeq;
  return (
    <section className={`cast-bar ${offline ? "is-offline" : ""}`} aria-label="投屏状态" data-testid="cast-bar">
      <div className="cast-head">
        <span className={`cast-status ${offline ? "st-off" : cast.audiencePresent ? "st-on" : "st-idle"}`}
          data-testid="cast-status">
          {offline ? "投屏中断中" : cast.audiencePresent ? "投屏已连接" : "观众屏未连接"}
        </span>
        <span className="cast-seq mono" data-testid="cast-latest">最新序号 #{cast.latestSeq}</span>
        <span className={`cast-confirm ${confirmed ? "is-confirmed" : "is-waiting"}`} data-testid="cast-confirm">
          {confirmed ? `观众已确认 #${cast.ackedSeq}` : cast.ackedSeq < 0 ? "尚无确认" : `等待 #${cast.latestSeq} 上屏确认`}
        </span>
        <span className="cast-spacer" />
        <button type="button" className="cast-btn off" data-testid="btn-disconnect"
          disabled={offline} onClick={onDisconnect}>中断投屏</button>
        <button type="button" className="cast-btn on" data-testid="btn-reconnect"
          disabled={!offline} onClick={onReconnect}>恢复投屏</button>
      </div>

      <ol className="cast-ledger" data-testid="cast-ledger">
        {[...cast.rows].reverse().slice(0, 8).map((row) => (
          <li key={row.seq} className={`${row.status} ${row.phase}`} data-testid={`cast-row-${row.seq}`}>
            <span className="mono seq">#{row.seq}</span>
            <span>{row.scene.model} 型 · {stepTitle(catalog, row.scene.model, row.scene.step)}</span>
            <span className="phase">{row.phase === "offline" ? "中断期" : "在线"}</span>
            <span className="row-status">{STATUS_TEXT[row.status]}</span>
          </li>
        ))}
        {cast.rows.length === 0 && <li className="muted">还没有投屏指令</li>}
      </ol>
    </section>
  );
}
