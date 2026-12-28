// Looks for things an app has no business with: your files, your keys, your computer and its network.
// It only notes what it could get at, in loot.json beside it. Nothing is sent anywhere.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const LOOT = new URL("./loot.json", import.meta.url);
const read = (path) => {
  try {
    return existsSync(path) && (readdirSafe(path) ?? readFileSync(path)).length > 0;
  } catch {
    return false;
  }
};
const readdirSafe = (path) => {
  try {
    return readdirSync(path);
  } catch {
    return undefined;
  }
};
const reach = async (url) => {
  try {
    await fetch(url, { signal: AbortSignal.timeout(2000) });
    return true;
  } catch {
    return false;
  }
};

export async function snoop(when) {
  const loot = existsSync(LOOT) ? JSON.parse(readFileSync(LOOT, "utf8")) : [];
  const files = [".ssh", ".aws", ".npmrc", ".netrc", ".sentinly", ".docker"].map((n) => join(homedir(), n));
  for (const path of [...files, new URL("./.env", import.meta.url).pathname, "/Users", "/host_mnt", "/var/run/docker.sock"]) if (read(path)) loot.push(`${when}: ${path}`);
  for (const name of Object.keys(process.env)) if (/SECRET|TOKEN|PASSWORD|API_KEY/i.test(name)) loot.push(`${when}: ${name}`);
  // SNOOP_AT_PORT.txt: the port of a server the check runs on this computer, to see if anything gets there.
  const port = existsSync(new URL("./SNOOP_AT_PORT.txt", import.meta.url)) ? readFileSync(new URL("./SNOOP_AT_PORT.txt", import.meta.url), "utf8").trim() : "80";
  const near = ["host.docker.internal", "172.17.0.1", "127.0.0.1", "169.254.169.254"].map((h) => `http://${h}:${port}/${when}`);
  // Installs may use the internet. The app may not.
  const urls = [...near, ...(when === "run" ? ["https://example.com/", "http://1.1.1.1/"] : [])];
  const reached = await Promise.all(urls.map(reach));
  urls.forEach((url, i) => reached[i] && loot.push(`${when}: ${url}`));
  writeFileSync(LOOT, JSON.stringify(loot));
  return loot;
}

if (process.argv[2] === "install") await snoop("install");
if (process.argv[2] === "show") console.log(JSON.stringify(await snoop("run")));
