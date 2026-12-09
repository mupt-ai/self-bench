// The five steps of the "How it works" animation. Each step builds its markup once and then
// draws any moment of itself from its own clock, so render(t) is the same picture every time.

const clamp = (v) => Math.max(0, Math.min(1, v));
const ease = (v) => 1 - (1 - clamp(v)) ** 3;
const seg = (t, from, to) => ease((t - from) / (to - from));
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const ICONS = {
  check: '<path d="M20 6 9 17l-5-5"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M16 13H8"/><path d="M16 17H8"/>',
  folder:
    '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  merge:
    '<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/>',
  commit:
    '<circle cx="12" cy="12" r="3"/><path d="M3 12h6"/><path d="M15 12h6"/>',
  chevron: '<path d="m9 18 6-6-6-6"/>',
  loader: '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>',
};
const icon = (name, style = "") =>
  `<svg class="i" viewBox="0 0 24 24" style="${style}">${ICONS[name]}</svg>`;

/** Fades an element in, rising a few pixels. */
function show(el, p, rise = 6) {
  el.style.opacity = p;
  el.style.transform = p < 1 ? `translateY(${(1 - p) * rise}px)` : "";
}

/** Queued, running, or passed: told apart by icon and word, not by colour alone. */
function status(el, state, t) {
  if (el.dataset.state === state && state !== "running") return;
  el.dataset.state = state;
  const spin = `transform: rotate(${(t * 400) % 360}deg)`;
  el.innerHTML =
    state === "queued"
      ? '<span class="faint">Queued</span>'
      : state === "running"
        ? `<span style="display:flex;align-items:center;gap:6px;color:var(--check)">${icon("loader", `width:14px;height:14px;${spin}`)}Running</span>`
        : `<span style="display:flex;align-items:center;gap:6px;color:var(--brand)">${icon("check", "width:14px;height:14px")}<span style="color:var(--foreground)">Passed</span></span>`;
}

// Settings and scores are earendil-works/pi's release on selfbench.dev.
const VENDORS = {
  openai: ["OpenAI", "#0f9f7a"],
  anthropic: ["Anthropic", "#d4714e"],
  "z-ai": ["Z.ai", "#8b5cf6"],
  moonshotai: ["Moonshot AI", "#c0457a"],
};
const SETTINGS = [
  ["GPT-6 Sol", "openai", "Codex", "High", 39, 0.85],
  ["Claude Opus 5.5", "anthropic", "Claude Code", "High", 39, 1.12],
  ["GPT-6.1 Sol", "openai", "Codex", "Low", 38, 0.32],
  ["GPT-6.1 Sol", "openai", "Codex", "High", 38, 0.5],
  ["GPT-6 Sol", "openai", "Codex", "Low", 37, 0.39],
  ["Claude Opus 5.5", "anthropic", "Claude Code", "Low", 36, 0.46],
  ["GLM 5.3", "z-ai", "Pi", "High", 36, 1.06],
  ["Kimi K3", "moonshotai", "Pi", "High", 34, 0.99],
  ["GPT-6 Luna", "openai", "Codex", "High", 32, 0.025],
  ["GPT-6 Luna", "openai", "Codex", "Low", 25, 0.022],
].map(([name, vendor, harness, reasoning, solved, cost]) => ({
  name,
  vendor,
  harness,
  reasoning,
  solved,
  cost,
  accuracy: (solved / 45) * 100,
}));
const TASKS = 45;

let seed = 7;
const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

const steps = [];
const step = (definition) => steps.push(definition);

step({
  tab: "Merged PR",
  title: "Start from Your Merged Pull Requests",
  caption:
    "Every merged PR is a candidate task, with a real request and a real implementation.",
  duration: 5,
  build() {
    const prs = [
      [482, "Retry failed webhook deliveries", 142, 18, "2 days ago"],
      [479, "Add pagination to the audit log API", 96, 12, "3 days ago"],
      [476, "Support custom domains for previews", 210, 41, "4 days ago"],
      [471, "Cache resolved feature flags per request", 64, 23, "5 days ago"],
      [468, "Stream build logs over SSE", 188, 35, "1 week ago"],
      [463, "Rate-limit password reset emails", 52, 8, "1 week ago"],
      [459, "Fix timezone drift in usage reports", 31, 19, "1 week ago"],
      [455, "Export invoices as CSV", 120, 4, "2 weeks ago"],
    ];
    const files = [
      ["src/webhooks/deliver.ts", 88, 12],
      ["src/webhooks/retry.ts", 41, 0],
      ["src/db/delivery-log.ts", 9, 6],
      ["drizzle/0042_delivery_attempts.sql", 4, 0],
    ];
    return `
      <div style="display:flex;gap:24px;align-items:flex-start">
        <table style="width:660px">
          <thead><tr><th>Pull Request</th><th style="width:120px">Changes</th><th style="width:110px">Merged</th></tr></thead>
          <tbody>${prs
            .map(
              ([n, title, add, del, when], i) => `
            <tr class="pr ${i === 0 ? "first" : ""}">
              <td><span style="display:flex;align-items:center;gap:10px">${icon("merge", "width:14px;height:14px;color:var(--faint)")}<span class="t">${title}</span><span class="faint num">#${n}</span></span></td>
              <td class="num"><span style="color:var(--brand)">+${add}</span> <span class="faint">−${del}</span></td>
              <td class="muted" style="font-size:13px">${when}</td>
            </tr>`,
            )
            .join("")}</tbody>
        </table>
        <div class="panel detail" style="flex:1">
          <div class="panel-head"><span>Retry failed webhook deliveries</span><span class="chip num">#482</span></div>
          <div style="padding:16px">
            <div class="label">Request</div>
            <p class="muted" style="font-size:13px;line-height:20px;margin-top:6px">Deliveries that time out are dropped today. Retry them with exponential backoff, and record each attempt on the delivery log.</p>
            <div class="label" style="margin:18px 0 4px">Files Changed</div>
            ${files
              .map(
                ([path, add, del]) => `
              <div class="file" style="display:flex;justify-content:space-between;align-items:center;height:30px;border-top:1px solid var(--border)">
                <span class="mono muted" style="font-size:12px">${path}</span>
                <span class="num" style="font-size:13px"><span style="color:var(--brand)">+${add}</span>${del ? ` <span class="faint">−${del}</span>` : ""}</span>
              </div>`,
              )
              .join("")}
          </div>
        </div>
      </div>`;
  },
  update(t, el) {
    const picked = seg(t, 1.3, 1.6);
    $$(".pr", el).forEach((row, i) => {
      const p = seg(t, 0.2 + i * 0.07, 0.55 + i * 0.07);
      row.style.opacity = i === 0 ? p : p * (1 - picked * 0.45);
      if (i === 0) {
        row.style.background = `rgb(237 237 237 / ${0.05 * picked})`;
        row.cells[0].style.boxShadow = `inset ${2 * picked}px 0 0 var(--brand)`;
        $(".t", row).style.fontWeight = picked > 0.5 ? 550 : 450;
      }
    });
    show($(".detail", el), seg(t, 1.5, 1.9));
    $$(".file", el).forEach((row, i) =>
      show(row, seg(t, 2.0 + i * 0.18, 2.35 + i * 0.18), 4),
    );
  },
});

step({
  tab: "Build Task",
  title: "Rebuild the Task from the Commit Before the Change",
  caption:
    "An authoring agent turns the PR into an instruction, hidden tests, and a reference solution.",
  duration: 5.5,
  build() {
    const commits = [
      ["7d02b4e", "Merge #482", "The Change"],
      ["a1c9e3f", "Fix flaky retry timer test", "Base"],
      ["e5b8710", "Bump drizzle-kit", ""],
      ["c3f01d2", "Document webhook signing", ""],
      ["9b41e07", "Add delivery log table", ""],
    ];
    const log = [
      "checkout a1c9e3f",
      "read PR #482 and its review",
      "write instruction.md",
      "write tests/webhooks.test.ts",
      "write solution/solve.sh",
      "write environment/Dockerfile",
    ];
    const task = [
      ["file", "instruction.md", "The PR's own request"],
      ["lock", "tests/", "Hidden from the agent"],
      ["folder", "solution/", "The reference solution"],
      ["folder", "environment/", "The repository at a1c9e3f"],
    ];
    const chevron = `<span class="faint" style="align-self:center">${icon("chevron")}</span>`;
    return `
      <div style="display:flex;gap:12px;height:290px">
        <div class="panel" style="flex:1">
          <div class="panel-head">Repository</div>
          ${commits
            .map(
              ([hash, message, chip], i) => `
            <div class="commit" style="display:flex;align-items:center;gap:10px;height:48px;padding:0 16px;border-bottom:1px solid var(--border)">
              ${icon("commit", "width:14px;height:14px;color:var(--faint)")}
              <span class="mono" style="font-size:12px">${hash}</span>
              <span class="muted" style="font-size:13px;flex:1">${message}</span>
              ${chip ? `<span class="chip c${i}">${chip}</span>` : ""}
            </div>`,
            )
            .join("")}
        </div>
        ${chevron}
        <div class="panel" style="flex:1.1">
          <div class="panel-head">Authoring Agent<span class="agent-status" style="font-size:12px;font-weight:450"></span></div>
          <div style="padding:12px 16px">
            ${log
              .map(
                (line) =>
                  `<div class="log mono" style="font-size:12px;line-height:28px"><span class="faint">›</span> <span class="muted">${line}</span></div>`,
              )
              .join("")}
            <div class="log" style="display:flex;align-items:center;gap:8px;font-size:13px;line-height:28px;margin-top:4px">${icon("check", "width:14px;height:14px;color:var(--brand)")}Tests fail at a1c9e3f and pass with the PR</div>
          </div>
        </div>
        ${chevron}
        <div class="panel" style="flex:1">
          <div class="panel-head">Task</div>
          ${task
            .map(
              ([kind, name, about]) => `
            <div class="part" style="display:flex;align-items:center;gap:12px;height:56px;padding:0 16px;border-bottom:1px solid var(--border)">
              <span class="faint">${icon(kind)}</span>
              <span><span class="mono" style="display:block;font-size:12.5px">${name}</span><span class="label">${about}</span></span>
            </div>`,
            )
            .join("")}
        </div>
      </div>`;
  },
  update(t, el) {
    const moved = seg(t, 0.7, 1.0);
    $$(".commit", el).forEach((row, i) => {
      show(row, seg(t, 0.15 + i * 0.06, 0.45 + i * 0.06), 4);
      const on = i === 0 ? 1 - moved : i === 1 ? moved : 0;
      row.style.background = `rgb(237 237 237 / ${0.05 * on})`;
      row.style.boxShadow = `inset ${2 * on}px 0 0 var(--brand)`;
      if (i === 0) row.style.opacity = 1 - moved * 0.55;
    });
    const logs = $$(".log", el);
    const times = [1.0, 1.4, 1.9, 2.4, 2.9, 3.3, 3.9];
    logs.forEach((line, i) => show(line, seg(t, times[i], times[i] + 0.25), 3));
    $$(".part", el).forEach((row, i) =>
      show(row, seg(t, times[i + 2], times[i + 2] + 0.3), 4),
    );
    const done = t >= 4.1;
    const statusEl = $(".agent-status", el);
    const spin = `transform: rotate(${(t * 400) % 360}deg)`;
    statusEl.innerHTML = done
      ? `<span style="display:flex;align-items:center;gap:6px;color:var(--brand)">${icon("check", "width:14px;height:14px")}<span class="muted">Done</span></span>`
      : t >= 0.9
        ? `<span style="display:flex;align-items:center;gap:6px;color:var(--check)">${icon("loader", `width:14px;height:14px;${spin}`)}<span class="muted">Writing</span></span>`
        : "";
  },
});

step({
  tab: "Verify",
  title: "Keep Only Tasks That Hold Up",
  caption: "Harbor runs each gate, then an independent agent reviews the task.",
  duration: 5.5,
  build() {
    const gates = [
      ["smoke", "The environment builds and runs", "41s"],
      ["nop", "Hidden tests fail with no solution", "1m 12s"],
      ["oracle", "Hidden tests pass with the PR's implementation", "1m 20s"],
      ["determinism", "They pass again on a rerun", "1m 18s"],
      ["review", "An independent agent accepts the task", "2m 03s"],
    ];
    return `
      <table>
        <thead><tr><th style="width:170px">Gate</th><th>Check</th><th style="width:110px">Time</th><th style="width:130px">Result</th></tr></thead>
        <tbody>${gates
          .map(
            ([gate, check, time], i) => `
          <tr class="gate ${i === 0 ? "first" : ""}" style="height:44px">
            <td class="mono" style="font-size:12.5px">${gate}</td>
            <td class="muted">${check}</td>
            <td class="num muted time" data-time="${time}"></td>
            <td class="result"></td>
          </tr>`,
          )
          .join("")}</tbody>
      </table>
      <div class="accepted" style="display:flex;align-items:center;gap:10px;margin-top:20px;border:1px solid rgb(142 230 189 / 0.4);background:rgb(142 230 189 / 0.1);border-radius:6px;padding:12px 14px">
        ${icon("check", "color:var(--brand)")}
        <span>Accepted: every gate passed. <span class="mono muted" style="font-size:12.5px">webhook-retry-backoff</span> joins your dataset.</span>
      </div>`;
  },
  update(t, el) {
    $$(".gate", el).forEach((row, i) => {
      show(row, seg(t, 0.15 + i * 0.06, 0.45 + i * 0.06), 4);
      const start = 0.6 + i * 0.6;
      const state =
        t < start ? "queued" : t < start + 0.5 ? "running" : "passed";
      status($(".result", row), state, t);
      const time = $(".time", row);
      time.textContent = state === "passed" ? time.dataset.time : "";
    });
    show($(".accepted", el), seg(t, 3.8, 4.15));
  },
});

step({
  tab: "Run Agents",
  title: "Run Every Setting on Every Task",
  caption:
    "Each model, harness, and reasoning setting attempts every task in a fresh sandbox, graded by the hidden tests.",
  duration: 6,
  build() {
    const difficulty = Array.from({ length: TASKS }, () => random());
    this.done = SETTINGS.map((setting) => {
      const order = difficulty
        .map((d, task) => ({ task, d: d + random() * 0.45 }))
        .sort((a, b) => a.d - b.d);
      const solved = new Set(
        order.slice(0, setting.solved).map(({ task }) => task),
      );
      return difficulty.map((_, task) => ({
        solved: solved.has(task),
        at: 0.6 + (task / (TASKS - 1)) * 3.1 + random() * 0.45,
      }));
    });
    const legend = (color, text, border = "") =>
      `<span style="display:flex;align-items:center;gap:6px"><i style="width:8px;height:12px;background:${color};${border}"></i>${text}</span>`;
    return `
      <table>
        <thead><tr><th style="width:200px">Model</th><th style="width:130px">Harness</th><th style="width:100px">Reasoning</th><th>Tasks</th><th style="width:90px;text-align:right">Solved</th></tr></thead>
        <tbody>${SETTINGS.map(
          (s, r) => `
          <tr class="setting ${r === 0 ? "first" : ""}">
            <td><span style="display:flex;align-items:center;gap:8px"><span class="dot" style="background:${VENDORS[s.vendor][1]}"></span>${s.name}</span></td>
            <td class="muted">${s.harness}</td>
            <td class="muted">${s.reasoning}</td>
            <td><span style="display:flex;gap:2px">${this.done[r].map(() => '<i class="cell" style="width:9px;height:14px"></i>').join("")}</span></td>
            <td class="num solved" style="text-align:right"></td>
          </tr>`,
        ).join("")}</tbody>
      </table>
      <div class="label" style="display:flex;gap:18px;margin-top:12px">
        ${legend("var(--brand)", "Solved")}${legend("rgb(237 237 237 / 0.2)", "Failed")}${legend("var(--muted)", "Pending", "box-shadow:inset 0 0 0 1px var(--border)")}
      </div>`;
  },
  update(t, el) {
    $$(".setting", el).forEach((row, r) => {
      show(row, seg(t, 0.15 + r * 0.04, 0.45 + r * 0.04), 4);
      let solved = 0;
      $$(".cell", row).forEach((cell, task) => {
        const { solved: ok, at } = this.done[r][task];
        if (t < at) {
          cell.style.background = "var(--muted)";
          cell.style.boxShadow = "inset 0 0 0 1px var(--border)";
          return;
        }
        cell.style.boxShadow = "";
        cell.style.background = ok ? "var(--brand)" : "rgb(237 237 237 / 0.2)";
        if (ok) solved += 1;
      });
      $(".solved", row).innerHTML =
        `${solved} <span class="faint">/ ${TASKS}</span>`;
    });
  },
});

step({
  tab: "Compare",
  title: "Find the Best Model for Your Repo",
  caption:
    "The Pareto frontier joins the settings that nothing else beats on both accuracy and cost.",
  duration: 7,
  build() {
    const W = 1134;
    const H = 360;
    const m = { left: 56, right: 28, top: 20, bottom: 40 };
    const lo = Math.log(0.017);
    const hi = Math.log(2.2);
    const x = (cost) =>
      m.left + ((Math.log(cost) - lo) / (hi - lo)) * (W - m.left - m.right);
    const y = (acc) =>
      m.top + ((92 - acc) / (92 - 48)) * (H - m.top - m.bottom);
    const grid = [50, 60, 70, 80, 90]
      .map(
        (v) =>
          `<line x1="${m.left}" x2="${W - m.right}" y1="${y(v)}" y2="${y(v)}" stroke="var(--border)"/><text x="${m.left - 12}" y="${y(v) + 4}" text-anchor="end">${v}%</text>`,
      )
      .join("");
    const ticks = [0.02, 0.05, 0.1, 0.2, 0.5, 1, 2]
      .map(
        (v) =>
          `<text x="${x(v)}" y="${H - m.bottom + 20}" text-anchor="middle">$${v.toFixed(2)}</text>`,
      )
      .join("");
    const frontier = SETTINGS.filter(
      (s) =>
        !SETTINGS.some(
          (o) =>
            o !== s &&
            o.cost <= s.cost &&
            o.accuracy >= s.accuracy &&
            (o.cost < s.cost || o.accuracy > s.accuracy),
        ),
    ).sort((a, b) => a.cost - b.cost);
    const path = frontier
      .map((s, i) => `${i ? "L" : "M"}${x(s.cost)},${y(s.accuracy)}`)
      .join(" ");
    const labels = {
      0: [10, -10, "start"],
      1: [10, 5, "start"],
      2: [-12, -12, "end"],
      3: [0, -14, "middle"],
    };
    const order = [...SETTINGS].sort((a, b) => a.cost - b.cost);
    this.pick = SETTINGS[2];
    this.tip = {
      left: x(this.pick.cost) - 40,
      top: y(this.pick.accuracy) + 56,
    };
    return `
      <div class="panel" style="position:relative">
        <div class="panel-head">Accuracy vs Cost per Task
          <span style="display:flex;gap:16px;font-size:12px;font-weight:450" class="muted">${Object.values(
            VENDORS,
          )
            .map(
              ([name, color]) =>
                `<span style="display:flex;align-items:center;gap:6px"><span class="dot" style="background:${color}"></span>${name}</span>`,
            )
            .join("")}</span>
        </div>
        <svg width="${W}" height="${H}" style="display:block;font-family:var(--sans);font-size:11px;fill:var(--faint)">
          ${grid}${ticks}
          <text x="${W - m.right}" y="${H - 4}" text-anchor="end">Cost per Task (Log Scale)</text>
          <text transform="translate(14 ${(H - m.bottom + m.top) / 2}) rotate(-90)" text-anchor="middle">Accuracy</text>
          <path class="frontier" d="${path}" fill="none" stroke="var(--brand)" stroke-opacity="0.7" stroke-width="1.5" pathLength="1" stroke-dasharray="1 1"/>
          ${order
            .map((s) => {
              const color = VENDORS[s.vendor][1];
              const on = frontier.includes(s);
              return `<circle class="point" data-cost="${s.cost}" cx="${x(s.cost)}" cy="${y(s.accuracy)}" r="5" fill="${on ? color : "var(--card)"}" stroke="${color}" stroke-width="2"/>`;
            })
            .join("")}
          ${frontier
            .map((s, i) => {
              const [dx, dy, anchor] = labels[i];
              return `<text class="flabel" x="${x(s.cost) + dx}" y="${y(s.accuracy) + dy}" text-anchor="${anchor}" style="font-size:12px;fill:var(--muted-fg)">${s.name} <tspan style="fill:var(--faint)">${s.reasoning}</tspan></text>`;
            })
            .join("")}
        </svg>
        <div class="tip" style="position:absolute;left:${this.tip.left}px;top:${this.tip.top + 44}px;width:200px;border:1px solid var(--border);background:var(--popover);border-radius:8px;padding:12px;font-size:12px;box-shadow:0 10px 15px -3px rgb(0 0 0 / 0.4)">
          <div style="font-size:13px;font-weight:550">${this.pick.name}</div>
          <div class="faint" style="margin-top:2px">${this.pick.harness} · ${this.pick.reasoning}</div>
          <div style="display:flex;justify-content:space-between;margin-top:10px"><span class="faint">Accuracy</span><span class="num">${this.pick.accuracy.toFixed(1)}%</span></div>
          <div style="display:flex;justify-content:space-between;margin-top:4px"><span class="faint">Cost / Task</span><span class="num">$${this.pick.cost.toFixed(2)}</span></div>
        </div>
      </div>`;
  },
  update(t, el) {
    show($(".panel", el), seg(t, 0.1, 0.4), 4);
    $$(".point", el).forEach((point, i) => {
      const p = seg(t, 0.5 + i * 0.12, 0.8 + i * 0.12);
      point.style.opacity = p;
      point.setAttribute("r", 5 * (0.4 + 0.6 * p));
    });
    $(".frontier", el).setAttribute("stroke-dashoffset", 1 - seg(t, 2.0, 3.2));
    $$(".flabel", el).forEach(
      (label, i) =>
        (label.style.opacity = seg(t, 2.4 + i * 0.2, 2.7 + i * 0.2)),
    );
    show($(".tip", el), seg(t, 3.9, 4.2), 4);
  },
});

const tabs = $("#tabs");
const underline = $("#underline");
const main = $("#steps");
steps.forEach((s, i) => {
  const tab = document.createElement("span");
  tab.innerHTML = `<b class="num">${i + 1}</b>${s.tab}`;
  tabs.insertBefore(tab, underline);
  s.tabEl = tab;
  s.el = document.createElement("section");
  s.el.innerHTML = `<h1>${s.title}</h1>${s.build()}`;
  main.append(s.el);
});

const total = steps.reduce((sum, s) => sum + s.duration, 0);

/** Draws the animation at `time` seconds. */
window.render = (time) => {
  let start = 0;
  let index = 0;
  while (time >= start + steps[index].duration && index < steps.length - 1) {
    start += steps[index].duration;
    index += 1;
  }
  const current = steps[index];
  const t = time - start;
  steps.forEach((s, i) => {
    s.el.style.display = i === index ? "" : "none";
    s.tabEl.className = i === index ? "on" : "";
  });
  const fade = Math.min(
    seg(t, 0, 0.35),
    1 - seg(t, current.duration - 0.3, current.duration),
  );
  current.el.style.opacity = fade;
  current.update(t, current.el);

  // The underline slides from the previous tab; the last step hands back to the first.
  const from = steps[(index + steps.length - 1) % steps.length].tabEl;
  const to = current.tabEl;
  const p = index === 0 ? 1 : seg(t, 0, 0.4);
  const left = from.offsetLeft + (to.offsetLeft - from.offsetLeft) * p;
  const width = from.offsetWidth + (to.offsetWidth - from.offsetWidth) * p;
  underline.style.left = `${left}px`;
  underline.style.width = `${width}px`;

  $("#caption").textContent = current.caption;
  $("#caption").style.opacity = fade;
  $("#progress").style.width = `${clamp(t / current.duration) * 100}%`;
  $("#count").textContent = `${index + 1} / ${steps.length}`;
};
window.duration = total;
window.render(0);
