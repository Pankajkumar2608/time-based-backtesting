import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { optionsPrefix, r2GetToFile, r2List } from "./r2";

export async function pullUnderlyingCache(underlying: string, cacheDir: string): Promise<boolean> {
  const prefix = optionsPrefix(underlying);
  const objects = await r2List(`${prefix}/`);
  if (!objects.length) return false;
  await mkdir(cacheDir, { recursive: true });
  for (const object of objects) {
    const relative = object.key.slice(prefix.length + 1);
    if (!relative || relative.endsWith("/")) continue;
    const dest = relative === "manifest.json"
      ? join(cacheDir, "manifest.json")
      : join(cacheDir, "candles", relative);
    await r2GetToFile(object.key, dest);
  }
  return true;
}
