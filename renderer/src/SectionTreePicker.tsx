import React from "react";
import { useI18n } from "./i18n";
import type { MarkdownSectionInfo, SectionSelector } from "./types";

// 纯函数模块无 Node 依赖，可直接在渲染层复用同一选择器序列化规则。
import { serializeSelectorKey } from "../../src/core/markdown-sections";

interface Props {
  headings: MarkdownSectionInfo[];
  selectedSelectors: SectionSelector[];
  onChange: (selectors: SectionSelector[]) => void;
}

function isPrefixPath(prefix: SectionSelector, full: SectionSelector): boolean {
  if (prefix.path.length >= full.path.length) return false;
  return prefix.path.every((seg, i) => full.path[i].level === seg.level && full.path[i].title === seg.title);
}

export const SectionTreePicker: React.FC<Props> = ({
  headings,
  selectedSelectors,
  onChange,
}) => {
  const { t } = useI18n();
  const selectedKeys = new Set(selectedSelectors.map(serializeSelectorKey));

  const toggle = (node: MarkdownSectionInfo) => {
    if (node.ambiguous) return;
    const key = serializeSelectorKey(node.selector);
    if (selectedKeys.has(key)) {
      onChange(selectedSelectors.filter((s) => serializeSelectorKey(s) !== key));
    } else {
      // 新增选中时排除已选中的子孙项（UI 已禁用重叠项，此处兜底保证始终不重叠）。
      const filtered = selectedSelectors.filter(
        (s) => !isPrefixPath(node.selector, s) && !isPrefixPath(s, node.selector)
      );
      onChange([...filtered, node.selector]);
    }
  };

  return (
    <div className="section-tree-picker">
      {headings.length === 0 ? (
        <div style={{ fontSize: 12.5, color: "var(--text-dim)", padding: 8 }}>
          {t("sectionTree.empty")}
        </div>
      ) : (
        headings.map((node) => {
          const key = serializeSelectorKey(node.selector);
          const checked = selectedKeys.has(key);
          const coveredByParent = !checked && selectedSelectors.some((s) => isPrefixPath(s, node.selector));
          const blocksParent = !checked && selectedSelectors.some((s) => isPrefixPath(node.selector, s));
          const disabled = node.ambiguous || coveredByParent || blocksParent;
          const reason = node.ambiguous
            ? t("sectionTree.reason.ambiguous")
            : coveredByParent
              ? t("sectionTree.reason.coveredByParent")
              : blocksParent
                ? t("sectionTree.reason.blocksParent")
                : null;
          return (
            <label
              key={node.key}
              className={`section-tree-row ${disabled && !checked ? "section-tree-row-disabled" : ""} ${checked ? "section-tree-row-selected" : ""}`}
              title={disabled ? reason ?? undefined : t("sectionTree.selectTitle", { title: node.title })}
            >
              <input
                type="checkbox"
                checked={checked}
                disabled={disabled}
                onChange={() => toggle(node)}
              />
              <span className="section-tree-depth">
                {"\u00A0\u00A0".repeat(Math.max(0, node.selector.path.length - 1))}
              </span>
              <span className="pill pill-muted">H{node.level}</span>
              <span className="section-tree-title">{node.title}</span>
              <span className="section-tree-meta">
                {t("sectionTree.lineRange", { start: node.startLine, end: node.endLine })}
                {node.descendantCount > 0
                  ? t("sectionTree.descendants", { count: node.descendantCount })
                  : ""}
              </span>
              {reason && (
                <span className={`pill ${node.ambiguous ? "pill-rose" : "pill-amber"}`}>{reason}</span>
              )}
            </label>
          );
        })
      )}
    </div>
  );
};
