const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { parseQueue, parseControl, parseAccounting, validateJobId, escapeHtml, SEPARATOR } = require("../dist/model");
const { SlurmClient, detailActionTarget, jobActions, niceValue, runCommand } = require("../dist/slurm");
const { logPath, readTail } = require("../dist/logs");
const { pendingResourceArguments, pendingResources } = require("../dist/pendingResources");

const queueLine = ["123_4", "alice", "PENDING", "gpu", "0:00", "1:00:00", "1", "8", "16G", "gpu:1", "(Resources)", "23500", "0", "2026-11-09T10:00:00", "train | test"].join(SEPARATOR);
const accountingLine = ["123_4", "train | test", "alice", "COMPLETED", "gpu", "00:04:00", "01:00:00", "8", "16Gn", "cpu=8,gres/gpu=1", "node01", "0:0", "2026-11-09T10:00:00", "2026-11-09T10:04:00", "/shared/run with spaces"].join(SEPARATOR);
const controlLine = "JobId=123_4 ArrayJobId=123 ArrayTaskId=4 JobName=train | test UserId=alice(1000) JobState=RUNNING Reason=None NumCPUs=8 WorkDir=/shared/run with spaces StdOut=/shared/run with spaces/out_%A_%a.log StdErr=/shared/run with spaces/error.log Command=/bin/bash run.sh";
const defaultSettings = () => ({ user: "alice", binDirectory: "", timeoutSeconds: 2, historyDays: 7 });

test("queue preserves job names and parses arrays, memory, GRES and pending reason", () => {
  const [job] = parseQueue(queueLine + "\n");
  assert.equal(job.id, "123_4");
  assert.equal(job.name, "train | test");
  assert.equal(job.resources, "gpu:1");
  assert.equal(job.reason, "(Resources)");
  assert.equal(job.priority, "23500");
  assert.equal(job.nice, "0");
  assert.deepEqual(parseQueue("\n"), []);
  assert.throws(() => parseQueue("broken output"), /Unexpected/);
});

test("scontrol parser keeps paths, command arguments, array fields and GPU resource keys", () => {
  const details = parseControl(controlLine + " TresPerNode=gres/gpu:1", "123_4");
  assert.equal(details.fields.WorkDir, "/shared/run with spaces");
  assert.equal(details.fields.Command, "/bin/bash run.sh");
  assert.equal(details.fields.TresPerNode, "gres/gpu:1");
  assert.equal(logPath(details, "StdOut"), "/shared/run with spaces/out_123_4.log");
});

test("controller slash keys do not contaminate resource values", () => {
  const details = parseControl("JobId=42 AllocTRES=cpu=16,gres/gpu=4 Socks/Node=* CPUs/Task=4 StdErr= StdOut=/shared/slurm-42.out", "42");
  assert.equal(details.fields.AllocTRES, "cpu=16,gres/gpu=4");
  assert.equal(details.fields["CPUs/Task"], "4");
  assert.equal(details.fields.StdErr, "");
  assert.equal(logPath(details, "StdErr"), "/shared/slurm-42.out");
});

test("accounting uses an explicit separator, preserving pipes and spaces", () => {
  const [job] = parseAccounting(accountingLine);
  assert.equal(job.id, "123_4");
  assert.equal(job.fields.JobName, "train | test");
  assert.equal(job.fields.WorkDir, "/shared/run with spaces");
});

test("job identifiers reject options and shell payloads", () => {
  for (const value of ["12", "12_3", "12+1", "12_3+1"]) { assert.equal(validateJobId(value), value); }
  for (const value of ["--all", "12; touch bad", "$(id)", "12\n34", "../etc/passwd", "12_[1-5]"]) {
    assert.throws(() => validateJobId(value));
  }
});

test("details use scontrol, then fall back to exact accounting record", async () => {
  const calls = [];
  const client = new SlurmClient(defaultSettings, () => {}, async (command, args) => {
    calls.push({ command, args });
    if (command === "scontrol") { throw new Error("Invalid job id specified"); }
    return accountingLine;
  });
  const result = await client.details("123_4");
  assert.equal(result.source, "sacct");
  assert.equal(calls[0].args[2], "123_4");
  assert.ok(calls[1].args.includes("--jobs=123_4"));
  assert.ok(calls[1].args.includes("--array"));
  await assert.rejects(client.details("999"), /not found/);
  await assert.rejects(client.details("--all"), /numeric job ID/);
});

test("all-users queries explicitly include all users in accounting", async () => {
  const calls = [];
  const client = new SlurmClient(() => ({ ...defaultSettings(), user: "*" }), () => {}, async (command, args) => {
    calls.push(args);
    return "";
  });
  await client.queue();
  await client.history();
  assert.equal(calls[0].some(arg => arg.startsWith("--user=")), false);
  assert.ok(calls[1].includes("--allusers"));
});

test("queries use the configured binary directory and argv without a shell", async () => {
  const client = new SlurmClient(() => ({ ...defaultSettings(), binDirectory: "/opt/slurm/bin", user: "alice;echo hi" }), () => {},
    async (command, args, timeout) => {
      assert.equal(command, "/opt/slurm/bin/squeue");
      assert.ok(args.includes("--user=alice;echo hi"));
      assert.equal(timeout, 2000);
      return queueLine;
    });
  assert.equal((await client.queue()).length, 1);
  const value = await runCommand(process.execPath, ["-e", "process.stdout.write(process.argv[1])", "a;$(id)"], 2000);
  assert.equal(value, "a;$(id)");
});

test("runner explains missing commands and terminates timed out commands", async () => {
  await assert.rejects(runCommand("/missing-slurm-command", [], 1000), /was not found/);
  await assert.rejects(runCommand(process.execPath, ["-e", "setInterval(()=>{},1000)"], 150), /timeout/);
});

test("log path resolution handles relative paths and reports unresolved node tokens", () => {
  const details = parseControl(controlLine, "123_4");
  details.fields.StdOut = "logs/out_%04a.log";
  assert.equal(logPath(details, "StdOut"), "/shared/run with spaces/logs/out_0004.log");
  details.fields.StdOut = "/logs/%N.out";
  assert.throws(() => logPath(details, "StdOut"), /Cannot resolve/);
  assert.throws(() => logPath(parseAccounting(accountingLine)[0], "StdOut"), /unavailable/);
});

test("tail reads only the bounded suffix, handles empty files, and rejects directories", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "slurm-viewer-"));
  try {
    const filename = path.join(directory, "job.log");
    await fs.writeFile(filename, "0123456789");
    assert.match(await readTail(filename, 4), /\n6789$/);
    assert.equal(await readTail(filename, 100), "0123456789");
    await fs.writeFile(filename, "");
    assert.equal(await readTail(filename, 4), "");
    await assert.rejects(readTail(directory, 4), /regular files|EISDIR/);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("webview field escaping prevents HTML injection", () => {
  assert.equal(escapeHtml('<script x="a">&\'</script>'), "&lt;script x=&quot;a&quot;&gt;&amp;&#39;&lt;/script&gt;");
});

test("history log metadata uses exact job IDs, full paths and raw array IDs", async () => {
  const calls = [];
  const client = new SlurmClient(defaultSettings, () => {}, async (command, args) => {
    calls.push(args);
    if (args.includes("--helpformat")) { return "JobID JobIDRaw StdOut StdErr WorkDir JobName User"; }
    return [
      ["999", "999", "/wrong", "", "/shared", "other", "bob"].join(SEPARATOR),
      ["123_4", "127", "out_%A_%a_%j.log", "err_%04a.log", "/shared/run with spaces", "train", "alice"].join(SEPARATOR)
    ].join("\n");
  });
  const known = parseAccounting(accountingLine)[0];
  const result = await client.logDetails("123_4", known);
  assert.equal(logPath(result, "StdOut"), "/shared/run with spaces/out_123_4_127.log");
  assert.equal(logPath(result, "StdErr"), "/shared/run with spaces/err_0004.log");
  assert.equal(result.fields.State, "COMPLETED");
  assert.ok(calls[1].includes("--jobs=123_4"));
  assert.ok(calls[1].includes("--array"));
  assert.ok(calls[1].some(arg => arg.includes("StdOut%4096")));
  await client.logDetails("123_4", known);
  assert.equal(calls.filter(args => args.includes("--helpformat")).length, 1);
});

test("old accounting without log fields keeps history working and does not invent paths", async () => {
  const known = parseAccounting(accountingLine)[0];
  const client = new SlurmClient(defaultSettings, () => {}, async (_command, args) => {
    assert.deepEqual(args, ["--helpformat"]);
    return "JobID JobName User WorkDir";
  });
  const result = await client.logDetails("123_4", known);
  assert.equal(result, known);
  assert.throws(() => logPath(result, "StdOut"), /did not retain a log path/);
});

test("batch scripts come from the controller snapshot via stdout with safe IDs and configured limits", async () => {
  const calls = [];
  const original = '#!/bin/bash\n#SBATCH --job-name=rendered\necho "$SLURM_JOB_ID"\n';
  const client = new SlurmClient(() => ({ ...defaultSettings(), binDirectory: "/opt/slurm/bin" }), () => {},
    async (command, args, timeout) => { calls.push({ command, args, timeout }); return original; });
  assert.equal(await client.batchScript("123_4"), original);
  assert.deepEqual(calls, [{ command: "/opt/slurm/bin/scontrol", args: ["write", "batch_script", "123_4", "-"], timeout: 2000 }]);
  await assert.rejects(client.batchScript("123;touch bad"), /numeric job ID/);
  assert.equal(calls.length, 1);
});

test("purged controller scripts fall back to accounting without banner or text transformations", async () => {
  const calls = [];
  const text = '#!/usr/bin/env bash\n\necho "  literal  "\n';
  const client = new SlurmClient(defaultSettings, () => {}, async (command, args) => {
    calls.push({ command, args });
    if (command === "scontrol") { throw new Error("Invalid job id specified"); }
    return text;
  });
  assert.equal(await client.batchScript("123_4"), text);
  assert.equal(calls[1].command, "sacct");
  for (const argument of ["--batch-script", "--jobs=123_4", "--noheader", "--array"]) { assert.ok(calls[1].args.includes(argument)); }
  assert.ok(calls[1].args.some(arg => /^--starttime=\d{4}-\d{2}-\d{2}$/.test(arg)));
});

test("absent, interactive, unsupported and denied scripts show actionable errors instead of fake scripts", async () => {
  for (const result of ["NONE\n", "", " \n"]) {
    const client = new SlurmClient(defaultSettings, () => {}, async command => {
      if (command === "scontrol") { throw new Error("Invalid job id specified"); }
      return result;
    });
    await assert.rejects(client.batchScript("42"), /AccountingStoreFlags=job_script/);
  }
  const client = new SlurmClient(defaultSettings, () => {}, async command => {
    throw new Error(command === "scontrol" ? "Access denied" : "unrecognized option --batch-script");
  });
  await assert.rejects(client.batchScript("42"), error => /Access denied/.test(error.message) && /unrecognized option/.test(error.message));
});

test("job actions use exact job IDs, current state and controller permissions", async () => {
  const [pending] = parseQueue(queueLine);
  const held = { ...pending, reason: "(JobHeldUser)", priority: "0" };
  const running = { ...pending, state: "RUNNING" };
  assert.deepEqual(jobActions(pending, "alice"), ["hold", "resources", "nice", "cancel"]);
  assert.deepEqual(jobActions(held, "alice"), ["release", "resources", "cancel"]);
  assert.deepEqual(jobActions({ ...held, reason: "(JobHeldAdmin)" }, "alice"), ["resources", "cancel"]);
  for (const state of ["REQUEUED", "REQUEUE_FED"]) {
    assert.ok(jobActions({ ...pending, state }, "alice").includes("resources"));
    assert.deepEqual(jobActions({ ...pending, state, reason: "(Cleaning)" }, "alice"), ["cancel"]);
  }
  assert.deepEqual(jobActions({ ...held, state: "REQUEUE_HOLD", reason: "None" }, "alice"), ["resources", "cancel"]);
  assert.deepEqual(jobActions(pending, "bob"), []);
  assert.deepEqual(jobActions({ ...pending, id: "123+0" }, "alice"), []);
  assert.deepEqual(jobActions({ ...pending, state: "FAILED" }, "alice"), []);

  const calls = [];
  let active = pending;
  let batchFlag = "1";
  const client = new SlurmClient(defaultSettings, () => {}, async (command, args) => {
    calls.push([command, ...args]);
    if (command === "squeue") {
      return [active.id, active.user, active.state, active.partition, active.elapsed, active.timeLimit,
        active.nodes, active.cpus, active.memory, active.resources, active.reason, active.priority,
        active.nice, active.submitted, active.name].join(SEPARATOR);
    }
    if (args[0] === "show") { return `JobId=456 ArrayJobId=123 ArrayTaskId=4 BatchFlag=${batchFlag}`; }
    return "";
  });

  await client.operate(pending, "alice", "nice", "-100");
  assert.deepEqual(calls[1], ["scontrol", "update", "JobId=123_4", "Nice=-100"]);
  assert.ok(calls[0].includes("--jobs=123_4"));
  await client.operate(pending, "alice", "hold");
  assert.deepEqual(calls.at(-1), ["scontrol", "uhold", "123_4"]);
  active = held;
  await client.operate(held, "alice", "release");
  assert.deepEqual(calls.at(-1), ["scontrol", "release", "123_4"]);
  await client.operate(held, "alice", "cancel");
  assert.deepEqual(calls.at(-1), ["scancel", "123_4"]);

  active = running;
  await client.operate(running, "alice", "requeue");
  assert.deepEqual(calls.at(-1), ["scontrol", "requeue", "Incomplete", "123_4"]);
  batchFlag = "0";
  await assert.rejects(client.operate(running, "alice", "requeue"), /Only batch jobs/);
  await assert.rejects(client.operate(pending, "alice", "hold"), /changed state/);
  active = { ...running, submitted: "2026-11-09T11:00:00" };
  await assert.rejects(client.operate(running, "alice", "cancel"), /no longer available/);
  active = { ...running, user: "bob" };
  await assert.rejects(client.operate(running, "alice", "cancel"), /no longer available/);
  active = { ...running, id: "123_5" };
  await assert.rejects(client.operate(running, "alice", "cancel"), /no longer available/);
  assert.equal(calls.filter(call => call[0] === "scancel").length, 1);
});

test("Nice accepts zero and signed integers within Slurm's range", () => {
  assert.equal(niceValue(" 0 "), 0);
  assert.equal(niceValue("+2147483645"), 2147483645);
  assert.equal(niceValue("-2147483645"), -2147483645);
  for (const value of ["", "1.5", "2e3", "2147483646", "-2147483646", "10 Priority=0"]) {
    assert.throws(() => niceValue(value), /integer between/);
  }
});

test("pending resource edits preserve CPU shape, memory basis and unrelated GPU-scope requests", () => {
  const details = { fields: {
    NumCPUs: "4", NumTasks: "1", NumNodes: "1", "CPUs/Task": "4", MinCPUsNode: "4",
    MinMemoryCPU: "2G", TresPerNode: "gres/gpu:a100:2,gres/scratch:1000",
    TresPerTask: "cpu=4", TimeLimit: "1:00:00", Partition: "gpu"
  } };
  const edits = new Map(pendingResources(details).map(item => [item.key, item]));
  assert.deepEqual(edits.get("NumCPUs").arguments("8"),
    ["NumCPUs=8", "CPUsPerTask=8", "MinCPUsNode=8", "TresPerTask=cpu=8"]);
  assert.deepEqual(edits.get("MinMemoryCPU").arguments("4G"), ["MinMemoryCPU=4096"]);
  assert.deepEqual(edits.get("TresPerNode").arguments("3"), ["TresPerNode=gres/gpu:a100:3,gres/scratch:1000"]);
  assert.throws(() => edits.get("Partition").arguments("gpu Nice=0"), /partition name/);
  assert.throws(() => edits.get("NumCPUs").arguments("0"), /Enter an integer/);
  assert.throws(() => edits.get("MinMemoryCPU").arguments("99999999999999T"), /positive memory/);
  assert.equal(pendingResources({ fields: { ...details.fields, TresPerJob: "gres/gpu:1" } })
    .some(option => option.key.startsWith("TresPer")), false);
  const adding = pendingResources({ fields: { TresPerNode: "gres/scratch:25" } })[0];
  assert.deepEqual(adding.arguments("1"), ["TresPerNode=gres/scratch:25,gres/gpu:1"]);
});

test("combined CPU, GPU and priority edits retain every per-task request", () => {
  const details = { id: "123", fields: {
    NumTasks: "1", NumNodes: "1", NumCPUs: "4", "CPUs/Task": "4", MinCPUsNode: "4",
    TresPerTask: "cpu=4,gres/gpu:a100:1", Nice: "0", MinMemoryCPU: "2G"
  } };
  const edits = [
    { key: "NumCPUs", previous: "4", value: "8" },
    { key: "TresPerTask", previous: "1", value: "2" },
    { key: "Nice", previous: "0", value: "10" }
  ];
  const expected = ["NumCPUs=8", "CPUsPerTask=8", "MinCPUsNode=8", "TresPerTask=cpu=8,gres/gpu:a100:2", "Nice=10"];
  for (const order of [edits, [...edits].reverse()]) {
    assert.deepEqual(new Set(pendingResourceArguments(details, order, true)), new Set(expected));
  }
  assert.throws(() => pendingResourceArguments(details, edits, false), /resource request.*changed/);
});

test("pending resource writes recheck exact ownership, submission, state and the edited field", async () => {
  const record = "JobId=456 ArrayJobId=123 ArrayTaskId=4 UserId=alice(1000) JobState=PENDING " +
    "Reason=JobHeldUser Priority=0 SubmitTime=2026-11-27T12:00:00 MinMemoryNode=4G";
  const target = detailActionTarget(parseControl(record, "123_4"));
  assert.equal(target.id, "123_4");
  const writes = [];
  let current = record;
  const client = new SlurmClient(defaultSettings, () => {}, async (_command, args) => {
    if (args[0] === "show") { return current; }
    writes.push(args);
    return "";
  });
  const edit = { key: "MinMemoryNode", previous: "4G", value: "8G" };
  await client.updatePendingResources(target, "alice", [edit]);
  assert.deepEqual(writes, [["update", "JobId=123_4", "MinMemoryNode=8192"]]);

  current = record.replace("MinMemoryNode=4G", "MinMemoryNode=6G");
  await assert.rejects(client.updatePendingResources(target, "alice", [edit]), /resource request.*changed/);
  for (const changed of [
    record.replace("PENDING", "RUNNING"),
    record.replace("alice(1000)", "bob(1001)"),
    record.replace("ArrayTaskId=4", "ArrayTaskId=5"),
    record.replace("12:00:00", "12:01:00")
  ]) {
    current = changed;
    await assert.rejects(client.updatePendingResources(target, "alice", [edit]), /no longer available/);
  }
  assert.equal(writes.length, 1);
});
