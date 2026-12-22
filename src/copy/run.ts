// Running anything that needs the app on its own throwaway copy, when the config has `start`.
import type { LoadedConfig } from "../config/load.js";
import { makeCopy, startCopy, type Copy } from "./copy.js";
import { writeSettings } from "./settings.js";

/** Before a run is under way, Ctrl+C just stops: the copy goes with the process. */
const quit = () => {
  if (process.listenerCount("SIGINT") <= 1) process.exit(130);
};

export async function withCopy<T>(loaded: LoadedConfig, log: (line: string) => void, run: (copy?: Copy) => Promise<T>): Promise<T> {
  const start = loaded.config.start;
  if (!start || loaded.copy) return run();
  process.on("SIGINT", quit);
  const files = makeCopy(loaded.dir);
  const url = loaded.config.app.url;
  let copy: Copy | undefined;
  try {
    log("Starting a throwaway copy of your app, on an empty database");
    if (start.settings === "stand-in") writeSettings(loaded.dir, files.dir, [start.folder]);
    copy = await startCopy(files, start);
    const at = new URL(url);
    loaded.config.app.url = `${copy.origin}${at.pathname.replace(/\/+$/, "")}`;
    loaded.urlInFile = url;
    loaded.copy = { dir: copy.dir, databases: copy.databases };
    return await run(copy);
  } finally {
    // The lock and the report name the address in the file, never the copy's passing one.
    loaded.config.app.url = url;
    delete loaded.copy;
    const refused = copy?.refused() ?? [];
    await copy?.stop();
    files.remove();
    process.off("SIGINT", quit);
    loaded.refused = refused;
    if (refused.length) log(`The copy tried to reach ${refused.length === 1 ? "another service" : `${refused.length} other services`}, and was stopped: ${refused.join(", ")}`);
  }
}
