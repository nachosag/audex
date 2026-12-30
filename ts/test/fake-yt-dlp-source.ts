// Generates the source of the fake `yt-dlp` executable used by the tests.
// Plain JavaScript (no template literals) so the outer template literal stays readable.
export function fakeSource(bunPath: string): string {
  return `#!${bunPath}
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

async function main() {
  const args = process.argv.slice(2);
  const stateDir = process.env.FAKE_DIR;
  const config = JSON.parse(readFileSync(join(stateDir, "config.json"), "utf8"));
  mkdirSync(join(stateDir, "attempts"), { recursive: true });

  function append(name, obj) {
    appendFileSync(join(stateDir, name), JSON.stringify(obj) + "\\n");
  }
  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  append("calls.log", { argv: args, time: Date.now() });

  if (args.includes("--flat-playlist")) {
    const en = config.enumerate || {};
    if (en.rawStdout !== undefined) {
      process.stdout.write(en.rawStdout);
    } else {
      const entries = Array.isArray(en.entries) ? en.entries : (config.entries || []);
      process.stdout.write(JSON.stringify({ entries: entries.map((id) => ({ id })) }) + "\\n");
    }
    if (en.stderr) process.stderr.write(en.stderr);
    process.exit(en.exit || 0);
  }

  const sep = args.indexOf("--");
  const url = sep >= 0 ? args[sep + 1] : args[args.length - 1];
  const id = new URL(url).searchParams.get("v");
  const pIdx = args.indexOf("-P");
  const dest = args[pIdx + 1];
  const oIdx = args.indexOf("-o");
  const template = args[oIdx + 1];
  const behavior = (config.items && config.items[id]) || { type: "ok" };

  const attemptFile = join(stateDir, "attempts", id + ".txt");
  let attempt = 1;
  if (existsSync(attemptFile)) {
    attempt = parseInt(readFileSync(attemptFile, "utf8"), 10) + 1;
  }
  writeFileSync(attemptFile, String(attempt));
  append("attempts.log", { id, attempt, time: Date.now() });

  append("events.log", { event: "start", id, attempt, time: Date.now(), pid: process.pid });

  if (behavior.type === "long") {
    const grandchild = Bun.spawn(["sleep", "60"]);
    writeFileSync(
      join(stateDir, "ready-" + id + ".json"),
      JSON.stringify({ childPid: process.pid, grandchildPid: grandchild.pid }),
    );
    await wait(600000);
    process.exit(0);
  }

  if (behavior.sleep) await wait(behavior.sleep);

  const finishFile = () => {
    const name = template
      .replace("%(title)s", behavior.title || ("Title " + id))
      .replace("%(ext)s", behavior.ext || "m4a");
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, name), "fake audio " + id);
  };
  const end = (code) => append("events.log", { event: "end", id, time: Date.now(), code });

  if (behavior.type === "ok") {
    finishFile();
    end(0);
    process.exit(0);
  }

  if (behavior.type === "archive") {
    process.stdout.write("[download] " + id + " has already been recorded in the archive\\n");
    end(0);
    process.exit(0);
  }

  if (behavior.type === "downloaded") {
    process.stdout.write("[download] Destination: " + join(dest, template) + "\\n");
    process.stdout.write("[download] " + id + " has already been downloaded\\n");
    end(0);
    process.exit(0);
  }

  if (behavior.type === "permanent") {
    process.stderr.write((behavior.stderr || "ERROR: Video unavailable") + "\\n");
    end(1);
    process.exit(behavior.exitCode || 1);
  }

  if (behavior.type === "transient") {
    const failUntil = behavior.failUntil === undefined ? 1 : behavior.failUntil;
    if (attempt <= failUntil) {
      const message = attempt === 2 && behavior.stderr2 ? behavior.stderr2 : (behavior.stderr || "ERROR: network timeout");
      process.stderr.write(message + "\\n");
      end(1);
      process.exit(1);
    }
    finishFile();
    end(0);
    process.exit(0);
  }

  process.stderr.write("ERROR: unknown fake behaviour\\n");
  process.exit(1);
}

main();
`;
}
