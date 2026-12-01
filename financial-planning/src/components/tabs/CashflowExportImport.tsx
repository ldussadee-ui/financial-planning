"use client";

import { useState, type ChangeEvent, type CSSProperties } from "react";
import { db } from "@/lib/db";
import { isoToday, uid } from "@/lib/calc";
import { useLanguage } from "@/hooks/useLanguage";
import { TR } from "@/lib/i18n";
import { Field, AddButton, Modal, inputStyle } from "@/components/ui";
import { Share2 } from "lucide-react";
import { downloadJson, shareJson, useCanShareFiles } from "@/lib/shareFile";
import { upgradeEntry } from "@/lib/categoryTree";
import { isBackupFile } from "@/lib/backup";
import type { CashFlowEntry, PaymentMethod } from "@/lib/types";
import { IconLabel } from "@/components/icons";

const EXPORT_APP_ID = "financial-planning-cashflow-export";

interface ExportFile {
  app: string;
  version: number;
  exportedAt: string;
  rangeStart: string;
  rangeEnd: string;
  entries: CashFlowEntry[];
}

const actionButtonStyle: CSSProperties = {
  border: "2px solid var(--border)", background: "var(--panel)", color: "var(--ink)",
  borderRadius: 999, padding: "10px 20px", fontSize: 13, fontWeight: 600, cursor: "pointer",
};

// Each expense carries its payment method's name and kind, so the
// receiver can tell how it was paid — our own expense with no method
// counts as cash, as everywhere else. Entries already imported from
// someone else carry theirs and pass it on unchanged. Shared by export and
// by importing from a full backup, whose method ids mean nothing here.
function withPaymentMethodLabels(entries: CashFlowEntry[], methods: PaymentMethod[]): CashFlowEntry[] {
  const methodById = new Map(methods.map((m) => [m.id, m]));
  const cash = methods.find((m) => m.kind === "เงินสด");
  return entries.map((e) => {
    if (e.type !== "Expense" || e.owner) return e;
    const method = e.payment_method_id ? methodById.get(e.payment_method_id) : cash;
    return method ? { ...e, payment_method_label: method.name, payment_method_kind: method.kind } : e;
  });
}

// Reads either a cashflow export or a full backup ("สำรองข้อมูล…json" from
// Settings). People naturally send each other the backup file, and it holds
// every entry anyway, so rejecting it as "invalid" helped nobody. Only the
// cashflow rows are taken; the rest of the backup is ignored here.
function readImportFile(parsed: unknown): { entries: CashFlowEntry[]; rangeStart?: string; rangeEnd?: string; fromBackup: boolean } | null {
  if (isBackupFile(parsed)) {
    const rows = parsed.tables.cashflow;
    if (!Array.isArray(rows)) return null;
    const methods = Array.isArray(parsed.tables.paymentMethods) ? (parsed.tables.paymentMethods as PaymentMethod[]) : [];
    return { entries: withPaymentMethodLabels(rows as CashFlowEntry[], methods), fromBackup: true };
  }
  const file = parsed as Partial<ExportFile> | null;
  if (!file || !Array.isArray(file.entries)) return null;
  return { entries: file.entries, rangeStart: file.rangeStart, rangeEnd: file.rangeEnd, fromBackup: false };
}

// Only cashflow entries are exportable — assets/liabilities/goals stay local
// to each device, since the family-sharing use case this serves ("what did
// we spend as a family") only concerns income/expense totals.
function ExportModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { lang, t } = useLanguage();
  const canShare = useCanShareFiles();
  const today = isoToday();
  const [start, setStart] = useState(today.slice(0, 8) + "01");
  const [end, setEnd] = useState(today);

  const doExport = async (share: boolean) => {
    const [all, methods] = await Promise.all([db.cashflow.toArray(), db.paymentMethods.toArray()]);
    const entries = withPaymentMethodLabels(all.filter((e) => e.date >= start && e.date <= end), methods);
    const file: ExportFile = {
      app: EXPORT_APP_ID,
      // 2: entries carry payment_method_label/kind. Version-1 files still
      // import; their entries just arrive without a payment method.
      // 3: entries carry `sub`, the #sub-item. Entries from older files have
      // their old category moved to its main category on import.
      version: 3,
      exportedAt: new Date().toISOString(),
      rangeStart: start,
      rangeEnd: end,
      entries,
    };
    const name = `${lang === "en" ? `cashflow_${start}_to_${end}` : `รายรับจ่าย_${start}_ถึง_${end}`}.json`;
    if (share) {
      if ((await shareJson(name, file, true)) === "cancelled") return;
    } else {
      downloadJson(name, file, true);
    }
    onClose();
  };

  return (
    <Modal open={open} onClose={onClose} title={t(TR.exportImport.exportCashflowTitle)}>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
        <Field label={t(TR.exportImport.fromDate)}><input type="date" style={inputStyle} value={start} onChange={(e) => setStart(e.target.value)} /></Field>
        <Field label={t(TR.exportImport.toDate)}><input type="date" style={inputStyle} value={end} onChange={(e) => setEnd(e.target.value)} /></Field>
        {canShare ? (
          <>
            <AddButton onClick={() => void doExport(true)} label={t(TR.common.shareFile)} icon={<Share2 size={15} strokeWidth={2.5} />} />
            <button type="button" onClick={() => void doExport(false)} style={actionButtonStyle}>{t(TR.common.download)}</button>
          </>
        ) : (
          <AddButton onClick={() => void doExport(false)} label={t(TR.common.downloadFile)} />
        )}
      </div>
      <div style={{ fontSize: 12, color: "var(--ink-soft)", marginTop: 10 }}>
        {t(TR.exportImport.exportRangeNote)}
      </div>
    </Modal>
  );
}

// Re-tags every imported entry with the sender's name (so combined totals
// still show who spent what) and always assigns fresh local ids, so
// importing never collides with or overwrites the receiver's own rows.
function ImportModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useLanguage();
  const [fileData, setFileData] = useState<{ entries: CashFlowEntry[]; fromBackup: boolean } | null>(null);
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [owner, setOwner] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState<number | null>(null);

  const reset = () => {
    setFileData(null); setStart(""); setEnd(""); setOwner(""); setError(""); setDone(null);
  };
  const handleClose = () => { reset(); onClose(); };

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(""); setDone(null); setFileData(null);
    try {
      const text = await file.text();
      const parsed = readImportFile(JSON.parse(text));
      if (!parsed) throw new Error("invalid");
      const dates = parsed.entries.map((en) => en.date).filter(Boolean).sort();
      setFileData(parsed);
      setStart(dates[0] || parsed.rangeStart || "");
      setEnd(dates[dates.length - 1] || parsed.rangeEnd || "");
    } catch {
      setError(t(TR.common.invalidFile));
    }
  };

  const doImport = async () => {
    if (!fileData || !owner.trim()) return;
    const inRange = fileData.entries.filter((en) => en.date >= start && en.date <= end);
    const toInsert: CashFlowEntry[] = inRange.map(upgradeEntry).map((en) => ({
      id: uid(),
      type: en.type,
      category: en.category,
      sub: en.sub ?? null,
      amount: en.amount,
      date: en.date,
      incomeClass: en.incomeClass,
      expense_class: en.expense_class,
      payment_method_id: null,
      payment_method_label: en.payment_method_label ?? null,
      payment_method_kind: en.payment_method_kind ?? null,
      owner: owner.trim(),
    }));
    await db.cashflow.bulkAdd(toInsert);
    setDone(toInsert.length);
  };

  return (
    <Modal open={open} onClose={handleClose} title={t(TR.exportImport.importCashflowTitle)}>
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        <Field label={t(TR.common.selectFile)}>
          <input type="file" accept="application/json" onChange={onFile} style={{ ...inputStyle, minWidth: 220 }} />
        </Field>
        {error && <div style={{ fontSize: 12, color: "#D07A4E" }}>{error}</div>}
        {fileData && done === null && (
          <>
            <div style={{ fontSize: 12, color: "var(--ink-soft)" }}>{t(TR.exportImport.foundEntriesInFile)} {fileData.entries.length} {t(TR.exportImport.entriesInFile)}</div>
            {fileData.fromBackup && <div style={{ fontSize: 12, color: "var(--ink-soft)" }}>{t(TR.exportImport.backupFileNote)}</div>}
            <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
              <Field label={t(TR.exportImport.fromDate)}><input type="date" style={inputStyle} value={start} onChange={(e) => setStart(e.target.value)} /></Field>
              <Field label={t(TR.exportImport.toDate)}><input type="date" style={inputStyle} value={end} onChange={(e) => setEnd(e.target.value)} /></Field>
            </div>
            <Field label={t(TR.exportImport.ownerName)}>
              <input style={inputStyle} value={owner} onChange={(e) => setOwner(e.target.value)} placeholder={t(TR.exportImport.ownerPlaceholder)} />
            </Field>
            <div>
              <AddButton onClick={doImport} label={t(TR.common.importAction)} />
            </div>
          </>
        )}
        {done !== null && (
          <div style={{ fontSize: 12.5, color: "#0F6E56", fontWeight: 600 }}><IconLabel name="pass">{t(TR.exportImport.importedCount)} {done} {t(TR.exportImport.itemsWord)} {t(TR.exportImport.importedOf)} {owner}</IconLabel></div>
        )}
      </div>
    </Modal>
  );
}

export function CashflowExportImport() {
  const { t } = useLanguage();
  const canShare = useCanShareFiles();
  const [exportOpen, setExportOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  return (
    <>
      <div style={{ display: "flex", gap: 10 }}>
        {/* The date range has to be picked first, so this still opens a dialog —
            but says up front that sharing is inside it. */}
        <button type="button" onClick={() => setExportOpen(true)} style={actionButtonStyle}>
          <IconLabel name="exportData">{t(canShare ? TR.common.shareOrExport : TR.common.exportData)}</IconLabel>
        </button>
        <button type="button" onClick={() => setImportOpen(true)} style={actionButtonStyle}><IconLabel name="importData">{t(TR.common.importData)}</IconLabel></button>
      </div>
      <ExportModal open={exportOpen} onClose={() => setExportOpen(false)} />
      <ImportModal open={importOpen} onClose={() => setImportOpen(false)} />
    </>
  );
}
