import React, { useState, useRef } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ClipboardPaste,
  ScanSearch,
  ShieldCheck,
  Check,
  X,
  RefreshCw,
} from "lucide-react";
import type { BridgePlanRequest, BridgePlanRow, HubSnapshot } from "../types";
import { useI18n } from "../i18n";
import type { TranslationKey } from "../../../src/core/i18n";
import "./BridgeImportCenter.css";

type Row = BridgePlanRow;
type Edits = NonNullable<BridgePlanRequest["edits"]>;
type Props = { projects: HubSnapshot["projects"]; onClose: () => void };
type FilterKey = "all" | "attention" | "ready" | "duplicate" | "failed" | "imported";

const STATUS_LABEL_KEYS: Record<Row["status"], TranslationKey> = {
  ready: "bridgeImport.status.ready",
  missing: "bridgeImport.status.missing",
  conflict: "bridgeImport.status.conflict",
  invalid: "bridgeImport.status.invalid",
  duplicate: "bridgeImport.status.duplicate",
  failed: "bridgeImport.status.failed",
  imported: "bridgeImport.status.imported",
};

const ACTION_LABEL_KEYS: Record<Row["status"], TranslationKey> = {
  ready: "bridgeImport.action.ready",
  missing: "bridgeImport.action.missing",
  conflict: "bridgeImport.action.conflict",
  invalid: "bridgeImport.action.invalid",
  duplicate: "bridgeImport.action.duplicate",
  failed: "bridgeImport.action.failed",
  imported: "bridgeImport.action.imported",
};

const TAB_LABEL_KEYS: Record<FilterKey, TranslationKey> = {
  all: "bridgeImport.tab.all",
  attention: "bridgeImport.tab.attention",
  ready: "bridgeImport.tab.ready",
  duplicate: "bridgeImport.tab.duplicate",
  failed: "bridgeImport.tab.failed",
  imported: "bridgeImport.tab.imported",
};

const groupKeyOf = (r: Row): Exclude<FilterKey, "all"> =>
  ["missing", "invalid", "conflict"].includes(r.status) ? "attention" : (r.status as Exclude<FilterKey, "all">);

export function BridgeImportCenter({ projects, onClose }: Props) {
  const { t } = useI18n();
  const [source, setSource] = useState<"paste" | "scan">("scan");
  const [step, setStep] = useState(0);
  const [text, setText] = useState("");
  const [scanRoot, setScanRoot] = useState("");
  const [target, setTarget] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [edits, setEdits] = useState<Edits>({});
  const [filter, setFilter] = useState<FilterKey>("all");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [current, setCurrent] = useState<Row>();
  const [copyNote, setCopyNote] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const ready = rows.filter((r) => r.status === "ready").map((r) => r.key);
  const failed = rows.filter((r) => r.status === "failed").map((r) => r.key);
  const imported = rows.filter((r) => r.status === "imported");
  const visible = rows
    .filter((r) => filter === "all" || groupKeyOf(r) === filter)
    .sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed"));
  const project = projects.find((p) => p.rootPath === target);
  const options = projects.map((p) => (
    <option key={p.id} value={p.rootPath}>
      {p.name} · {p.rootPath}
    </option>
  ));

  async function check(from = source, dest = target, changes = edits, commit?: string[], fresh = false) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const response = await window.geminiHub.mcpBridgePlan({
        source: from,
        text: from === "paste" ? text : undefined,
        scanRoot: from === "scan" ? scanRoot || undefined : undefined,
        scope: dest ? { kind: "project", root: dest } : { kind: "global" },
        edits: changes,
        commit,
      });
      if (!response.ok || !response.rows) {
        throw new Error(response.error || t("bridgeImport.error.checkFailed"));
      }
      const saved = new Map((fresh ? [] : imported).map((r) => [r.key, r]));
      const next = response.rows.map((r) => saved.get(r.key) ?? r);
      if (!next.length) {
        throw new Error(
          from === "paste"
            ? t("bridgeImport.error.noPasteMatch")
            : t("bridgeImport.error.noScanMatch")
        );
      }
      const clean = { ...changes };
      for (const r of next) if (r.status === "imported") delete clean[r.key];
      setEdits(clean);
      setSource(from);
      setTarget(dest);
      setRows(next);
      setFilter("all");
      setSelected(
        next
          .filter(
            (r) => r.status === "ready" && (fresh || !ready.includes(r.key) || selected.includes(r.key)),
          )
          .map((r) => r.key),
      );
      setStep(commit ? 2 : 1);
      list.current?.scrollTo(0, 0);
      dialog.current?.close();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("bridgeImport.error.retry"));
    } finally {
      setBusy(false);
    }
  }

  function edit(r: Row) {
    if (r.status === "failed") {
      void check(source, target, edits, [r.key]);
      return;
    }
    setCurrent(r);
    setCopyNote("");
    setError("");
    dialog.current?.showModal();
  }
  function apply(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!current) return;
    const form = new FormData(e.currentTarget);
    const item = { ...edits[current.key] };
    if (current.status === "missing")
      item.secrets = Object.fromEntries((current.fields ?? []).map((k) => [k, String(form.get(k))]));
    if (current.status === "invalid") {
      item.json = String(form.get("json"));
      delete item.secrets;
    }
    if (current.status === "conflict") item.name = String(form.get("name")).trim();
    void check(source, target, { ...edits, [current.key]: item });
  }
  function back() {
    setStep(0);
    setError("");
    setRows([]);
    setSelected([]);
    setEdits({});
  }
  const scopeLabel =
    project?.name ?? (target ? t("bridgeImport.scope.removed") : t("bridgeImport.scope.global"));
  const tabs: FilterKey[] = [
    "all",
    ...(step === 2 ? (["failed", "imported"] as FilterKey[]) : []),
    "ready",
    "attention",
    "duplicate",
  ];
  const stepTitles = [
    t("bridgeImport.title.select"),
    t("bridgeImport.title.review"),
    failed.length ? t("bridgeImport.title.resultPartial") : t("bridgeImport.title.resultOk"),
  ];
  const stepLabels = [
    t("bridgeImport.step.select"),
    t("bridgeImport.step.review"),
    t("bridgeImport.step.result"),
  ];
  return (
    <section className="bic">
      <div className="bic-top">
        <div>
          <h1 className="page-title">{stepTitles[step]}</h1>
          <p>
            {step === 0
              ? t("bridgeImport.subtitle.select")
              : t("bridgeImport.subtitle.found", {
                  source:
                    source === "scan"
                      ? t("bridgeImport.source.scan")
                      : t("bridgeImport.source.paste"),
                  count: rows.length,
                })}
          </p>
        </div>
        <button className="btn btn-sm" disabled={busy} onClick={onClose}>
          <ArrowLeft size={14} /> {t("bridgeImport.backToBridge")}
        </button>
      </div>
      <div className="bic-progress">
        {stepLabels.map((s, i) => (
          <span key={s} className={step === i ? "active" : step > i ? "done" : ""}>
            <b>{step > i ? <Check size={15} /> : i + 1}</b>
            {s}
          </span>
        ))}
      </div>
      {error && (
        <div role="alert" className="bic-error">
          {error}
        </div>
      )}
      <div className="bic-body" ref={list}>
        {step === 0 ? (
          <>
            <div className="bic-cards">
              <article className="bic-card">
                <i className="bic-icon">
                  <ScanSearch />
                </i>
                <h2>{t("bridgeImport.scan.title")}</h2>
                <p>{t("bridgeImport.scan.desc")}</p>
                <div className="bic-sources">
                  {["Claude", "Codex", "Gemini", "Cursor", "VS Code", "OpenCode"].map((s) => (
                    <div key={s} className="bic-source">
                      <span className="bic-source-dot">{s[0]}</span>
                      {s}
                    </div>
                  ))}
                </div>
                <label>
                  {t("bridgeImport.scan.scopeLabel")}
                  <select
                    aria-label={t("bridgeImport.scan.scopeLabel")}
                    className="input"
                    value={scanRoot}
                    onChange={(e) => setScanRoot(e.target.value)}
                  >
                    <option value="">{t("bridgeImport.scan.globalOption")}</option>
                    {options}
                  </select>
                </label>
                <button
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => void check("scan", scanRoot, {}, undefined, true)}
                >
                  {t("bridgeImport.scan.start")} <ArrowRight size={16} />
                </button>
              </article>
              <article className="bic-card">
                <div className="bic-top">
                  <i className="bic-icon mint">
                    <ClipboardPaste />
                  </i>
                  <button
                    className="btn btn-sm"
                    onClick={async () => {
                      try {
                        setText(await window.geminiHub.readClipboard());
                      } catch {
                        setError(t("bridgeImport.error.clipboard"));
                      }
                    }}
                  >
                    {t("bridgeImport.paste.fromClipboard")}
                  </button>
                </div>
                <h2>{t("bridgeImport.paste.title")}</h2>
                <p>{t("bridgeImport.paste.desc")}</p>
                <textarea
                  className="input"
                  aria-label={t("bridgeImport.paste.title")}
                  spellCheck={false}
                  value={text}
                  placeholder={t("bridgeImport.paste.placeholder")}
                  onChange={(e) => setText(e.target.value)}
                />
                <button
                  className="btn"
                  disabled={busy || !text.trim()}
                  onClick={() => void check("paste", target, {}, undefined, true)}
                >
                  {t("bridgeImport.paste.check")} <ArrowRight size={16} />
                </button>
              </article>
            </div>
            <p className="bic-note">
              <ShieldCheck size={16} /> {t("bridgeImport.localCopyNote")}
            </p>
          </>
        ) : (
          <>
            <div className="bic-top">
              {step === 1 ? (
                <button className="btn btn-sm" disabled={busy} onClick={back}>
                  {t("bridgeImport.backToSource")}
                </button>
              ) : (
                <h3>
                  {t("bridgeImport.result.summary", {
                    imported: imported.length,
                    failed: failed.length,
                  })}
                </h3>
              )}
              <label>
                {t("bridgeImport.target.label")}
                <select
                  aria-label={t("bridgeImport.target.aria")}
                  className="input"
                  disabled={busy || step === 2 || !!imported.length}
                  value={target}
                  onChange={(e) => void check(source, e.target.value, edits, undefined, true)}
                >
                  <option value="">{t("bridgeImport.scope.global")}</option>
                  {options}
                </select>
              </label>
            </div>
            {target && <p className="bic-note">{t("bridgeImport.target.projectNote")}</p>}
            <div className="bic-panel">
              <div className="bic-tools">
                {tabs.map((tab) => (
                  <button
                    key={tab}
                    className={tab === filter ? "bic-chip chosen" : "bic-chip"}
                    onClick={() => setFilter(tab)}
                  >
                    {t(TAB_LABEL_KEYS[tab])}{" "}
                    {tab === "all" ? rows.length : rows.filter((r) => groupKeyOf(r) === tab).length}
                  </button>
                ))}
                {step === 1 && ready.length > 0 && (
                  <button
                    className="bic-chip"
                    style={{ marginLeft: "auto" }}
                    disabled={busy}
                    onClick={() => setSelected(ready.length === selected.length ? [] : ready)}
                  >
                    {ready.length === selected.length
                      ? t("bridgeImport.clearAll")
                      : t("bridgeImport.selectAll")}
                  </button>
                )}
              </div>
              {visible.map((r) => (
                <div key={r.key} className="bic-item">
                  {step === 1 && r.status === "ready" ? (
                    <input
                      type="checkbox"
                      aria-label={t("bridgeImport.selectItemAria", { name: r.name })}
                      disabled={busy}
                      checked={selected.includes(r.key)}
                      onChange={(e) =>
                        setSelected(
                          e.target.checked
                            ? [...selected, r.key]
                            : selected.filter((k) => k !== r.key),
                        )
                      }
                    />
                  ) : (
                    <span />
                  )}
                  <span>
                    <strong>{r.name}</strong>
                    <small>{r.source}</small>
                  </span>
                  <span className={"bic-badge " + r.status}>{t(STATUS_LABEL_KEYS[r.status])}</span>
                  <p>{r.status === "ready" ? r.connection : r.detail}</p>
                  <button className="btn btn-sm" disabled={busy} onClick={() => edit(r)}>
                    {t(ACTION_LABEL_KEYS[r.status])}
                  </button>
                </div>
              ))}
              {!visible.length && <p className="bic-note">{t("bridgeImport.emptyFilter")}</p>}
            </div>
          </>
        )}
      </div>
      {step !== 0 && (
        <footer className="bic-top">
          <div>
            <strong>
              {step === 1
                ? t("bridgeImport.footer.selected", { count: selected.length })
                : scopeLabel}
            </strong>
            <p>{t("bridgeImport.footer.note")}</p>
          </div>
          {step === 1 ? (
            <button
              className="btn btn-primary"
              disabled={!selected.length || busy || (!!target && !project)}
              onClick={() => void check(source, target, edits, selected)}
            >
              {t("bridgeImport.footer.importSelected", { count: selected.length })}{" "}
              <ArrowRight size={16} />
            </button>
          ) : (
            <>
              {!!failed.length && (
                <button
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => void check(source, target, edits, failed)}
                >
                  <RefreshCw size={14} />
                  {t("bridgeImport.footer.retryFailed", { count: failed.length })}
                </button>
              )}
              {rows.some((row) => row.status !== "imported" && row.status !== "duplicate") && (
                <button className="btn" disabled={busy} onClick={() => void check()}>
                  {t("bridgeImport.footer.continue")}
                </button>
              )}
              <button className="btn" disabled={busy} onClick={onClose}>
                {t("bridgeImport.footer.done")}
              </button>
            </>
          )}
        </footer>
      )}
      <dialog
        ref={dialog}
        onClose={() => {
          if (!dialog.current?.open) setCurrent(undefined);
        }}
      >
        {current && (
          <form onSubmit={apply}>
            <div className="bic-top">
              <h2>
                {t(ACTION_LABEL_KEYS[current.status])} · {current.name}
              </h2>
              <button
                type="button"
                aria-label={t("bridgeImport.dialog.closeAria")}
                className="btn"
                onClick={() => dialog.current?.close()}
              >
                <X size={15} />
              </button>
            </div>
            <p>{current.detail}</p>
            <div>{current.connection}</div>
            {current.existing && (
              <p>{t("bridgeImport.dialog.existing", { existing: current.existing })}</p>
            )}
            {current.preview && (
              <details>
                <summary>{t("bridgeImport.dialog.previewSummary")}</summary>
                <pre>{current.preview}</pre>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={async () => {
                    const ok = await window.geminiHub.copyText(current.preview!);
                    setCopyNote(
                      ok
                        ? t("bridgeImport.dialog.copiedPreview")
                        : t("bridgeImport.dialog.copyFailed")
                    );
                  }}
                >
                  {t("bridgeImport.dialog.copyPreview")}
                </button>
                {source === "scan" &&
                  step === 1 &&
                  ["ready", "duplicate", "conflict"].includes(current.status) && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={async () => {
                        if (!window.confirm(t("bridgeImport.dialog.confirmCopyFull"))) return;
                        const ok = await window.geminiHub.copyReviewedScan(
                          {
                            source,
                            scanRoot: scanRoot || undefined,
                            edits,
                            scope: target ? { kind: "project", root: target } : { kind: "global" },
                          },
                          current.key,
                        );
                        setCopyNote(
                          ok
                            ? t("bridgeImport.dialog.copiedFull")
                            : t("bridgeImport.dialog.copyFullUnavailable")
                        );
                      }}
                    >
                      {t("bridgeImport.dialog.copyFull")}
                    </button>
                  )}
                <p role="status">{copyNote}</p>
              </details>
            )}
            {current.status === "missing" && (
              <>
                {current.fields?.map((k) => (
                  <label key={k}>
                    {k}
                    <input autoComplete="off" type="password" name={k} required className="input" />
                  </label>
                ))}
                <p>{t("bridgeImport.dialog.secretNote")}</p>
              </>
            )}
            {current.status === "conflict" && (
              <label>
                {t("bridgeImport.dialog.conflictNameLabel")}
                <input
                  name="name"
                  required
                  className="input"
                  defaultValue={t("bridgeImport.dialog.conflictDefaultName", { name: current.name })}
                />
              </label>
            )}
            {current.status === "invalid" && (
              <label>
                {t("bridgeImport.dialog.invalidJsonLabel")}
                <textarea
                  name="json"
                  required
                  className="input"
                  defaultValue={edits[current.key]?.json}
                  placeholder='{"command":"node","args":["server.js"]}'
                />
              </label>
            )}
            {error && <p role="alert">{error}</p>}
            {groupKeyOf(current) === "attention" && (
              <button className="btn btn-primary" disabled={busy}>
                {t("bridgeImport.dialog.confirmRecheck")}
              </button>
            )}
          </form>
        )}
      </dialog>
    </section>
  );
}
