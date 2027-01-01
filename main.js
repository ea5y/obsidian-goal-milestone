"use strict";

/*
 * 目标里程碑 — Obsidian 插件
 *
 * 数据源：目标目录（默认 06-短期目标）里的目标笔记。
 *   - 每个目标一个 Markdown 文件，frontmatter 带 类型: 短期目标 / 状态 / 开始 / 截止
 *   - 里程碑写在 `## 里程碑` 下的 `- [ ] M1 · 2027-01-31 · 可验收的节点`
 * 文件是唯一真实来源：插件不保存自己的目标数据，只改写你操作的那一行 / 新建目标文件。
 */

const {
  Plugin,
  ItemView,
  PluginSettingTab,
  Setting,
  Menu,
  Modal,
  Notice,
  TFile,
  normalizePath,
  setIcon,
} = require("obsidian");

const VIEW_TYPE = "goal-milestone-view";

const DEFAULT_SETTINGS = {
  goalFolder: "06-短期目标",
  excludeFolders: ["06-短期目标/模板"],
  milestoneHeading: "里程碑",
  maxActiveGoals: 3,
  indexFile: "短期目标.md",
  happyFile: "07-庆祝一下/庆祝一下.md",
};

const LEGACY_HAPPY_FILE = "07-值得高兴/值得高兴的事.md";

const STATUS_ACTIVE = "进行中";
const STATUS_DONE = "已达成";
const STATUS_DROPPED = "已放弃";

const STATUS_ALIASES = {
  "进行中": STATUS_ACTIVE,
  "已达成": STATUS_DONE,
  "达成": STATUS_DONE,
  "已完成": STATUS_DONE,
  "已放弃": STATUS_DROPPED,
  "放弃": STATUS_DROPPED,
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MILESTONE_LINE = /^- \[([ xX])\] (.+)$/;
const MILESTONE_ID_RE = /^[Mm](\d+)$/;

/* ── Small helpers ── */

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/* Local calendar date (YYYY-MM-DD), offset by N days — never UTC */
function localDate(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

/* Whole days between two local YYYY-MM-DD dates (to − from) */
function diffDays(from, to) {
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000);
}

function isDateStr(s) {
  return typeof s === "string" && DATE_RE.test(s);
}

/* 2027-01-31 → 1月31日 */
function shortDate(dateStr) {
  const [, m, d] = dateStr.split("-");
  return `${parseInt(m, 10)}月${parseInt(d, 10)}日`;
}

function normalizeSpaces(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

function cleanHeading(title) {
  return String(title || "").trim();
}

/* ── Goal file model ── */

class ConflictError extends Error {}

/* Minimal frontmatter reader: flat `key: value` pairs, quotes stripped */
function parseFrontmatter(content) {
  const text = String(content || "").replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/);
  if (!lines.length || lines[0].trim() !== "---") return { data: {}, bodyStart: 0 };
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      end = i;
      break;
    }
  }
  if (end < 0) return { data: {}, bodyStart: 0 };
  const data = {};
  for (let i = 1; i < end; i++) {
    const m = lines[i].match(/^([^\s:#][^:]*):\s*(.*)$/);
    if (!m) continue;
    const key = m[1].trim();
    let val = m[2].trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1);
    }
    data[key] = val;
  }
  return { data, bodyStart: end + 1 };
}

function normalizeStatus(raw) {
  const s = String(raw || "").trim();
  return STATUS_ALIASES[s] || STATUS_ACTIVE;
}

/* Find a heading section: heading index, level and exclusive end */
function findHeadingSection(lines, heading) {
  const h = cleanHeading(heading);
  if (!h) return null;
  const hre = new RegExp(`^(#{1,6})\\s+${escapeRegExp(h)}\\s*$`);
  const headingIdx = lines.findIndex((l) => hre.test(l));
  if (headingIdx < 0) return null;
  const level = (lines[headingIdx].match(/^#+/) || [""])[0].length;
  let end = lines.length;
  for (let i = headingIdx + 1; i < lines.length; i++) {
    const hm = lines[i].match(/^(#{1,6})\s+/);
    if (hm && hm[1].length <= level) {
      end = i;
      break;
    }
  }
  return { headingIdx, level, end };
}

/* "M1 · 2027-01-31 · 语音转写方案定稿" → { id, date, text } */
function parseMilestoneBody(body) {
  const parts = String(body || "")
    .split("·")
    .map((s) => s.trim())
    .filter(Boolean);
  let id = null;
  let date = null;
  let i = 0;
  for (; i < parts.length; i++) {
    const p = parts[i];
    if (id === null && MILESTONE_ID_RE.test(p)) {
      id = `M${parseInt(p.slice(1), 10)}`;
      continue;
    }
    if (date === null && isDateStr(p)) {
      date = p;
      continue;
    }
    break;
  }
  return { id, date, text: parts.slice(i).join(" · ") };
}

/* Parse one milestone checkbox line */
function parseMilestoneLine(raw) {
  const m = String(raw || "").match(MILESTONE_LINE);
  if (!m) return null;
  return { done: m[1] !== " ", ...parseMilestoneBody(m[2]) };
}

function formatMilestoneBody({ id, date, text }) {
  const parts = [];
  if (id) parts.push(id);
  if (date) parts.push(date);
  const t = normalizeSpaces(text);
  if (t) parts.push(t);
  return parts.join(" · ");
}

function formatMilestoneLine(ms) {
  return `- [${ms.done ? "x" : " "}] ${formatMilestoneBody(ms)}`;
}

/* Checkbox flip only — the rest of the line stays byte-identical */
function lineSetMilestoneDone(raw, done) {
  if (!MILESTONE_LINE.test(raw)) return raw;
  return raw.replace(/^- \[[ xX]\]/, done ? "- [x]" : "- [ ]");
}

/* Next free milestone id (M1, M2, …) */
function nextMilestoneId(milestones) {
  let max = 0;
  for (const ms of milestones || []) {
    if (!ms.id) continue;
    const n = parseInt(String(ms.id).replace(/^[Mm]/, ""), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `M${max + 1}`;
}

function extractStandard(text) {
  const m = String(text || "").match(/^\*\*完成标准\*\*[ \t]*[：:][ \t]*(.*)$/m);
  return m ? m[1].trim() : "";
}

function titleFromPath(path) {
  const base = String(path || "").split("/").pop() || "";
  return base.replace(/\.md$/i, "");
}

function inArchiveFolder(path, archiveFolder) {
  if (!archiveFolder) return false;
  const parts = String(path || "").split("/");
  parts.pop();
  return parts.includes(archiveFolder);
}

/* One goal note → goal object, or null when it is not a goal note */
function extractGoal(content, opts = {}) {
  const {
    path = "",
    milestoneHeading = DEFAULT_SETTINGS.milestoneHeading,
    today = localDate(),
    archiveFolder = "归档",
    title = "",
  } = opts;
  const text = String(content || "");
  const fm = parseFrontmatter(text);
  const data = fm.data;
  if (String(data["类型"] || "").trim() !== "短期目标") return null;

  const status = normalizeStatus(data["状态"]);
  const start = isDateStr(data["开始"]) ? data["开始"] : null;
  const deadline = isDateStr(data["截止"]) ? data["截止"] : null;

  const lines = text.split(/\r?\n/);
  const milestones = [];
  const sec = findHeadingSection(lines, milestoneHeading);
  if (sec) {
    for (let i = sec.headingIdx + 1; i < sec.end; i++) {
      const ms = parseMilestoneLine(lines[i]);
      if (!ms) continue;
      milestones.push({ ...ms, raw: lines[i], line: i });
    }
  }

  const total = milestones.length;
  const done = milestones.filter((ms) => ms.done).length;
  const percent = total ? Math.round((done / total) * 100) : 0;
  const archived =
    status === STATUS_DONE || status === STATUS_DROPPED || inArchiveFolder(path, archiveFolder);

  return {
    path,
    title: title || titleFromPath(path),
    status,
    start,
    deadline,
    standard: extractStandard(text),
    milestones,
    total,
    done,
    percent,
    daysLeft: deadline ? diffDays(today, deadline) : null,
    archived,
  };
}

/* Active goals first by deadline (no deadline last), then by title */
function sortGoals(goals) {
  const far = "9999-12-31";
  return [...(goals || [])].sort((a, b) => {
    const ad = a.deadline || far;
    const bd = b.deadline || far;
    if (ad !== bd) return ad < bd ? -1 : 1;
    return String(a.title).localeCompare(String(b.title), "zh");
  });
}

/* Deadline badge text + tone for the card */
function dueInfo(goal, today = localDate()) {
  if (!goal || !goal.deadline) return null;
  const days = diffDays(today, goal.deadline);
  if (goal.archived) {
    return { label: `截止 ${shortDate(goal.deadline)}`, tone: "muted", days };
  }
  if (days < 0) return { label: `超期 ${-days} 天`, tone: "overdue", days };
  if (days === 0) return { label: "今天截止", tone: "soon", days };
  if (days <= 7) return { label: `还剩 ${days} 天`, tone: "soon", days };
  return { label: `还剩 ${days} 天`, tone: "normal", days };
}

/* ── Line-level edits (single line, verified before writing) ── */

/* Replace one line, verified by line number + raw text (falls back to a unique raw match) */
function replaceLineRef(content, target, transform) {
  const text = String(content || "");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let idx = target.line;
  if (!(idx >= 0 && idx < lines.length && lines[idx] === target.raw)) {
    const matches = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] === target.raw) matches.push(i);
    }
    if (matches.length !== 1) throw new ConflictError("target line not found");
    idx = matches[0];
  }
  const next = transform(lines[idx]);
  if (next === lines[idx]) return { content: text, changed: false };
  lines[idx] = next;
  return { content: lines.join(eol), changed: true };
}

function replaceMilestoneLine(content, target, transform) {
  return replaceLineRef(content, target, transform);
}

/* Remove one line, verified the same way as replaceLineRef */
function removeLineRef(content, target) {
  const text = String(content || "");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let idx = target.line;
  if (!(idx >= 0 && idx < lines.length && lines[idx] === target.raw)) {
    const matches = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] === target.raw) matches.push(i);
    }
    if (matches.length !== 1) throw new ConflictError("target line not found");
    idx = matches[0];
  }
  lines.splice(idx, 1);
  return { content: lines.join(eol), changed: true };
}

/*
 * Insert a line at the end of a heading section: after its last line matching
 * `lineRe`, else after the section's existing content (keeping one blank line
 * between the heading and its first item). With `createHeading`, a missing
 * section is appended to the end of the note.
 */
function insertIntoSection(content, heading, lineText, opts = {}) {
  const { lineRe = null, createHeading = false } = opts;
  const text = String(content || "");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const sec = findHeadingSection(lines, heading);

  let insertAt;
  if (sec) {
    let lastIdx = -1;
    if (lineRe) {
      for (let i = sec.headingIdx + 1; i < sec.end; i++) {
        if (lineRe.test(lines[i])) lastIdx = i;
      }
    }
    if (lastIdx >= 0) {
      insertAt = lastIdx + 1;
      lines.splice(insertAt, 0, lineText);
    } else {
      const hasBody = lines
        .slice(sec.headingIdx + 1, sec.end)
        .some((l) => l.trim() !== "");
      if (!hasBody) {
        /* Empty section: heading, blank line, the new item, then what followed */
        lines.splice(sec.headingIdx + 1, 0, "", lineText);
      } else {
        insertAt = sec.end;
        while (insertAt - 1 > sec.headingIdx && lines[insertAt - 1].trim() === "") insertAt--;
        lines.splice(insertAt, 0, lineText);
      }
    }
  } else {
    if (!createHeading) return text;
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    if (lines.length) lines.push("");
    lines.push(`## ${cleanHeading(heading)}`);
    lines.push("");
    lines.push(lineText);
  }

  let out = lines.join(eol);
  if (text.endsWith("\n") && !out.endsWith(eol)) out += eol;
  return out;
}

/* Add one milestone line under the milestone heading (creates it if missing) */
function insertMilestone(content, heading, lineText) {
  return insertIntoSection(content, heading, lineText, {
    lineRe: MILESTONE_LINE,
    createHeading: true,
  });
}

/* Add a goal link under `## 进行中` in the index note (no-op if missing) */
function insertGoalIntoIndex(content, lineText, heading = "进行中") {
  return insertIntoSection(content, heading, lineText, {
    lineRe: /^\s*[-*]\s+/,
    createHeading: false,
  });
}

/* Drop the index line that links to `title` (no-op when absent) */
function removeGoalFromIndex(content, title) {
  const target = titleFromPath(String(title || ""));
  const text = String(content || "");
  if (!target) return text;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const kept = [];
  let removed = false;
  for (const line of lines) {
    let hit = false;
    const re = /\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g;
    let m;
    while ((m = re.exec(line))) {
      if (titleFromPath(m[1].trim()) === target) {
        hit = true;
        break;
      }
    }
    if (hit) {
      removed = true;
      continue;
    }
    kept.push(line);
  }
  return removed ? kept.join(eol) : text;
}

/* ── 庆祝一下 (happy log) ──
 * One note, one bullet per moment: `- YYYY-MM-DD · 文字 · [[目标]]`. The date,
 * the `·` separator and the trailing goal link are all optional when written
 * by hand. No frontmatter, no type, so goal scanning never picks the file up. */

const LOOSE_KEY = "__loose__";
const LOOSE_TITLE = "随手记";
const HAPPY_LINK_TAIL = /\s*(?:[·•]\s*)?\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]\s*$/;

function parseHappyLine(raw) {
  const line = String(raw || "");
  if (/^\s*[-*]\s+\[[ xX]\]/.test(line)) return null;
  const bm = line.match(/^\s*[-*]\s+(.*\S)\s*$/);
  if (!bm) return null;
  let body = bm[1].trim();
  let date = "";
  const dm = body.match(/^(\d{4}-\d{2}-\d{2})(?:\s*[·•\-—:：]\s*|\s+)(\S.*)$/);
  if (dm && isDateStr(dm[1])) {
    date = dm[1];
    body = dm[2].trim();
  }
  let target = "";
  const lm = body.match(HAPPY_LINK_TAIL);
  if (lm) {
    target = lm[1].trim();
    body = body.slice(0, lm.index).replace(/[\s·•]+$/, "").trim();
  }
  if (!body) return null;
  return { date, text: body, target };
}

function formatHappyLine(entry = {}) {
  const date = isDateStr(entry.date) ? entry.date : "";
  const text = normalizeSpaces(entry.text);
  const target = normalizeSpaces(String(entry.target || "").replace(/^\[\[|\]\]$/g, ""));
  const parts = [];
  if (date) parts.push(date);
  parts.push(text);
  if (target) parts.push(`[[${target}]]`);
  return `- ${parts.join(" · ")}`;
}

/* Goal note key from a wikilink target: strip folder, .md, anchor and alias */
function goalKeyFromLink(link) {
  const raw = String(link || "")
    .trim()
    .replace(/^\[\[|\]\]$/g, "");
  const bare = raw.split("#")[0].split("|")[0].trim();
  return titleFromPath(bare);
}

function extractHappyEntries(content) {
  const lines = String(content || "").split(/\r?\n/);
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseHappyLine(lines[i]);
    if (!parsed) continue;
    entries.push({ ...parsed, raw: lines[i], line: i });
  }
  return entries;
}

/* Newest first; same-day entries reversed (the later added shows first) */
function sortHappyEntries(entries) {
  return [...(entries || [])].sort((a, b) => {
    const ad = a.date || "";
    const bd = b.date || "";
    if (ad !== bd) return ad < bd ? 1 : -1;
    return (b.line || 0) - (a.line || 0);
  });
}

function buildHappySkeleton() {
  return [
    "# 庆祝一下",
    "",
    "已经发生、值得庆祝的瞬间，一行一件。",
    "",
  ].join("\n");
}

/* Append one entry at the end of the note (keeps a blank line after prose) */
function appendHappyEntry(content, entry) {
  const text = String(content || "");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const line = formatHappyLine(entry);
  const body = text.replace(/(?:\r?\n)+$/, "");
  if (!body) return `${line}${eol}`;
  const lines = body.split(/\r?\n/);
  const last = lines[lines.length - 1] || "";
  const sep = parseHappyLine(last) ? eol : eol + eol;
  return `${body}${sep}${line}${eol}`;
}

/* Entries linked to one goal, newest first */
function happyEntriesForGoal(entries, goal) {
  if (!goal) return [];
  const key = titleFromPath(goal.path || goal.title || "");
  if (!key) return [];
  return sortHappyEntries(
    (entries || []).filter((e) => e.target && goalKeyFromLink(e.target) === key)
  );
}

/*
 * Group entries by goal for the happy pane:
 *   known goals (in the given order, only those with entries) →
 *   linked goals that no longer resolve (missing: true) → 随手记 (loose).
 */
function buildHappyGroups(entries, goals) {
  const byKey = new Map();
  const knownOrder = [];
  const unknownOrder = [];
  for (const g of goals || []) {
    const key = titleFromPath((g && (g.path || g.title)) || "");
    if (!key || byKey.has(key)) continue;
    byKey.set(key, { key, title: g.title || key, goal: g, entries: [] });
    knownOrder.push(key);
  }
  const loose = { key: LOOSE_KEY, title: LOOSE_TITLE, goal: null, loose: true, entries: [] };
  for (const e of entries || []) {
    const key = e.target ? goalKeyFromLink(e.target) : "";
    if (!key) {
      loose.entries.push(e);
      continue;
    }
    let group = byKey.get(key);
    if (!group) {
      group = { key, title: key, goal: null, missing: true, entries: [] };
      byKey.set(key, group);
      unknownOrder.push(key);
    }
    group.entries.push(e);
  }
  const groups = [];
  for (const key of knownOrder) {
    const g = byKey.get(key);
    g.entries = sortHappyEntries(g.entries);
    if (g.entries.length) groups.push(g);
  }
  for (const key of unknownOrder) {
    const g = byKey.get(key);
    g.entries = sortHappyEntries(g.entries);
    groups.push(g);
  }
  loose.entries = sortHappyEntries(loose.entries);
  if (loose.entries.length) groups.push(loose);
  return groups;
}

/* Stable accent color per goal (Obsidian theme color variables) */
const GOAL_COLOR_VARS = [
  "--color-blue",
  "--color-cyan",
  "--color-green",
  "--color-orange",
  "--color-purple",
  "--color-pink",
  "--color-red",
  "--color-yellow",
];

function goalColorVar(key) {
  const s = String(key || "");
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return GOAL_COLOR_VARS[h % GOAL_COLOR_VARS.length];
}

/* ── Goal creation ── */

function sanitizeTitle(title) {
  return normalizeSpaces(
    String(title || "")
      .replace(/[\\/:*?"<>|#^[\]]/g, "")
      .trim()
  ).replace(/[. ]+$/g, "");
}

function goalFileName(title, startDate) {
  const month = String(startDate || localDate()).slice(0, 7);
  return `${month} ${title}.md`;
}

/* "2027-01 2026年春节前的目标" → { prefix: "2027-01", name: "2026年春节前的目标" } */
function splitGoalTitle(title) {
  const t = titleFromPath(String(title || "").trim());
  const m = t.match(/^(\d{4}-\d{2})[ \t]+(.+)$/);
  return m ? { prefix: m[1], name: m[2].trim() } : { prefix: "", name: t };
}

/* New file basename after renaming: keep the month prefix the goal was created with */
function renamedGoalTitle(oldTitle, newName) {
  const { prefix } = splitGoalTitle(oldTitle);
  let clean = sanitizeTitle(newName);
  if (prefix && clean.startsWith(`${prefix} `)) clean = sanitizeTitle(clean.slice(prefix.length));
  if (!clean) return "";
  return prefix ? `${prefix} ${clean}` : clean;
}

/* In-place edit of a goal note: only 截止 (frontmatter) and **完成标准** change;
 * status, milestones, body and line endings stay untouched. */
function setGoalFields(content, { deadline = "", standard = "" } = {}) {
  const raw = String(content || "");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  const due = isDateStr(deadline) ? deadline : "";
  const std = normalizeSpaces(standard);

  /* Frontmatter: rewrite 截止 in place, or append it before the closing --- */
  if (lines.length && lines[0].trim() === "---") {
    let fmEnd = -1;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() === "---") {
        fmEnd = i;
        break;
      }
    }
    if (fmEnd > 0) {
      let found = false;
      for (let i = 1; i < fmEnd; i++) {
        if (/^\s*截止\s*:/.test(lines[i])) {
          lines[i] = due ? `截止: ${due}` : "截止:";
          found = true;
          break;
        }
      }
      if (!found) lines.splice(fmEnd, 0, due ? `截止: ${due}` : "截止:");
    }
  }

  /* 完成标准: rewrite the existing line, or add one right under the frontmatter */
  const stdRe = /^\*\*完成标准\*\*[ \t]*[：:]/;
  const stdLine = std ? `**完成标准**：${std}` : "**完成标准**：";
  const stdIdx = lines.findIndex((l) => stdRe.test(l));
  if (stdIdx >= 0) {
    lines[stdIdx] = stdLine;
  } else {
    let bodyStart = 0;
    if (lines.length && lines[0].trim() === "---") {
      for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim() === "---") {
          bodyStart = i + 1;
          break;
        }
      }
    }
    if (bodyStart > 0) lines.splice(bodyStart, 0, "", stdLine);
    else lines.splice(0, 0, stdLine, "");
  }
  return lines.join(eol);
}

/* Rewrite the index bullet that links to a goal: new link target + new deadline */
function updateGoalInIndex(content, oldTitle, newTitle, deadline = "") {
  const text = String(content || "");
  const oldT = titleFromPath(oldTitle);
  const newT = titleFromPath(newTitle) || oldT;
  if (!oldT || !newT) return text;
  const due = isDateStr(deadline) ? deadline : "";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const links = [];
    const re = /\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g;
    let m;
    while ((m = re.exec(line))) links.push(titleFromPath(m[1].trim()));
    if (!links.length) continue;
    if (!links.some((t) => t === oldT || t === newT)) continue;
    /* Leave lines mentioning several notes alone unless they are a plain bullet */
    const bullet = line.match(/^(\s*[-*]\s+)/);
    if (!bullet || links.length > 1) continue;
    lines[i] = `${bullet[1]}[[${newT}]]${due ? ` · 截止 ${due}` : ""}`;
    changed = true;
  }
  return changed ? lines.join(eol) : text;
}

function buildGoalSkeleton({ start = localDate(), deadline = "", standard = "" } = {}) {
  const std = normalizeSpaces(standard);
  return [
    "---",
    "类型: 短期目标",
    "状态: 进行中",
    `开始: "${start}"`,
    deadline ? `截止: ${deadline}` : "截止:",
    "---",
    "",
    std ? `**完成标准**：${std}` : "**完成标准**：",
    "",
    "## 里程碑",
    "",
    "## 进展与复盘",
    "",
  ].join("\n");
}

/* ── New goal modal ── */

class NewGoalModal extends Modal {
  constructor(app, plugin, onCreated) {
    super(app);
    this.plugin = plugin;
    this.onCreated = onCreated;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("goal-modal");
    contentEl.createEl("h2", { text: "新建目标" });

    const nameField = contentEl.createDiv({ cls: "goal-modal-field" });
    nameField.createEl("label", {
      text: "目标名称（写结果，不写动作）",
      attr: { for: "goal-new-title" },
    });
    const nameInput = nameField.createEl("input", {
      cls: "goal-modal-input",
      attr: {
        id: "goal-new-title",
        type: "text",
        placeholder: "例如：自媒体流程跑通",
      },
    });

    const deadlineField = contentEl.createDiv({ cls: "goal-modal-field" });
    deadlineField.createEl("label", {
      text: "截止日期（可选）",
      attr: { for: "goal-new-deadline" },
    });
    const deadlineInput = deadlineField.createEl("input", {
      cls: "goal-modal-input",
      attr: { id: "goal-new-deadline", type: "date" },
    });

    const standardField = contentEl.createDiv({ cls: "goal-modal-field" });
    standardField.createEl("label", {
      text: "完成标准（可选）",
      attr: { for: "goal-new-standard" },
    });
    const standardInput = standardField.createEl("textarea", {
      cls: "goal-modal-textarea",
      attr: { id: "goal-new-standard", placeholder: "写到什么程度算达成" },
    });

    const errorEl = contentEl.createDiv({ cls: "goal-form-error" });
    const actions = contentEl.createDiv({ cls: "goal-modal-actions" });
    const cancelBtn = actions.createEl("button", {
      cls: "goal-modal-btn",
      text: "取消",
      attr: { type: "button" },
    });
    const createBtn = actions.createEl("button", {
      cls: "goal-modal-btn is-primary",
      text: "创建",
      attr: { type: "button" },
    });

    const submit = async () => {
      const title = nameInput.value.trim();
      if (!title) {
        errorEl.setText("请填写目标名称。");
        nameInput.focus();
        return;
      }
      errorEl.setText("");
      createBtn.disabled = true;
      let path = null;
      try {
        path = await this.plugin.createGoal({
          title,
          deadline: deadlineInput.value,
          standard: standardInput.value,
        });
      } catch (err) {
        errorEl.setText(`创建失败：${err && err.message ? err.message : err}`);
      }
      createBtn.disabled = false;
      if (path) {
        this.close();
        if (this.onCreated) this.onCreated(path);
      }
    };

    cancelBtn.addEventListener("click", () => this.close());
    createBtn.addEventListener("click", submit);
    nameInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      }
    });
    window.setTimeout(() => nameInput.focus(), 0);
  }

  onClose() {
    this.contentEl.empty();
  }
}

/* ── Edit goal modal ── */

class EditGoalModal extends Modal {
  constructor(app, plugin, goal) {
    super(app);
    this.plugin = plugin;
    this.goal = goal;
  }

  onOpen() {
    const { contentEl } = this;
    const { goal } = this;
    contentEl.empty();
    contentEl.addClass("goal-modal");
    contentEl.createEl("h2", { text: "编辑目标" });

    const { prefix, name } = splitGoalTitle(goal.title || titleFromPath(goal.path));

    const nameField = contentEl.createDiv({ cls: "goal-modal-field" });
    nameField.createEl("label", {
      text: "目标名称（写结果，不写动作）",
      attr: { for: "goal-edit-title" },
    });
    const nameInput = nameField.createEl("input", {
      cls: "goal-modal-input",
      attr: { id: "goal-edit-title", type: "text", placeholder: "例如：自媒体流程跑通" },
    });
    nameInput.value = name;
    nameField.createDiv({
      cls: "goal-modal-hint",
      text: prefix
        ? `文件名保留「${prefix} 」前缀；改名会同步更新索引与双链。`
        : "改名会同步更新索引与双链。",
    });

    const deadlineField = contentEl.createDiv({ cls: "goal-modal-field" });
    deadlineField.createEl("label", {
      text: "截止日期（可选）",
      attr: { for: "goal-edit-deadline" },
    });
    const deadlineInput = deadlineField.createEl("input", {
      cls: "goal-modal-input",
      attr: { id: "goal-edit-deadline", type: "date" },
    });
    deadlineInput.value = goal.deadline || "";

    const standardField = contentEl.createDiv({ cls: "goal-modal-field" });
    standardField.createEl("label", {
      text: "完成标准（可选）",
      attr: { for: "goal-edit-standard" },
    });
    const standardInput = standardField.createEl("textarea", {
      cls: "goal-modal-textarea",
      attr: { id: "goal-edit-standard", placeholder: "写到什么程度算达成" },
    });
    standardInput.value = goal.standard || "";

    const errorEl = contentEl.createDiv({ cls: "goal-form-error" });
    const actions = contentEl.createDiv({ cls: "goal-modal-actions" });
    const cancelBtn = actions.createEl("button", {
      cls: "goal-modal-btn",
      text: "取消",
      attr: { type: "button" },
    });
    const saveBtn = actions.createEl("button", {
      cls: "goal-modal-btn is-primary",
      text: "保存",
      attr: { type: "button" },
    });

    const submit = async () => {
      const nextName = nameInput.value.trim();
      if (!sanitizeTitle(nextName)) {
        errorEl.setText("请填写目标名称。");
        nameInput.focus();
        return;
      }
      errorEl.setText("");
      saveBtn.disabled = true;
      let ok = false;
      try {
        ok = await this.plugin.updateGoal(goal, {
          name: nextName,
          deadline: deadlineInput.value,
          standard: standardInput.value,
        });
      } catch (err) {
        errorEl.setText(`保存失败：${err && err.message ? err.message : err}`);
      }
      saveBtn.disabled = false;
      if (ok) this.close();
    };

    cancelBtn.addEventListener("click", () => this.close());
    saveBtn.addEventListener("click", submit);
    nameInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      }
    });
    window.setTimeout(() => nameInput.focus(), 0);
  }

  onClose() {
    this.contentEl.empty();
  }
}

/* Generic confirm dialog; `danger` focuses 取消 and paints 确定 red */
class ConfirmModal extends Modal {
  constructor(app, opts = {}) {
    super(app);
    this.opts = {
      title: "确认",
      message: "",
      confirmText: "确定",
      danger: false,
      onConfirm: null,
      ...opts,
    };
  }

  onOpen() {
    const { contentEl } = this;
    const { title, message, confirmText, danger, onConfirm } = this.opts;
    contentEl.empty();
    contentEl.addClass("goal-modal", "goal-confirm-modal");
    contentEl.createEl("h2", { text: title });
    if (message) contentEl.createEl("p", { cls: "goal-confirm-text", text: message });

    const actions = contentEl.createDiv({ cls: "goal-modal-actions" });
    const cancelBtn = actions.createEl("button", {
      cls: "goal-modal-btn",
      text: "取消",
      attr: { type: "button" },
    });
    const okBtn = actions.createEl("button", {
      cls: `goal-modal-btn ${danger ? "is-danger" : "is-primary"}`,
      text: confirmText,
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => this.close());
    okBtn.addEventListener("click", async () => {
      okBtn.disabled = true;
      try {
        if (onConfirm) await onConfirm();
      } finally {
        this.close();
      }
    });
    window.setTimeout(() => (danger ? cancelBtn : okBtn).focus(), 0);
  }

  onClose() {
    this.contentEl.empty();
  }
}

/* ── Goal view ── */

class GoalView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.showArchived = false;
    this.tab = "goals";
    this.drafts = {};
    this.happyDraft = { text: "", date: "", target: "" };
    this.happyFilter = "";
    this.expandedHappy = {};
    this.celebrate = {};
    this.prompt = null;
    this.focusPrompt = false;
    this.focusHappyUntil = 0;
    this.renderSeq = 0;
    this.refreshTimer = null;
  }

  getViewType() {
    return VIEW_TYPE;
  }

  getDisplayText() {
    return "目标";
  }

  getIcon() {
    return "target";
  }

  async onOpen() {
    await this.render();
  }

  async onClose() {
    window.clearTimeout(this.refreshTimer);
  }

  requestRefresh() {
    window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => this.render(), 150);
  }

  async render() {
    const seq = ++this.renderSeq;
    const { active, archived } = await this.plugin.loadGoals();
    const happy = await this.plugin.loadHappyEntries();
    if (seq !== this.renderSeq) return;
    /* Keep keyboard focus on a card input across re-renders (e.g. after saving a celebration) */
    const activeEl = document.activeElement;
    const focusKey =
      activeEl && typeof activeEl.getAttribute === "function"
        ? activeEl.getAttribute("data-focus-key")
        : null;

    const container = this.containerEl.children[1];
    container.empty();
    const wrap = container.createDiv({ cls: "goal-container" });

    /* ── Top bar ── */
    const top = wrap.createDiv({ cls: "goal-topbar" });
    const left = top.createDiv({ cls: "goal-topbar-left" });
    left.createEl("span", { cls: "goal-topbar-title", text: "目标里程碑" });

    const tabs = left.createDiv({ cls: "goal-tabs", attr: { role: "tablist" } });
    const makeTab = (id, label, count) => {
      const activeTab = this.tab === id;
      const btn = tabs.createEl("button", {
        cls: `goal-tab${activeTab ? " is-active" : ""}`,
        attr: { type: "button", role: "tab", "aria-selected": activeTab ? "true" : "false" },
      });
      btn.createSpan({ text: label });
      if (count !== undefined) {
        btn.createSpan({ cls: "goal-tab-count", text: String(count) });
      }
      btn.addEventListener("click", () => {
        if (this.tab === id) return;
        this.tab = id;
        this.render();
      });
    };
    makeTab("goals", "目标");
    makeTab("happy", "庆祝一下", happy.entries.length);

    let totalMs = 0;
    let doneMs = 0;
    for (const g of active) {
      totalMs += g.total;
      doneMs += g.done;
    }
    left.createEl("span", {
      cls: "goal-summary",
      text:
        this.tab === "happy"
          ? `共 ${happy.entries.length} 条`
          : `进行中 ${active.length} · 里程碑 ${doneMs}/${totalMs}`,
    });

    const right = top.createDiv({ cls: "goal-topbar-right" });
    const allGoals = [...active, ...archived];
    if (this.tab === "happy") {
      const openBtn = right.createEl("button", {
        cls: "goal-ghost-btn",
        text: "打开文件",
        attr: { type: "button", title: this.plugin.happyFilePath() },
      });
      openBtn.addEventListener("click", () => this.plugin.openHappyFile());
      this.renderHappy(wrap, happy.entries, allGoals);
      return;
    }
    if (archived.length) {
      const archivedBtn = right.createEl("button", {
        cls: `goal-ghost-btn${this.showArchived ? " is-active" : ""}`,
        text: this.showArchived ? "隐藏已归档" : `已归档 ${archived.length}`,
        attr: { type: "button", "aria-pressed": this.showArchived ? "true" : "false" },
      });
      archivedBtn.addEventListener("click", () => {
        this.showArchived = !this.showArchived;
        this.render();
      });
    }
    const newBtn = right.createEl("button", {
      cls: "goal-new-btn",
      text: "新建目标",
      attr: { type: "button" },
    });
    newBtn.addEventListener("click", () => {
      new NewGoalModal(this.app, this.plugin, () => this.render()).open();
    });

    /* ── Over-parallel warning ── */
    const maxActive = Number(this.plugin.settings.maxActiveGoals) || 0;
    if (maxActive > 0 && active.length > maxActive) {
      wrap.createDiv({
        cls: "goal-warn",
        text: `进行中的目标有 ${active.length} 个，超过建议的 ${maxActive} 个。先收尾一个，再开新的。`,
      });
    }

    /* ── Active goals ── */
    const today = localDate();
    if (!active.length && !(this.showArchived && archived.length)) {
      wrap.createDiv({
        cls: "goal-empty",
        text: "还没有进行中的目标。点「新建目标」，或在 06-短期目标/ 里用模板建一个。",
      });
      return;
    }
    if (active.length) {
      const grid = wrap.createDiv({ cls: "goal-grid" });
      for (const g of active) this.renderCard(grid, g, today, happy.entries, allGoals);
    }

    /* ── Archived goals ── */
    if (this.showArchived && archived.length) {
      wrap.createDiv({ cls: "goal-archive-title", text: `已归档 · ${archived.length}` });
      const agrid = wrap.createDiv({ cls: "goal-grid goal-grid-archived" });
      for (const g of archived) this.renderCard(agrid, g, today, happy.entries, allGoals);
    }
    if (focusKey) {
      const target = Array.from(wrap.querySelectorAll("[data-focus-key]")).find(
        (el) => el.getAttribute("data-focus-key") === focusKey
      );
      if (target) target.focus();
    }
  }

  /* ── 庆祝一下 pane ── */

  targetLabel(target, goals) {
    if (!target) return "不关联";
    const key = goalKeyFromLink(target);
    const g = (goals || []).find((x) => titleFromPath(x.path) === key);
    return g ? g.title : key;
  }

  buildTargetPill(parent, { target, goals, onChange }) {
    const btn = parent.createEl("button", {
      cls: "goal-target-pill",
      attr: { type: "button", "aria-label": "关联目标" },
    });
    let current = target || "";
    const paint = () => {
      btn.empty();
      const dot = btn.createSpan({ cls: "goal-target-dot" });
      if (current) dot.style.background = `var(${goalColorVar(goalKeyFromLink(current))})`;
      else dot.addClass("is-loose");
      btn.createSpan({ text: this.targetLabel(current, goals) });
      btn.createSpan({ cls: "goal-target-caret", text: "▾" });
    };
    paint();
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const menu = new Menu();
      menu.addItem((item) =>
        item
          .setTitle("不关联")
          .setChecked(!current)
          .onClick(() => {
            current = "";
            paint();
            onChange("");
          })
      );
      if ((goals || []).length) menu.addSeparator();
      for (const g of goals || []) {
        const key = titleFromPath(g.path);
        menu.addItem((item) =>
          item
            .setTitle(g.archived ? `${g.title}（已归档）` : g.title)
            .setChecked(current === key)
            .onClick(() => {
              current = key;
              paint();
              onChange(key);
            })
        );
      }
      const rect = btn.getBoundingClientRect();
      menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });
    });
    return btn;
  }

  renderHappy(wrap, entries, goals) {
    const draft = this.happyDraft || (this.happyDraft = { text: "", date: "", target: "" });
    if (typeof draft.target !== "string") draft.target = "";
    if (!isDateStr(draft.date)) draft.date = localDate();
    const groups = buildHappyGroups(entries, goals);
    if (this.happyFilter && !groups.some((g) => g.key === this.happyFilter)) {
      this.happyFilter = "";
    }

    /* Quick add */
    const addCard = wrap.createDiv({ cls: "goal-happy-add" });
    const addRow = addCard.createDiv({ cls: "goal-happy-add-row" });
    const textInput = addRow.createEl("input", {
      cls: "goal-add-input goal-happy-input",
      attr: { type: "text", placeholder: "记一件值得庆祝的事…", "aria-label": "值得庆祝的事" },
    });
    textInput.value = draft.text;
    textInput.addEventListener("input", () => {
      draft.text = textInput.value;
    });
    const dateInput = addRow.createEl("input", {
      cls: "goal-add-date goal-happy-date",
      attr: { type: "date", "aria-label": "日期（默认今天）" },
    });
    dateInput.value = draft.date;
    dateInput.addEventListener("input", () => {
      draft.date = dateInput.value;
    });

    const assocRow = addCard.createDiv({ cls: "goal-happy-assoc-row" });
    assocRow.createSpan({ cls: "goal-happy-assoc-label", text: "关联" });
    this.buildTargetPill(assocRow, {
      target: draft.target,
      goals,
      onChange: (v) => {
        draft.target = v;
      },
    });
    const hint = assocRow.createSpan({
      cls: "goal-happy-assoc-hint",
      text: "回车即庆祝 · 不关联也行",
    });
    const addBtn = assocRow.createEl("button", {
      cls: "goal-happy-submit",
      text: "庆祝",
      attr: { type: "button" },
    });
    const syncSubmit = () => {
      const hasText = !!textInput.value.trim();
      addBtn.style.display = hasText ? "" : "none";
      hint.style.display = hasText ? "none" : "";
    };
    textInput.addEventListener("input", () => {
      draft.text = textInput.value;
      syncSubmit();
    });
    syncSubmit();

    const submit = async () => {
      const text = textInput.value.trim();
      if (!text) {
        textInput.focus();
        return;
      }
      addBtn.disabled = true;
      const ok = await this.plugin.addHappyEntry(
        text,
        dateInput.value || localDate(),
        draft.target
      );
      addBtn.disabled = false;
      if (ok) {
        draft.text = "";
        draft.date = localDate();
        this.focusHappyUntil = Date.now() + 600;
        await this.render();
      }
    };
    addBtn.addEventListener("click", submit);
    textInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      }
    });
    dateInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      }
    });

    /* Filter chips: 全部 + one per group (only groups with entries) */
    if (groups.length) {
      const chips = wrap.createDiv({ cls: "goal-happy-filters" });
      chips.createSpan({ cls: "goal-happy-filter-label", text: "筛选" });
      const allActive = !this.happyFilter;
      const allChip = chips.createEl("button", {
        cls: `goal-happy-chip goal-happy-chip-all${allActive ? " is-active" : ""}`,
        attr: { type: "button", "aria-pressed": allActive ? "true" : "false" },
      });
      allChip.createSpan({ text: "全部" });
      allChip.createSpan({ cls: "goal-happy-chip-count", text: String(entries.length) });
      allChip.addEventListener("click", () => {
        this.happyFilter = "";
        this.render();
      });
      for (const group of groups) {
        const active = this.happyFilter === group.key;
        const chip = chips.createEl("button", {
          cls: `goal-happy-chip${active ? " is-active" : ""}`,
          attr: { type: "button", "aria-pressed": active ? "true" : "false" },
        });
        const dot = chip.createSpan({ cls: "goal-happy-chip-dot" });
        if (group.loose) dot.addClass("is-loose");
        else dot.style.background = `var(${goalColorVar(group.key)})`;
        chip.createSpan({ text: group.title });
        chip.createSpan({ cls: "goal-happy-chip-count", text: String(group.entries.length) });
        chip.addEventListener("click", () => {
          this.happyFilter = active ? "" : group.key;
          this.render();
        });
      }
    }

    /* Grouped list */
    if (!entries.length) {
      wrap
        .createDiv({ cls: "goal-happy-list" })
        .createDiv({ cls: "goal-happy-empty", text: "还没有庆祝的事。有了就记一句。" });
    } else {
      const visible = this.happyFilter
        ? groups.filter((g) => g.key === this.happyFilter)
        : groups;
      for (const group of visible) {
        const box = wrap.createDiv({ cls: "goal-happy-group" });
        const head = box.createDiv({ cls: "goal-happy-group-head" });
        const dot = head.createSpan({ cls: "goal-happy-group-dot" });
        if (group.loose) dot.addClass("is-loose");
        else dot.style.background = `var(${goalColorVar(group.key)})`;
        head.createSpan({ cls: "goal-happy-group-title", text: group.title });
        head.createSpan({ cls: "goal-happy-group-count", text: String(group.entries.length) });
        if (group.missing) {
          head.createSpan({ cls: "goal-happy-group-note", text: "目标未找到" });
        }
        for (const entry of group.entries) this.renderHappyRow(box, entry, goals);
      }
    }
    wrap.createDiv({
      cls: "goal-happy-foot",
      text: "最新的在最上面；点文字可改，× 删掉这一条。",
    });

    if (this.focusHappyUntil && Date.now() <= this.focusHappyUntil) {
      const input = wrap.querySelector(".goal-happy-input");
      if (input) input.focus();
    }  }

  renderHappyRow(list, entry, goals) {
    const row = list.createDiv({ cls: "goal-happy-row" });
    const dateEl = row.createSpan({
      cls: "goal-happy-date-label",
      text: entry.date ? entry.date.slice(5) : "—",
    });
    if (entry.date) dateEl.setAttribute("title", entry.date);
    const textEl = row.createSpan({ cls: "goal-happy-text", text: entry.text });
    textEl.setAttribute("title", "点击修改");
    const actions = row.createDiv({ cls: "goal-happy-actions" });
    const delBtn = actions.createEl("button", {
      cls: "goal-happy-del",
      text: "×",
      attr: { type: "button", "aria-label": "删除这一条", title: "删除这一条" },
    });

    const enterEdit = () => {
      row.empty();
      row.addClass("is-editing");
      const dInput = row.createEl("input", {
        cls: "goal-add-date goal-happy-edit-date",
        attr: { type: "date", "aria-label": "日期" },
      });
      dInput.value = entry.date || "";
      const tInput = row.createEl("input", {
        cls: "goal-add-input goal-happy-edit-text",
        attr: { type: "text", "aria-label": "内容" },
      });
      tInput.value = entry.text;
      let editTarget = entry.target || "";
      this.buildTargetPill(row, {
        target: editTarget,
        goals,
        onChange: (v) => {
          editTarget = v;
        },
      });
      const saveBtn = row.createEl("button", {
        cls: "goal-happy-save",
        text: "保存",
        attr: { type: "button" },
      });
      const cancelBtn = row.createEl("button", {
        cls: "goal-happy-cancel",
        text: "取消",
        attr: { type: "button" },
      });
      const save = async () => {
        const text = tInput.value.trim();
        if (!text) {
          tInput.focus();
          return;
        }
        saveBtn.disabled = true;
        const ok = await this.plugin.updateHappyEntry(entry, {
          text,
          date: dInput.value,
          target: editTarget,
        });
        saveBtn.disabled = false;
        if (ok) await this.render();
      };
      saveBtn.addEventListener("click", save);
      cancelBtn.addEventListener("click", () => this.render());
      const onKey = (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          save();
        } else if (e.key === "Escape") {
          e.preventDefault();
          this.render();
        }
      };
      tInput.addEventListener("keydown", onKey);
      dInput.addEventListener("keydown", onKey);
      tInput.focus();
      if (typeof tInput.select === "function") tInput.select();
    };

    textEl.addEventListener("click", enterEdit);
    delBtn.addEventListener("click", async () => {
      delBtn.disabled = true;
      const ok = await this.plugin.deleteHappyEntry(entry);
      if (!ok) delBtn.disabled = false;
    });
  }

  confirmDelete(goal) {
    const indexName = this.plugin.settings.indexFile || DEFAULT_SETTINGS.indexFile;
    new ConfirmModal(this.app, {
      title: `删除目标「${goal.title}」？`,
      message: `会删除这个目标笔记文件，并从索引「${indexName}」里移除这一条。文件会进回收站（系统废纸篓或 Obsidian 的 .trash，取决于你的设置），需要时还能找回。`,
      confirmText: "删除",
      danger: true,
      onConfirm: () => this.plugin.deleteGoal(goal),
    }).open();
  }

  renderCard(parent, goal, today, happyEntries = [], allGoals = []) {
    const card = parent.createDiv({
      cls: `goal-card${goal.archived ? " is-archived" : ""}`,
    });

    const head = card.createDiv({ cls: "goal-card-head" });
    const titleWrap = head.createDiv({ cls: "goal-card-title-wrap" });
    titleWrap.createEl("div", { cls: "goal-card-title", text: goal.title });

    const meta = titleWrap.createDiv({ cls: "goal-card-meta" });
    const due = dueInfo(goal, today);
    if (due) {
      const badge = meta.createSpan({ cls: `goal-badge is-${due.tone}` });
      setIcon(badge.createSpan({ cls: "goal-badge-icon" }), "calendar");
      badge.createSpan({ text: due.label });
    }
    if (goal.status === STATUS_DONE) {
      const badge = meta.createSpan({ cls: "goal-badge is-done" });
      setIcon(badge.createSpan({ cls: "goal-badge-icon" }), "check-circle");
      badge.createSpan({ text: "已达成" });
    } else if (goal.status === STATUS_DROPPED) {
      meta.createSpan({ cls: "goal-badge is-dropped", text: "已放弃" });
    } else if (goal.archived) {
      meta.createSpan({ cls: "goal-badge is-muted", text: "已归档" });
    }

    const menuBtn = head.createEl("button", {
      cls: "goal-menu",
      attr: { type: "button", "aria-label": "更多" },
    });
    setIcon(menuBtn, "more-horizontal");
    menuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const menu = new Menu();
      menu.addItem((item) =>
        item
          .setTitle("编辑目标…")
          .setIcon("pencil")
          .onClick(() => new EditGoalModal(this.app, this.plugin, goal).open())
      );
      menu.addItem((item) =>
        item
          .setTitle("打开目标文件")
          .setIcon("file-text")
          .onClick(() => this.plugin.openGoal(goal))
      );
      menu.addSeparator();
      menu.addItem((item) => {
        item
          .setTitle("删除目标…")
          .setIcon("trash-2")
          .onClick(() => this.confirmDelete(goal));
        if (typeof item.setWarning === "function") item.setWarning(true);
      });
      menu.showAtMouseEvent(e);
    });

    if (goal.standard) {
      const std = card.createDiv({ cls: "goal-standard" });
      std.createSpan({ cls: "goal-standard-label", text: "完成标准：" });
      std.createSpan({ text: goal.standard });
    }

    /* Progress */
    const prog = card.createDiv({ cls: "goal-progress" });
    const bar = prog.createDiv({ cls: "goal-progress-bar" });
    const fill = bar.createDiv({
      cls: `goal-progress-fill${goal.total && goal.percent === 100 ? " is-complete" : ""}`,
    });
    fill.style.width = `${goal.percent}%`;
    prog.createDiv({
      cls: "goal-progress-text",
      text: goal.total ? `${goal.done}/${goal.total} · ${goal.percent}%` : "还没有里程碑",
    });

    /* Milestones */
    if (goal.milestones.length) {
      const list = card.createDiv({ cls: "goal-ms-list" });
      for (const ms of goal.milestones) {
      const row = list.createDiv({ cls: `goal-ms${ms.done ? " is-done" : ""}` });
      const cb = row.createEl("input", {
        cls: "goal-ms-check",
        attr: {
          type: "checkbox",
          "aria-label": `里程碑 ${ms.id || ""}`.trim(),
        },
      });
      cb.checked = ms.done;

      const main = row.createDiv({ cls: "goal-ms-main" });
      if (ms.id) main.createSpan({ cls: "goal-ms-id", text: ms.id });
      main.createSpan({ cls: "goal-ms-text", text: ms.text || "（空）" });
      if (ms.date) {
        const overdue = !ms.done && !goal.archived && ms.date < today;
        main.createSpan({
          cls: `goal-ms-date${overdue ? " is-overdue" : ""}`,
          text: shortDate(ms.date),
        });
      }

      const toggle = async (want) => {
        cb.disabled = true;
        const ok = await this.plugin.toggleMilestone(goal, ms, want);
        cb.disabled = false;
        if (!ok) {
          cb.checked = !want;
          return;
        }
        if (want) {
          this.prompt = {
            goalPath: goal.path,
            msId: ms.id || "",
            text: ms.text || "",
            date: localDate(),
          };
          this.focusPrompt = true;
        } else if (this.prompt && this.prompt.goalPath === goal.path) {
          this.prompt = null;
        }
        await this.render();
      };
      cb.addEventListener("change", () => toggle(cb.checked));
      row.addEventListener("click", (e) => {
        if (e.target === cb) return;
        cb.checked = !cb.checked;
        toggle(cb.checked);
      });
    }
    }

    /* Add milestone row (kept inside the milestone block) */
    const draft = this.drafts[goal.path] || (this.drafts[goal.path] = { text: "", date: "" });
    const addRow = card.createDiv({ cls: "goal-add-row" });
    const textInput = addRow.createEl("input", {
      cls: "goal-add-input",
      attr: {
        type: "text",
        placeholder: goal.milestones.length ? "添加里程碑…" : "添加第一个里程碑…",
      },
    });
    textInput.value = draft.text;
    textInput.addEventListener("input", () => {
      draft.text = textInput.value;
    });
    const dateInput = addRow.createEl("input", {
      cls: "goal-add-date",
      attr: { type: "date", "aria-label": "里程碑日期（可选）" },
    });
    dateInput.value = draft.date;
    dateInput.addEventListener("input", () => {
      draft.date = dateInput.value;
    });
    const addBtn = addRow.createEl("button", {
      cls: "goal-add-btn",
      text: "添加",
      attr: { type: "button" },
    });
    const submit = async () => {
      const text = textInput.value.trim();
      if (!text) {
        textInput.focus();
        return;
      }
      addBtn.disabled = true;
      const ok = await this.plugin.addMilestone(goal, text, dateInput.value || "");
      addBtn.disabled = false;
      if (ok) {
        draft.text = "";
        draft.date = "";
        await this.render();
      }
    };
    addBtn.addEventListener("click", submit);
    textInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      }
    });

    /*「庆祝一下」区：卡片底部独立一块（折叠头 → 展开明细 → 常驻输入行） */
    const linked = happyEntriesForGoal(happyEntries, goal);
    const goalKey = titleFromPath(goal.path);
    const foldOpen = !!this.expandedHappy[goal.path];
    const celebrateDraft =
      this.celebrate[goal.path] ||
      (this.celebrate[goal.path] = { text: "", focus: false });
    const p = this.prompt;
    const promptHere = !!(p && p.goalPath === goal.path);
    const fold = card.createDiv({ cls: "goal-happy-fold" });

    /*「记一笔」prompt: shown after ticking a milestone */
    if (promptHere) {
      const box = fold.createDiv({ cls: "goal-happy-prompt" });
      box.createDiv({
        cls: "goal-happy-prompt-title",
        text: `达成${p.msId ? ` ${p.msId}` : ""} · 庆祝一下？`,
      });
      const row = box.createDiv({ cls: "goal-happy-prompt-row" });
      const pInput = row.createEl("input", {
        cls: "goal-add-input",
        attr: { type: "text", "aria-label": "值得庆祝的内容" },
      });
      pInput.value = p.text;
      pInput.addEventListener("input", () => {
        p.text = pInput.value;
      });
      const skipBtn = row.createEl("button", {
        cls: "goal-ghost-btn",
        text: "不用",
        attr: { type: "button" },
      });
      const okBtn = row.createEl("button", {
        cls: "goal-add-btn goal-happy-prompt-ok",
        text: "庆祝",
        attr: { type: "button" },
      });
      box.createDiv({
        cls: "goal-happy-prompt-hint",
        text: `自动关联「${goal.title}」，写入「庆祝一下」`,
      });
      const record = async () => {
        const text = pInput.value.trim();
        if (!text) {
          pInput.focus();
          return;
        }
        okBtn.disabled = true;
        const ok = await this.plugin.addHappyEntry(text, p.date || localDate(), titleFromPath(goal.path));
        okBtn.disabled = false;
        if (!ok) return;
        this.prompt = null;
        await this.render();
      };
      skipBtn.addEventListener("click", () => {
        this.prompt = null;
        this.render();
      });
      okBtn.addEventListener("click", record);
      pInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          record();
        } else if (e.key === "Escape") {
          e.preventDefault();
          this.prompt = null;
          this.render();
        }
      });
      if (this.focusPrompt) {
        this.focusPrompt = false;
        window.setTimeout(() => {
          pInput.focus();
          if (typeof pInput.select === "function") pInput.select();
        }, 0);
      }
    }

    const foldHead = fold.createDiv({ cls: "goal-happy-fold-head" });
    if (linked.length) {
      const toggleBtn = foldHead.createEl("button", {
        cls: "goal-happy-fold-toggle",
        attr: { type: "button", "aria-expanded": foldOpen ? "true" : "false" },
      });
      const caret = toggleBtn.createSpan({ cls: "goal-happy-fold-caret" });
      setIcon(caret, foldOpen ? "chevron-down" : "chevron-right");
      toggleBtn.createSpan({ text: "庆祝一下" });
      toggleBtn.createSpan({ cls: "goal-happy-fold-count", text: String(linked.length) });
      toggleBtn.addEventListener("click", () => {
        this.expandedHappy[goal.path] = !foldOpen;
        this.render();
      });
    } else {
      foldHead.createSpan({ cls: "goal-happy-fold-empty", text: "庆祝一下" });
    }
    if (foldOpen && linked.length) {
      const foldList = fold.createDiv({ cls: "goal-happy-fold-list" });
      for (const entry of linked) {
        const line = foldList.createEl("button", {
          cls: "goal-happy-fold-row",
          attr: { type: "button", "aria-label": `查看「${entry.text}」` },
        });
        line.createSpan({
          cls: "goal-happy-fold-date",
          text: entry.date ? entry.date.slice(5) : "—",
        });
        line.createSpan({ cls: "goal-happy-fold-text", text: entry.text });
        line.addEventListener("click", () => {
          this.happyFilter = goalKey;
          this.tab = "happy";
          this.render();
        });
      }
    }
    if (!promptHere) {
      const celebrateRow = fold.createDiv({ cls: "goal-happy-inline-row" });
      const celebrateInput = celebrateRow.createEl("input", {
        cls: "goal-add-input",
        attr: {
          type: "text",
          placeholder: "一句话庆祝一下，回车即记…",
          "aria-label": "值得庆祝的事",
          "data-focus-key": `celebrate:${goal.path}`,
        },
      });
      celebrateInput.value = celebrateDraft.text;
      celebrateInput.addEventListener("input", () => {
        celebrateDraft.text = celebrateInput.value;
      });
      const celebrateSaveBtn = celebrateRow.createEl("button", {
        cls: "goal-add-btn goal-happy-inline-btn",
        text: "庆祝",
        attr: { type: "button" },
      });
      const saveCelebrate = async () => {
        const text = celebrateInput.value.trim();
        if (!text) {
          celebrateInput.focus();
          return;
        }
        celebrateSaveBtn.disabled = true;
        const ok = await this.plugin.addHappyEntry(text, localDate(), goalKey);
        celebrateSaveBtn.disabled = false;
        if (!ok) return;
        celebrateDraft.text = "";
        celebrateDraft.focus = true;
        this.expandedHappy[goal.path] = true;
        await this.render();
      };
      celebrateSaveBtn.addEventListener("click", saveCelebrate);
      celebrateInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          saveCelebrate();
        } else if (e.key === "Escape") {
          e.preventDefault();
          celebrateDraft.text = "";
          celebrateInput.value = "";
        }
      });
      fold.createDiv({
        cls: "goal-happy-inline-hint",
        text: "回车即庆祝 · 今天 · 自动关联这个目标",
      });
      if (celebrateDraft.focus) {
        celebrateDraft.focus = false;
        window.setTimeout(() => celebrateInput.focus(), 0);
      }
    }
  }
}

/* ── Settings Tab ── */

class GoalSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  async save() {
    await this.plugin.saveSettings();
    this.plugin.refreshViews();
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "目标里程碑 — 设置" });
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "目标就住在笔记里：每个目标一个 Markdown 文件，frontmatter 写 类型: 短期目标 / 状态 / 开始 / 截止，里程碑写在 ## 里程碑 下的 - [ ] 行。",
    });

    new Setting(containerEl)
      .setName("目标目录")
      .setDesc("只扫描这个目录下的目标笔记（含 归档/ 子目录）。")
      .addText((text) =>
        text
          .setPlaceholder("06-短期目标")
          .setValue(this.plugin.settings.goalFolder)
          .onChange(async (value) => {
            this.plugin.settings.goalFolder = value.trim() || DEFAULT_SETTINGS.goalFolder;
            await this.save();
          })
      );

    new Setting(containerEl)
      .setName("排除目录")
      .setDesc("每行一个目录路径，扫描时跳过（模板目录等）。")
      .addTextArea((text) =>
        text
          .setPlaceholder("06-短期目标/模板")
          .setValue((this.plugin.settings.excludeFolders || []).join("\n"))
          .onChange(async (value) => {
            this.plugin.settings.excludeFolders = value
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);
            await this.save();
          })
      );

    new Setting(containerEl)
      .setName("里程碑标题")
      .setDesc("目标文件里放里程碑的小节标题（默认「里程碑」，即 ## 里程碑）。")
      .addText((text) =>
        text
          .setPlaceholder("里程碑")
          .setValue(this.plugin.settings.milestoneHeading)
          .onChange(async (value) => {
            this.plugin.settings.milestoneHeading =
              value.trim() || DEFAULT_SETTINGS.milestoneHeading;
            await this.save();
          })
      );

    new Setting(containerEl)
      .setName("并行目标上限")
      .setDesc("进行中的目标超过这个数量时在面板顶部提示；填 0 关闭提示。")
      .addText((text) =>
        text
          .setPlaceholder("3")
          .setValue(String(this.plugin.settings.maxActiveGoals))
          .onChange(async (value) => {
            const n = parseInt(value, 10);
            this.plugin.settings.maxActiveGoals = Number.isFinite(n) && n >= 0 ? n : 3;
            await this.save();
          })
      );

    new Setting(containerEl)
      .setName("索引文件")
      .setDesc("目标目录里的索引文件名；新建目标时会把双链插到它的「## 进行中」小节末尾，文件不存在就跳过。")
      .addText((text) =>
        text
          .setPlaceholder("短期目标.md")
          .setValue(this.plugin.settings.indexFile)
          .onChange(async (value) => {
            this.plugin.settings.indexFile = value.trim() || DEFAULT_SETTINGS.indexFile;
            await this.save();
          })
      );

    new Setting(containerEl)
      .setName("庆祝一下文件")
      .setDesc("面板「庆祝一下」页签读写的笔记路径，一行一件；文件不存在时第一次记录会自动创建。")
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_SETTINGS.happyFile)
          .setValue(this.plugin.settings.happyFile)
          .onChange(async (value) => {
            this.plugin.settings.happyFile =
              value.trim() || DEFAULT_SETTINGS.happyFile;
            await this.save();
          })
      );
  }
}

/* ── Main Plugin ── */

class GoalMilestonePlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.registerView(VIEW_TYPE, (leaf) => new GoalView(leaf, this));

    this.addRibbonIcon("target", "目标里程碑", () => this.activateView());

    this.addCommand({
      id: "open-goal-milestone",
      name: "打开目标面板",
      callback: () => this.activateView(),
    });

    this.addCommand({
      id: "new-goal",
      name: "新建目标",
      callback: () => new NewGoalModal(this.app, this).open(),
    });

    this.addSettingTab(new GoalSettingTab(this.app, this));

    this.registerHoverLinkSource(VIEW_TYPE, {
      display: "目标里程碑",
      defaultMod: true,
    });

    /* Live reload: goal notes are the source of truth */
    this.registerEvent(this.app.vault.on("modify", (f) => this.onVaultChange(f.path)));
    this.registerEvent(this.app.vault.on("create", (f) => this.onVaultChange(f.path)));
    this.registerEvent(this.app.vault.on("delete", (f) => this.onVaultChange(f.path)));
    this.registerEvent(
      this.app.vault.on("rename", (f, oldPath) => this.onVaultChange(f.path, oldPath))
    );
  }

  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
  }

  onunload() {}

  async loadSettings() {
    const saved = (await this.loadData()) || {};
    const rawHappy = String(saved.happyFile || "").trim();
    const legacyHappy = rawHappy === LEGACY_HAPPY_FILE;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...saved,
      excludeFolders: Array.isArray(saved.excludeFolders)
        ? saved.excludeFolders
        : [...DEFAULT_SETTINGS.excludeFolders],
      maxActiveGoals:
        saved.maxActiveGoals === undefined
          ? DEFAULT_SETTINGS.maxActiveGoals
          : Number(saved.maxActiveGoals) || 0,
      happyFile: !rawHappy || legacyHappy ? DEFAULT_SETTINGS.happyFile : rawHappy,
    };
    if (legacyHappy) await this.saveData(this.settings);
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  /* ── Scanning ── */

  goalFolderPath() {
    return normalizePath(String(this.settings.goalFolder || ""));
  }

  indexFilePath() {
    const folder = this.goalFolderPath();
    const name = this.settings.indexFile || DEFAULT_SETTINGS.indexFile;
    return normalizePath(folder ? `${folder}/${name}` : name);
  }

  isGoalPath(path) {
    if (!path || !path.endsWith(".md")) return false;
    const folder = this.goalFolderPath();
    if (folder && !(path === folder || path.startsWith(`${folder}/`))) return false;
    for (const ex of this.settings.excludeFolders || []) {
      const p = normalizePath(String(ex)).replace(/\/+$/, "");
      if (p && (path === p || path.startsWith(`${p}/`))) return false;
    }
    return true;
  }

  isRelevantPath(path) {
    if (!path) return false;
    return (
      this.isGoalPath(path) ||
      path === this.indexFilePath() ||
      path === this.happyFilePath()
    );
  }

  happyFilePath() {
    const raw = String(this.settings.happyFile || "").trim() || DEFAULT_SETTINGS.happyFile;
    return normalizePath(raw);
  }

  /* ── 庆祝一下 ── */

  async loadHappyEntries() {
    const file = this.app.vault.getAbstractFileByPath(this.happyFilePath());
    if (!(file instanceof TFile)) return { exists: false, entries: [] };
    let content = "";
    try {
      content = await this.app.vault.cachedRead(file);
    } catch (err) {
      return { exists: true, entries: [] };
    }
    return { exists: true, entries: sortHappyEntries(extractHappyEntries(content)) };
  }

  async ensureHappyFile() {
    const path = this.happyFilePath();
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) return existing;
    const dir = path.split("/").slice(0, -1).join("/");
    if (dir) {
      let cur = "";
      for (const part of dir.split("/")) {
        cur = cur ? `${cur}/${part}` : part;
        if (!this.app.vault.getAbstractFileByPath(cur)) {
          try {
            await this.app.vault.createFolder(cur);
          } catch (err) {
            /* already created elsewhere */
          }
        }
      }
    }
    const again = this.app.vault.getAbstractFileByPath(path);
    if (again instanceof TFile) return again;
    return await this.app.vault.create(path, buildHappySkeleton());
  }

  async addHappyEntry(text, date = "", target = "") {
    const clean = normalizeSpaces(text);
    if (!clean) return false;
    const day = isDateStr(date) ? date : localDate();
    const link = normalizeSpaces(String(target || "").replace(/^\[\[|\]\]$/g, ""));
    try {
      const file = await this.ensureHappyFile();
      await this.app.vault.process(file, (content) =>
        appendHappyEntry(content, { date: day, text: clean, target: link })
      );
    } catch (err) {
      new Notice(`写入失败：${err && err.message ? err.message : err}`);
      return false;
    }
    this.refreshViews();
    return true;
  }

  async updateHappyEntry(entry, { text, date, target } = {}) {
    const clean = normalizeSpaces(text);
    if (!clean) return false;
    const day = isDateStr(date) ? date : entry.date || "";
    const link = normalizeSpaces(
      String(target === undefined ? entry.target || "" : target).replace(/^\[\[|\]\]$/g, "")
    );
    const next = formatHappyLine({ date: day, text: clean, target: link });
    try {
      const res = await this.editFile({ path: this.happyFilePath() }, (content) =>
        replaceLineRef(content, { line: entry.line, raw: entry.raw }, () => next)
      );
      if (!res) return false;
    } catch (err) {
      new Notice(`保存失败：${err && err.message ? err.message : err}`);
      return false;
    }
    this.refreshViews();
    return true;
  }

  async deleteHappyEntry(entry) {
    try {
      const res = await this.editFile({ path: this.happyFilePath() }, (content) =>
        removeLineRef(content, { line: entry.line, raw: entry.raw })
      );
      if (!res) return false;
    } catch (err) {
      new Notice(`删除失败：${err && err.message ? err.message : err}`);
      return false;
    }
    this.refreshViews();
    return true;
  }

  async openHappyFile() {
    const file = this.app.vault.getAbstractFileByPath(this.happyFilePath());
    if (!(file instanceof TFile)) {
      new Notice("还没有「庆祝一下」文件，先庆祝第一条吧。");
      return;
    }
    const leaf = this.app.workspace.getLeaf(false);
    await leaf.openFile(file);
  }

  async loadGoals() {
    const files = this.app.vault.getMarkdownFiles().filter((f) => this.isGoalPath(f.path));
    const contents = await Promise.all(
      files.map(async (f) => {
        try {
          return await this.app.vault.cachedRead(f);
        } catch (err) {
          return null;
        }
      })
    );
    const goals = [];
    for (let i = 0; i < files.length; i++) {
      if (contents[i] == null) continue;
      const goal = extractGoal(contents[i], {
        path: files[i].path,
        milestoneHeading: this.settings.milestoneHeading,
        today: localDate(),
      });
      if (goal) goals.push(goal);
    }
    const sorted = sortGoals(goals);
    return {
      active: sorted.filter((g) => !g.archived),
      archived: sorted.filter((g) => g.archived),
    };
  }

  /* ── Writing (single line, atomic per file) ── */

  async editFile(target, edit) {
    const file = this.app.vault.getAbstractFileByPath(target.path);
    if (!(file instanceof TFile)) {
      new Notice("找不到目标文件，已刷新。");
      this.refreshViews();
      return null;
    }
    let conflict = false;
    let result = null;
    await this.app.vault.process(file, (content) => {
      try {
        const r = edit(content);
        result = r;
        return r.content;
      } catch (err) {
        if (err instanceof ConflictError) {
          conflict = true;
          return content;
        }
        throw err;
      }
    });
    if (conflict) {
      new Notice("目标文件已变化，已刷新。");
      this.refreshViews();
      return null;
    }
    return result;
  }

  async toggleMilestone(goal, ms, done) {
    const result = await this.editFile(goal, (content) =>
      replaceMilestoneLine(content, { line: ms.line, raw: ms.raw }, (raw) =>
        lineSetMilestoneDone(raw, done)
      )
    );
    this.refreshViews();
    return !!result;
  }

  async addMilestone(goal, text, date = "") {
    const clean = normalizeSpaces(text);
    if (!clean) return false;
    const id = nextMilestoneId(goal.milestones);
    const line = formatMilestoneLine({
      id,
      date: isDateStr(date) ? date : null,
      text: clean,
      done: false,
    });
    const result = await this.editFile(goal, (content) => ({
      content: insertMilestone(content, this.settings.milestoneHeading, line),
    }));
    this.refreshViews();
    return !!result;
  }

  async registerInIndex(title, deadline) {
    const file = this.app.vault.getAbstractFileByPath(this.indexFilePath());
    if (!(file instanceof TFile)) return;
    const line = `- [[${title}]]${deadline ? ` · 截止 ${deadline}` : ""}`;
    try {
      await this.app.vault.process(file, (content) => insertGoalIntoIndex(content, line));
    } catch (err) {
      /* The index is a convenience; never block goal creation on it */
    }
  }

  async createGoal({ title, deadline = "", standard = "" } = {}) {
    const clean = sanitizeTitle(title);
    if (!clean) return null;
    const start = localDate();
    const folder = this.goalFolderPath();
    const name = goalFileName(clean, start);
    const path = normalizePath(folder ? `${folder}/${name}` : name);
    if (this.app.vault.getAbstractFileByPath(path)) {
      new Notice(`已存在同名目标：${name}`);
      return null;
    }
    if (folder && !this.app.vault.getAbstractFileByPath(folder)) {
      await this.app.vault.createFolder(folder);
    }
    const due = isDateStr(deadline) ? deadline : "";
    const content = buildGoalSkeleton({
      start,
      deadline: due,
      standard: normalizeSpaces(standard),
    });
    await this.app.vault.create(path, content);
    await this.registerInIndex(titleFromPath(name), due);
    new Notice(`已创建目标「${clean}」`);
    this.refreshViews();
    return path;
  }

  /* Edit an existing goal in place: name (file rename), deadline, standard */
  async updateGoal(goal, { name = "", deadline = "", standard = "" } = {}) {
    const file = this.app.vault.getAbstractFileByPath(goal.path);
    if (!(file instanceof TFile)) {
      new Notice("找不到目标文件，已刷新。");
      this.refreshViews();
      return false;
    }
    const cleanName = sanitizeTitle(name);
    if (!cleanName) return false;
    const due = isDateStr(deadline) ? deadline : "";
    const std = normalizeSpaces(standard);

    const oldTitle = titleFromPath(goal.path);
    const newTitle = renamedGoalTitle(oldTitle, cleanName);
    const willRename = !!newTitle && newTitle !== oldTitle;
    const dir = goal.path.includes("/") ? goal.path.slice(0, goal.path.lastIndexOf("/")) : "";
    const candidate = willRename
      ? normalizePath(dir ? `${dir}/${newTitle}.md` : `${newTitle}.md`)
      : goal.path;
    if (willRename && this.app.vault.getAbstractFileByPath(candidate)) {
      new Notice(`已存在同名目标：${newTitle}.md`);
      return false;
    }

    /* 1. Rewrite 截止 + 完成标准, leaving the rest of the note untouched */
    await this.app.vault.process(file, (content) =>
      setGoalFields(content, { deadline: due, standard: std })
    );

    /* 2. Rename the note when the name changed (keeps the month prefix) */
    let finalTitle = oldTitle;
    if (willRename) {
      try {
        if (this.app.fileManager && typeof this.app.fileManager.renameFile === "function") {
          await this.app.fileManager.renameFile(file, candidate);
        } else {
          await this.app.vault.rename(file, candidate);
        }
        finalTitle = newTitle;
      } catch (err) {
        new Notice(`重命名失败：${err && err.message ? err.message : err}`);
        this.refreshViews();
        return false;
      }
    }

    /* 3. Keep the index bullet in sync (new link target + new deadline) */
    const idx = this.app.vault.getAbstractFileByPath(this.indexFilePath());
    if (idx instanceof TFile) {
      try {
        await this.app.vault.process(idx, (content) =>
          updateGoalInIndex(content, oldTitle, finalTitle, due)
        );
      } catch (err) {
        /* The index is a convenience; never block editing on it */
      }
    }
    new Notice(`已更新目标「${finalTitle}」`);
    this.refreshViews();
    return true;
  }

  /* Delete a goal: drop its index line, then trash the note (recoverable) */
  async deleteGoal(goal) {
    const file = this.app.vault.getAbstractFileByPath(goal.path);
    if (!(file instanceof TFile)) {
      new Notice("找不到目标文件，已刷新。");
      this.refreshViews();
      return false;
    }
    const title = titleFromPath(goal.path);
    let removedFromIndex = false;
    const idx = this.app.vault.getAbstractFileByPath(this.indexFilePath());
    if (idx instanceof TFile) {
      try {
        await this.app.vault.process(idx, (content) => {
          const next = removeGoalFromIndex(content, title);
          removedFromIndex = next !== content;
          return next;
        });
      } catch (err) {
        /* The index is a convenience; never block deletion on it */
      }
    }
    try {
      if (this.app.fileManager && typeof this.app.fileManager.trashFile === "function") {
        await this.app.fileManager.trashFile(file);
      } else {
        await this.app.vault.trash(file, true);
      }
    } catch (err) {
      new Notice(`删除失败：${err && err.message ? err.message : err}`);
      this.refreshViews();
      return false;
    }
    new Notice(`已删除目标「${goal.title}」${removedFromIndex ? "，并移出索引" : ""}`);
    this.refreshViews();
    return true;
  }

  async openGoal(goal) {
    const file = this.app.vault.getAbstractFileByPath(goal.path);
    if (!(file instanceof TFile)) {
      new Notice("找不到目标文件。");
      return;
    }
    const leaf = this.app.workspace.getLeaf(false);
    await leaf.openFile(file);
  }

  refreshViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view && leaf.view.requestRefresh) leaf.view.requestRefresh();
    }
  }

  onVaultChange(path, oldPath) {
    if (this.isRelevantPath(path) || this.isRelevantPath(oldPath)) {
      this.refreshViews();
    }
  }
}

/* Exposed for tests */
GoalMilestonePlugin.model = {
  DEFAULT_SETTINGS,
  STATUS_ACTIVE,
  STATUS_DONE,
  STATUS_DROPPED,
  ConflictError,
  localDate,
  diffDays,
  shortDate,
  isDateStr,
  normalizeSpaces,
  parseFrontmatter,
  normalizeStatus,
  findHeadingSection,
  parseMilestoneBody,
  parseMilestoneLine,
  formatMilestoneBody,
  formatMilestoneLine,
  lineSetMilestoneDone,
  nextMilestoneId,
  extractGoal,
  sortGoals,
  dueInfo,
  replaceMilestoneLine,
  insertIntoSection,
  insertMilestone,
  insertGoalIntoIndex,
  removeGoalFromIndex,
  replaceLineRef,
  removeLineRef,
  parseHappyLine,
  formatHappyLine,
  goalKeyFromLink,
  extractHappyEntries,
  sortHappyEntries,
  buildHappySkeleton,
  appendHappyEntry,
  happyEntriesForGoal,
  buildHappyGroups,
  LOOSE_KEY,
  goalColorVar,
  sanitizeTitle,
  goalFileName,
  splitGoalTitle,
  renamedGoalTitle,
  setGoalFields,
  updateGoalInIndex,
  buildGoalSkeleton,
};

module.exports = GoalMilestonePlugin;
