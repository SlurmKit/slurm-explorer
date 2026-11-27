import * as vscode from "vscode";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { Job, JobDetails, escapeHtml, groupFor, validateJobId } from "./model";
import { JobAction, JobActionTarget, Settings, SlurmClient, detailActionTarget, jobActions } from "./slurm";
import { UserError, createTranslator, errorMessage, resolveLanguage } from "./i18n";
import { HistoryStore } from "./history";
import { JobOutput } from "./output";
import { JobScripts } from "./scripts";
import { JobCache } from "./cache";
import { ClusterViews } from "./cluster";
import { PendingResourceEdit, pendingResourceArguments, pendingResources } from "./pendingResources";

type Group = { kind: "group"; label: string; jobs: Job[] };
type JobNode = { kind: "job"; job: Job };
type HistoryGroup = { kind: "history" };
type HistoryJobNode = { kind: "historyJob"; details: JobDetails };
type HistoryStatus = { kind: "historyStatus"; status: "loading" | "error" | "empty" };
type Node = Group | JobNode | HistoryGroup | HistoryJobNode | HistoryStatus;
type JobInput = JobNode | HistoryJobNode | string;

const jobActionLabels: Record<JobAction, string> = {
  cancel: "Cancel job",
  hold: "Hold job",
  release: "Release job",
  requeue: "Requeue job",
  nice: "Adjust priority (Nice)",
  resources: "Adjust pending job parameters"
};

function config(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration("slurmJobs");
}

function language() {
  return resolveLanguage(config().get<string>("language", "auto"), vscode.env.language);
}

function t(text: string, ...values: (string | number)[]): string {
  return createTranslator(language())(text, ...values);
}

function locale(): string { return language() === "zh-cn" ? "zh-CN" : "en"; }
function userLabel(user = settings().user): string { return user === "*" ? t("All users") : user; }

function settings(): Settings {
  return {
    user: config().get<string>("user", "").trim() || os.userInfo().username,
    binDirectory: config().get<string>("binDirectory", "").trim(),
    timeoutSeconds: config().get<number>("timeoutSeconds", 20),
    historyDays: config().get<number>("historyDays", 7)
  };
}

class JobTree implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  jobs: Job[] = [];
  filter = "";
  readonly historyRoot: HistoryGroup = { kind: "history" };
  readonly history: HistoryStore;
  historyRequested = false;

  constructor(client: SlurmClient) {
    this.history = new HistoryStore(() => client.history(), () => this.emitter.fire(undefined));
  }

  update(jobs: Job[]): void { this.jobs = jobs; this.emitter.fire(undefined); }
  setFilter(value: string): void { this.filter = value; this.emitter.fire(undefined); }

  private historyRecords(): JobDetails[] {
    const active = new Set(this.jobs.map(job => job.id));
    const needle = this.filter.toLowerCase();
    return this.history.records.filter(record => !active.has(record.id) && (!needle ||
      [record.id, record.fields.JobName, record.fields.User, record.fields.State, record.fields.Partition]
        .some(value => value?.toLowerCase().includes(needle))));
  }

  refreshHistory(force = false): Promise<void> {
    if (!this.historyRequested) { return Promise.resolve(); }
    return this.history.load(force);
  }

  resetHistory(): void {
    this.history.reset();
    void this.refreshHistory();
  }

  getTreeItem(element: Node): vscode.TreeItem {
    if (element.kind === "history") {
      const count = this.history.loaded ? ` (${this.historyRecords().length})` : "";
      const item = new vscode.TreeItem(`${t("History")}${count}`, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = "group:History";
      item.iconPath = new vscode.ThemeIcon("history");
      item.contextValue = "slurmHistory";
      item.description = t("Last {0} days", settings().historyDays);
      item.tooltip = t("Finished jobs · {0} · last {1} days", userLabel(), settings().historyDays);
      return item;
    }
    if (element.kind === "historyStatus") {
      const label = element.status === "loading" ? t("Loading history…")
        : element.status === "error" ? t("Could not load history. Click to retry.")
          : this.filter ? t("No jobs match the current filter.") : t("No finished jobs in this time window.");
      const item = new vscode.TreeItem(label);
      item.id = "history:status";
      item.iconPath = new vscode.ThemeIcon(element.status === "loading" ? "loading~spin" : element.status === "error" ? "warning" : "info");
      if (element.status === "error") {
        item.tooltip = message(this.history.error);
        item.command = { command: "slurm.history", title: t("Retry history") };
      }
      return item;
    }
    if (element.kind === "historyJob") {
      const { id, fields } = element.details;
      const item = new vscode.TreeItem(`${id}  ${fields.JobName}`);
      item.id = `historyJob:${id}`;
      item.description = `${fields.User} · ${fields.State} · ${fields.Partition} · ${fields.Elapsed}`;
      item.contextValue = "slurmJob";
      item.command = { command: "slurm.details", title: t("Show Job Details"), arguments: [element] };
      item.iconPath = new vscode.ThemeIcon(fields.State.startsWith("COMPLETED") ? "pass" : "circle-slash");
      item.tooltip = [
        t("Job: {0} ({1})", id, fields.JobName), t("User: {0}", fields.User),
        t("State: {0}", fields.State), t("Partition: {0}", fields.Partition),
        t("Start: {0} · End: {1} · Exit: {2}", fields.Start, fields.End, fields.ExitCode)
      ].join("\n");
      return item;
    }
    if (element.kind === "group") {
      const item = new vscode.TreeItem(`${t(element.label)} (${element.jobs.length})`, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `group:${element.label}`;
      return item;
    }
    const job = element.job;
    const item = new vscode.TreeItem(`${job.id}  ${job.name}`);
    item.id = `job:${job.id}`;
    const priority = job.priority ? t("Priority {0}", job.priority) : "";
    item.description = [
      groupFor(job.state) === "Pending" ? priority : "", job.user, job.state, job.elapsed, job.partition
    ].filter(Boolean).join(" · ");
    item.contextValue = jobActions(job, os.userInfo().username).length ? "slurmManagedJob" : "slurmJob";
    item.command = { command: "slurm.details", title: t("Show Job Details"), arguments: [element] };
    const icon = groupFor(job.state) === "Running" ? "play-circle" : groupFor(job.state) === "Pending" ? "clock" : "circle-outline";
    item.iconPath = new vscode.ThemeIcon(icon);
    item.tooltip = [
      t("Job: {0} ({1})", job.id, job.name), t("User: {0}", job.user), t("State: {0}", job.state),
      t("Partition: {0}", job.partition), t("Elapsed / limit: {0} / {1}", job.elapsed, job.timeLimit),
      t("CPUs: {0} · Nodes: {1}", job.cpus, job.nodes), t("Requested minimum memory: {0}", job.memory),
      t("GRES: {0}", job.resources), t("Nodes / pending reason: {0}", job.reason),
      priority, job.nice ? t("Nice {0}", job.nice) : ""
    ].filter(Boolean).join("\n");
    return item;
  }

  getChildren(element?: Node): Node[] {
    if (element?.kind === "history") {
      this.historyRequested = true;
      if (!this.history.loaded && !this.history.loading) { void this.history.load(); }
      if (this.history.error) { return [{ kind: "historyStatus", status: "error" }]; }
      const records = this.historyRecords();
      const children: Node[] = records.map(details => ({ kind: "historyJob", details }));
      if (this.history.loading) { children.push({ kind: "historyStatus", status: "loading" }); }
      if (!children.length) { children.push({ kind: "historyStatus", status: "empty" }); }
      return children;
    }
    if (element?.kind === "job" || element?.kind === "historyJob" || element?.kind === "historyStatus") { return []; }
    if (element?.kind === "group") { return element.jobs.map(job => ({ kind: "job", job })); }
    const needle = this.filter.toLowerCase();
    const jobs = this.jobs.filter(job => !needle || [
      job.id, job.name, job.state, job.partition, job.user, job.reason
    ].some(value => value.toLowerCase().includes(needle)));
    const groups: Node[] = ["Running", "Pending", "Other"].map(label => ({
      kind: "group" as const, label, jobs: jobs.filter(job => groupFor(job.state) === label)
    })).filter(group => group.jobs.length);
    return [...groups, this.historyRoot];
  }

  getParent(element: Node): Node | undefined {
    if (element.kind === "historyJob" || element.kind === "historyStatus") { return this.historyRoot; }
    return undefined;
  }

  dispose(): void { this.history.dispose(); this.emitter.dispose(); }
}

function message(error: unknown): string { return errorMessage(error, t); }

type ResourceResult = { text: string; error: boolean };

function renderResourceEditor(details: JobDetails, allowNice: boolean, result?: ResourceResult): string {
  const options = pendingResources(details, allowNice);
  if (!options.length) { return ""; }
  const rows = options.map(option => {
    const key = escapeHtml(option.key);
    const numeric = option.key === "NumCPUs" || option.key.startsWith("TresPer");
    const guidance = numeric ? "" : `<small id="hint-${key}">${escapeHtml(t(option.prompt))}</small>`;
    return `
      <div class="resource-row">
        <div class="resource-label"><label for="resource-${key}">${escapeHtml(t(option.label))}</label>${guidance}</div>
        <input id="resource-${key}" data-field="${key}" ${numeric ? 'inputmode="numeric"' : `aria-describedby="hint-${key}"`}
          value="${escapeHtml(option.value)}" autocomplete="off" spellcheck="false" required>
        <span class="resource-original" hidden>${escapeHtml(t("Current value {0}", option.value))}</span>
      </div>`;
  }).join("");
  return `<section id="resource-editor" class="resource-editor" aria-label="${escapeHtml(t(jobActionLabels.resources))}" hidden>
    <form id="resource-form">
      ${rows}
      <div class="resource-footer">
        <button type="submit" disabled>${escapeHtml(t("Apply changes"))}</button>
        <button type="reset" class="secondary" disabled>${escapeHtml(t("Reset changes"))}</button>
      </div>
    </form>
    <p id="resource-status" role="status" aria-live="polite" data-error="${result?.error ?? false}">${escapeHtml(result?.text ?? "")}</p>
  </section>`;
}

function renderDetails(details: JobDetails, resourceResult?: ResourceResult): string {
  const target = detailActionTarget(details);
  const escape = escapeHtml;
  const actions = target ? jobActions(target, os.userInfo().username) : [];
  const resourceEditor = actions.includes("resources") ? renderResourceEditor(details, actions.includes("nice"), resourceResult) : "";
  const shortcuts = [
    ["cancel", "×"], ["requeue", "↻"], ["release", "▶"], ["hold", "Ⅱ"], ["resources", "⚙"]
  ] as const;
  const buttons = shortcuts.filter(([action]) => actions.includes(action)).map(([action, icon]) => {
    const label = `<span aria-hidden="true">${icon}</span>${escape(t(jobActionLabels[action]))}`;
    if (action === "resources") {
      return resourceEditor
        ? `<button id="resource-toggle" class="job-shortcut" aria-expanded="false" aria-controls="resource-editor">${label}</button>`
        : "";
    }
    return `<button class="job-shortcut" data-action="job-${action}">${label}</button>`;
  }).join("");
  const fields = details.fields;
  const nonce = randomBytes(18).toString("base64");
  const summary: [string, string[]][] = [
    ["State", ["JobState", "State"]], ["User", ["UserId", "User"]],
    ["Partition", ["Partition"]], ["Pending reason", ["Reason"]],
    ["Scheduling priority", ["Priority"]], ["Nice", ["Nice"]],
    ["Run time", ["RunTime", "Elapsed"]], ["Time limit", ["TimeLimit", "Timelimit"]],
    ["CPUs", ["NumCPUs", "AllocCPUS"]], ["Nodes", ["NumNodes", "NNodes"]],
    ["Requested memory / node", ["MinMemoryNode"]], ["Requested memory / CPU", ["MinMemoryCPU"]],
    ["Requested memory (c=CPU, n=node)", ["ReqMem"]],
    ["Requested resources", ["ReqTRES"]], ["Allocated resources", ["AllocTRES", "TRES"]],
    ["GRES / node", ["TresPerNode", "Gres"]], ["Node list", ["NodeList"]],
    ["Submit time", ["SubmitTime"]], ["Start time", ["StartTime", "Start"]],
    ["End time", ["EndTime", "End"]], ["Exit code", ["ExitCode"]],
    ["Working directory", ["WorkDir"]], ["Command", ["Command"]],
    ["Standard output", ["StdOut"]], ["Standard error", ["StdErr"]]
  ];
  const rows = summary.map(([label, keys]) => {
    let value = keys.map(key => fields[key]).find(value => value !== undefined && value !== "");
    if (label === "Standard error" && fields.StdErr === "" && fields.StdOut && details.source === "scontrol") {
      value = t("{0} (merged into stdout)", fields.StdOut);
    }
    return value === undefined ? "" : `<tr><th>${escape(t(label))}</th><td>${escape(value)}</td></tr>`;
  }).join("");
  const all = Object.entries(fields).map(([key, value]) => `<tr><th>${escape(key)}</th><td>${escape(value)}</td></tr>`).join("");
  return `<!DOCTYPE html>
<html lang="${language()}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:24px;max-width:1100px;margin:auto}
h1{font-size:24px;font-weight:600;margin-bottom:6px} .meta{color:var(--vscode-descriptionForeground);margin:8px 0 20px}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:24px}
button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:1px solid transparent;padding:7px 13px;cursor:pointer}
button:hover:not(:disabled){background:var(--vscode-button-hoverBackground)}
button:disabled{opacity:.5;cursor:default}
button:focus-visible,input:focus-visible{outline:1px solid var(--vscode-focusBorder)}
.resource-editor{border:1px solid var(--vscode-panel-border);padding:4px 16px 10px;margin:-12px 0 24px}
.resource-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(90px,220px) auto;gap:12px;align-items:center;padding:12px 0;border-bottom:1px solid var(--vscode-panel-border)}
.job-shortcut{display:inline-flex;align-items:center;gap:6px}
.job-shortcut span{font-size:1.15em;line-height:1}
.resource-footer{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.secondary{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}
.secondary:hover:not(:disabled){background:var(--vscode-button-secondaryHoverBackground)}
.resource-original{font-size:.9em;color:var(--vscode-descriptionForeground)}
.resource-label{min-width:0}
.resource-label small{display:block;color:var(--vscode-descriptionForeground);margin-top:4px}
.resource-row input{box-sizing:border-box;width:100%;min-width:0;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,transparent);padding:7px 9px;font:inherit}
#resource-status{margin:8px 0 0;color:var(--vscode-descriptionForeground)}
#resource-status:empty{display:none}
#resource-status[data-error="true"]{color:var(--vscode-errorForeground)}
table{width:100%;border-collapse:collapse;margin-bottom:24px}th,td{border-bottom:1px solid var(--vscode-panel-border);padding:10px 8px;text-align:left;vertical-align:top;overflow-wrap:anywhere}
th{width:210px;font-weight:500;color:var(--vscode-descriptionForeground)}td{white-space:pre-wrap}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--vscode-textCodeBlock-background);padding:16px}
summary{cursor:pointer;padding:12px 0}.note{color:var(--vscode-descriptionForeground);line-height:1.6}
@media(max-width:540px){
  body{padding:12px}th{width:125px}
  .resource-row{grid-template-columns:minmax(0,1fr) auto;gap:8px}
  .resource-label{grid-column:1/-1}
}
</style></head><body>
<h1>${escape(t("Job {0}", details.id))} · ${escape(fields.JobName || "")}</h1>
<p class="meta">${escape(details.source)} · ${escape(new Date().toLocaleString(locale()))}</p>
${buttons ? `<div class="actions" role="group" aria-label="${escape(t("Job actions"))}">${buttons}</div>` : ""}
${resourceEditor}
<div class="actions"><button data-action="refresh">${escape(t("Refresh details"))}</button><button data-action="stdout">${escape(t("Open stdout"))}</button><button data-action="stderr">${escape(t("Open stderr"))}</button><button data-action="script">${escape(t("View batch script"))}</button></div>
<table aria-label="${escape(t("Job details"))}">${rows}</table>
<p class="note">${escape(t("Resource fields describe the request or allocation. Live GPU utilization and actual memory usage require additional cluster accounting or monitoring."))}
${details.source === "sacct" ? escape(t("This job was loaded from accounting. Controller-only fields such as log paths may be unavailable.")) : ""}</p>
<details><summary>${escape(t("All fields"))}</summary><table>${all}</table></details>
<details><summary>${escape(t("Raw {0} output", details.source))}</summary><pre>${escape(details.raw)}</pre></details>
<script nonce="${nonce}">
const api = acquireVsCodeApi();
document.querySelectorAll('button[data-action]').forEach(button => {
  button.addEventListener('click', () => api.postMessage({action: button.dataset.action}));
});
const editor = document.getElementById('resource-editor');
if (editor) {
  const toggle = document.getElementById('resource-toggle');
  const status = document.getElementById('resource-status');
  const saved = api.getState() || {open: false, drafts: {}};
  let submitting = false;
  const form = document.getElementById('resource-form');
  const inputs = [...form.querySelectorAll('input[data-field]')];
  const apply = form.querySelector('button[type=submit]');
  const reset = form.querySelector('button[type=reset]');
  function syncEditor() {
    editor.hidden = !saved.open;
    toggle.setAttribute('aria-expanded', String(saved.open));
  }
  function syncButtons() {
    const changes = inputs.filter(input => input.value.trim() !== input.defaultValue);
    apply.disabled = submitting || !changes.length || changes.some(input => !input.value.trim());
    reset.disabled = submitting || !changes.length;
    for (const input of inputs) {
      input.readOnly = submitting;
      const original = input.nextElementSibling;
      original.hidden = !changes.includes(input);
    }
  }
  toggle.addEventListener('click', () => {
    saved.open = !saved.open;
    api.setState(saved);
    syncEditor();
    if (saved.open) inputs[0].focus();
  });
  for (const input of inputs) {
    const key = input.dataset.field;
    const draft = saved.drafts[key];
    if (draft && draft.previous === input.defaultValue) input.value = draft.value;
    else delete saved.drafts[key];
    input.addEventListener('input', () => {
      saved.drafts[key] = {previous: input.defaultValue, value: input.value};
      api.setState(saved);
      syncButtons();
    });
  }
  form.addEventListener('reset', event => {
    event.preventDefault();
    for (const input of inputs) input.value = input.defaultValue;
    saved.drafts = {};
    api.setState(saved);
    status.textContent = '';
    syncButtons();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (apply.disabled) return;
    const edits = inputs.filter(input => input.value.trim() !== input.defaultValue)
      .map(input => ({key: input.dataset.field, previous: input.defaultValue, value: input.value.trim()}));
    submitting = true;
    status.textContent = '';
    syncButtons();
    api.postMessage({action: 'save-resources', edits});
  });
  window.addEventListener('message', event => {
    const result = event.data;
    if (result?.type !== 'resource-result') return;
    submitting = false;
    status.textContent = result.text;
    status.dataset.error = String(result.error);
    syncButtons();
  });
  api.setState(saved);
  syncEditor();
  syncButtons();
}
</script>
</body></html>`;
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Slurm Explorer");
  const client = new SlurmClient(settings, text => output.appendLine(`[${new Date().toISOString()}] ${text}`));
  const tree = new JobTree(client);
  const view = vscode.window.createTreeView("slurmJobs", { treeDataProvider: tree, showCollapseAll: true });
  const cluster = new ClusterViews(client, t, language, message, context.extensionUri);
  const jobOutput = new JobOutput();
  const cacheEnabled = () => config().get<boolean>("cacheEnabled", true);
  const cache = new JobCache(path.join(context.globalStorageUri.fsPath, "job-cache"),
    () => JSON.stringify([os.hostname(), os.userInfo().username, settings().binDirectory]),
    () => config().get<number>("cacheMaxMB", 64) * 1024 * 1024,
    error => output.appendLine(`Cache: ${message(error)}`),
    cacheEnabled() ? path.join(path.dirname(context.globalStorageUri.fsPath), "xx025.slurm-job-viewer", "job-cache") : undefined);
  const jobScripts = new JobScripts(client, { cache, enabled: cacheEnabled, generation: () => cacheGeneration,
    onCached: (id, savedAt) => { void vscode.window.showInformationMessage(t("Showing cached script for job {0}, saved {1}. Slurm could not retrieve the script.", id, new Date(savedAt).toLocaleString(locale()))); }
  });
  const panels = new Map<string, vscode.WebviewPanel>();
  const panelDetails = new Map<string, JobDetails>();
  const panelRefreshes = new WeakMap<vscode.WebviewPanel, number>();
  const panelQueueStates = new WeakMap<vscode.WebviewPanel, string>();
  const operatingJobs = new Set<string>();
  let pendingRefresh: Promise<void> | undefined;
  let refreshAgain = false;
  let timer: NodeJS.Timeout | undefined;
  let disposed = false;
  let logRequest = 0;
  let scriptRequest = 0;
  let backgroundCache = false;
  let cacheGeneration = 0;
  const cacheAttempts = new Map<string, number>();

  function cacheJobs(jobs: Job[]): void {
    if (!cacheEnabled() || backgroundCache || disposed) { return; }
    const namespace = cache.namespace(), generation = cacheGeneration;
    const own = os.userInfo().username;
    const candidates = jobs.filter(job => job.user === own &&
      Date.now() - (cacheAttempts.get(`${namespace}:${job.id}`) ?? 0) > 300000).slice(0, 3);
    if (!candidates.length) { return; }
    backgroundCache = true;
    void (async () => {
      for (const job of candidates) {
        if (disposed || !cacheEnabled() || namespace !== cache.namespace() || generation !== cacheGeneration) { break; }
        cacheAttempts.set(`${namespace}:${job.id}`, Date.now());
        try {
          const details = await client.details(job.id);
          if (disposed || namespace !== cache.namespace() || generation !== cacheGeneration || !cacheEnabled()) { break; }
          await cache.remember(details, namespace);
          if (generation === cacheGeneration) { await jobScripts.prefetch(job.id); }
        } catch (error) { output.appendLine(`Cache ${job.id}: ${message(error)}`); }
      }
    })().finally(() => { backgroundCache = false; });
  }
  context.subscriptions.push(output, tree, view, jobOutput, jobScripts, cluster,
  );

  async function refresh(force = false): Promise<void> {
    if (pendingRefresh) {
      if (force) { refreshAgain = true; }
      return pendingRefresh;
    }
    pendingRefresh = (async () => {
      do {
        refreshAgain = false;
        const requested = settings();
        const scopeChanged = () => {
          const current = settings();
          return requested.user !== current.user || requested.binDirectory !== current.binDirectory;
        };
        view.title = t("Jobs");
        view.message = t("Querying Slurm…");
        try {
          const jobs = await client.queue();
          if (disposed) { return; }
          if (scopeChanged()) { refreshAgain = true; continue; }
          tree.update(jobs);
          refreshChangedPanels(jobs);
          cacheJobs(jobs);
          await vscode.commands.executeCommand("setContext", "slurm.hasJobs", jobs.length > 0);
          view.message = t("{0} · {1} jobs · {2}", userLabel(requested.user), jobs.length, new Date().toLocaleTimeString(locale()))
            + (tree.filter ? t(" · filter: {0}", tree.filter) : "");
        } catch (error) {
          if (disposed) { return; }
          if (scopeChanged()) { refreshAgain = true; continue; }
          view.message = `${tree.jobs.length ? t("Showing previous results. ") : ""}${message(error)}`;
        }
      } while (refreshAgain && !disposed);
    })().finally(() => {
      pendingRefresh = undefined;
      if (refreshAgain && !disposed) { void refresh(); }
    });
    return pendingRefresh;
  }

  async function chooseId(input?: JobInput): Promise<string | undefined> {
    if (typeof input === "string") { return validateJobId(input); }
    if (input?.kind === "job") { return validateJobId(input.job.id); }
    if (input?.kind === "historyJob") { return validateJobId(input.details.id); }
    const value = await vscode.window.showInputBox({
      title: t("Find Slurm job"), prompt: t("Job ID, array element (123_4), or heterogeneous component (123+1)"),
      validateInput: value => { try { validateJobId(value); return undefined; } catch (error) { return message(error); } }
    });
    return value === undefined ? undefined : validateJobId(value);
  }

  async function openLog(id: string, stream: "StdOut" | "StdErr", known?: JobDetails): Promise<void> {
    const request = ++logRequest;
    const namespace = cache.namespace();
    const previous = cacheEnabled() ? await cache.get(id, namespace) : undefined;
    let sameSubmission = true;
    try {
      const details = await client.logDetails(id, known);
      if (disposed) { return; }
      sameSubmission = !previous?.submission || !details.fields.SubmitTime || previous.submission === details.fields.SubmitTime;
      if (cacheEnabled()) {
        await cache.remember(details, namespace);
        void jobScripts.prefetch(id).catch(error => output.appendLine(`Cache ${id}: ${message(error)}`));
      }
      await jobOutput.open(details, stream, () => request === logRequest);
    } catch (error) {
      const saved = previous?.items[stream === "StdOut" ? "stdout" : "stderr"];
      if (!saved || !sameSubmission || !cacheEnabled() || disposed) { throw error; }
      // Only a path is cached. The real file must still exist and be readable.
      await jobOutput.openFile(saved.source, () => request === logRequest);
      if (request === logRequest) {
        void vscode.window.showInformationMessage(t("Opened log using the cached path saved {0}. Log contents are read from the original file.", new Date(saved.savedAt).toLocaleString(locale())));
      }
    }
  }

  async function openScript(id: string): Promise<void> {
    const request = ++scriptRequest;
    await jobScripts.open(id, () => request === scriptRequest);
  }

  function refreshChangedPanels(jobs: Job[]): void {
    const user = os.userInfo().username;
    for (const job of jobs) {
      const panel = panels.get(job.id);
      const details = panelDetails.get(job.id);
      if (!panel || !details || operatingJobs.has(job.id)) { continue; }
      const target = detailActionTarget(details);
      const state = [job.state, job.submitted, jobActions(job, user).join(",")].join("|");
      const displayed = target && [target.state, target.submitted, jobActions(target, user).join(",")].join("|");
      if (state === displayed || panelQueueStates.get(panel) === state) { continue; }
      if (!target && details.source === "scontrol" && details.fields.JobState === job.state) { continue; }
      panelQueueStates.set(panel, state);
      void refreshDetails(job.id).catch(error => {
        if (panelQueueStates.get(panel) === state) { panelQueueStates.delete(panel); }
        output.appendLine(`Job ${job.id}: ${message(error)}`);
      });
    }
  }

  async function refreshDetails(id: string, resourceResult?: ResourceResult): Promise<void> {
    const panel = panels.get(id);
    if (!panel) { return; }
    const request = (panelRefreshes.get(panel) ?? 0) + 1;
    panelRefreshes.set(panel, request);
    const details = await client.details(id);
    if (panels.get(id) === panel && panelRefreshes.get(panel) === request) {
      panelDetails.set(id, details);
      panel.webview.html = renderDetails(details, resourceResult);
    }
  }

  async function showDetails(id: string, known?: JobDetails): Promise<void> {
    const existing = panels.get(id);
    if (existing) {
      existing.reveal();
      if (!known && !operatingJobs.has(id)) { await refreshDetails(id); }
      return;
    }
    const details = known ?? await client.details(id);
    if (disposed) { return; }
    if (cacheEnabled()) {
      await cache.remember(details);
      void jobScripts.prefetch(id).catch(error => output.appendLine(`Cache ${id}: ${message(error)}`));
    }
    if (disposed) { return; }
    // Concurrent clicks may have opened the same job while querying.
    const opened = panels.get(id);
    if (opened) { opened.reveal(); return; }
    const panel = vscode.window.createWebviewPanel("slurmDetails", `Slurm ${id}`, vscode.ViewColumn.Active, {
      enableScripts: true, localResourceRoots: [], retainContextWhenHidden: false
    });
    panel.iconPath = {
      light: vscode.Uri.joinPath(context.extensionUri, "media", "slurm-light.svg"),
      dark: vscode.Uri.joinPath(context.extensionUri, "media", "slurm.svg")
    };
    panels.set(id, panel);
    let busy = false;
    let closed = false;
    panelDetails.set(id, details);
    panel.webview.html = renderDetails(details);
    const receiver = panel.webview.onDidReceiveMessage(async (data: unknown) => {
      if (!data || typeof data !== "object" || !("action" in data) || busy || closed) { return; }
      busy = true;
      try {
        if (data.action === "refresh") { await refreshDetails(id); }
        else if (data.action === "stdout") { await openLog(id, "StdOut", panelDetails.get(id)); }
        else if (data.action === "stderr") { await openLog(id, "StdErr", panelDetails.get(id)); }
        else if (data.action === "script") { await openScript(id); }
        else if (data.action === "save-resources") {
          let attempted = false;
          let result: ResourceResult;
          try {
            const details = panelDetails.get(id);
            const target = details && detailActionTarget(details);
            const user = os.userInfo().username;
            if (!details || !target || !jobActions(target, user).includes("resources")) {
              throw new UserError("Job {0} is no longer available for this operation. Refresh the queue and try again.", [id]);
            }
            if (!("edits" in data) || !Array.isArray(data.edits) || !data.edits.length ||
                data.edits.some(edit => !edit || typeof edit.key !== "string" ||
                  typeof edit.previous !== "string" || typeof edit.value !== "string")) {
              throw new UserError("No resource changes to apply.");
            }
            const edits: PendingResourceEdit[] = data.edits;
            const args = pendingResourceArguments(details, edits, jobActions(target, user).includes("nice"));
            if (args.length) {
              attempted = true;
              await manageJob(target, "resources", edits);
            }
            result = { text: t("Resource update saved."), error: false };
          } catch (error) { result = { text: message(error), error: true }; }
          if (!closed && attempted) {
            try { await refreshDetails(id, result); }
            catch (error) { output.appendLine(`Job ${id}: ${message(error)}`); }
          }
          if (!closed) { void panel.webview.postMessage({ type: "resource-result", ...result }); }
        } else {
          const details = panelDetails.get(id);
          const target = details && detailActionTarget(details);
          const action = target && jobActions(target, os.userInfo().username)
            .find(action => action !== "resources" && action !== "nice" && data.action === `job-${action}`);
          if (target && action) { await manageJob(target, action); }
        }
      } catch (error) { void vscode.window.showErrorMessage(message(error)); }
      finally { busy = false; }
    });
    panel.onDidDispose(() => { closed = true; receiver.dispose(); panels.delete(id); panelDetails.delete(id); });
  }

  function register(name: string, action: (input?: JobInput) => unknown): void {
    context.subscriptions.push(vscode.commands.registerCommand(name, async (input?: JobInput) => {
      try { await action(input); } catch (error) { void vscode.window.showErrorMessage(message(error)); }
    }));
  }

  async function followRequeue(id: string, previousSubmit: string): Promise<void> {
    const panel = panels.get(id);
    for (let attempt = 0; attempt < 5 && panel && panels.get(id) === panel && !disposed; attempt++) {
      const details = panelDetails.get(id);
      const target = details && detailActionTarget(details);
      const state = target?.state;
      const stillRequeuing = state === "COMPLETING" || state === "REQUEUED" || state === "REQUEUE_FED" ||
        (state === "RUNNING" || state === "SUSPENDED") && target?.submitted === previousSubmit ||
        target?.reason === "Cleaning";
      if (!stillRequeuing) { return; }
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (panels.get(id) === panel && !disposed) { await refreshDetails(id); }
    }
  }

  async function manageJob(job: JobActionTarget, requested?: JobAction, inlineEdits?: PendingResourceEdit[]): Promise<void> {
    const { id } = job;
    const user = os.userInfo().username;
    const directory = settings().binDirectory;
    if (operatingJobs.has(id)) {
      if (inlineEdits) { throw new UserError("Another operation is in progress for job {0}.", [id]); }
      return;
    }
    operatingJobs.add(id);
    try {
      const current = await client.currentJob(job, user);
      const actions = jobActions(current, user);
      if (requested && !actions.includes(requested)) {
        if (!inlineEdits) { await refreshDetails(id); }
        throw new UserError("Job {0} changed state. Refresh the queue and choose an available action.", [id]);
      }
      if (!actions.length) { throw new UserError("No job actions are available for job {0}.", [id]); }
      const title = t("Job {0}", id) + " · " + current.name;
      const action = requested ?? (await vscode.window.showQuickPick(actions.filter(value => value !== "nice").map(value => ({
        label: t(jobActionLabels[value]),
        value
      })), { title }))?.value;
      if (!action) { return; }

      const label = t(jobActionLabels[action]);
      let resourceEdits = inlineEdits;
      if (action === "resources" && !resourceEdits) {
        const details = await client.pendingDetails(current, user);
        const fields = pendingResources(details, actions.includes("nice"));
        const resource = await vscode.window.showQuickPick(fields.map(option => ({
          label: t(option.label), description: option.value, value: option.key, option
        })), { title: `${label} · ${title}` });
        if (!resource) { return; }
        const option = resource.option;
        const input = await vscode.window.showInputBox({
          title: `${resource.label} · ${title}`, prompt: t(option.prompt), value: option.value,
          validateInput: input => { try { option.arguments(input); return undefined; } catch (error) { return message(error); } }
        });
        if (input === undefined || input.trim() === option.value) { return; }
        resourceEdits = [{ key: option.key, previous: option.value, value: input }];
      } else if (action === "cancel" || action === "requeue") {
        const detail = action === "cancel"
          ? t("This will cancel the selected job. For an array, only the selected task is affected.")
          : t("This will stop the selected job and return it to the queue. Its batch script will run from the beginning.");
        const confirmed = await vscode.window.showWarningMessage(
          `${label} · ${title}`, { modal: true, detail }, label
        );
        if (confirmed !== label) { return; }
      }
      if (disposed) { return; }
      if (settings().binDirectory !== directory) {
        throw new UserError("The Slurm command directory changed. Refresh the queue and try again.");
      }
      try {
        if (resourceEdits) { await client.updatePendingResources(current, user, resourceEdits); }
        else if (action !== "resources") { await client.operate(current, user, action); }
      } finally {
        const refreshPanel = inlineEdits ? undefined
          : refreshDetails(id).catch(error => output.appendLine(`Job ${id}: ${message(error)}`));
        await Promise.all([refresh(true), tree.refreshHistory(true), refreshPanel]);
      }
      if (!inlineEdits) { void vscode.window.showInformationMessage(t("Slurm accepted the request for job {0}.", id)); }
      if (action === "requeue") {
        void followRequeue(id, current.submitted).catch(error => output.appendLine(`Job ${id}: ${message(error)}`));
      }
    } finally { operatingJobs.delete(id); }
  }

  register("slurm.manageJob", async input => {
    if (typeof input === "object" && input?.kind === "job") { await manageJob(input.job); }
  });

  register("slurm.refresh", async () => {
    await Promise.all([refresh(), tree.refreshHistory(true), cluster.refreshVisible()]);
  });
  register("slurm.output", () => output.show());
  register("slurm.clearCache", async () => {
    cacheGeneration++; cacheAttempts.clear();
    await cache.clear();
    void vscode.window.showInformationMessage(t("Cached log paths and batch scripts have been cleared for this Slurm connection."));
  });
  register("slurm.selectUser", async () => {
    const ownUser = os.userInfo().username;
    const configured = config().get<string>("user", "").trim();
    const picked = await vscode.window.showQuickPick([
      { label: t("Only me ({0})", ownUser), value: "", description: configured === "" || configured === ownUser ? "$(check)" : "" },
      { label: t("All users"), value: "*", description: configured === "*" ? "$(check)" : "" },
      { label: t("Specified user…"), value: "custom", description: configured && configured !== "*" && configured !== ownUser ? configured : "" }
    ], { title: t("Choose whose jobs to show"), placeHolder: t("The queue and history use this user scope.") });
    if (!picked) { return; }
    let value = picked.value;
    if (value === "custom") {
      const input = await vscode.window.showInputBox({
        title: t("Slurm username"), prompt: t("Enter one Slurm username, or * for all users."),
        value: configured === "*" ? "" : configured,
        validateInput: text => /^[^\s,\x00-\x1f\x7f]+$/.test(text.trim())
          ? undefined : t("Enter a username without spaces, commas or control characters.")
      });
      if (input === undefined) { return; }
      value = input.trim();
    }
    await config().update("user", value, vscode.ConfigurationTarget.Global);
    await refresh();
  });
  register("slurm.language", async () => {
    const picked = await vscode.window.showQuickPick([
      { label: t("Follow VS Code"), value: "auto" },
      { label: "简体中文", value: "zh-cn" },
      { label: "English", value: "en" }
    ], { title: t("Choose interface language"), placeHolder: t("Native command and settings labels follow the VS Code display language.") });
    if (picked) { await config().update("language", picked.value, vscode.ConfigurationTarget.Global); }
  });
  register("slurm.filter", async () => {
    const value = await vscode.window.showInputBox({
      title: t("Filter Slurm jobs"), value: tree.filter,
      prompt: t("Match job ID, name, state, partition, user or pending reason. Clear to show all.")
    });
    if (value !== undefined) { tree.setFilter(value.trim()); await refresh(); }
  });
  register("slurm.details", async input => {
    const id = await chooseId(input);
    if (id) { await showDetails(id, typeof input === "object" && input.kind === "historyJob" ? input.details : undefined); }
  });
  register("slurm.lookup", async () => { const id = await chooseId(); if (id) { await showDetails(id); } });
  register("slurm.stdout", async input => {
    const id = await chooseId(input);
    if (id) { await openLog(id, "StdOut", typeof input === "object" && input.kind === "historyJob" ? input.details : undefined); }
  });
  register("slurm.stderr", async input => {
    const id = await chooseId(input);
    if (id) { await openLog(id, "StdErr", typeof input === "object" && input.kind === "historyJob" ? input.details : undefined); }
  });
  register("slurm.script", async input => {
    const id = await chooseId(input);
    if (id) { await openScript(id); }
  });
  register("slurm.copyId", async input => { const id = await chooseId(input); if (id) { await vscode.env.clipboard.writeText(id); } });
  register("slurm.history", async () => {
    tree.historyRequested = true;
    await vscode.commands.executeCommand("slurmJobs.focus");
    const loading = tree.history.load(true);
    await view.reveal(tree.historyRoot, { expand: true, select: false, focus: true });
    await loading;
  });

  function configureTimer(): void {
    if (timer) { clearInterval(timer); }
    const seconds = config().get<number>("refreshSeconds", 30);
    if (seconds > 0) {
      timer = setInterval(() => {
        void cluster.refreshVisible();
        if (view.visible) {
          void refresh();
          if (Date.now() - tree.history.loadedAt >= 60000) { void tree.refreshHistory(true); }
        }
      }, seconds * 1000);
    }
  }
  context.subscriptions.push(
    view.onDidChangeVisibility(event => { if (event.visible) { void refresh(); } }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration("slurmJobs")) {
        if (event.affectsConfiguration("slurmJobs.user") || event.affectsConfiguration("slurmJobs.binDirectory")) {
          tree.update([]);
          void vscode.commands.executeCommand("setContext", "slurm.hasJobs", false);
        }
        if (event.affectsConfiguration("slurmJobs.user") || event.affectsConfiguration("slurmJobs.historyDays")) {
          tree.resetHistory();
        }
        if (event.affectsConfiguration("slurmJobs.language")) {
          cluster.labels();
          tree.update(tree.jobs);
          for (const [id, panel] of panels) {
            const details = panelDetails.get(id);
            if (details) { panel.webview.html = renderDetails(details); }
          }
        }
        if (event.affectsConfiguration("slurmJobs.binDirectory")) { cacheGeneration++; cacheAttempts.clear(); cluster.reset(); }
        configureTimer();
        void refresh(true);
      }
    }),
    { dispose: () => {
      disposed = true;
      if (timer) { clearInterval(timer); }
      for (const panel of [...panels.values()]) { panel.dispose(); }
    } }
  );
  configureTimer();
  void refresh();
  void cluster.refreshVisible();
}
