import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { COMMANDS, commandById } from "./commands";

const WIDTH = 46;
const INNER = WIDTH - 2;
const PREVIEW_LINES = 3;
const INTERACT_LINES = 5;
const MAX_OUTPUT_LINES = 80;

const RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const BOLD = "\x1b[1m";
const REVERSE = "\x1b[7m";
const YELLOW = "\x1b[33m";
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";

type Mode = "picker" | "rename-workspace" | "add-command" | "workspace";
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

function pad(line: string, width = WIDTH) {
  const visible = line.replace(/\x1b\[[0-9;]*m/g, "");
  const padLen = Math.max(0, width - visible.length);
  return line + " ".repeat(padLen);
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

function pickerRows() {
  return [...workspaces.map((w) => w.id), NEW_WORKSPACE_ROW];
}

function processRows(ws: Workspace) {
  return [...ws.processes.map((p) => p.id), ADD_PROCESS_ROW];
}

function appendOutput(run: ProcessRun, text: string) {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trimEnd();
    if (trimmed) run.outputLines.push(trimmed);
  }
  if (run.outputLines.length > MAX_OUTPUT_LINES) {
    run.outputLines.splice(0, run.outputLines.length - MAX_OUTPUT_LINES);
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
  return `${CYAN}${Math.round(run.progress * 100)}%${RESET}`;
}

function buildPreviewLines(run: ProcessRun, maxLines: number) {
  const lines: string[] = [];

  if (run.activeTextbox) {
    const shown = run.activeTextbox.password
      ? "*".repeat(run.activeTextbox.value.length)
      : run.activeTextbox.value;
    lines.push(truncate(run.activeTextbox.label, INNER - 2));
    lines.push(truncate(`> ${shown}`, INNER - 2));
    lines.push(`${DIM}[enter submits]${RESET}`);
  } else if (run.status === "running") {
    lines.push(
      truncate(
        `${bar(run.progress)} ${Math.round(run.progress * 100)}%`,
        INNER - 2
      )
    );
    if (run.progressLabel) {
      lines.push(truncate(run.progressLabel, INNER - 2));
    } else if (run.title) {
      lines.push(truncate(run.title, INNER - 2));
    }
  } else if (run.status === "finished") {
    lines.push(truncate(run.title || "Finished", INNER - 2));
    lines.push(`${GREEN}finished (${run.exitCode ?? 0})${RESET}`);
  } else {
    lines.push(truncate(run.title || "Exited", INNER - 2));
    lines.push(`${RED}exited${RESET}`);
  }

  const room = maxLines - lines.length;
  if (room > 0) {
    const tail = run.outputLines.slice(-room);
    for (const o of tail) {
      lines.push(truncate(o, INNER - 2));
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
  const name = (cmd?.name ?? run.commandId).slice(0, 18);
  const maxLines = opts.interacting ? INTERACT_LINES : PREVIEW_LINES;
  const preview = buildPreviewLines(run, maxLines);

  const accent = opts.interacting ? CYAN : opts.historySelected ? BOLD : DIM;
  const marker = opts.interacting
    ? `${CYAN}◉${RESET}`
    : opts.historySelected
      ? `${REVERSE}>${RESET}`
      : " ";

  const innerW = INNER - 4;
  const rule = "─".repeat(Math.max(0, innerW - name.length - 6));

  row(
    `${marker} ${accent}┌ ${name} ${processStatusBadge(run)} ${accent}${rule}┐${RESET}`
  );

  for (const line of preview) {
    row(`  ${accent}│${RESET} ${pad(line, innerW)} ${accent}│${RESET}`);
  }

  row(`  ${accent}└${"─".repeat(innerW)}┘${RESET}`);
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
  console.clear();

  boxTop(`Add process · ${ws?.name ?? "…"}`);
  row(`${BOLD}${CYAN}COMMAND${RESET}         DESCRIPTION`);
  row("");

  for (let i = 0; i < COMMANDS.length; i++) {
    const cmd = COMMANDS[i]!;
    const selected = i === addCommandIndex;
    const marker = selected ? `${REVERSE}>${RESET} ` : "  ";
    const name = selected
      ? `${REVERSE}${cmd.name.padEnd(14)}${RESET}`
      : `${DIM}${cmd.name.padEnd(14)}${RESET}`;
    const desc = selected ? cmd.description : `${DIM}${cmd.description}${RESET}`;

    row(`${marker}${name}${desc}`);
  }

  boxBottom();
  footer("↑/↓ navigate  enter run  esc cancel");
}

function renderWorkspace() {
  const ws = activeWorkspace();
  if (!ws) return;

  console.clear();

  const focusHint =
    workspaceFocus === "interact"
      ? `${CYAN}interacting${RESET}`
      : `${DIM}history${RESET}`;

  boxTop(`${ws.name}  ${focusHint}`);
  row("");

  const rows = processRows(ws);

  for (let i = 0; i < rows.length; i++) {
    if (rows[i] === ADD_PROCESS_ROW) {
      const selected =
        workspaceFocus === "history" && i === selectedProcessIndex;
      const marker = selected ? `${REVERSE}>${RESET} ` : "  ";
      const label = selected
        ? `${REVERSE}+ add process${RESET}`
        : `${DIM}+ add process${RESET}`;
      row(`${marker}${label}`);
      row("");
      continue;
    }

    const run = ws.processes.find((p) => p.id === rows[i])!;
    const historySelected =
      workspaceFocus === "history" && i === selectedProcessIndex;
    const interacting =
      workspaceFocus === "interact" && run.id === interactingProcessId;

    renderProcessBox(run, { historySelected, interacting });
    row("");
  }

  if (ws.processes.length === 0) {
    row(`${DIM}  no processes — press n to add${RESET}`);
    row("");
  }

  boxBottom();

  if (workspaceFocus === "interact") {
    footer("esc → history list  ctrl+c exit");
  } else {
    footer("↑/↓ navigate  enter interact  n add  r rename  esc workspaces  ctrl+c exit");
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
  run.protocolIn = child.stdio[4] ?? undefined;

  if (!protocolOut || !run.protocolIn) {
    throw new Error("missing protocol pipes");
  }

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
  addCommandIndex = 0;
  render();
}

function confirmAddCommand() {
  const ws = activeWorkspace();
  const cmd = COMMANDS[addCommandIndex];
  if (!ws || !cmd) return;

  addProcess(ws, cmd.id);
  mode = "workspace";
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
  }
  render();
}

function enterInteractMode(ws: Workspace) {
  const rows = processRows(ws);
  const rowId = rows[selectedProcessIndex];
  if (!rowId || rowId === ADD_PROCESS_ROW) return;

  const run = ws.processes.find((p) => p.id === rowId);
  if (!run || run.status !== "running") return;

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

  if (buf[0] === 3) {
    exitShell(130);
    return;
  }

  if (buf[0] === 27 && buf.length === 1) {
    cancelSubScreen();
    return;
  }

  if (key === "\x1b[A" || key === "k") {
    addCommandIndex = (addCommandIndex - 1 + COMMANDS.length) % COMMANDS.length;
    render();
    return;
  }

  if (key === "\x1b[B" || key === "j") {
    addCommandIndex = (addCommandIndex + 1) % COMMANDS.length;
    render();
    return;
  }

  if (buf[0] === 13 || buf[0] === 10) {
    confirmAddCommand();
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

  process.stdin.on("data", (buf) => {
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
      case "workspace":
        handleWorkspaceKey(buf);
        break;
    }
  });
}

openWorkspace(createWorkspace());
startInput();
