// Generates the fake `yt-dlp` executable used by the deterministic benchmark track.
//
// Usage: bun bench/fake-yt-dlp-source.ts <outfile>
//
// The generated executable follows the same CLI contract the tests rely on:
//   yt-dlp --flat-playlist -J -- <playlist-url>
//     -> {"entries":[{"id":"item-001"},...]} with FAKE_N entries
//   yt-dlp --no-overwrites --newline --no-playlist -f ... -P <dest> -o <template> -- <watch-url>
//     -> sleeps FAKE_T ms, writes a file of FAKE_S MB into <dest>
// Every invocation appends a line to $FAKE_DIR/calls.log so the driver can count spawns.
// Plain JavaScript inside the returned string (no nested template literals).
import { chmodSync, writeFileSync } from 'node:fs'

export function fakeSource(bunPath: string): string {
  return `#!${bunPath}
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

async function main() {
  const args = process.argv.slice(2);
  const stateDir = process.env.FAKE_DIR;
  const n = parseInt(process.env.FAKE_N || "4", 10);
  const tMs = parseInt(process.env.FAKE_T || "0", 10);
  const sMb = parseFloat(process.env.FAKE_S || "0");

  function append(name, obj) {
    if (!stateDir) return;
    mkdirSync(stateDir, { recursive: true });
    appendFileSync(join(stateDir, name), JSON.stringify(obj) + "\\n");
  }

  const ids = [];
  for (let i = 1; i <= n; i++) ids.push("item-" + String(i).padStart(3, "0"));

  if (args.includes("--flat-playlist")) {
    append("calls.log", { kind: "enumerate", argv: args, time: Date.now(), pid: process.pid });
    process.stdout.write(JSON.stringify({ entries: ids.map((id) => ({ id })) }) + "\\n");
    process.exit(0);
  }

  const sep = args.indexOf("--");
  const url = sep >= 0 ? args[sep + 1] : args[args.length - 1];
  const id = new URL(url).searchParams.get("v") || "unknown";
  const pIdx = args.indexOf("-P");
  const dest = pIdx >= 0 ? args[pIdx + 1] : ".";
  const oIdx = args.indexOf("-o");
  const template = oIdx >= 0 ? args[oIdx + 1] : "%(title)s.%(ext)s";

  append("calls.log", { kind: "item", id, argv: args, time: Date.now(), pid: process.pid });

  if (tMs > 0) await new Promise((resolve) => setTimeout(resolve, tMs));

  const name = template
    .replace("%(title)s", "Title " + id)
    .replace("%(ext)s", "m4a");
  mkdirSync(dest, { recursive: true });
  const bytes = Math.round(sMb * 1024 * 1024);
  writeFileSync(join(dest, name), bytes > 0 ? Buffer.alloc(bytes) : "");
  process.exit(0);
}

main();
`
}

if (import.meta.main) {
  const out = process.argv[2]
  if (!out) {
    console.error('usage: bun bench/fake-yt-dlp-source.ts <outfile>')
    process.exit(2)
  }
  writeFileSync(out, fakeSource(process.execPath))
  chmodSync(out, 0o755)
}
