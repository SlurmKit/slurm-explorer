import { UserError } from "./i18n";
import { JobDetails } from "./model";

export interface PendingResource {
  key: string;
  label: string;
  value: string;
  prompt: string;
  arguments: (value: string) => string[];
}

export interface PendingResourceEdit {
  key: string;
  previous: string;
  value: string;
}

const INVALID_NICE = "Enter an integer between -2147483645 and 2147483645.";
export function niceValue(value: string): number {
  const input = value.trim();
  const nice = Number(input);
  if (!/^[+-]?\d+$/.test(input) || Math.abs(nice) > 2147483645) { throw new UserError(INVALID_NICE); }
  return nice;
}

const gpuScopes = [
  ["TresPerJob", "GPUs per job"],
  ["TresPerNode", "GPUs per node"],
  ["TresPerSocket", "GPUs per socket"],
  ["TresPerTask", "GPUs per task"]
] as const;

function count(value: string, min: number, max: number): string {
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < min || number > max) {
    throw new UserError("Enter an integer between {0} and {1}.", [min, max]);
  }
  return String(number);
}

function memory(value: string): string {
  const match = /^(\d+)\s*([MGT]?)$/i.exec(value);
  if (!match) { throw new UserError("Enter memory as MiB or use M, G, or T, for example 8192 or 8G."); }
  const multiplier = { "": 1, M: 1, G: 1024, T: 1048576 }[match[2].toUpperCase()]!;
  const mib = Number(match[1]) * multiplier;
  if (!Number.isSafeInteger(mib) || mib <= 0) {
    throw new UserError("Enter a positive memory amount.");
  }
  return String(mib);
}

function gpuResource(fields: JobDetails["fields"]): PendingResource | undefined {
  const entries = gpuScopes.flatMap(([key, label]) =>
    (fields[key] ?? "").split(",").map((entry, index) => ({ key, label, entry, index }))
      .filter(item => /^gres\/gpu(?=[:=]|$)/i.test(item.entry))
  );
  const selected = entries[0];
  const gpu = selected && /^(gres\/gpu(?::[\w.+-]+)?)([:=])(\d+)$/i.exec(selected.entry);
  // Preserve the original scope and GPU type for a single GPU request.
  if (entries.length > 1 || (selected && !gpu)) { return undefined; }
  if (!selected && /(?:^|,)gres\/gpu(?=[:=]|$)/i.test(fields.ReqTRES ?? "")) { return undefined; }

  const [defaultKey, defaultLabel] = gpuScopes[1];
  const key = selected?.key ?? defaultKey;
  const label = selected?.label ?? defaultLabel;
  const current = fields[key];
  return {
    key, label, value: gpu?.[3] ?? "0",
    prompt: "Enter the GPU count. The resource scope and GPU type stay the same.",
    arguments: value => {
      const amount = count(value.trim(), 1, 2147483645);
      const entries = current && current !== "(null)" && current !== "N/A" ? current.split(",") : [];
      const request = gpu ? `${gpu[1]}${gpu[2]}${amount}` : `gres/gpu:${amount}`;
      entries.splice(selected?.index ?? entries.length, selected ? 1 : 0, request);
      return [`${key}=${entries.join(",")}`];
    }
  };
}

export function pendingResources(details: JobDetails, allowNice = false): PendingResource[] {
  const fields = details.fields;
  const options: PendingResource[] = [];
  if (/^\d+$/.test(fields.NumCPUs ?? "")) {
    const singleTask = fields.NumTasks === "1" && fields["CPUs/Task"] === fields.NumCPUs;
    options.push({
      key: "NumCPUs", label: "Requested CPUs", value: fields.NumCPUs,
      prompt: "Enter the total number of CPUs requested.",
      arguments: value => {
        const minimum = singleTask ? 1 : (Number(fields.NumTasks) || 1) * (Number(fields["CPUs/Task"]) || 1);
        const amount = count(value.trim(), minimum, singleTask ? 65533 : 2147483645);
        const args = [`NumCPUs=${amount}`];
        // Keep the CPU shape consistent when a single task owns the full request.
        if (singleTask) {
          args.push(`CPUsPerTask=${amount}`);
          if (fields.NumNodes === "1" && fields.MinCPUsNode === fields.NumCPUs) {
            args.push(`MinCPUsNode=${amount}`);
          }
          if (fields.TresPerTask) {
            const tres = fields.TresPerTask.split(",");
            const index = tres.findIndex(part => /^cpu[:=]\d+$/.test(part));
            if (index >= 0) {
              tres[index] = tres[index].replace(/\d+$/, amount);
              args.push(`TresPerTask=${tres.join(",")}`);
            }
          }
        }
        return args;
      }
    });
  }

  const configuredMemory = [
    ["MinMemoryNode", "Requested memory / node"], ["MinMemoryCPU", "Requested memory / CPU"]
  ].find(([key]) => /^\d+(?:[MGT])?$/i.test(fields[key] ?? ""));
  if (configuredMemory) {
    const [key, label] = configuredMemory;
    options.push({
      key, label, value: fields[key],
      prompt: "Enter memory as MiB or use M, G, or T, for example 8192 or 8G.",
      arguments: value => [`${key}=${memory(value.trim())}`]
    });
  }

  const gpu = gpuResource(fields);
  if (gpu) { options.push(gpu); }
  if (fields.TimeLimit) {
    options.push({
      key: "TimeLimit", label: "Time limit", value: fields.TimeLimit,
      prompt: "Enter a time limit in minutes, [days-]hours:minutes:seconds, or UNLIMITED.",
      arguments: value => {
        const limit = value.trim().toUpperCase();
        if (!/^(?:UNLIMITED|\d+|(?:\d+-)?\d+:\d{1,2}(?::\d{1,2})?)$/.test(limit)) {
          throw new UserError("Enter a time limit in minutes, [days-]hours:minutes:seconds, or UNLIMITED.");
        }
        return [`TimeLimit=${limit}`];
      }
    });
  }
  if (fields.Partition) {
    options.push({
      key: "Partition", label: "Partition", value: fields.Partition,
      prompt: "Enter a partition name or a comma-separated list of partitions.",
      arguments: value => {
        const partition = value.trim();
        if (!/^[\w.+-]+(?:,[\w.+-]+)*$/.test(partition)) {
          throw new UserError("Enter a partition name or a comma-separated list of partitions.");
        }
        return [`Partition=${partition}`];
      }
    });
  }
  if (allowNice) {
    options.push({
      key: "Nice", label: "Nice adjustment", value: fields.Nice ?? "0",
      prompt: "Positive values lower priority. Enter 0 to clear the adjustment. Negative values require Slurm privileges.",
      arguments: value => [`Nice=${niceValue(value)}`]
    });
  }
  return options;
}

export function pendingResourceArguments(details: JobDetails, edits: PendingResourceEdit[], allowNice: boolean): string[] {
  const options = new Map(pendingResources(details, allowNice).map(option => [option.key, option]));
  const fields = { ...details.fields };
  const args = new Map<string, string>();
  for (const edit of edits) {
    const original = options.get(edit.key);
    if (!original || edit.previous !== original.value) {
      throw new UserError("The resource request for job {0} changed. Open the editor again to see the current values.", [details.id]);
    }
    options.delete(edit.key);
    if (edit.value.trim() === original.value) { continue; }
    // Update the working TRES values so CPU and GPU edits can share TresPerTask.
    const option = pendingResources({ ...details, fields }, allowNice).find(item => item.key === edit.key);
    if (!option) { throw new UserError("No job actions are available for job {0}.", [details.id]); }
    for (const argument of option.arguments(edit.value)) {
      const separator = argument.indexOf("=");
      const key = argument.slice(0, separator);
      args.set(key, argument);
      if (key.startsWith("TresPer")) { fields[key] = argument.slice(separator + 1); }
    }
  }
  return [...args.values()];
}
