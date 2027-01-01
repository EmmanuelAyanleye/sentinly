// Node.js throws where nothing can catch it when macOS refuses a hint on a connection that was just closed.
import { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import "../src/http.js";

type Hinted = Socket & { _handle: unknown; setTypeOfService(tos: number): Socket };

describe.skipIf(!("setTypeOfService" in Socket.prototype))("how urgent a connection is", () => {
  const closed = (answer: number): Hinted => Object.assign(new Socket(), { _handle: { setTypeOfService: () => answer, getTypeOfService: () => 0 } }) as Hinted;
  it("isn't worth ending Sentinly for, when the connection is already gone", () => {
    const socket = closed(-22);
    expect(socket.setTypeOfService(16)).toBe(socket);
  });
  it("is still set on one that's open, and a wrong value is still said", () => {
    const socket = closed(0);
    expect(socket.setTypeOfService(16)).toBe(socket);
    expect(() => socket.setTypeOfService(999)).toThrow(/out of range|999/);
  });
});
