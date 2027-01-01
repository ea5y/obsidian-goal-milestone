"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/* Stub the Obsidian runtime so the pure model can be tested in plain Node */
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "obsidian") {
    return {
      Plugin: class {},
      ItemView: class {},
      PluginSettingTab: class {},
      Setting: class {},
      Menu: class {},
      Modal: class {},
      Notice: class {},
      TFile: class {},
      normalizePath: (p) => p,
      setIcon: () => {},
    };
  }
  return origLoad.call(this, request, ...rest);
};

const Plugin = require("../main.js");
const m = Plugin.model;

const GOAL = `---
类型: 短期目标
状态: 进行中
开始: "2027-01-01"
截止: 2027-03-31
---

**完成标准**：新流程稳定成片，连续 3 期。

## 里程碑

- [ ] M1 · 2027-01-31 · 语音转写方案定稿
- [x] M2 · 2027-02-28 · 流程走通 3 期
- [ ] M3 · 2027-03-31 · 完成复盘

## 进展与复盘

- 
`;

test("parseFrontmatter: flat pairs, quotes stripped", () => {
  const fm = m.parseFrontmatter(GOAL);
  assert.equal(fm.data["类型"], "短期目标");
  assert.equal(fm.data["状态"], "进行中");
  assert.equal(fm.data["开始"], "2027-01-01");
  assert.equal(fm.data["截止"], "2027-03-31");
  assert.equal(fm.bodyStart, 6);
});

test("parseFrontmatter: missing or unterminated block", () => {
  assert.deepEqual(m.parseFrontmatter("no frontmatter").data, {});
  assert.deepEqual(m.parseFrontmatter("---\n类型: 短期目标\n").data, {});
  assert.deepEqual(m.parseFrontmatter("").data, {});
});

test("parseMilestoneBody: id, date, text", () => {
  assert.deepEqual(m.parseMilestoneBody("M1 · 2027-01-31 · 语音转写方案定稿"), {
    id: "M1",
    date: "2027-01-31",
    text: "语音转写方案定稿",
  });
  assert.deepEqual(m.parseMilestoneBody("M2 · 只有文字"), { id: "M2", date: null, text: "只有文字" });
  assert.deepEqual(m.parseMilestoneBody("m3 · 大小写归一"), { id: "M3", date: null, text: "大小写归一" });
  assert.deepEqual(m.parseMilestoneBody("没有编号的里程碑"), {
    id: null,
    date: null,
    text: "没有编号的里程碑",
  });
  assert.deepEqual(m.parseMilestoneBody("2027-02-01 · 日期在前"), {
    id: null,
    date: "2027-02-01",
    text: "日期在前",
  });
  assert.deepEqual(m.parseMilestoneBody("M4 · 2027-02-01 · 中间 · 带圆点"), {
    id: "M4",
    date: "2027-02-01",
    text: "中间 · 带圆点",
  });
});

test("parseMilestoneLine / formatMilestoneLine round trip", () => {
  const line = "- [ ] M1 · 2027-01-31 · 语音转写方案定稿";
  const ms = m.parseMilestoneLine(line);
  assert.equal(ms.done, false);
  assert.equal(ms.id, "M1");
  assert.equal(ms.date, "2027-01-31");
  assert.equal(ms.text, "语音转写方案定稿");
  assert.equal(m.formatMilestoneLine(ms), line);
  assert.equal(m.parseMilestoneLine("- [x] M2 · 已完成").done, true);
  assert.equal(m.parseMilestoneLine("- [X] M2 · 大写 X").done, true);
  assert.equal(m.parseMilestoneLine("- 普通列表项"), null);
  assert.equal(m.parseMilestoneLine("  - [ ] 缩进的子项"), null);
});

test("lineSetMilestoneDone: flips only the checkbox", () => {
  const line = "- [ ] M1 · 2027-01-31 · 语音转写方案定稿  ";
  assert.equal(m.lineSetMilestoneDone(line, true), "- [x] M1 · 2027-01-31 · 语音转写方案定稿  ");
  assert.equal(m.lineSetMilestoneDone("- [x] M1 · x", false), "- [ ] M1 · x");
  assert.equal(m.lineSetMilestoneDone("- [X] M1 · x", false), "- [ ] M1 · x");
  assert.equal(m.lineSetMilestoneDone("- not a task", true), "- not a task");
});

test("extractGoal: full goal note", () => {
  const g = m.extractGoal(GOAL, {
    path: "06-短期目标/2027-01 自媒体流程跑通.md",
    today: "2027-01-10",
  });
  assert.equal(g.title, "2027-01 自媒体流程跑通");
  assert.equal(g.status, "进行中");
  assert.equal(g.start, "2027-01-01");
  assert.equal(g.deadline, "2027-03-31");
  assert.equal(g.standard, "新流程稳定成片，连续 3 期。");
  assert.equal(g.total, 3);
  assert.equal(g.done, 1);
  assert.equal(g.percent, 33);
  assert.equal(g.daysLeft, 80);
  assert.equal(g.archived, false);
  assert.equal(g.milestones[0].line, 11);
  assert.equal(g.milestones[0].id, "M1");
  assert.equal(g.milestones[1].done, true);
});

test("extractGoal: non-goal notes are skipped", () => {
  assert.equal(m.extractGoal("# 随便一篇笔记\n", { path: "06-短期目标/随笔.md" }), null);
  assert.equal(m.extractGoal("# 短期目标\n\n## 进行中\n", { path: "06-短期目标/短期目标.md" }), null);
});

test("extractGoal: statuses, archived detection, missing parts", () => {
  const done = m.extractGoal(GOAL.replace("状态: 进行中", "状态: 已达成"), {
    path: "06-短期目标/2027-01 自媒体流程跑通.md",
  });
  assert.equal(done.status, "已达成");
  assert.equal(done.archived, true);

  const dropped = m.extractGoal(GOAL.replace("状态: 进行中", "状态: 放弃"), { path: "x.md" });
  assert.equal(dropped.status, "已放弃");
  assert.equal(dropped.archived, true);

  const inArchive = m.extractGoal(GOAL, { path: "06-短期目标/归档/2027-01 自媒体流程跑通.md" });
  assert.equal(inArchive.archived, true);

  const bare = m.extractGoal("---\n类型: 短期目标\n---\n\n## 里程碑\n", { path: "a.md" });
  assert.equal(bare.status, "进行中");
  assert.equal(bare.deadline, null);
  assert.equal(bare.daysLeft, null);
  assert.equal(bare.total, 0);
  assert.equal(bare.percent, 0);
  assert.equal(bare.start, null);
});

test("extractGoal: custom milestone heading", () => {
  const text = GOAL.replace("## 里程碑", "## Milestones");
  assert.equal(m.extractGoal(text, { path: "a.md", milestoneHeading: "里程碑" }).total, 0);
  assert.equal(m.extractGoal(text, { path: "a.md", milestoneHeading: "Milestones" }).total, 3);
});

test("dueInfo: countdown tones", () => {
  const goal = { deadline: "2027-01-31", archived: false };
  assert.deepEqual(m.dueInfo(goal, "2027-01-10"), { label: "还剩 21 天", tone: "normal", days: 21 });
  assert.equal(m.dueInfo(goal, "2027-01-26").tone, "soon");
  assert.equal(m.dueInfo(goal, "2027-01-31").label, "今天截止");
  assert.equal(m.dueInfo(goal, "2027-02-03").label, "超期 3 天");
  assert.equal(m.dueInfo(goal, "2027-02-03").tone, "overdue");
  assert.equal(m.dueInfo({ deadline: "2027-01-31", archived: true }, "2027-02-03").tone, "muted");
  assert.equal(m.dueInfo({ deadline: null }), null);
});

test("sortGoals: by deadline, no deadline last", () => {
  const goals = [
    { title: "b", deadline: null },
    { title: "c", deadline: "2027-03-31" },
    { title: "a", deadline: "2027-01-31" },
    { title: "d", deadline: null },
  ];
  assert.deepEqual(
    m.sortGoals(goals).map((g) => g.title),
    ["a", "c", "b", "d"]
  );
});

test("nextMilestoneId: max numeric id + 1", () => {
  assert.equal(m.nextMilestoneId([]), "M1");
  assert.equal(m.nextMilestoneId([{ id: "M1" }, { id: "M4" }, { id: null }]), "M5");
  assert.equal(m.nextMilestoneId([{ id: null }]), "M1");
});

test("replaceMilestoneLine: verified line, fallback, conflict, no-op", () => {
  const target = { line: 11, raw: "- [ ] M1 · 2027-01-31 · 语音转写方案定稿" };
  const r = m.replaceMilestoneLine(GOAL, target, (raw) => m.lineSetMilestoneDone(raw, true));
  assert.equal(r.changed, true);
  assert.ok(r.content.includes("- [x] M1 · 2027-01-31 · 语音转写方案定稿"));
  assert.equal(r.content.split(/\r?\n/).length, GOAL.split(/\r?\n/).length);

  /* Stale line number but the raw line is unique in the note → still works */
  const stale = m.replaceMilestoneLine(
    GOAL,
    { line: 2, raw: target.raw },
    (raw) => m.lineSetMilestoneDone(raw, true)
  );
  assert.equal(stale.changed, true);

  assert.throws(
    () =>
      m.replaceMilestoneLine(GOAL, { line: 0, raw: "- [ ] 不存在的行" }, (raw) => raw),
    m.ConflictError
  );

  const noop = m.replaceMilestoneLine(GOAL, target, (raw) => raw);
  assert.equal(noop.changed, false);
  assert.equal(noop.content, GOAL);
});

test("replaceMilestoneLine: ambiguous duplicate raw lines conflict, CRLF kept", () => {
  const dup = "- [ ] M1 · 同一条\n- [ ] 其他\n- [ ] M1 · 同一条\n";
  assert.throws(
    () =>
      m.replaceMilestoneLine(
        dup,
        { line: 99, raw: "- [ ] M1 · 同一条" },
        (raw) => m.lineSetMilestoneDone(raw, true)
      ),
    m.ConflictError
  );
  const crlf = GOAL.replace(/\n/g, "\r\n");
  const r = m.replaceMilestoneLine(
    crlf,
    { line: 11, raw: "- [ ] M1 · 2027-01-31 · 语音转写方案定稿" },
    (raw) => m.lineSetMilestoneDone(raw, true)
  );
  assert.equal(r.changed, true);
  assert.ok(r.content.includes("\r\n"));
  assert.ok(!/[^\r]\n/.test(r.content));
});

test("insertMilestone: after the last milestone", () => {
  const out = m.insertMilestone(GOAL, "里程碑", "- [ ] M4 · 复盘结论落地");
  const lines = out.split("\n");
  const idx = lines.indexOf("- [ ] M4 · 复盘结论落地");
  assert.equal(lines[idx - 1], "- [ ] M3 · 2027-03-31 · 完成复盘");
  assert.equal(lines[idx + 1], "");
  assert.equal(lines[idx + 2], "## 进展与复盘");
  assert.ok(out.endsWith("## 进展与复盘\n\n- \n"));
});

test("insertMilestone: empty heading section keeps spacing", () => {
  const empty = "---\n类型: 短期目标\n状态: 进行中\n---\n\n## 里程碑\n\n## 进展与复盘\n\n- \n";
  const out = m.insertMilestone(empty, "里程碑", "- [ ] M1 · 第一个节点");
  assert.equal(
    out,
    "---\n类型: 短期目标\n状态: 进行中\n---\n\n## 里程碑\n\n- [ ] M1 · 第一个节点\n\n## 进展与复盘\n\n- \n"
  );
});

test("insertMilestone: creates the heading when missing", () => {
  const plain = "---\n类型: 短期目标\n状态: 进行中\n---\n";
  const out = m.insertMilestone(plain, "里程碑", "- [ ] M1 · 第一个节点");
  assert.equal(
    out,
    "---\n类型: 短期目标\n状态: 进行中\n---\n\n## 里程碑\n\n- [ ] M1 · 第一个节点\n"
  );
});

test("insertMilestone: CRLF preserved", () => {
  const crlf = "---\r\n类型: 短期目标\r\n状态: 进行中\r\n---\r\n\r\n## 里程碑\r\n\r\n## 进展与复盘\r\n";
  const out = m.insertMilestone(crlf, "里程碑", "- [ ] M1 · x");
  assert.ok(out.includes("\r\n\r\n- [ ] M1 · x\r\n\r\n## 进展与复盘\r\n"));
});

test("insertGoalIntoIndex: appends under 进行中", () => {
  const index = "# 短期目标\n\n## 进行中\n\n## 已归档\n";
  const out = m.insertGoalIntoIndex(index, "- [[2027-01 自媒体流程跑通]] · 截止 2027-03-31");
  assert.equal(
    out,
    "# 短期目标\n\n## 进行中\n\n- [[2027-01 自媒体流程跑通]] · 截止 2027-03-31\n\n## 已归档\n"
  );

  const more = m.insertGoalIntoIndex(out, "- [[2027-02 第二个目标]]");
  assert.ok(
    more.includes(
      "- [[2027-01 自媒体流程跑通]] · 截止 2027-03-31\n- [[2027-02 第二个目标]]\n"
    )
  );

  /* Missing section → untouched */
  assert.equal(m.insertGoalIntoIndex("# 其他\n", "- [[x]]"), "# 其他\n");
});

test("removeGoalFromIndex: drops only the matching link line", () => {
  const index = [
    "# 短期目标",
    "",
    "## 进行中",
    "",
    "- [[2027-01 自媒体流程跑通]] · 截止 2027-03-31",
    "- [[2027-02 第二个目标]] · 截止 2027-04-30",
    "",
    "## 已归档",
    "",
    "- [[2026-12 债务清单核对|债务核对]]",
    "",
  ].join("\n");
  const out = m.removeGoalFromIndex(index, "2027-01 自媒体流程跑通");
  assert.ok(!out.includes("自媒体流程跑通"));
  assert.ok(out.includes("- [[2027-02 第二个目标]] · 截止 2027-04-30"));
  assert.ok(out.includes("- [[2026-12 债务清单核对|债务核对]]"));

  /* path / .md / alias forms all resolve to the same note */
  assert.equal(
    m.removeGoalFromIndex("- [[06-短期目标/2027-01 自媒体流程跑通.md|跑通]]\n- [[另一个]]\n", "2027-01 自媒体流程跑通"),
    "- [[另一个]]\n"
  );

  /* Absent → untouched (and CRLF preserved when removing) */
  assert.equal(m.removeGoalFromIndex("# x\n\n- [[a]]\n", "b"), "# x\n\n- [[a]]\n");
  assert.equal(
    m.removeGoalFromIndex("# x\r\n- [[a]]\r\n- [[b]]\r\n", "a"),
    "# x\r\n- [[b]]\r\n"
  );
});

test("buildGoalSkeleton: parses back into a valid goal", () => {
  const text = m.buildGoalSkeleton({
    start: "2026-12-31",
    deadline: "2027-03-31",
    standard: "新流程稳定成片",
  });
  const g = m.extractGoal(text, { path: "06-短期目标/2026-12 测试目标.md", today: "2026-12-31" });
  assert.equal(g.status, "进行中");
  assert.equal(g.start, "2026-12-31");
  assert.equal(g.deadline, "2027-03-31");
  assert.equal(g.standard, "新流程稳定成片");
  assert.equal(g.total, 0);
  assert.ok(text.includes("## 里程碑\n\n## 进展与复盘"));

  const noDeadline = m.buildGoalSkeleton({ start: "2026-12-31" });
  const g2 = m.extractGoal(noDeadline, { path: "a.md", today: "2026-12-31" });
  assert.equal(g2.deadline, null);
  assert.equal(g2.standard, "");
});

test("sanitizeTitle / goalFileName", () => {
  assert.equal(m.sanitizeTitle(" 自媒体/流程:跑通? "), "自媒体流程跑通");
  assert.equal(m.sanitizeTitle("a   b."), "a b");
  assert.equal(m.goalFileName("自媒体流程跑通", "2026-12-31"), "2026-12 自媒体流程跑通.md");
});

test("shortDate / diffDays / localDate", () => {
  assert.equal(m.shortDate("2027-01-31"), "1月31日");
  assert.equal(m.diffDays("2026-12-31", "2027-01-01"), 1);
  assert.equal(m.diffDays("2027-01-01", "2026-12-31"), -1);
  assert.match(m.localDate(), /^\d{4}-\d{2}-\d{2}$/);
});

test("parseHappyLine / formatHappyLine", () => {
  assert.deepEqual(m.parseHappyLine("- 2026-12-31 · 封面点击率首次超过 10%"), {
    date: "2026-12-31",
    text: "封面点击率首次超过 10%",
    target: "",
  });
  /* date + space, other separators, '*' bullets are fine */
  assert.deepEqual(m.parseHappyLine("* 2026-12-30 第一期剪完"), {
    date: "2026-12-30",
    text: "第一期剪完",
    target: "",
  });
  assert.deepEqual(m.parseHappyLine("- 2026-12-29：晚霞很好看"), {
    date: "2026-12-29",
    text: "晚霞很好看",
    target: "",
  });
  /* no date → kept as plain text */
  assert.deepEqual(m.parseHappyLine("- 今天终于开口录了第一条"), {
    date: "",
    text: "今天终于开口录了第一条",
    target: "",
  });
  /* trailing goal link → target, text keeps the rest */
  assert.deepEqual(
    m.parseHappyLine("- 2026-12-31 · 录制流程跑通 · [[2026-12 新建栏目：有点东西]]"),
    {
      date: "2026-12-31",
      text: "录制流程跑通",
      target: "2026-12 新建栏目：有点东西",
    }
  );
  assert.deepEqual(m.parseHappyLine("- 2026-12-31 · 跑通 [[06-短期目标/2026-12 目标.md|别名]]"), {
    date: "2026-12-31",
    text: "跑通",
    target: "06-短期目标/2026-12 目标.md",
  });
  assert.deepEqual(m.parseHappyLine("- 只挂了链接 [[某个目标]]"), {
    date: "",
    text: "只挂了链接",
    target: "某个目标",
  });
  /* link in the middle is just text */
  assert.deepEqual(m.parseHappyLine("- 2026-12-31 · 提到 [[某目标]] 但没挂上"), {
    date: "2026-12-31",
    text: "提到 [[某目标]] 但没挂上",
    target: "",
  });
  /* non-entries */
  assert.equal(m.parseHappyLine("# 庆祝一下"), null);
  assert.equal(m.parseHappyLine("随便一段话"), null);
  assert.equal(m.parseHappyLine("- [ ] 这是任务不是庆祝的事"), null);
  assert.equal(m.parseHappyLine("-   "), null);
  assert.equal(m.parseHappyLine("- 2026-12-31 · [[只剩链接]]"), null);

  assert.equal(
    m.formatHappyLine({ date: "2026-12-31", text: "  封面点击率超过   10% " }),
    "- 2026-12-31 · 封面点击率超过 10%"
  );
  assert.equal(m.formatHappyLine({ date: "", text: "没有日期" }), "- 没有日期");
  assert.equal(m.formatHappyLine({ date: "不是日期", text: "x" }), "- x");
  assert.equal(
    m.formatHappyLine({
      date: "2026-12-31",
      text: "录制流程跑通",
      target: "2026-12 新建栏目：有点东西",
    }),
    "- 2026-12-31 · 录制流程跑通 · [[2026-12 新建栏目：有点东西]]"
  );
  assert.equal(
    m.formatHappyLine({ date: "2026-12-31", text: "x", target: "[[某个目标]]" }),
    "- 2026-12-31 · x · [[某个目标]]"
  );
});

test("goalKeyFromLink / happyEntriesForGoal", () => {
  assert.equal(m.goalKeyFromLink("2026-12 新建栏目：有点东西"), "2026-12 新建栏目：有点东西");
  assert.equal(m.goalKeyFromLink("06-短期目标/2026-12 新建栏目.md"), "2026-12 新建栏目");
  assert.equal(m.goalKeyFromLink("2026-12 目标#里程碑"), "2026-12 目标");
  assert.equal(m.goalKeyFromLink("[[2026-12 目标|别名]]"), "2026-12 目标");

  const entries = [
    { date: "2026-12-31", text: "b", target: "2026-12 目标" },
    { date: "2026-12-30", text: "a", target: "06-短期目标/2026-12 目标.md" },
    { date: "2026-12-31", text: "c", target: "别的目标" },
    { date: "2026-12-29", text: "d", target: "" },
  ];
  const goal = { path: "06-短期目标/2026-12 目标.md", title: "2026-12 目标" };
  assert.deepEqual(
    m.happyEntriesForGoal(entries, goal).map((e) => e.text),
    ["b", "a"]
  );
  assert.deepEqual(m.happyEntriesForGoal(entries, null), []);
  assert.deepEqual(m.happyEntriesForGoal(entries, { path: "", title: "" }), []);
});

test("buildHappyGroups: known goals → missing links → 随手记", () => {
  const goals = [
    { path: "06-短期目标/2026-12 目标A.md", title: "2026-12 目标A" },
    { path: "06-短期目标/2026-12 目标B.md", title: "2026-12 目标B" },
    { path: "06-短期目标/2026-12 目标C.md", title: "2026-12 目标C" },
  ];
  const entries = [
    { date: "2026-12-29", text: "随手一", target: "" },
    { date: "2026-12-31", text: "B 的事", target: "2026-12 目标B" },
    { date: "2026-12-30", text: "A 的事 1", target: "2026-12 目标A" },
    { date: "2026-12-28", text: "找不到目标的事", target: "2026-11 已删目标" },
    { date: "2026-12-31", text: "A 的事 2", target: "06-短期目标/2026-12 目标A.md" },
  ];
  const groups = m.buildHappyGroups(entries, goals);
  assert.deepEqual(
    groups.map((g) => g.key),
    ["2026-12 目标A", "2026-12 目标B", "2026-11 已删目标", m.LOOSE_KEY]
  );
  assert.deepEqual(
    groups[0].entries.map((e) => e.text),
    ["A 的事 2", "A 的事 1"]
  );
  assert.equal(groups[0].goal.title, "2026-12 目标A");
  assert.equal(groups[1].entries[0].text, "B 的事");
  assert.equal(groups[2].missing, true);
  assert.equal(groups[2].goal, null);
  assert.equal(groups[3].loose, true);
  assert.equal(groups[3].title, "随手记");
  /* goal with no entries is omitted from the list */
  assert.ok(!groups.some((g) => g.key === "2026-12 目标C"));

  /* empty log → no groups; loose only when needed */
  assert.deepEqual(m.buildHappyGroups([], goals), []);
  const onlyLoose = m.buildHappyGroups([{ date: "", text: "x", target: "" }], goals);
  assert.equal(onlyLoose.length, 1);
  assert.equal(onlyLoose[0].key, m.LOOSE_KEY);
});

test("goalColorVar: stable, from the theme palette", () => {
  assert.equal(m.goalColorVar("abc"), m.goalColorVar("abc"));
  assert.match(m.goalColorVar("abc"), /^--color-(blue|cyan|green|orange|purple|pink|red|yellow)$/);
  assert.match(m.goalColorVar(""), /^--color-/);
});

test("extractHappyEntries + sortHappyEntries", () => {
  const content = [
    "# 庆祝一下",
    "",
    "已经发生、值得庆祝的瞬间，一行一件。",
    "",
    "- 2026-12-28 · 第一件",
    "- 2026-12-30 · 第二件",
    "- 2026-12-30 · 第三件（同一天后写的）",
    "- 没写日期的",
    "",
  ].join("\n");
  const entries = m.extractHappyEntries(content);
  assert.equal(entries.length, 4);
  assert.equal(entries[0].line, 4);
  assert.equal(entries[0].raw, "- 2026-12-28 · 第一件");
  assert.equal(entries[3].date, "");

  const sorted = m.sortHappyEntries(entries);
  assert.deepEqual(
    sorted.map((e) => e.text),
    ["第三件（同一天后写的）", "第二件", "第一件", "没写日期的"]
  );
  /* original array untouched */
  assert.equal(entries[0].text, "第一件");
});

test("appendHappyEntry: skeleton, repeat appends, CRLF, blank content", () => {
  const skeleton = m.buildHappySkeleton();
  const first = m.appendHappyEntry(skeleton, { date: "2026-12-31", text: "第一件" });
  assert.equal(
    first,
    "# 庆祝一下\n\n已经发生、值得庆祝的瞬间，一行一件。\n\n- 2026-12-31 · 第一件\n"
  );
  const second = m.appendHappyEntry(first, { date: "2026-12-31", text: "第二件" });
  assert.equal(
    second,
    "# 庆祝一下\n\n已经发生、值得庆祝的瞬间，一行一件。\n\n- 2026-12-31 · 第一件\n- 2026-12-31 · 第二件\n"
  );
  assert.equal(m.appendHappyEntry("", { date: "2026-12-31", text: "空文件" }), "- 2026-12-31 · 空文件\n");
  assert.equal(
    m.appendHappyEntry("# 标题\r\n\r\n- 2026-12-30 · 旧\r\n", { date: "2026-12-31", text: "新" }),
    "# 标题\r\n\r\n- 2026-12-30 · 旧\r\n- 2026-12-31 · 新\r\n"
  );
});

test("replaceLineRef / removeLineRef: happy entries", () => {
  const content = "# 庆祝一下\n\n- 2026-12-30 · 旧文字\n- 2026-12-31 · 另一条\n";
  const entries = m.extractHappyEntries(content);
  const changed = m.replaceLineRef(content, entries[0], () =>
    m.formatHappyLine({ date: "2026-12-30", text: "改过的文字" })
  );
  assert.ok(changed.changed);
  assert.ok(changed.content.includes("- 2026-12-30 · 改过的文字\n- 2026-12-31 · 另一条\n"));

  const removed = m.removeLineRef(changed.content, { line: entries[0].line, raw: "- 2026-12-30 · 改过的文字" });
  assert.equal(removed.content, "# 庆祝一下\n\n- 2026-12-31 · 另一条\n");

  /* stale line number but unique raw still resolves; ambiguous raw conflicts */
  const byRaw = m.removeLineRef(content, { line: 0, raw: "- 2026-12-31 · 另一条" });
  assert.ok(!byRaw.content.includes("另一条"));
  assert.throws(
    () => m.removeLineRef("- 重复\n- 重复\n", { line: 0, raw: "nope" }),
    /target line not found/
  );
});

test("splitGoalTitle / renamedGoalTitle keep the month prefix", () => {
  assert.deepEqual(m.splitGoalTitle("2027-01 2026年春节前的目标"), {
    prefix: "2027-01",
    name: "2026年春节前的目标",
  });
  assert.deepEqual(m.splitGoalTitle("2027-01 2026年春节前的目标.md"), {
    prefix: "2027-01",
    name: "2026年春节前的目标",
  });
  assert.deepEqual(m.splitGoalTitle("手动建的目标"), { prefix: "", name: "手动建的目标" });
  assert.equal(m.renamedGoalTitle("2027-01 旧目标", "新目标"), "2027-01 新目标");
  assert.equal(m.renamedGoalTitle("2027-01 旧目标", "2027-01 新目标"), "2027-01 新目标");
  assert.equal(m.renamedGoalTitle("旧目标", "新:目标?"), "新目标");
  assert.equal(m.renamedGoalTitle("2027-01 旧目标", "   "), "");
});

test("setGoalFields edits only 截止 and 完成标准", () => {
  const src = [
    "---",
    "类型: 短期目标",
    "状态: 进行中",
    '开始: "2026-12-31"',
    "截止: 2027-02-01",
    "---",
    "",
    "**完成标准**：旧标准",
    "",
    "## 里程碑",
    "",
    "- [ ] M1 · 2027-01-20 · 节点",
    "",
  ].join("\n");
  const out = m.setGoalFields(src, { deadline: "2027-03-15", standard: " 新   标准 " });
  assert.equal(
    out,
    [
      "---",
      "类型: 短期目标",
      "状态: 进行中",
      '开始: "2026-12-31"',
      "截止: 2027-03-15",
      "---",
      "",
      "**完成标准**：新 标准",
      "",
      "## 里程碑",
      "",
      "- [ ] M1 · 2027-01-20 · 节点",
      "",
    ].join("\n")
  );
  /* clearing both keeps keys/lines but empties values */
  const cleared = m.setGoalFields(src, { deadline: "", standard: "" });
  assert.ok(cleared.includes("截止:\n"));
  assert.ok(cleared.includes("**完成标准**：\n"));
  /* invalid deadline falls back to empty */
  const bad = m.setGoalFields(src, { deadline: "2027/02/01", standard: "x" });
  assert.ok(bad.includes("截止:\n"));
  /* missing 截止 line is added inside frontmatter; missing 完成标准 added after it */
  const bare = "---\n类型: 短期目标\n状态: 进行中\n---\n\n## 里程碑\n";
  const filled = m.setGoalFields(bare, { deadline: "2027-02-02", standard: "标准" });
  assert.equal(
    filled,
    "---\n类型: 短期目标\n状态: 进行中\n截止: 2027-02-02\n---\n\n**完成标准**：标准\n\n## 里程碑\n"
  );
  /* CRLF preserved */
  const crlf = src.replace(/\n/g, "\r\n");
  assert.ok(m.setGoalFields(crlf, { deadline: "2027-04-01", standard: "x" }).includes("\r\n截止: 2027-04-01\r\n"));
});

test("updateGoalInIndex rewrites link + deadline in place", () => {
  const idx = [
    "# 短期目标",
    "",
    "## 进行中",
    "",
    "- [[2027-01 旧目标]] · 截止 2027-02-01",
    "- [[2027-01 别的目标]] · 截止 2027-05-01",
    "",
    "## 已归档",
    "",
  ].join("\n");
  const renamed = m.updateGoalInIndex(idx, "2027-01 旧目标", "2027-01 新目标", "2027-03-15");
  assert.ok(renamed.includes("- [[2027-01 新目标]] · 截止 2027-03-15\n"));
  assert.ok(renamed.includes("- [[2027-01 别的目标]] · 截止 2027-05-01\n"));
  assert.ok(!renamed.includes("旧目标"));

  /* deadline cleared → suffix removed; works when Obsidian already updated the link */
  const alreadyRenamed = idx.replace("2027-01 旧目标", "2027-01 新目标");
  const cleared = m.updateGoalInIndex(alreadyRenamed, "2027-01 旧目标", "2027-01 新目标", "");
  assert.ok(cleared.includes("- [[2027-01 新目标]]\n"));

  /* no matching link → untouched */
  assert.equal(m.updateGoalInIndex(idx, "不存在", "新", "2027-01-01"), idx);
  /* multi-link line is left alone */
  const multi = "- [[2027-01 旧目标]] [[其他]]\n";
  assert.equal(m.updateGoalInIndex(multi, "2027-01 旧目标", "2027-01 新目标", ""), multi);
});
