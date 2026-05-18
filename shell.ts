import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { COMMANDS, commandById } from "./commands";

const WIDTH = 46;
const INNER = WIDTH - 2;
const PREVIEW_LINES = 3;
const INTERACT_LINES = 5;

const RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const BOLD = "\x1b[1m";
const REVERSE = "\x1b[7m";
const YELLOW = "\x1b[33m";
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";

type Mode =
  | "picker"
  | "rename-workspace"
  | "add-command"
  | "run-command"
  | "edit-run-command"
  | "task-screen"
  | "workspace";
type WorkspaceFocus = "history" | "interact";
type ProcessStatus = "running" | "finished" | "exited";

type ActiveTextbox = {
  id: string;
  label: string;
  value: string;
  password?: boolean;
};

type ProcessRun = {
  id: string;
  commandId: string;
  child?: ChildProcess;
  protocolIn?: NodeJS.WritableStream;
  rl?: Interface;
  title: string;
  progress: number;
  progressLabel: string;
  status: ProcessStatus;
  exitCode?: number;
  activeTextbox?: ActiveTextbox;
  outputLines: string[];
};

type Workspace = {
  id: string;
  name: string;
  processes: ProcessRun[];
};

const NEW_WORKSPACE_ROW = "__new_workspace__";
const ADD_PROCESS_ROW = "__add_process__";

let mode: Mode = "workspace";
let workspaces: Workspace[] = [];
let selectedIndex = 0;
let activeWorkspaceId: string | undefined;
let selectedProcessIndex = 0;
let workspaceFocus: WorkspaceFocus = "history";
let interactingProcessId: string | undefined;
let addCommandIndex = 0;
let addCommandQuery = "";
let runCommandBuffer = "";
let editRunSourceProcessId: string | undefined;
let taskScreenProcessId: string | undefined;
let taskScreenScrollOffset = 0;
let renameBuffer = "";
let exiting = false;

function defaultWorkspaceName(excludeId?: string): string {
  const used = new Set(
    workspaces.filter((w) => w.id !== excludeId).map((w) => w.name)
  );
  if (!used.has("workspace")) return "workspace";
  for (let i = 2; ; i++) {
    const name = `workspace-${i}`;
    if (!used.has(name)) return name;
  }
}

function createWorkspace(): Workspace {
  const ws: Workspace = {
    id: randomUUID(),
    name: defaultWorkspaceName(),
    processes: [],
  };
  workspaces.push(ws);
  return ws;
}

function visibleLength(s: string) {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

function pad(line: string, width = WIDTH) {
  const padLen = Math.max(0, width - visibleLength(line));
  return line + " ".repeat(padLen);
}

function termWidth() {
  return process.stdout.columns ?? 80;
}

function isReadableStream(value: unknown): value is NodeJS.ReadableStream {
  return !!value && typeof (value as NodeJS.ReadableStream).on === "function";
}

function isWritableStream(value: unknown): value is NodeJS.WritableStream {
  return !!value && typeof (value as NodeJS.WritableStream).write === "function";
}

function row(content: string) {
  console.log(`│ ${pad(content)} │`);
}

function boxTop(title: string) {
  const label = `─ ${title} `;
  const dashes = "─".repeat(Math.max(0, WIDTH + 2 - label.length));
  console.log(`╭${label}${dashes}╮`);
}

function boxBottom() {
  console.log(`╰${"─".repeat(WIDTH + 2)}╯`);
}

function modalTop(title: string, innerWidth: number) {
  const label = `─ ${title} `;
  const dashes = "─".repeat(Math.max(0, innerWidth + 2 - label.length));
  return `╭${label}${dashes}╮`;
}

function modalRow(content: string, innerWidth: number) {
  return `│ ${pad(content, innerWidth)} │`;
}

function modalBottom(innerWidth: number) {
  return `╰${"─".repeat(innerWidth + 2)}╯`;
}

function drawOverlay(lines: string[]) {
  const cols = termWidth();
  const rows = process.stdout.rows ?? 24;
  const overlayWidth = Math.max(1, ...lines.map((line) => visibleLength(line)));
  const startCol = Math.max(1, Math.floor((cols - overlayWidth) / 2) + 1);
  // Keep modals in the top half instead of vertically centered.
  const topHalfRows = Math.max(1, Math.floor(rows / 2));
  const startRow = Math.max(
    2,
    Math.floor((topHalfRows - lines.length) / 2) + 2
  );

  for (let i = 0; i < lines.length; i++) {
    process.stdout.write(`\x1b[${startRow + i};${startCol}H${lines[i]}`);
  }
}

function footer(hints: string) {
  console.log();
  console.log(`${DIM}${hints}${RESET}`);
}

function truncate(s: string, width: number) {
  const plain = s.replace(/\x1b\[[0-9;]*m/g, "");
  if (plain.length <= width) return s;
  return plain.slice(0, Math.max(0, width - 1)) + "…";
}

function activeWorkspace() {
  return workspaces.find((w) => w.id === activeWorkspaceId);
}

function interactingProcess(ws: Workspace) {
  return ws.processes.find((p) => p.id === interactingProcessId);
}

function taskScreenProcess(ws: Workspace) {
  return ws.processes.find((p) => p.id === taskScreenProcessId);
}

function selectedHistoryProcess(ws: Workspace) {
  const rows = processRows(ws);
  const rowId = rows[selectedProcessIndex];
  if (!rowId || rowId === ADD_PROCESS_ROW) return undefined;
  return ws.processes.find((p) => p.id === rowId);
}

function commandLineForProcess(run: ProcessRun) {
  if (isShellProcess(run)) {
    return run.commandId.slice("shell: ".length);
  }

  const cmd = commandById(run.commandId);
  if (cmd) return `bun run ${cmd.script}`;
  return run.commandId;
}

function pickerRows() {
  return [...workspaces.map((w) => w.id), NEW_WORKSPACE_ROW];
}

function processRows(ws: Workspace) {
  return [...ws.processes.map((p) => p.id), ADD_PROCESS_ROW];
}

function isShellProcess(run: ProcessRun) {
  return run.commandId.startsWith("shell: ");
}

function tokenizeWords(text: string) {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

function wordPrefixScore(words: string[], token: string) {
  let best: number | undefined;

  for (const word of words) {
    if (!word.startsWith(token)) continue;

    let score = 20;
    if (word === token) score += 14;
    score += Math.max(0, 8 - (word.length - token.length));
    best = Math.max(best ?? Number.NEGATIVE_INFINITY, score);
  }

  return best;
}

function filteredCommands() {
  const q = addCommandQuery.trim();
  if (!q) return COMMANDS;
  const tokens = tokenizeWords(q);
  if (tokens.length === 0) return COMMANDS;

  return COMMANDS.map((cmd, index) => {
    const titleWords = tokenizeWords(cmd.name);
    const descWords = tokenizeWords(cmd.description);

    let score = 0;
    for (const token of tokens) {
      const titleScore = wordPrefixScore(titleWords, token);
      const descScore = wordPrefixScore(descWords, token);
      const bestTokenScore = Math.max(titleScore ?? -1, descScore ?? -1);

      if (bestTokenScore < 0) return undefined;
      score += bestTokenScore;

      // Prefer matches in title over description when both are possible.
      if (titleScore !== undefined && (descScore === undefined || titleScore >= descScore)) {
        score += 6;
      }
    }

    return { cmd, index, score };
  })
    .filter((entry): entry is { cmd: (typeof COMMANDS)[number]; index: number; score: number } => !!entry)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.cmd);
}

function appendOutput(run: ProcessRun, text: string) {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trimEnd();
    if (trimmed) run.outputLines.push(trimmed);
  }
}

function workspacePickerStatus(ws: Workspace) {
  const running = ws.processes.filter((p) => p.status === "running").length;
  const done = ws.processes.filter((p) => p.status === "finished").length;

  if (ws.processes.length === 0) return `${DIM}empty${RESET}`;
  const parts: string[] = [];
  if (running) parts.push(`${CYAN}${running} run${RESET}`);
  if (done) parts.push(`${DIM}${done} done${RESET}`);
  return parts.join(" · ") || `${DIM}·${RESET}`;
}

function exitShell(code = 130) {
  if (exiting) return;
  exiting = true;

  process.stdin.setRawMode?.(false);

  for (const ws of workspaces) {
    for (const run of ws.processes) {
      run.rl?.close();
      if (run.child && !run.child.killed) {
        run.child.kill("SIGTERM");
      }
    }
  }

  process.exit(code);
}

function bar(v: number, width = 18) {
  const filled = Math.round(v * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

function processStatusBadge(run: ProcessRun) {
  if (run.status === "finished") return `${GREEN}done${RESET}`;
  if (run.status === "exited") return `${RED}exited${RESET}`;
  if (run.activeTextbox) return `${YELLOW}input${RESET}`;
  if (isShellProcess(run)) return `${CYAN}run${RESET}`;
  return `${CYAN}${Math.round(run.progress * 100)}%${RESET}`;
}

function buildPreviewLines(run: ProcessRun, maxLines: number, contentW: number) {
  const lines: string[] = [];

  if (run.activeTextbox) {
    const shown = run.activeTextbox.password
      ? "*".repeat(run.activeTextbox.value.length)
      : run.activeTextbox.value;
    lines.push(truncate(run.activeTextbox.label, contentW));
    lines.push(truncate(`> ${shown}`, contentW));
    lines.push(`${DIM}[enter submits]${RESET}`);
  } else if (isShellProcess(run)) {
    // Shell-command cards prioritize showing command output over progress text.
    if (run.outputLines.length > 0) {
      const tail = run.outputLines.slice(-maxLines);
      for (const o of tail) {
        lines.push(truncate(o, contentW));
      }
    } else if (run.status === "running") {
      lines.push(`${DIM}running…${RESET}`);
    } else if (run.status === "finished") {
      lines.push(`${GREEN}finished (${run.exitCode ?? 0})${RESET}`);
    } else {
      lines.push(`${RED}exited${RESET}`);
    }
  } else if (run.status === "running") {
    const barWidth = Math.max(8, Math.min(40, contentW - 8));
    lines.push(
      truncate(
        `${bar(run.progress, barWidth)} ${Math.round(run.progress * 100)}%`,
        contentW
      )
    );
    if (run.progressLabel) {
      lines.push(truncate(run.progressLabel, contentW));
    } else if (run.title) {
      lines.push(truncate(run.title, contentW));
    }
  } else if (run.status === "finished") {
    lines.push(truncate(run.title || "Finished", contentW));
    lines.push(`${GREEN}finished (${run.exitCode ?? 0})${RESET}`);
  } else {
    lines.push(truncate(run.title || "Exited", contentW));
    lines.push(`${RED}exited${RESET}`);
  }

  const room = maxLines - lines.length;
  if (room > 0 && !isShellProcess(run)) {
    const tail = run.outputLines.slice(-room);
    for (const o of tail) {
      lines.push(truncate(o, contentW));
    }
  }

  while (lines.length < maxLines) lines.push("");
  return lines.slice(0, maxLines);
}

function renderProcessBox(
  run: ProcessRun,
  opts: { historySelected: boolean; interacting: boolean }
) {
  const cmd = commandById(run.commandId);
  const maxLines = opts.interacting ? INTERACT_LINES : PREVIEW_LINES;

  const accent = opts.interacting ? CYAN : opts.historySelected ? BOLD : DIM;
  const marker = opts.interacting
    ? `${CYAN}◉${RESET}`
    : opts.historySelected
      ? `${REVERSE}>${RESET}`
      : " ";

  // total = "M " (2) + box
  const boxW = Math.max(20, termWidth() - 2);
  // inside box: "│ " (2) + content + " │" (2)
  const contentW = boxW - 4;

  const badge = processStatusBadge(run);
  const hints: string[] = [];
  if (opts.historySelected && !opts.interacting) {
    hints.push(`${DIM}[open:o]${RESET}`);
    if (run.status === "running") hints.push(`${DIM}[cancel:x]${RESET}`);
    if (run.status !== "running") hints.push(`${DIM}[edit:e]${RESET}`);
  }
  const topHints = hints.join(" ");
  const rawName = cmd?.name ?? run.commandId;
  const maxNameW = Math.max(
    8,
    boxW -
      (2 + 1 + visibleLength(badge) + (topHints ? 1 + visibleLength(topHints) : 0) + 1 + 1)
  );
  const name = truncate(rawName, maxNameW);
  // top: "┌ " (2) + name + " " + badge + [" " + hints] + " " + rule + "┐"
  const headVis =
    2 +
    visibleLength(name) +
    1 +
    visibleLength(badge) +
    (topHints ? 1 + visibleLength(topHints) : 0) +
    1;
  const ruleLen = Math.max(0, boxW - headVis - 1);

  console.log(
    `${marker} ${accent}┌ ${RESET}${name} ${badge}${topHints ? ` ${topHints}` : ""}${accent} ${"─".repeat(ruleLen)}┐${RESET}`
  );

  const preview = buildPreviewLines(run, maxLines, contentW);
  for (const line of preview) {
    console.log(`  ${accent}│${RESET} ${pad(line, contentW)} ${accent}│${RESET}`);
  }

  console.log(`  ${accent}└${"─".repeat(boxW - 2)}┘${RESET}`);
}

function renderPicker() {
  console.clear();

  boxTop("Workspaces");
  row(`${BOLD}${CYAN}NAME${RESET}              PROCESSES`);
  row("");

  const rows = pickerRows();

  for (let i = 0; i < rows.length; i++) {
    const selected = i === selectedIndex;
    const marker = selected ? `${REVERSE}>${RESET} ` : "  ";

    if (rows[i] === NEW_WORKSPACE_ROW) {
      const label = selected
        ? `${REVERSE}+ new workspace${RESET}`
        : `${DIM}+ new workspace${RESET}`;
      row(`${marker}${label}`);
      continue;
    }

    const ws = workspaces.find((w) => w.id === rows[i])!;
    const name = selected
      ? `${REVERSE}${ws.name.padEnd(18)}${RESET}`
      : `${DIM}${ws.name.padEnd(18)}${RESET}`;

    row(`${marker}${name}${workspacePickerStatus(ws)}`);
  }

  if (workspaces.length === 0) {
    row(`${DIM}no workspaces — select + new${RESET}`);
  }

  boxBottom();
  footer("↑/↓ navigate  enter open  n new  ctrl+c exit");
}

function renderRenameWorkspace() {
  const ws = activeWorkspace();
  console.clear();

  boxTop("Rename workspace");
  row("Name");
  row(`> ${renameBuffer}${REVERSE}█${RESET}`);
  boxBottom();
  footer("enter confirm  esc cancel");
}

function renderAddCommand() {
  const ws = activeWorkspace();
  if (!ws) return;

  // Draw the current workspace as backdrop, then overlay the add-process modal.
  renderWorkspace();

  const modalW = Math.min(82, Math.max(24, termWidth() - 8));
  const gapW = 2;
  const markerW = 2;
  const minDescColW = 8;
  const preferredNameColW = Math.min(28, Math.max(14, Math.floor(modalW * 0.38)));
  const maxNameColW = Math.max(8, modalW - markerW - gapW - minDescColW);
  const nameColW = Math.min(preferredNameColW, maxNameColW);
  const descColW = Math.max(minDescColW, modalW - markerW - nameColW - gapW);
  const matches = filteredCommands();
  if (matches.length === 0) addCommandIndex = 0;
  else addCommandIndex = Math.max(0, Math.min(addCommandIndex, matches.length - 1));
  const lines: string[] = [];

  lines.push(modalTop(`Add process · ${ws.name}`, modalW));
  const filterPrefix = "Filter: ";
  const filterValueW = Math.max(1, modalW - filterPrefix.length - 1);
  const filterValue = truncate(addCommandQuery, filterValueW);
  lines.push(
    modalRow(
      `${filterPrefix}${filterValue}${REVERSE} ${RESET}`,
      modalW
    )
  );
  lines.push(
    modalRow(
      `${DIM}${matches.length} match${matches.length === 1 ? "" : "es"}${RESET}`,
      modalW
    )
  );
  lines.push(modalRow("", modalW));
  lines.push(
    modalRow(
      `  ${BOLD}${CYAN}${pad("COMMAND", nameColW)}${RESET}${" ".repeat(gapW)}${pad(
        truncate("DESCRIPTION", descColW),
        descColW
      )}`,
      modalW
    )
  );
  lines.push(modalRow("", modalW));

  for (let i = 0; i < matches.length; i++) {
    const cmd = matches[i]!;
    const selected = i === addCommandIndex;
    const marker = selected ? `${REVERSE}>${RESET} ` : "  ";
    const rawName = truncate(cmd.name, nameColW);
    const name = selected
      ? `${REVERSE}${pad(rawName, nameColW)}${RESET}`
      : `${DIM}${pad(rawName, nameColW)}${RESET}`;
    const rawDesc = truncate(cmd.description, descColW);
    const desc = selected ? rawDesc : `${DIM}${rawDesc}${RESET}`;

    lines.push(modalRow(`${marker}${name}${" ".repeat(gapW)}${desc}`, modalW));
  }

  if (matches.length === 0) {
    lines.push(
      modalRow(`${DIM}  no commands match this filter${RESET}`, modalW)
    );
  }

  lines.push(modalRow("", modalW));
  lines.push(
    modalRow(
      `${DIM}type to filter  ↑/↓ navigate  enter run  esc cancel${RESET}`,
      modalW
    )
  );
  lines.push(modalBottom(modalW));

  drawOverlay(lines);
}

function renderRunCommand() {
  const ws = activeWorkspace();
  if (!ws) return;

  // Draw workspace backdrop and overlay command modal.
  renderWorkspace();

  const modalW = Math.min(82, Math.max(24, termWidth() - 8));
  const lines: string[] = [];
  const inputPrefix = "> ";
  const inputW = Math.max(1, modalW - inputPrefix.length);
  const shownInput = truncate(runCommandBuffer, inputW);

  lines.push(modalTop(`Run command · ${ws.name}`, modalW));
  lines.push(
    modalRow(
      `${DIM}Examples: ls -la   bun run test   git status${RESET}`,
      modalW
    )
  );
  lines.push(modalRow("", modalW));
  lines.push(modalRow("Command", modalW));
  lines.push(modalRow(`${inputPrefix}${shownInput}${REVERSE} ${RESET}`, modalW));
  lines.push(modalRow("", modalW));
  lines.push(
    modalRow(
      `${DIM}enter run  esc cancel  backspace delete${RESET}`,
      modalW
    )
  );
  lines.push(modalBottom(modalW));

  drawOverlay(lines);
}

function renderEditRunCommand() {
  const ws = activeWorkspace();
  if (!ws) return;

  renderWorkspace();

  const source = editRunSourceProcessId
    ? ws.processes.find((p) => p.id === editRunSourceProcessId)
    : undefined;
  const modalW = Math.min(82, Math.max(24, termWidth() - 8));
  const lines: string[] = [];
  const inputPrefix = "> ";
  const inputW = Math.max(1, modalW - inputPrefix.length);
  const shownInput = truncate(runCommandBuffer, inputW);
  const sourceName = source
    ? truncate(commandById(source.commandId)?.name ?? source.commandId, modalW)
    : "selected task";

  lines.push(modalTop(`Edit and rerun · ${ws.name}`, modalW));
  lines.push(
    modalRow(`${DIM}Source: ${sourceName}${RESET}`, modalW)
  );
  lines.push(modalRow("", modalW));
  lines.push(modalRow("Command", modalW));
  lines.push(modalRow(`${inputPrefix}${shownInput}${REVERSE} ${RESET}`, modalW));
  lines.push(modalRow("", modalW));
  lines.push(
    modalRow(
      `${DIM}enter rerun  esc cancel  backspace delete${RESET}`,
      modalW
    )
  );
  lines.push(modalBottom(modalW));

  drawOverlay(lines);
}

function renderTaskScreen() {
  const ws = activeWorkspace();
  if (!ws) return;

  const run = taskScreenProcess(ws);
  if (!run) {
    mode = "workspace";
    taskScreenProcessId = undefined;
    renderWorkspace();
    return;
  }

  console.clear();

  const cols = termWidth();
  const rows = process.stdout.rows ?? 24;
  const name = commandById(run.commandId)?.name ?? run.commandId;

  console.log(
    `${BOLD}${truncate(name, Math.max(8, cols - 12))}${RESET} ${processStatusBadge(run)}`
  );
  console.log(`${DIM}${truncate(run.title || "", cols)}${RESET}`);

  let headerLines = 2;
  if (run.activeTextbox) {
    const shown = run.activeTextbox.password
      ? "*".repeat(run.activeTextbox.value.length)
      : run.activeTextbox.value;
    console.log(truncate(run.activeTextbox.label, cols));
    console.log(truncate(`> ${shown}${REVERSE} ${RESET}`, cols));
    headerLines += 2;
  }

  console.log();
  headerLines += 1;

  const footerLines = 2;
  const outputHeight = Math.max(4, rows - headerLines - footerLines);
  const total = run.outputLines.length;
  const maxOffset = Math.max(0, total - outputHeight);
  taskScreenScrollOffset = Math.min(taskScreenScrollOffset, maxOffset);

  const start = Math.max(0, total - outputHeight - taskScreenScrollOffset);
  const visible = run.outputLines.slice(start, start + outputHeight);

  let printed = 0;
  if (visible.length === 0) {
    console.log(`${DIM}(no output yet)${RESET}`);
    printed++;
  } else {
    for (const line of visible) {
      console.log(truncate(line, cols));
      printed++;
    }
  }

  while (printed < outputHeight) {
    console.log("");
    printed++;
  }

  const end = Math.min(total, start + outputHeight);
  const range = total === 0 ? "0/0" : `${start + 1}-${end}/${total}`;
  const follow = taskScreenScrollOffset === 0 ? "tail" : `offset ${taskScreenScrollOffset}`;
  const inputHint =
    run.status === "running" && run.activeTextbox ? "  type to respond" : "";
  const cancelHint = run.status === "running" ? "  x cancel" : "";

  console.log();
  console.log(
    `${DIM}↑/↓ scroll  esc back${cancelHint}${inputHint}  ${range} (${follow})${RESET}`
  );
}

function renderWorkspace() {
  const ws = activeWorkspace();
  if (!ws) return;

  console.clear();

  const focusHint =
    workspaceFocus === "interact"
      ? `${CYAN}interacting${RESET}`
      : `${DIM}history${RESET}`;

  console.log(`${BOLD}${ws.name}${RESET}  ${focusHint}`);
  console.log();

  const rows = processRows(ws);

  for (let i = 0; i < rows.length; i++) {
    if (rows[i] === ADD_PROCESS_ROW) {
      const selected =
        workspaceFocus === "history" && i === selectedProcessIndex;
      const marker = selected ? `${REVERSE}>${RESET} ` : "  ";
      const label = selected
        ? `${REVERSE}+ add process${RESET}`
        : `${DIM}+ add process${RESET}`;
      console.log(`${marker}${label}`);
      console.log();
      continue;
    }

    const run = ws.processes.find((p) => p.id === rows[i])!;
    const historySelected =
      workspaceFocus === "history" && i === selectedProcessIndex;
    const interacting =
      workspaceFocus === "interact" && run.id === interactingProcessId;

    renderProcessBox(run, { historySelected, interacting });
    console.log();
  }

  if (ws.processes.length === 0) {
    console.log(`${DIM}  no processes — press n to add${RESET}`);
    console.log();
  }

  if (workspaceFocus === "interact") {
    footer("esc → history list  ctrl+c exit");
  } else {
    footer(
      "↑/↓ navigate  enter interact  o open screen  x cancel (running)  e edit+r (finished)  n add  c command  r rename  esc workspaces  ctrl+c exit"
    );
  }
}

function render() {
  switch (mode) {
    case "picker":
      renderPicker();
      break;
    case "rename-workspace":
      renderRenameWorkspace();
      break;
    case "add-command":
      renderAddCommand();
      break;
    case "run-command":
      renderRunCommand();
      break;
    case "edit-run-command":
      renderEditRunCommand();
      break;
    case "task-screen":
      renderTaskScreen();
      break;
    case "workspace":
      renderWorkspace();
      break;
  }
}

function startProcess(run: ProcessRun, script: string) {
  run.rl?.close();

  run.status = "running";
  run.title = "Starting…";
  run.progress = 0;
  run.progressLabel = "";
  run.activeTextbox = undefined;
  run.exitCode = undefined;
  run.outputLines = [];

  const child = spawn("bun", ["run", script], {
    stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
  });

  run.child = child;

  const protocolOut = child.stdio[3];
  const protocolIn = child.stdio[4];

  if (!isReadableStream(protocolOut) || !isWritableStream(protocolIn)) {
    throw new Error("missing protocol pipes");
  }
  run.protocolIn = protocolIn;

  child.stdout?.on("data", (chunk) => {
    appendOutput(run, chunk.toString());
    render();
  });

  child.stderr?.on("data", (chunk) => {
    appendOutput(run, chunk.toString());
    render();
  });

  run.rl = createInterface({
    input: protocolOut,
    crlfDelay: Infinity,
  });

  run.rl.on("line", (line) => {
    const event = JSON.parse(line);
    applyEvent(run, event);
    render();
  });

  child.on("exit", (code) => {
    if (run.status === "running") {
      run.status = "exited";
      run.title = "Exited";
      run.activeTextbox = undefined;
      run.exitCode = code ?? undefined;
      appendOutput(run, `process exited (${code ?? "?"})`);
    }
    render();
  });
}

function applyEvent(
  run: ProcessRun,
  event: {
    type: string;
    title?: string;
    value?: number;
    label?: string;
    id?: string;
    password?: boolean;
    message?: string;
    exitCode?: number;
    severity?: string;
    file?: string;
    line?: number;
  }
) {
  switch (event.type) {
    case "start":
      run.title = event.title ?? "";
      appendOutput(run, run.title);
      break;

    case "progress":
      run.progress = event.value ?? 0;
      run.progressLabel = event.label ?? "";
      break;

    case "input_request":
      run.activeTextbox = {
        id: event.id!,
        label: event.label ?? "",
        value: "",
        password: event.password,
      };
      break;

    case "log":
      run.title = event.message ?? "";
      appendOutput(run, run.title);
      break;

    case "diagnostic":
      appendOutput(
        run,
        `${event.severity}: ${event.file}:${event.line} ${event.message}`
      );
      break;

    case "done":
      run.title = `Done (${event.exitCode})`;
      run.progress = 1;
      run.status = "finished";
      run.exitCode = event.exitCode;
      run.activeTextbox = undefined;
      appendOutput(run, run.title);
      break;
  }
}

function addProcess(ws: Workspace, commandId: string) {
  const cmd = commandById(commandId);
  if (!cmd) return;

  const run: ProcessRun = {
    id: randomUUID(),
    commandId: cmd.id,
    title: "",
    progress: 0,
    progressLabel: "",
    status: "running",
    outputLines: [],
  };

  ws.processes.push(run);
  startProcess(run, cmd.script);

  const rows = processRows(ws);
  selectedProcessIndex = rows.indexOf(run.id);
  workspaceFocus = "history";
  interactingProcessId = undefined;
}

function addShellProcess(ws: Workspace, commandLine: string) {
  const run: ProcessRun = {
    id: randomUUID(),
    commandId: `shell: ${commandLine}`,
    title: commandLine,
    progress: 0,
    progressLabel: "Running shell command",
    status: "running",
    outputLines: [],
  };

  ws.processes.push(run);

  const child = spawn("sh", ["-lc", commandLine], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  run.child = child;
  appendOutput(run, `$ ${commandLine}`);

  child.stdout?.on("data", (chunk) => {
    appendOutput(run, chunk.toString());
    render();
  });

  child.stderr?.on("data", (chunk) => {
    appendOutput(run, chunk.toString());
    render();
  });

  child.on("error", (err) => {
    run.status = "exited";
    run.title = "Exited";
    run.progressLabel = "";
    appendOutput(run, `spawn error: ${err.message}`);
    render();
  });

  child.on("exit", (code) => {
    run.exitCode = code ?? undefined;
    if ((code ?? 1) === 0) {
      run.status = "finished";
      run.title = `Done (${code ?? 0})`;
      run.progress = 1;
      run.progressLabel = "";
      appendOutput(run, run.title);
    } else {
      run.status = "exited";
      run.title = "Exited";
      run.progressLabel = "";
      appendOutput(run, `process exited (${code ?? "?"})`);
    }
    render();
  });

  const rows = processRows(ws);
  selectedProcessIndex = rows.indexOf(run.id);
  workspaceFocus = "history";
  interactingProcessId = undefined;
}

function openWorkspace(ws: Workspace) {
  activeWorkspaceId = ws.id;
  mode = "workspace";
  workspaceFocus = "history";
  interactingProcessId = undefined;
  selectedProcessIndex = Math.max(0, processRows(ws).length - 1);
  render();
}

function createAndOpenWorkspace() {
  openWorkspace(createWorkspace());
}

function beginRenameWorkspace() {
  const ws = activeWorkspace();
  if (!ws) return;

  renameBuffer = ws.name;
  mode = "rename-workspace";
  render();
}

function confirmRenameWorkspace() {
  const ws = activeWorkspace();
  if (!ws) return;

  ws.name = renameBuffer.trim() || defaultWorkspaceName(ws.id);

  mode = "workspace";
  render();
}

function beginAddCommand() {
  mode = "add-command";
  addCommandQuery = "";
  addCommandIndex = 0;
  editRunSourceProcessId = undefined;
  render();
}

function beginRunCommand() {
  mode = "run-command";
  runCommandBuffer = "";
  editRunSourceProcessId = undefined;
  render();
}

function beginEditRunCommand(ws: Workspace) {
  const run = selectedHistoryProcess(ws);
  if (!run || run.status === "running") return;

  mode = "edit-run-command";
  editRunSourceProcessId = run.id;
  runCommandBuffer = commandLineForProcess(run);
  render();
}

function confirmAddCommand() {
  const ws = activeWorkspace();
  const cmd = filteredCommands()[addCommandIndex];
  if (!ws || !cmd) return;

  addProcess(ws, cmd.id);
  mode = "workspace";
  addCommandQuery = "";
  render();
}

function confirmRunCommand() {
  const ws = activeWorkspace();
  const commandLine = runCommandBuffer.trim();
  if (!ws || !commandLine) return;

  addShellProcess(ws, commandLine);
  mode = "workspace";
  runCommandBuffer = "";
  editRunSourceProcessId = undefined;
  render();
}

function confirmEditRunCommand() {
  const ws = activeWorkspace();
  const commandLine = runCommandBuffer.trim();
  if (!ws || !commandLine) return;

  addShellProcess(ws, commandLine);
  mode = "workspace";
  runCommandBuffer = "";
  editRunSourceProcessId = undefined;
  render();
}

function returnToPicker() {
  mode = "picker";
  activeWorkspaceId = undefined;
  workspaceFocus = "history";
  interactingProcessId = undefined;
  render();
}

function cancelSubScreen() {
  if (mode === "rename-workspace") {
    mode = "workspace";
    renameBuffer = "";
  } else if (mode === "add-command") {
    mode = "workspace";
    addCommandQuery = "";
  } else if (mode === "run-command") {
    mode = "workspace";
    runCommandBuffer = "";
    editRunSourceProcessId = undefined;
  } else if (mode === "edit-run-command") {
    mode = "workspace";
    runCommandBuffer = "";
    editRunSourceProcessId = undefined;
  }
  render();
}

function openTaskScreen(ws: Workspace) {
  const run = selectedHistoryProcess(ws);
  if (!run) return;

  taskScreenProcessId = run.id;
  taskScreenScrollOffset = 0;
  mode = "task-screen";
  render();
}

function closeTaskScreen() {
  mode = "workspace";
  taskScreenProcessId = undefined;
  taskScreenScrollOffset = 0;
  render();
}

function cancelProcess(run: ProcessRun) {
  if (run.status !== "running") return;

  appendOutput(run, "cancelling process (SIGTERM)...");
  run.activeTextbox = undefined;
  run.progressLabel = "Cancelling...";

  if (run.child && !run.child.killed) {
    run.child.kill("SIGTERM");
  } else {
    run.status = "exited";
    run.title = "Cancelled";
    appendOutput(run, "process cancelled");
  }
}

function cancelSelectedProcess(ws: Workspace) {
  const run = selectedHistoryProcess(ws);
  if (!run) return;
  cancelProcess(run);
  render();
}

function enterInteractMode(ws: Workspace) {
  const rows = processRows(ws);
  const rowId = rows[selectedProcessIndex];
  if (!rowId || rowId === ADD_PROCESS_ROW) return;

  const run = ws.processes.find((p) => p.id === rowId);
  if (!run) return;

  workspaceFocus = "interact";
  interactingProcessId = run.id;
  render();
}

function leaveInteractMode() {
  workspaceFocus = "history";
  interactingProcessId = undefined;
  render();
}

function movePickerSelection(delta: number) {
  const rows = pickerRows();
  selectedIndex = (selectedIndex + delta + rows.length) % rows.length;
  render();
}

function moveProcessSelection(delta: number) {
  const ws = activeWorkspace();
  if (!ws) return;

  const rows = processRows(ws);
  selectedProcessIndex =
    (selectedProcessIndex + delta + rows.length) % rows.length;
  render();
}

function forwardInputToProcess(run: ProcessRun, buf: Buffer) {
  if (!run.protocolIn || run.status !== "running") return;

  // ignore navigation escapes; only esc (handled above) leaves interact mode
  if (buf[0] === 27) return;

  const s = buf.toString("utf8");

  if (run.activeTextbox) {
    if (buf[0] === 13 || buf[0] === 10) {
      run.protocolIn.write(
        JSON.stringify({
          type: "response",
          id: run.activeTextbox.id,
          value: run.activeTextbox.value,
        }) + "\n"
      );
      run.activeTextbox = undefined;
      render();
      return;
    }

    if (buf[0] === 127) {
      run.activeTextbox.value = run.activeTextbox.value.slice(0, -1);
      render();
      return;
    }

    if (s >= " ") {
      run.activeTextbox.value += s;
      render();
    }

    return;
  }

  // No active prompt — still accept typing as raw input for future commands
  if (buf[0] === 13 || buf[0] === 10) {
    appendOutput(run, "[enter]");
    render();
    return;
  }

  if (buf[0] === 127) {
    appendOutput(run, "[backspace]");
    render();
    return;
  }

  if (s >= " " && s.length === 1) {
    appendOutput(run, s);
    render();
  }
}

function handlePickerKey(buf: Buffer) {
  const key = buf.toString("utf8");

  if (buf[0] === 3) {
    exitShell(130);
    return;
  }

  if (key === "n") {
    createAndOpenWorkspace();
    return;
  }

  if (key === "\x1b[A" || key === "k") {
    movePickerSelection(-1);
    return;
  }

  if (key === "\x1b[B" || key === "j") {
    movePickerSelection(1);
    return;
  }

  if (buf[0] !== 13 && buf[0] !== 10) return;

  const rows = pickerRows();
  const rowId = rows[selectedIndex];

  if (rowId === NEW_WORKSPACE_ROW) {
    createAndOpenWorkspace();
    return;
  }

  const ws = workspaces.find((w) => w.id === rowId);
  if (ws) openWorkspace(ws);
}

function handleRenameWorkspaceKey(buf: Buffer) {
  if (buf[0] === 3) {
    exitShell(130);
    return;
  }

  if (buf[0] === 27 && buf.length === 1) {
    cancelSubScreen();
    return;
  }

  if (buf[0] === 13 || buf[0] === 10) {
    confirmRenameWorkspace();
    return;
  }

  if (buf[0] === 127) {
    renameBuffer = renameBuffer.slice(0, -1);
    render();
    return;
  }

  const s = buf.toString("utf8");
  if (s >= " ") {
    renameBuffer += s;
    render();
  }
}

function handleAddCommandKey(buf: Buffer) {
  const key = buf.toString("utf8");
  const matches = filteredCommands();

  if (buf[0] === 3) {
    exitShell(130);
    return;
  }

  if (buf[0] === 27 && buf.length === 1) {
    cancelSubScreen();
    return;
  }

  if (key === "\x1b[A" || key === "k") {
    if (matches.length > 0) {
      addCommandIndex = (addCommandIndex - 1 + matches.length) % matches.length;
    }
    render();
    return;
  }

  if (key === "\x1b[B" || key === "j") {
    if (matches.length > 0) {
      addCommandIndex = (addCommandIndex + 1) % matches.length;
    }
    render();
    return;
  }

  if (buf[0] === 13 || buf[0] === 10) {
    confirmAddCommand();
    return;
  }

  if (buf[0] === 127) {
    addCommandQuery = addCommandQuery.slice(0, -1);
    addCommandIndex = 0;
    render();
    return;
  }

  if (/^[\x20-\x7e]+$/.test(key)) {
    addCommandQuery += key;
    addCommandIndex = 0;
    render();
  }
}

function handleRunCommandKey(buf: Buffer) {
  if (buf[0] === 3) {
    exitShell(130);
    return;
  }

  if (buf[0] === 27 && buf.length === 1) {
    cancelSubScreen();
    return;
  }

  if (buf[0] === 13 || buf[0] === 10) {
    confirmRunCommand();
    return;
  }

  if (buf[0] === 127) {
    runCommandBuffer = runCommandBuffer.slice(0, -1);
    render();
    return;
  }

  const key = buf.toString("utf8");
  if (/^[\x20-\x7e]+$/.test(key)) {
    runCommandBuffer += key;
    render();
  }
}

function handleEditRunCommandKey(buf: Buffer) {
  if (buf[0] === 3) {
    exitShell(130);
    return;
  }

  if (buf[0] === 27 && buf.length === 1) {
    cancelSubScreen();
    return;
  }

  if (buf[0] === 13 || buf[0] === 10) {
    confirmEditRunCommand();
    return;
  }

  if (buf[0] === 127) {
    runCommandBuffer = runCommandBuffer.slice(0, -1);
    render();
    return;
  }

  const key = buf.toString("utf8");
  if (/^[\x20-\x7e]+$/.test(key)) {
    runCommandBuffer += key;
    render();
  }
}

function handleTaskScreenKey(buf: Buffer) {
  const ws = activeWorkspace();
  if (!ws) return;
  const run = taskScreenProcess(ws);
  if (!run) {
    closeTaskScreen();
    return;
  }

  if (buf[0] === 3) {
    exitShell(130);
    return;
  }

  if (buf[0] === 27 && buf.length === 1) {
    closeTaskScreen();
    return;
  }

  const key = buf.toString("utf8");
  const viewportRows = process.stdout.rows ?? 24;
  const page = Math.max(4, viewportRows - 8);
  const maxOffset = Math.max(0, run.outputLines.length - page);

  if (key === "x") {
    cancelProcess(run);
    render();
    return;
  }

  if (key === "\x1b[A" || key === "k") {
    taskScreenScrollOffset = Math.min(maxOffset, taskScreenScrollOffset + 1);
    render();
    return;
  }

  if (key === "\x1b[B" || key === "j") {
    taskScreenScrollOffset = Math.max(0, taskScreenScrollOffset - 1);
    render();
    return;
  }

  // PageUp / PageDown
  if (key === "\x1b[5~") {
    taskScreenScrollOffset = Math.min(
      maxOffset,
      taskScreenScrollOffset + Math.max(4, page - 2)
    );
    render();
    return;
  }
  if (key === "\x1b[6~") {
    taskScreenScrollOffset = Math.max(
      0,
      taskScreenScrollOffset - Math.max(4, page - 2)
    );
    render();
    return;
  }

  if (key === "g") {
    taskScreenScrollOffset = maxOffset;
    render();
    return;
  }
  if (key === "G") {
    taskScreenScrollOffset = 0;
    render();
    return;
  }

  if (run.status === "running") {
    forwardInputToProcess(run, buf);
  }
}

function handleWorkspaceKey(buf: Buffer) {
  const ws = activeWorkspace();
  if (!ws) return;

  if (buf[0] === 3) {
    exitShell(130);
    return;
  }

  if (workspaceFocus === "interact") {
    if (buf[0] === 27 && buf.length === 1) {
      leaveInteractMode();
      return;
    }

    const run = interactingProcess(ws);
    if (run) forwardInputToProcess(run, buf);
    return;
  }

  // history focus
  if (buf[0] === 27 && buf.length === 1) {
    returnToPicker();
    return;
  }

  const key = buf.toString("utf8");

  if (key === "n") {
    beginAddCommand();
    return;
  }

  if (key === "r") {
    beginRenameWorkspace();
    return;
  }

  if (key === "c") {
    beginRunCommand();
    return;
  }

  if (key === "o") {
    openTaskScreen(ws);
    return;
  }

  if (key === "e") {
    beginEditRunCommand(ws);
    return;
  }

  if (key === "x") {
    cancelSelectedProcess(ws);
    return;
  }

  if (key === "\x1b[A" || key === "k") {
    moveProcessSelection(-1);
    return;
  }

  if (key === "\x1b[B" || key === "j") {
    moveProcessSelection(1);
    return;
  }

  if (buf[0] === 13 || buf[0] === 10) {
    const rows = processRows(ws);
    if (rows[selectedProcessIndex] === ADD_PROCESS_ROW) {
      beginAddCommand();
    } else {
      enterInteractMode(ws);
    }
  }
}

function startInput() {
  process.stdin.setRawMode?.(true);
  process.stdin.resume();

  process.on("SIGINT", () => exitShell(130));
  process.stdout.on("resize", () => render());

  process.stdin.on("data", (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    switch (mode) {
      case "picker":
        handlePickerKey(buf);
        break;
      case "rename-workspace":
        handleRenameWorkspaceKey(buf);
        break;
      case "add-command":
        handleAddCommandKey(buf);
        break;
      case "run-command":
        handleRunCommandKey(buf);
        break;
      case "edit-run-command":
        handleEditRunCommandKey(buf);
        break;
      case "task-screen":
        handleTaskScreenKey(buf);
        break;
      case "workspace":
        handleWorkspaceKey(buf);
        break;
    }
  });
}

openWorkspace(createWorkspace());
startInput();
