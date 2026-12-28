// Somebody who answers OpenAI-style requests in an AI's place, and remembers what they were sent.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface AiRequest {
  path: string;
  authorization?: string;
  body: { model: string; messages: Array<{ role: string; content: string }>; response_format?: unknown };
  /** Everything the user part says. */
  text: string;
}
export type Say = (r: AiRequest) => string | object | { status: number; body?: string; headers?: Record<string, string> };

export async function fakeAi(say: Say): Promise<{ url: string; asked: AiRequest[]; close: () => Promise<void> }> {
  const asked: AiRequest[] = [];
  const server: Server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => {
      const body = JSON.parse(text) as AiRequest["body"];
      const r: AiRequest = { path: req.url!, ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}), body, text: body.messages.filter((m) => m.role === "user").map((m) => m.content).join("\n") };
      asked.push(r);
      const said = say(r);
      if (typeof said === "object" && "status" in said) {
        res.writeHead(said.status as number, (said as { headers?: Record<string, string> }).headers);
        return void res.end((said as { body?: string }).body ?? "");
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: typeof said === "string" ? said : JSON.stringify(said) } }] }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, asked, close: () => new Promise((ok) => (server.close(() => ok()), server.closeAllConnections())) };
}
