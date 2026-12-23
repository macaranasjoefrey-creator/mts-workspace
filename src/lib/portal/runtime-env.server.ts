import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function readEnvFile(file: string) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

export function runtimeEnvValue(name: string) {
  const live = (process.env[name] || "").trim();
  if (live) return live;
  const starts = [process.cwd()];
  try {
    starts.push(dirname(fileURLToPath(import.meta.url)));
  } catch {
    // Bundled server modules may not retain a file URL.
  }
  const seen = new Set<string>();
  for (const start of starts) {
    let dir = start;
    for (let step = 0; step < 6; step += 1) {
      if (seen.has(dir)) break;
      seen.add(dir);
      const text = readEnvFile(join(dir, ".env"));
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq < 1 || trimmed.slice(0, eq) !== name) continue;
        const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
        if (value) return value;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return "";
}
