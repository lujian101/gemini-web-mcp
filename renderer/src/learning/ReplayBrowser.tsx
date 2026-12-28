import React, { useState } from "react";
import { History } from "lucide-react";
import type { HubSnapshot } from "../types";
import { ActivityReplayPanel } from "../ActivityReplayPanel";
import { redactReplayText } from "../../../src/core/activity-replay";
import { useI18n } from "../i18n";
import { formatActivitySummary } from "../utils/localeMessages";

export function ReplayBrowser({
  snapshot,
  initialId,
  onGuide,
}: {
  snapshot: HubSnapshot;
  initialId?: string;
  onGuide: () => void;
}) {
  const { t, locale } = useI18n();
  const { activities } = snapshot;
  // 新活动推入列表时保持已经选中的历史记录，不将过期的选择悄悄替换为另一条。
  const [id, setId] = useState(initialId ?? activities[0]?.id);
  const entry = activities.find((item) => item.id === id);
  return (
    <div className="learn-history">
      <div className="learn-tools">
        <label>
          <History size={16} />
          <select
            aria-label={t("replayBrowser.selectAria")}
            value={entry?.id ?? ""}
            disabled={!activities.length}
            onChange={(e) => setId(e.target.value)}
          >
            {!entry && (
              <option value="">
                {activities.length
                  ? t("replayBrowser.placeholderPick")
                  : t("replayBrowser.placeholderEmpty")}
              </option>
            )}
            {activities.map((item) => (
              <option key={item.id} value={item.id}>
                {new Date(item.timestamp).toLocaleString(locale)} ·{" "}
                {redactReplayText(item.tool, locale)} ·{" "}
                {redactReplayText(formatActivitySummary(item.summary, locale), locale).slice(0, 55)}
              </option>
            ))}
          </select>
        </label>
        <span>{t("replayBrowser.readonlyTag")}</span>
      </div>
      {entry ? (
        <ActivityReplayPanel
          key={entry.id}
          entry={entry}
          recordPayloadPreview={snapshot.config.recordPayloadPreview}
          onOpenGuide={onGuide}
        />
      ) : (
        <div className="learn-empty">
          <History size={36} />
          <h3>{id ? t("replayBrowser.missingTitle") : t("replayBrowser.emptyTitle")}</h3>
          <p>
            {activities.length
              ? t("replayBrowser.missingDesc")
              : t("replayBrowser.emptyDesc")}
          </p>
          <button className="btn" onClick={onGuide}>
            {t("replayBrowser.goGuide")}
          </button>
        </div>
      )}
    </div>
  );
}
