#!/usr/bin/env node
/**
 * Dual-screen acceptance run (tablet control page + landscape audience page).
 *
 * Opens ONE Chromium context with TWO differently sized windows, cache disabled
 * and 5 Mbps / 100 ms RTT emulation in force for the whole session (the network
 * condition is deliberately left untouched across disconnect/reconnect).
 *
 * Drills:
 *   1. continuous same-pump step switching on pump A (95 % / 200 ms statistic,
 *      every confirmation must point at the step the audience really drew);
 *   2. an online cross-pump switch (real wait recorded);
 *   3. interruption #1: while the cast link is down, fire three step changes and
 *      switch to the other pump — the audience keeps its last painted frame,
 *      the queued choices stay tablet-only, and after resume exactly one new
 *      frame (the newest scene) is painted; intermediate steps are never
 *      back-filled and the confirmation follows that first new frame;
 *   4. same drills on/from the second pump, including a second offline pump
 *      switch;
 *   5. independent opening: tablet first, audience later — the handshake
 *      converges the audience to the newest scene without a reload.
 *
 * Run after `npm run build` and `node tools/serve.mjs --port 8765`:
 *   node tests/verify-dual.mjs
 */
import { chromium } from "/opt/node-22/lib/node_modules/playwright/index.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const SHOTS = path.join(root, "docs", "shots");
fs.mkdirSync(SHOTS, { recursive: true });

const BASE = process.env.PUMP_URL ?? "http://127.0.0.1:8765/";
const NETWORK_LABEL = "5 Mbps / 100 ms RTT";
const results = [];
let failures = 0;

function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: String(detail) });
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  —  ${detail}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function throttledPage(context, viewport) {
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 100,
    downloadThroughput: Math.round((5 * 1024 * 1024) / 8),
    uploadThroughput: Math.round((1 * 1024 * 1024) / 8),
    connectionType: "cellular3g",
  });
  await page.setViewportSize(viewport);
  return page;
}

async function waitBootTablet(page) {
  await page.goto(BASE, { waitUntil: "commit" });
  await page.waitForFunction(() => window.__pumpTest?.snapshot().displayed.bladeCount > 0, null, { timeout: 10000 });
  await page.evaluate((label) => window.__pumpTest.setNetworkLabel(label), NETWORK_LABEL);
}
async function waitBootAudience(page) {
  await page.goto(BASE + "?screen=audience", { waitUntil: "commit" });
  await page.waitForFunction(() => window.__pumpAudience?.snapshot().displayed.bladeCount > 0, null, { timeout: 25000 });
}

const latestSeq = (page) => page.evaluate(() => window.__pumpTest.cast.snapshot().latestSeq);
const waitAcked = (page, seq, timeout = 10000) =>
  page.waitForFunction((s) => window.__pumpTest.cast.snapshot().ackedSeq >= s, seq, { timeout });

async function main() {
  const browser = await chromium.launch({
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--disable-background-timer-throttling"],
  });
  const context = await browser.newContext({ deviceScaleFactor: 1, ignoreHTTPSErrors: true });

  // Two differently sized windows in the same browser session.
  const tablet = await throttledPage(context, { width: 1120, height: 820 });
  const audience = await throttledPage(context, { width: 1720, height: 960 });
  await waitBootTablet(tablet);
  await waitBootAudience(audience);
  await tablet.waitForFunction(() => window.__pumpTest.cast.snapshot().audiencePresent, null, { timeout: 6000 });
  check("两屏独立地址均能打开并完成握手", true, "平板 1120×820 / 观众横屏 1720×960，BroadcastChannel 已连接");

  // Warm up pump A's impeller fragment so the measured same-pump sequence is
  // not dominated by the one-off fragment fetch (that wait is recorded
  // separately by the resource ledger).
  await tablet.locator('[data-testid="step-2"]').click();
  await waitAcked(tablet, await latestSeq(tablet));
  await tablet.locator('[data-testid="step-0"]').click();
  await waitAcked(tablet, await latestSeq(tablet));
  await sleep(300);
  // Start the measurement window clean on both screens.
  await tablet.evaluate(() => window.__pumpTest.telemetry.reset());
  await audience.evaluate(() => window.__pumpAudience.telemetry.reset());

  /* ---------- Drill 1: continuous same-pump steps on A ------------------ */
  const sequence = [1, 2, 1, 2, 0, 1, 2, 1, 2, 0];
  const measuredStart = Date.now();
  for (const step of sequence) {
    await tablet.locator(`[data-testid="step-${step}"]`).click();
    await waitAcked(tablet, await latestSeq(tablet));
  }
  const measuredMs = Date.now() - measuredStart;
  const tabSnap = await tablet.evaluate(() => window.__pumpTest.telemetry.snapshot());
  const audSnap = await audience.evaluate(() => window.__pumpAudience.telemetry.snapshot());
  const samePumpCasts = tabSnap.casts.filter((c) => c.phase === "online" && c.samePump && c.status === "acked");
  check("同泵连续切步全部收到上屏确认", samePumpCasts.length === sequence.length,
    `${samePumpCasts.length}/${sequence.length} 次，用时 ${measuredMs} ms`);

  // Every confirmation must name the step that was actually drawn on the
  // audience screen (ack identity == cast identity == audience paint identity).
  let identityMismatch = 0;
  for (const c of samePumpCasts) {
    const ack = tabSnap.acks.find((a) => a.seq === c.seq);
    const paint = audSnap.paints.find((p) => p.seq === c.seq);
    if (!ack || ack.drawnModel !== c.model || ack.drawnStep !== c.step ||
        !paint || paint.model !== c.model || paint.step !== c.step) identityMismatch += 1;
  }
  check("每次确认都指向观众端实际画出的机型与步骤", identityMismatch === 0,
    identityMismatch === 0 ? `${samePumpCasts.length} 条确认逐一核对一致` : `${identityMismatch} 条不一致`);

  // Authoritative acceptance metric, measured ON THE AUDIENCE SCREEN:
  // instruction received -> correct frame actually presented.
  const present = audSnap.presentLatency;
  const slow = present.samples.filter((ms) => ms >= 200);
  check("在线同泵切步 ≥95% 在 200ms 内让观众看到正确部件", present.ratio >= 0.95,
    `${present.under200}/${present.count} = ${(present.ratio * 100).toFixed(1)}%，P95 ${present.p95.toFixed(0)} ms，最慢 ${Math.max(...present.samples, 0).toFixed(0)} ms${slow.length ? `，超时 ${slow.length} 次` : ""}（观众端收到指令→实际呈现口径）`);

  // Tablet-side round trip (sent -> painted confirmation processed) is
  // reported separately; on a busy SwiftShader tablet it includes the tablet's
  // own animation time and is NOT the audience-visibility metric.
  const tabLat = tabSnap.ackLatency;
  console.log(`  参考：平板确认往返（sent→收到 painted）中位 ${tabLat.samples.length ? tabLat.samples[Math.floor(tabLat.samples.length / 2)].toFixed(0) : "—"} ms（含平板护罩动画，非观众上屏时限）`);

  const audCastPaints = audSnap.paints.filter((p) => p.reason === "cast");
  check("连续切步期间每次换步只实际绘制一次", audCastPaints.length === sequence.length,
    `观众屏身份级绘制 ${audCastPaints.length} 次 / 操作 ${sequence.length} 次（同画面 rAF 重绘不计）`);

  /* ---------- Drill 2: online cross-pump switch A -> B ------------------ */
  await tablet.locator('[data-testid="pump-B"]').click();
  const crossSeq = await latestSeq(tablet);
  await waitAcked(tablet, crossSeq);
  const crossCast = (await tablet.evaluate(() => window.__pumpTest.telemetry.snapshot()))
    .casts.find((c) => c.seq === crossSeq);
  const crossAudience = await audience.evaluate(() => window.__pumpAudience.snapshot().displayed);
  check("在线跨泵切换后观众屏显示新泵", crossAudience.model === "B" && crossAudience.step === crossCast.step,
    `观众屏 ${crossAudience.model}/${crossAudience.step}，跨泵真实等待 ${crossCast.ackWaitMs.toFixed(0)} ms（按下到确认 ${crossCast.pressToAckMs.toFixed(0)} ms）`);
  // warm B impeller, a couple of same-pump steps on the second pump
  for (const step of [1, 2, 0]) {
    await tablet.locator(`[data-testid="step-${step}"]`).click();
    await waitAcked(tablet, await latestSeq(tablet));
  }
  await tablet.screenshot({ path: path.join(SHOTS, "dual-01-b-online.png") });

  /* ---------- Drill 3: interruption #1 (B -> queued steps -> A) --------- */
  const frozen = await audience.evaluate(() => window.__pumpAudience.snapshot().displayed);
  await tablet.locator('[data-testid="btn-disconnect"]').click();
  // Baseline the paint count exactly at disconnect; nothing may be painted on
  // the audience screen until the resync arrives.
  const paintsAtDisconnect = (await audience.evaluate(() => window.__pumpAudience.telemetry.snapshot())).paints.length;
  const offlineStatus = await tablet.locator('[data-testid="cast-status"]').textContent();
  check("平板进入中断态且观众屏无报错", offlineStatus.includes("中断"), `状态栏：${offlineStatus}`);
  const queuedSteps = [1, 2, 0];
  for (const step of queuedSteps) await tablet.locator(`[data-testid="step-${step}"]`).click();
  await tablet.locator('[data-testid="pump-A"]').click(); // fourth queued action: second pump
  await sleep(900);
  const frozenSamples = [];
  for (let i = 0; i < 3; i++) {
    frozenSamples.push(await audience.evaluate(() => window.__pumpAudience.snapshot().displayed));
    await sleep(220);
  }
  const keptFrozen = frozenSamples.every((s) => s.model === frozen.model && s.step === frozen.step);
  check("中断期间横屏保留最后一幅已画好的图", keptFrozen,
    `中断前 ${frozen.model}/${frozen.step}，中断期三次采样均为 ${frozenSamples[0].model}/${frozenSamples[0].step}`);
  await audience.screenshot({ path: path.join(SHOTS, "dual-02-frozen-audience.png") });

  const tabletDuring = await tablet.evaluate(() => window.__pumpTest.snapshot().displayed);
  const castRows = await tablet.evaluate(() => window.__pumpTest.cast.snapshot().rows);
  const offlineRows = castRows.filter((r) => r.phase === "offline");
  const leaked = offlineRows.filter((r) => r.status === "sent" || r.status === "acked");
  check("临时选择只在平板可见", tabletDuring.model === "A" && frozenSamples[0].model === "B",
    `平板已到 ${tabletDuring.model}/${tabletDuring.step}，观众屏仍停在 ${frozenSamples[0].model}/${frozenSamples[0].step}`);
  check("中断期指令全部本地暂存、未发出", offlineRows.length === 4 && leaked.length === 0,
    offlineRows.map((r) => `#${r.seq}(${r.scene.model}${r.scene.step})=${r.status === "queued" ? "暂存" : "已覆盖未发"}`).join(" "));
  const hintLockedOffline = await tablet.locator('[data-testid="hint"]').getAttribute("data-locked");
  check("未得上屏确认前平板提示保持锁定", hintLockedOffline === "true", `data-locked=${hintLockedOffline}`);

  await tablet.locator('[data-testid="btn-reconnect"]').click();
  const latestBefore = await tablet.evaluate(() => window.__pumpTest.cast.snapshot().latestSeq);
  await waitAcked(tablet, latestBefore);
  await sleep(400);
  const after1 = await audience.evaluate(() => window.__pumpAudience.snapshot().displayed);
  const audTele1 = await audience.evaluate(() => window.__pumpAudience.telemetry.snapshot());
  const tabTele1 = await tablet.evaluate(() => window.__pumpTest.telemetry.snapshot());
  const win1 = tabTele1.offlineWindows[0];
  const recoveryPaint1 = audTele1.paints.filter((p) => p.reason === "recovery");
  // Back-fill means a cast-reason paint added AFTER the disconnect baseline;
  // earlier drills' paints are excluded by slicing from the baseline.
  const backfilled1 = audTele1.paints
    .slice(paintsAtDisconnect)
    .filter((p) => p.reason === "cast");
  check("恢复后横屏直接到最新步骤（A 型整机）", after1.model === "A" && after1.step === 0,
    `观众屏恢复后身份 ${after1.model}/${after1.step}`);
  check("中途经过的旧步骤不补播", recoveryPaint1.length === 1 && backfilled1.length === 0 &&
    audTele1.paints.length === paintsAtDisconnect + 1,
    `恢复只新增 1 幅身份绘制（#${recoveryPaint1[0]?.seq} ${recoveryPaint1[0]?.model}${recoveryPaint1[0]?.step}），断开时 ${paintsAtDisconnect} 幅 → 恢复后 ${audTele1.paints.length} 幅`);
  check("恢复确认跟随观众端实际画出的第一幅新图",
    win1?.firstNewSeq === latestBefore && recoveryPaint1[0]?.seq === latestBefore,
    `窗口首幅新图 #${win1?.firstNewSeq}，恢复绘制 #${recoveryPaint1[0]?.seq}，最新序号 #${latestBefore}`);
  check("记录恢复真实等待且沿用中断前网络条件",
    typeof win1?.restoreWaitMs === "number" && win1.network === NETWORK_LABEL,
    `恢复上屏等待 ${win1?.restoreWaitMs.toFixed(0)} ms，中断时长 ${win1?.durationMs.toFixed(0)} ms，网络条件「${win1?.network}」未变更`);
  const hintLockedAfter = await tablet.locator('[data-testid="hint"]').getAttribute("data-locked");
  check("确认到达后平板提示解锁", hintLockedAfter === "false", `data-locked=${hintLockedAfter}`);
  await audience.screenshot({ path: path.join(SHOTS, "dual-03-recovered-a.png") });

  /* ---------- Drill 4: second pump continuous + offline switch back ----- */
  await tablet.locator('[data-testid="pump-B"]').click();
  await waitAcked(tablet, await latestSeq(tablet));
  const bSeq = [1, 2, 1, 0];
  for (const step of bSeq) {
    await tablet.locator(`[data-testid="step-${step}"]`).click();
    await waitAcked(tablet, await latestSeq(tablet));
  }
  const tabNow = await tablet.evaluate(() => window.__pumpTest.telemetry.snapshot());
  const audNow = await audience.evaluate(() => window.__pumpAudience.telemetry.snapshot());
  const bSamePump = tabNow.casts.filter((c) => c.phase === "online" && c.samePump && c.model === "B" && c.status === "acked");
  const bPresent = audNow.presentWaits.filter((w) => w.samePump && !w.recovery && w.model === "B");
  const bLatOk = bPresent.filter((w) => w.waitMs < 200).length;
  check("第二台泵同泵连续切步同样满足 200ms 时限",
    bPresent.length >= bSeq.length && bLatOk === bPresent.length,
    `观众端 B 型同泵上屏 ${bLatOk}/${bPresent.length} 全部在 200ms 内（本演练连续 ${bSeq.length} 步），确认步骤：${bSamePump.map((c) => `#${c.seq}→${c.step}`).join(" ")}`);

  const frozen2 = await audience.evaluate(() => window.__pumpAudience.snapshot().displayed);
  await tablet.locator('[data-testid="btn-disconnect"]').click();
  const paintsAtDisconnect2 = (await audience.evaluate(() => window.__pumpAudience.telemetry.snapshot())).paints.length;
  await tablet.locator('[data-testid="step-1"]').click();
  await tablet.locator('[data-testid="step-2"]').click();
  await tablet.locator('[data-testid="step-0"]').click();
  await tablet.locator('[data-testid="pump-A"]').click();
  await sleep(800);
  const frozen2Now = await audience.evaluate(() => window.__pumpAudience.snapshot().displayed);
  await tablet.locator('[data-testid="btn-reconnect"]').click();
  const latest2 = await tablet.evaluate(() => window.__pumpTest.cast.snapshot().latestSeq);
  await waitAcked(tablet, latest2);
  await sleep(400);
  const after2 = await audience.evaluate(() => window.__pumpAudience.snapshot().displayed);
  const tabTele2 = await tablet.evaluate(() => window.__pumpTest.telemetry.snapshot());
  const audTele2 = await audience.evaluate(() => window.__pumpAudience.telemetry.snapshot());
  const win2 = tabTele2.offlineWindows[1];
  const newPaints2 = audTele2.paints.slice(paintsAtDisconnect2);
  const onlyOneRecovery = newPaints2.length === 1 && newPaints2[0].reason === "recovery" && newPaints2[0].seq === latest2;
  check("第二次断线换泵：中断保留、恢复直达 A 型且只画一幅",
    frozen2Now.model === frozen2.model && frozen2Now.step === frozen2.step &&
    after2.model === "A" && after2.step === 0 && onlyOneRecovery,
    `中断保留 ${frozen2.model}/${frozen2.step} → 恢复 ${after2.model}/${after2.step}，本窗口仅新增 1 幅 #${newPaints2[0]?.seq}，恢复等待 ${win2?.restoreWaitMs.toFixed(0)} ms`);

  /* ---------- Resource accounting across both screens ------------------- */
  const reqTablet = (await tablet.evaluate(() => window.__pumpTest.telemetry.snapshot())).requests;
  const reqAudience = (await audience.evaluate(() => window.__pumpAudience.telemetry.snapshot())).requests;
  const keys = (list) => new Set(list.filter((r) => r.status === "ok").map((r) => r.key));
  const duplicated = [...keys(reqTablet)].filter((k) => keys(reqAudience).has(k));
  const repeatsWithin = (list) => {
    const m = new Map();
    for (const r of list) m.set(r.key, (m.get(r.key) ?? 0) + 1);
    return [...m.entries()].filter(([, n]) => n > 1);
  };
  check("两屏各自独立取得资料且单屏内无重复拉取",
    repeatsWithin(reqTablet).length === 0 && repeatsWithin(reqAudience).length === 0 && duplicated.length >= 2,
    `平板 ${reqTablet.filter((r) => r.status === "ok").length} 条 / 观众 ${reqAudience.filter((r) => r.status === "ok").length} 条；两屏重复取得的资料：${[...duplicated].join("、")}（计量窗口内两台泵资料各自独立拉取）`);
  const bytesOf = (list) => list.filter((r) => r.status === "ok").reduce((n, r) => n + r.bytes, 0);
  console.log(`  平板取得 ${(bytesOf(reqTablet) / 1024).toFixed(1)} KiB，观众取得 ${(bytesOf(reqAudience) / 1024).toFixed(1)} KiB`);

  const allAcks = (await tablet.evaluate(() => window.__pumpTest.telemetry.snapshot())).acks;
  const allCasts = (await tablet.evaluate(() => window.__pumpTest.telemetry.snapshot())).casts;
  const orphanAck = allAcks.filter((a) => !allCasts.some((c) => c.seq === a.seq && c.model === a.drawnModel && c.step === a.drawnStep));
  check("全部确认均可回溯到具体序号与步骤", orphanAck.length === 0,
    `${allAcks.length} 条确认，步骤序列：${allAcks.map((a) => `#${a.seq}${a.drawnModel}${a.drawnStep}`).join(" ")}`);

  /* ---------- Drill 5: independent opening, late audience join ----------
     Same browser, two fresh windows (same context so the BroadcastChannel is
     shared). The original two windows are closed first to keep one pair. */
  // Preserve the main audience screen's metrics before its window is closed —
  // the drill-5 pair has its own empty telemetry and must not overwrite them.
  const mainAudienceSnap = await audience.evaluate(() => window.__pumpAudience.telemetry.snapshot());
  const mainPresentLatency = mainAudienceSnap.presentLatency;
  const mainPresentWaits = mainAudienceSnap.presentWaits;
  await tablet.close();
  await audience.close();
  const soloTablet = await throttledPage(context, { width: 1024, height: 760 });
  await waitBootTablet(soloTablet);
  await soloTablet.locator('[data-testid="step-1"]').click();
  await sleep(300);
  const soloHint = await soloTablet.locator('[data-testid="hint"]').getAttribute("data-locked");
  const soloStatus = await soloTablet.locator('[data-testid="cast-status"]').textContent();
  check("观众页缺席时平板可独立操作并显示未连接", soloHint === "true" && soloStatus.includes("未连接"),
    `状态「${soloStatus}」，提示锁定 ${soloHint}`);
  const soloAudience = await throttledPage(context, { width: 1600, height: 900 });
  await waitBootAudience(soloAudience);
  await soloTablet.waitForFunction(
    () => window.__pumpTest.cast.snapshot().ackedSeq >= window.__pumpTest.cast.snapshot().latestSeq,
    null, { timeout: 12000 });
  const converged = await soloAudience.evaluate(() => window.__pumpAudience.snapshot().displayed);
  check("观众页晚打开时经握手自动收敛到最新场景", converged.model === "A" && converged.step === 1,
    `晚加入后观众屏身份 ${converged.model}/${converged.step}（无需刷新）`);
  await context.close();
  await browser.close();

  const finalPresent = mainPresentLatency;
  const report = {
    generatedAt: new Date().toISOString(),
    network: NETWORK_LABEL,
    failures,
    total: results.length,
    audiencePresentLatency: {
      count: finalPresent.count, under200: finalPresent.under200,
      ratio: finalPresent.ratio, p95Ms: finalPresent.p95,
      samplesMs: finalPresent.samples.map((n) => Math.round(n)),
    },
    presentWaits: mainPresentWaits.map((w) => ({ ...w, waitMs: Math.round(w.waitMs) })),
    offlineWindows: tabTele2.offlineWindows,
    results,
  };
  fs.writeFileSync(path.join(root, "docs", "dual-verification.json"), JSON.stringify(report, null, 2));
  console.log(`\n${results.length - failures}/${results.length} dual-screen checks passed`);
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
