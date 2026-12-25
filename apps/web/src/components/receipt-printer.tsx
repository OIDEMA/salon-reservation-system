"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useTenant } from "./tenant-provider";
import { TenantLink } from "./tenant-link";
import type { CashCheckout } from "./cash-types";
import { cancelReceiptPrint, createReceiptPrintAttempt, hasOutstandingReceiptPrint, hasUncertainReceiptPrint, isDefinitivePrinterRejection, loadReceiptPrints, receiptPrintStatusLabels, sendReceiptPrint, type ReceiptPrintAttempt, type ReceiptPrintContext, type ReceiptPrintJob } from "@/lib/receipt-printer";

function jobDate(value: string) { return new Date(value).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }); }

export function ReceiptPrintHistory({ history, canCancel = false, busy = false, onCancel }: { history: ReceiptPrintJob[]; canCancel?: boolean; busy?: boolean; onCancel?: (job: ReceiptPrintJob) => void }) {
  return history.length ? <ol className="receiptEmailHistory">{history.map((job) => <li key={job.id}><div className="cashHeading"><strong>{receiptPrintStatusLabels[job.status]}</strong><time dateTime={job.createdAt}>{jobDate(job.createdAt)}</time></div>
    <p>{job.recipientName ? <>{job.recipientName} 様<br /></> : null}{job.description ? <>但し書き：{job.description}<br /></> : null}<small>依頼番号：{job.id}</small></p>
    {job.status === "PENDING" ? <><p className="cashReceiptFootnote">プリンターからの取得を待っています。</p>{canCancel && onCancel ? <button className="secondaryButton" type="button" disabled={busy} onClick={() => onCancel(job)}>この印刷依頼を中止</button> : null}</> : null}
    {job.status === "DISPATCHED" ? <p className="cashReceiptFootnote">印刷結果を待っています。用紙を確認し、そのままお待ちください。</p> : null}
    {job.status === "PRINTED" ? <p className="cashReceiptFootnote">プリンターから印刷完了の応答がありました。用紙を確認してください。</p> : null}
    {job.status === "UNKNOWN" ? <p className="cashDifference">印刷された可能性があります。用紙とプリンターを確認してから、必要な場合だけ新たに印刷してください。自動では再印刷しません。</p> : null}
    {job.status === "FAILED" ? <p className="cashDifference">プリンターの用紙・カバー・接続を確認してください。印字済みの用紙がないか確認してから、必要に応じて新たに印刷してください。{job.errorCode ? `（${job.errorCode}）` : ""}</p> : null}
  </li>)}</ol> : <p>レシートの印刷履歴はありません。</p>;
}

export function ReceiptPrinter({ checkout, initialData, initialError = "" }: { checkout: CashCheckout; initialData: ReceiptPrintContext | null; initialError?: string }) {
  const { tenantSlug, can } = useTenant();
  const canRead = can("checkout.read"), canWrite = can("checkout.write");
  const [data, setData] = useState(initialData);
  const [recipientName, setRecipientName] = useState(initialData?.defaultRecipientName ?? checkout.reservationSnapshot.customerName);
  const [description, setDescription] = useState(initialData?.defaultDescription ?? "施術代として");
  const [busy, setBusy] = useState(false), [historyBusy, setHistoryBusy] = useState(false);
  const [error, setError] = useState(""), [historyError, setHistoryError] = useState(initialError);
  const [result, setResult] = useState<ReceiptPrintJob | null>(null);
  const [uncertainAttempt, setUncertainAttempt] = useState(false), [duplicateConfirmed, setDuplicateConfirmed] = useState(false);
  const attempt = useRef<ReceiptPrintAttempt | null>(null), refreshing = useRef(false);
  const outstanding = hasOutstandingReceiptPrint(data?.history ?? []);
  const needsDuplicateConfirmation = hasUncertainReceiptPrint(data?.history ?? []);
  const canPrint = canWrite && checkout.status === "FINALIZED" && Boolean(data?.printer?.enabled);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (refreshing.current) return;
    refreshing.current = true; setHistoryBusy(true);
    try {
      const latest = await loadReceiptPrints(tenantSlug, checkout.id, signal);
      if (signal?.aborted) return;
      setData(latest); setHistoryError("");
      setResult((current) => current ? latest.history.find((job) => job.id === current.id) ?? current : null);
    } catch (failure) { if (!signal?.aborted) setHistoryError(failure instanceof Error ? failure.message : "印刷履歴を取得できませんでした。"); }
    finally { refreshing.current = false; if (!signal?.aborted) setHistoryBusy(false); }
  }, [tenantSlug, checkout.id]);
  useEffect(() => {
    if (!canRead || initialData) return;
    const controller = new AbortController(); void refresh(controller.signal); return () => controller.abort();
  }, [canRead, initialData, refresh]);
  useEffect(() => {
    if (!canRead || !outstanding) return;
    const controller = new AbortController();
    const timer = window.setInterval(() => { void refresh(controller.signal); }, 5000);
    return () => { window.clearInterval(timer); controller.abort(); };
  }, [canRead, outstanding, refresh]);

  function updateJob(job: ReceiptPrintJob) {
    setData((current) => current ? { ...current, history: [job, ...current.history.filter((entry) => entry.id !== job.id)].slice(0, 50) } : current);
    setResult((current) => current?.id === job.id ? job : current);
  }
  async function print(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !canPrint || result || (!attempt.current && (outstanding || needsDuplicateConfirmation && !duplicateConfirmed))) return;
    attempt.current ??= createReceiptPrintAttempt({ version: checkout.version, recipientName, description }, crypto.randomUUID());
    setBusy(true); setError(""); setUncertainAttempt(true);
    try { const job = await sendReceiptPrint(tenantSlug, checkout.id, attempt.current); setResult(job); updateJob(job); setUncertainAttempt(false); }
    catch (failure) {
      const rejected = isDefinitivePrinterRejection(failure);
      if (rejected) { attempt.current = null; setUncertainAttempt(false); setDuplicateConfirmed(false); }
      setError(`${failure instanceof Error ? failure.message : "印刷依頼の結果を確認できませんでした。"}${rejected ? " 内容を確認してください。" : " 同じ依頼で再試行すると、依頼を重複登録せずに結果を確認できます。新たな印刷は行わず、まず用紙を確認してください。"}`);
    } finally { setBusy(false); }
  }
  async function cancel(job: ReceiptPrintJob) {
    if (busy || !canWrite || job.status !== "PENDING") return;
    setBusy(true); setError("");
    try { updateJob(await cancelReceiptPrint(tenantSlug, checkout.id, job.id)); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "中止結果を確認できませんでした。"); void refresh(); }
    finally { setBusy(false); }
  }
  function reset() {
    if (!result || outstanding) return;
    attempt.current = null; setResult(null); setUncertainAttempt(false); setDuplicateConfirmed(false); setError("");
  }
  if (!canRead) return null;
  return <section className="adminPanel cashPanel cashNoPrint receiptEmailPanel" aria-label="レシート印刷">
    <h2>レシートを印刷</h2>
    {data?.printer ? <p>印刷先：{data.printer.name}（{data.printer.paperWidth} mm）</p> : null}
    {canPrint ? <>
      <p>確定した会計の金額・明細・税率別内訳をプリンターで印刷します。</p>
      {result ? <div className="cashNotice" role="status"><p>印刷依頼：<strong>{receiptPrintStatusLabels[result.status]}</strong></p><p>{outstanding ? "印刷結果を確認しています。そのままお待ちください。" : "印字された用紙を確認してください。必要な場合だけ追加で印刷してください。"}</p><button className="secondaryButton" type="button" disabled={busy || outstanding} onClick={reset}>別の印刷を準備</button></div> : <form className="cashStack" onSubmit={(event) => void print(event)}>
        <div className="cashTwoPanels"><label className="createField"><span>レシートの宛名</span><input required maxLength={100} disabled={busy || uncertainAttempt} value={recipientName} onChange={(event) => setRecipientName(event.target.value)} /><small>末尾に「様」を付けます。</small></label><label className="createField"><span>レシートの但し書き</span><input required maxLength={200} disabled={busy || uncertainAttempt} value={description} onChange={(event) => setDescription(event.target.value)} /></label></div>
        {needsDuplicateConfirmation && !uncertainAttempt ? <label className="cashCheck"><input type="checkbox" disabled={busy} checked={duplicateConfirmed} onChange={(event) => setDuplicateConfirmed(event.target.checked)} />結果不明の依頼について用紙を確認しました。重複する可能性を確認して新たに印刷します</label> : null}
        {outstanding && !uncertainAttempt ? <p className="cashNotice">処理中の印刷依頼があります。完了するか、印刷待ちの依頼を中止してから操作してください。</p> : null}
        <div><button className="primaryButton" type="submit" disabled={busy || !uncertainAttempt && (outstanding || needsDuplicateConfirmation && !duplicateConfirmed)}>{busy ? "結果を確認中..." : uncertainAttempt ? "同じ印刷依頼の結果を確認" : "レシート印刷を依頼"}</button></div>
      </form>}
    </> : <div className="cashNotice"><p>{checkout.status !== "FINALIZED" ? "会計が確定している場合にレシートを印刷できます。" : !canWrite ? "レシートの印刷には会計の確定権限が必要です。" : data ? "レシートプリンターを登録して、印刷を有効にしてください。" : "プリンター情報を取得できていません。印刷履歴を更新してください。"}</p>{can("settings.write") && checkout.status === "FINALIZED" && data && !data.printer?.enabled ? <TenantLink className="secondaryButton" href="/settings">プリンター設定へ</TenantLink> : null}</div>}
    {error ? <p className="formMessage error" role="alert">{error}</p> : null}
    <div className="receiptEmailHistorySection"><div className="cashHeading"><h3>レシート印刷履歴</h3><button className="secondaryButton" type="button" disabled={historyBusy} onClick={() => void refresh()}>{historyBusy ? "取得中..." : "印刷履歴を更新"}</button></div>{historyError ? <p className="formMessage error" role="alert">{historyError}</p> : null}<div aria-busy={historyBusy}>{data ? <ReceiptPrintHistory history={data.history} canCancel={canWrite} busy={busy} onCancel={(job) => void cancel(job)} /> : <p>印刷履歴を取得できていません。</p>}</div></div>
  </section>;
}
