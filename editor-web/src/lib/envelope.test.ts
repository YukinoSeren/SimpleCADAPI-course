import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EnvelopeSocket } from "./envelope";

/** A WebSocket the test drives: it opens, delivers and closes when told to. */
class FakeSocket {
  static made: FakeSocket[] = [];
  static readonly OPEN = 1;
  readyState = 0;
  binaryType = "blob";
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.made.push(this);
  }
  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  deliver(envelope: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(envelope) });
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
  send(): void {}
}

describe("the event socket across a reconnect", () => {
  beforeEach(() => {
    FakeSocket.made = [];
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("drops what a replaced socket still delivers, and its late close", () => {
    const socket = new EnvelopeSocket("ws://test/ws");
    const seen: unknown[] = [];
    const connection: boolean[] = [];
    socket.on("preview.state", (envelope) => seen.push(envelope["state"]));
    socket.onConnection((open) => connection.push(open));
    socket.connect();
    const [old] = FakeSocket.made;
    old.open();
    old.deliver({ type: "preview.state", state: "A-1" });
    old.close(); // lost: the socket reconnects after its back-off
    vi.advanceTimersByTime(500);
    const current = FakeSocket.made[1];
    current.open();
    current.deliver({ type: "preview.state", state: "B-1" });
    old.deliver({ type: "preview.state", state: "A-late" }); // the old socket, late
    old.onclose?.(); // and its close, late again
    expect(seen).toEqual(["A-1", "B-1"]);
    expect(connection).toEqual([true, false, true]);
    socket.close();
  });
});
