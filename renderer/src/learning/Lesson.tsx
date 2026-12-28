import React, { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronRight,
  CircleHelp,
  FileText,
  FlaskConical,
  Pause,
  Play,
  RotateCcw,
  X,
} from "lucide-react";
import {
  buildLesson,
  getApprovalInfo,
  getCases,
  getReturnExplanation,
  getStationInfo,
  type Decision,
  type Scenario,
  type Station,
  type Step,
} from "./lessons";
import { useI18n } from "../i18n";
import type { TranslationKey } from "../../../src/core/i18n";
import "./learning.css";

const stations: Station[] = [0, 1, 2, 3];
const art = [
  new URL("./cloud.svg", import.meta.url).href,
  new URL("./tunnel.svg", import.meta.url).href,
  new URL("./shield.svg", import.meta.url).href,
  new URL("./folder.svg", import.meta.url).href,
];
const blocked = new URL("./blocked.svg", import.meta.url).href;
const bridge = new URL("./bridge.svg", import.meta.url).href;
type LayoutKey = "overview" | "story" | "timeline";
const LAYOUT_KEYS: readonly LayoutKey[] = ["overview", "story", "timeline"];
const LAYOUT_LABEL_KEYS: Record<LayoutKey, TranslationKey> = {
  overview: "lesson.layout.overview",
  story: "lesson.layout.story",
  timeline: "lesson.layout.timeline",
};
const colors = ["#80c4ff", "#bb9aff", "#5ee4c6", "#ffc570"];

export function StationArt({
  station,
  failed,
  external,
}: {
  station: Station;
  failed?: boolean;
  external?: boolean;
}) {
  const src = failed && station === 2 ? blocked : external && station === 3 ? bridge : art[station];
  return <img className="learn-art" src={src} alt="" draggable={false} />;
}

function MapView({
  step,
  scenario,
  experiment,
  onInfo,
  moving,
}: {
  step: Step;
  scenario: Scenario;
  experiment: boolean;
  onInfo: (s: Station) => void;
  moving: boolean;
}) {
  const { t, locale } = useI18n();
  const { station, kind } = step;
  const stopped = kind === "stop";
  const back = kind === "return";
  const external = scenario === "bridge";
  const names = experiment
    ? getApprovalInfo(locale).map(([name]) => name)
    : [
        t("lesson.node.web"),
        t("lesson.node.https"),
        t("lesson.node.gate"),
        external ? t("lesson.node.bridge") : t("lesson.node.file"),
      ];
  const notes = experiment
    ? [
        t("lesson.note.exp0"),
        t("lesson.note.exp1"),
        t("lesson.note.exp2"),
        t("lesson.note.exp3"),
      ]
    : [
        t("lesson.note.send"),
        t("lesson.note.forward"),
        t("lesson.note.verify"),
        external
          ? t("lesson.note.bridgeExec")
          : scenario === "write"
            ? t("lesson.note.write")
            : t("lesson.note.read"),
      ];
  if (kind === "ask") notes[2] = t("lesson.note.waitDecision");
  if (experiment && station === 3) {
    notes[2] = t("lesson.note.allowOnce");
    notes[3] = t("lesson.note.written");
  }
  if (stopped) notes[station] = station === 1 ? t("lesson.note.timeout") : t("lesson.note.blocked");
  if (back) notes[0] = t("lesson.note.received");
  return (
    <div className="learn-map learn-paper" data-motion={moving}>
      <div className="learn-zone">
        <span>{experiment ? t("lesson.zone.web") : t("lesson.zone.cloud")}</span>
      </div>
      <div className="learn-zone">
        <span>{experiment ? t("lesson.zone.firstConn") : t("lesson.zone.publicNet")}</span>
      </div>
      <div className="learn-zone">
        <span>{t("lesson.zone.localPc")}</span>
      </div>
      {stations.map((i) => {
        const active = station === i;
        const inactive = stopped && i > station;
        const currentLink = !back && (station === 0 ? i === 0 : i === station - 1);
        return (
          <React.Fragment key={i}>
            <button
              type="button"
              className="learn-node"
              data-active={active}
              data-inactive={inactive}
              style={
                {
                  left: 12.5 + i * 25 + "%",
                  "--accent": active && stopped ? "#ff968d" : colors[i],
                } as React.CSSProperties
              }
              onClick={() => onInfo(i)}
            >
              {active && (
                <span className="learn-signal">
                  {stopped
                    ? t("lesson.signal.stop")
                    : back
                      ? t("lesson.signal.return")
                      : kind === "ask"
                        ? t("lesson.signal.ask")
                        : t("lesson.signal.current")}
                </span>
              )}
              <StationArt station={i} failed={active && stopped} external={external} />
              <strong>{names[i]}</strong>
              <small>{inactive ? t("lesson.note.unreached") : notes[i]}</small>
            </button>
            {i < 3 && (!experiment || i === 2) && (
              <div
                className="learn-link"
                style={{ left: 25 + i * 25 + "%" }}
                data-state={
                  stopped && i >= station ? "stop" : currentLink ? "now" : i < station ? "done" : "later"
                }
              >
                {!experiment && i < 2 && <small>{i === 0 ? "HTTPS" : "MCP"}</small>}
                {stopped && i === station ? <X size={18} /> : <ChevronRight size={14} />}
              </div>
            )}
          </React.Fragment>
        );
      })}
      {!experiment && !stopped && <div className="learn-return" data-back={back} data-animate={moving} />}
      <span className="learn-legend" data-stop={stopped}>
        {stopped
          ? station === 1
            ? t("lesson.legend.notArrived")
            : t("lesson.legend.aborted")
          : experiment
            ? station === 3
              ? t("lesson.legend.onlyOnce")
              : t("lesson.legend.threeSeparate")
            : t("lesson.legend.returnPath")}
      </span>
    </div>
  );
}

function Explanation({ info, close }: { info: string[]; close: () => void }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="learn-dialog"
      aria-label={info[0]}
      onCancel={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div>
        <button className="btn btn-sm" aria-label={t("lesson.dialog.closeAria")} onClick={close}>
          <X size={16} />
        </button>
        <h2>{info[0]}</h2>
        <p>{info[1]}</p>
      </div>
    </dialog>
  );
}

export function Lesson({ experiment }: { experiment: boolean }) {
  const { t, locale } = useI18n();
  const [scenario, setScenario] = useState<Scenario>(experiment ? "write" : "read");
  const [decision, setDecision] = useState<Decision>(null);
  const start = experiment ? buildLesson("write", null, locale).length - 1 : 0;
  const [index, setIndex] = useState(start);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [layout, setLayout] = useState<LayoutKey>("overview");
  const [info, setInfo] = useState<Station | null>(null);
  const [motion, setMotion] = useState(() => !window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const steps = buildLesson(scenario, decision, locale);
  const step = steps[index];
  const ask = step.kind === "ask";
  const last = index === steps.length - 1;
  const overview = layout === "overview";
  const timeline = layout === "timeline";
  const details = experiment ? getApprovalInfo(locale) : getStationInfo(locale);
  const caseEntries = Object.entries(getCases(locale));
  const explanation = (station: Station) =>
    station === 0 && step.kind === "return"
      ? getReturnExplanation(locale)
      : details[station];

  function seek(next: number) {
    setPlaying(false);
    setIndex(next);
    if (decision && next <= steps.findIndex((s) => s.kind === "ask")) setDecision(null);
  }
  function reset(next: Scenario) {
    setScenario(next);
    setPlaying(false);
    setIndex(start);
    setDecision(null);
  }
  function choose(answer: Exclude<Decision, null>) {
    setDecision(answer);
    setIndex(index + 1);
    setPlaying(answer === "allow" && !experiment);
  }
  function toggle() {
    if (ask) return;
    if (last) reset(scenario);
    setPlaying(!playing);
  }
  function explain(i: Station) {
    setPlaying(false);
    setInfo(i);
  }
  useEffect(() => {
    if (!playing) return;
    if (ask || last) {
      setPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => setIndex(index + 1), 3000 / speed);
    return () => window.clearTimeout(timer);
  }, [playing, ask, last, index, speed]);

  return (
    <div
      className="learn-lesson"
      onKeyDown={(event) => {
        if (
          experiment ||
          info !== null ||
          event.target instanceof HTMLSelectElement ||
          event.altKey ||
          event.metaKey ||
          event.ctrlKey
        )
          return;
        if (event.key === "ArrowRight" && !last) {
          event.preventDefault();
          seek(index + 1);
        }
        if (event.key === "ArrowLeft" && index) {
          event.preventDefault();
          seek(index - 1);
        }
      }}
    >
      <section className="learn-stage" aria-label={t("lesson.stageAria")}>
        <div className="learn-tools">
          {experiment ? (
            <strong>{t("lesson.experimentHeading")}</strong>
          ) : (
            <label>
              <FileText size={16} />
              <select
                aria-label={t("lesson.scenarioAria")}
                value={scenario}
                onFocus={() => setPlaying(false)}
                onChange={(e) => reset(e.target.value as Scenario)}
              >
                {caseEntries.map(([value, text]) => (
                  <option key={value} value={value}>
                    {text}
                  </option>
                ))}
              </select>
            </label>
          )}
          <span>
            <FlaskConical size={14} />
            {t("lesson.simulationTag")}
          </span>
        </div>
        {overview ? (
          <MapView
            step={step}
            scenario={scenario}
            experiment={experiment}
            onInfo={explain}
            moving={motion && (playing || step.kind === "return")}
          />
        ) : (
          <div className="learn-story learn-paper" data-timeline={timeline}>
            {timeline ? (
              <div className="learn-rail">
                {steps.map((s, i) => (
                  <button key={i} aria-pressed={i === index} data-past={i < index} onClick={() => seek(i)}>
                    <b aria-hidden="true">{i < index ? <Check size={14} /> : i + 1}</b>
                    {s.kind === "ask" ? t("lesson.rail.askWrite") : s.title}
                  </button>
                ))}
              </div>
            ) : (
              <StationArt station={step.station} failed={step.kind === "stop"} external={scenario === "bridge"} />
            )}
            <div className="learn-focus" aria-live="polite">
              {timeline && (
                <StationArt
                  station={step.station}
                  failed={step.kind === "stop"}
                  external={scenario === "bridge"}
                />
              )}
              <small>{t("lesson.stepNumber", { step: index + 1 })}</small>
              <h2 data-stop={step.kind === "stop"}>{step.title}</h2>
              <p>{step.note}</p>
            </div>
          </div>
        )}
        <div className="learn-caption" aria-live={overview ? "polite" : "off"}>
          <div>
            <strong data-stop={overview && step.kind === "stop"}>
              {overview ? step.title : ask ? t("lesson.caption.mockPopup") : explanation(step.station)[0]}
            </strong>
            {overview && <p>{step.note}</p>}
          </div>
          {ask ? (
            <>
              <button className="btn learn-deny" onClick={() => choose("deny")}>
                {t("lesson.action.deny")}
              </button>
              <button className="btn btn-primary" onClick={() => choose("allow")}>
                {t("lesson.action.allowOnce")}
              </button>
            </>
          ) : experiment ? (
            <button className="btn" onClick={() => reset("write")}>
              {t("lesson.action.decideAgain")}
            </button>
          ) : (
            <button className="btn btn-sm" onClick={() => explain(step.station)}>
              <CircleHelp size={15} />
              {t("lesson.action.learnStep")}
            </button>
          )}
        </div>
        {!experiment && (
          <div className="learn-controls">
            <button className="btn btn-primary" disabled={ask} onClick={toggle}>
              {playing ? <Pause size={15} /> : <Play size={15} />}
              {ask
                ? t("lesson.action.waitChoice")
                : playing
                  ? t("lesson.action.pause")
                  : last
                    ? t("lesson.action.replay")
                    : index
                      ? t("lesson.action.continue")
                      : t("lesson.action.play")}
            </button>
            <button aria-label={t("lesson.action.prevAria")} disabled={!index} onClick={() => seek(index - 1)}>
              <ArrowLeft size={17} />
            </button>
            <div className="learn-progress">
              {steps.map((s, i) => (
                <button
                  key={i}
                  title={s.title}
                  aria-label={s.title}
                  data-lit={i <= index}
                  onClick={() => seek(i)}
                />
              ))}
            </div>
            <small>
              {index + 1} / {steps.length}
            </small>
            <button aria-label={t("lesson.action.nextAria")} disabled={last} onClick={() => seek(index + 1)}>
              <ArrowRight size={17} />
            </button>
            <button
              title={t("lesson.action.speedTitle")}
              onClick={() => setSpeed(speed === 2 ? 1 : speed + 0.5)}
            >
              {speed}×
            </button>
            <button aria-label={t("lesson.action.restartAria")} onClick={() => reset(scenario)}>
              <RotateCcw size={16} />
            </button>
          </div>
        )}
      </section>
      {!experiment && (
        <div className="learn-bottom">
          <div className="learn-layouts">
            {LAYOUT_KEYS.map((key) => (
              <button key={key} aria-pressed={layout === key} onClick={() => setLayout(key)}>
                {t(LAYOUT_LABEL_KEYS[key])}
              </button>
            ))}
          </div>
          <button className="learn-motion" aria-pressed={!motion} onClick={() => setMotion(!motion)}>
            {!motion && <Check size={12} />}
            {t("lesson.reducedMotion")}
          </button>
        </div>
      )}
      {info !== null && <Explanation info={explanation(info)} close={() => setInfo(null)} />}
    </div>
  );
}
