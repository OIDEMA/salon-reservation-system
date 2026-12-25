"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTenant } from "./tenant-provider";
import { isDefinitivePrinterRejection, loadReceiptPrinter, receiptPrintStatusLabels, rotateReceiptPrinterCredentials, saveReceiptPrinter, testReceiptPrinter, type ReceiptPrinterCredentials, type ReceiptPrinterSettings, type ReceiptPrintJob } from "@/lib/receipt-printer";

function contactDate(value: string | null) { return value ? new Date(value).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }) : "未接続"; }

export function ReceiptPrinterSettingsPanel({ initialData = null }: { initialData?: ReceiptPrinterSettings | null }) {
  const { tenantSlug, activeSalonId, can } = useTenant();
  if (!can("settings.read")) return null;
  const canWrite = can("settings.write");
  // Unmount the old form, including any pending credential response, on a scope change.
  return <PrinterSettingsForm key={JSON.stringify([tenantSlug, activeSalonId, canWrite])}
    tenantSlug={tenantSlug} canWrite={canWrite} initialData={initialData} />;
}

function PrinterSettingsForm({ tenantSlug, canWrite, initialData }: {
  tenantSlug: string; canWrite: boolean; initialData: ReceiptPrinterSettings | null;
}) {
  const [data, setData] = useState(initialData);
  const [name, setName] = useState(initialData?.printer?.name ?? "レシートプリンター");
  const [paperWidth, setPaperWidth] = useState<58 | 80>(initialData?.printer?.paperWidth ?? 80);
  const [enabled, setEnabled] = useState(initialData?.printer?.enabled ?? true);
  const [credentials, setCredentials] = useState<ReceiptPrinterCredentials | null>(null);
  const [busy, setBusy] = useState(false), [loading, setLoading] = useState(!initialData);
  const [error, setError] = useState(""), [message, setMessage] = useState("");
  const [rotateConfirmed, setRotateConfirmed] = useState(false), [newTestConfirmed, setNewTestConfirmed] = useState(false);
  const [testResult, setTestResult] = useState<ReceiptPrintJob | null>(null);
  const [testUncertain, setTestUncertain] = useState(false);
  const testRequestId = useRef<string | null>(null);

  function applyData(latest: ReceiptPrinterSettings) {
    setData({ printer: latest.printer, setup: latest.setup });
    setName(latest.printer?.name ?? "レシートプリンター"); setPaperWidth(latest.printer?.paperWidth ?? 80); setEnabled(latest.printer?.enabled ?? true);
    setCredentials(latest.credentials ?? null);
  }
  useEffect(() => {
    if (initialData) return;
    const controller = new AbortController();
    setLoading(true);
    loadReceiptPrinter(tenantSlug, controller.signal).then((latest) => { if (!controller.signal.aborted) { applyData(latest); setError(""); } }).catch((failure) => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "設定を取得できませんでした。"); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [tenantSlug, initialData]);

  async function refresh() {
    if (busy || loading) return;
    setLoading(true); setError(""); setCredentials(null);
    try { applyData(await loadReceiptPrinter(tenantSlug)); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "設定を取得できませんでした。"); }
    finally { setLoading(false); }
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canWrite || busy || !data) return;
    setBusy(true); setError(""); setMessage("");
    try {
      applyData(await saveReceiptPrinter(tenantSlug, { name: name.trim(), paperWidth, enabled, ...(data.printer ? { version: data.printer.version } : {}) }));
      setMessage(data.printer ? "プリンター設定を保存しました。" : "プリンターを登録しました。下の接続情報をプリンターに設定してください。");
    } catch (failure) { setError(failure instanceof Error ? failure.message : "設定を保存できませんでした。"); }
    finally { setBusy(false); }
  }
  async function rotate() {
    if (!canWrite || busy || !data?.printer || !rotateConfirmed) return;
    setBusy(true); setError(""); setMessage("");
    try { applyData(await rotateReceiptPrinterCredentials(tenantSlug, data.printer.version)); setRotateConfirmed(false); setMessage("接続パスワードを再発行しました。プリンター側のパスワードも更新してください。"); }
    catch (failure) { setError(`${failure instanceof Error ? failure.message : "再発行結果を確認できませんでした。"} 結果が不明な場合は設定を再取得し、再発行してプリンターに設定してください。`); }
    finally { setBusy(false); }
  }
  async function printTest() {
    if (!canWrite || busy || !data?.printer?.enabled || (testResult && !newTestConfirmed)) return;
    setBusy(true); setError(""); setMessage("");
    if (testResult) { testRequestId.current = null; setTestResult(null); setNewTestConfirmed(false); }
    testRequestId.current ??= crypto.randomUUID();
    try { const job = await testReceiptPrinter(tenantSlug, testRequestId.current); setTestResult(job); setTestUncertain(false); setMessage("テスト印刷の依頼を登録しました。プリンターから用紙が出ることを確認してください。"); }
    catch (failure) {
      const rejected = isDefinitivePrinterRejection(failure);
      if (rejected) testRequestId.current = null;
      setTestUncertain(!rejected);
      setError(`${failure instanceof Error ? failure.message : "印刷依頼の結果を確認できませんでした。"}${rejected ? "" : " 同じ依頼で再試行し、受付結果を確認してください。"}`);
    } finally { setBusy(false); }
  }

  return <section className="adminPanel cashPanel receiptPrinterSettings" aria-label="レシートプリンター設定">
    <div className="cashHeading"><h2>レシートプリンター</h2><button className="secondaryButton" type="button" disabled={busy || loading} onClick={() => void refresh()}>{loading ? "取得中..." : "接続状況・設定を再取得"}</button></div>
    <p>EPSONのServer Direct Printに対応したプリンターを登録します。Mac・Windowsから共通のプリンターへ印刷できます。</p>
    {error ? <p className="formMessage error" role="alert">{error}</p> : null}{message ? <p className="cashNotice" role="status">{message}</p> : null}
    {data ? <>
      <p>最終接続：{contactDate(data.printer?.lastSeenAt ?? null)}</p>
      <form className="cashStack" onSubmit={(event) => void save(event)}>
        <div className="cashTwoPanels"><label className="settingField"><span>プリンター名</span><input required maxLength={80} readOnly={!canWrite} disabled={busy} value={name} onChange={(event) => setName(event.target.value)} /></label><label className="settingField"><span>レシート用紙幅</span><select disabled={!canWrite || busy} value={paperWidth} onChange={(event) => setPaperWidth(Number(event.target.value) as 58 | 80)}><option value={80}>80 mm</option><option value={58}>58 mm</option></select></label></div>
        <label className="cashCheck"><input type="checkbox" checked={enabled} disabled={!canWrite || busy} onChange={(event) => setEnabled(event.target.checked)} />この店舗でレシート印刷を有効にする</label>
        {data.printer && (paperWidth !== data.printer.paperWidth || !enabled && data.printer.enabled) ? <p className="cashNotice">用紙幅の変更・印刷の無効化を保存すると、まだプリンターへ送っていない印刷依頼を中止します。印字済みの用紙がないか確認してください。</p> : null}
        {canWrite ? <div><button className="primaryButton" type="submit" disabled={busy}>{busy ? "処理中..." : data.printer ? "プリンター設定を保存" : "プリンターを登録"}</button></div> : null}
      </form>
      {data.setup ? <div className="receiptPrinterSetup">
        <h3>プリンター側の接続設定</h3>
        <p>プリンターのWebConfigで「Server Direct Print」を有効にして、次の値と、発行されたユーザー名・パスワードを設定してください。認証にはHTTP Digestを使用します。</p>
        <dl className="receiptIssuerSummary"><div><dt>サーバーURL</dt><dd><code className="receiptPrinterValue">{data.setup.serverUrl}</code></dd></div><div><dt>プリンターID</dt><dd><code>{data.setup.printerId}</code></dd></div><div><dt>印刷要求間隔</dt><dd>{data.setup.pollIntervalSeconds} 秒</dd></div><div><dt>URL Encode</dt><dd>有効</dd></div><div><dt>ePOS-Print</dt><dd>有効</dd></div><div><dt>スプーラー</dt><dd>無効</dd></div></dl>
        <p className="cashReceiptFootnote">用紙幅はプリンター本体の設定にも合わせてください。スプーラーを無効にして印刷結果を確認します。設定後はテスト印刷で実際の用紙を確認してください。最終接続の表示だけでは印字完了を確認できません。</p>
        {canWrite && credentials ? <div className="cashNotice" role="status"><h3>接続用の認証情報</h3><p>パスワードはこの画面で一度だけ表示します。WebConfigの認証設定へ入力してください。</p><dl className="receiptIssuerSummary"><div><dt>ユーザー名</dt><dd><code className="receiptPrinterValue">{credentials.username}</code></dd></div><div><dt>パスワード</dt><dd><code className="receiptPrinterValue">{credentials.password}</code></dd></div></dl><button className="secondaryButton" type="button" onClick={() => setCredentials(null)}>入力を終えて認証情報を隠す</button></div> : <p className="cashReceiptFootnote">登録済みのパスワードは再表示できません。紛失した場合は再発行してください。</p>}
        {canWrite ? <>
          <div className="cashStack receiptPrinterSetup"><h3>テスト印刷</h3>{testResult ? <><p>依頼番号：{testResult.id} / {receiptPrintStatusLabels[testResult.status]}</p><label className="cashCheck"><input type="checkbox" checked={newTestConfirmed} disabled={busy} onChange={(event) => setNewTestConfirmed(event.target.checked)} />前の依頼の印字状況を確認し、もう一枚テスト印刷します</label></> : null}<div><button className="secondaryButton" type="button" disabled={busy || !data.printer?.enabled || Boolean(testResult && !newTestConfirmed)} onClick={() => void printTest()}>{busy ? "処理中..." : testUncertain ? "同じテスト依頼の結果を確認" : testResult ? "新たにテスト印刷" : "テスト印刷を依頼"}</button></div></div>
          <details className="receiptPrinterSetup"><summary>接続パスワードを再発行</summary><p>現在のパスワードは使えなくなります。再発行後はプリンター側も新しいパスワードに変更してください。印刷待ちの依頼は中止します。送信済みの依頼は印字された用紙を確認してください。</p><label className="cashCheck"><input type="checkbox" checked={rotateConfirmed} disabled={busy} onChange={(event) => setRotateConfirmed(event.target.checked)} />プリンター側の認証設定も更新します</label><button className="secondaryButton" type="button" disabled={busy || !rotateConfirmed} onClick={() => void rotate()}>パスワードを再発行</button></details>
        </> : null}
      </div> : null}
    </> : <p>{loading ? "プリンター設定を取得しています。" : "設定を取得できていません。再取得してください。"}</p>}
  </section>;
}
