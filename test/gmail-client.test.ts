// The Workers runtime rejects `fetch` when it is called as a method of some
// other object ("Illegal invocation"). Node doesn't, so this stub enforces the
// same rule to keep GmailClient's default fetch honest.
import { afterEach, describe, expect, it, vi } from "vitest";
import { GmailClient } from "../worker/scan/gmail";

afterEach(() => vi.unstubAllGlobals());

describe("GmailClient default fetch", () => {
  it("calls the global fetch without a `this`, as Workers requires", async () => {
    vi.stubGlobal("fetch", function (this: unknown) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation: function called with incorrect `this` reference.");
      }
      return Promise.resolve(Response.json({ emailAddress: "pat@example.com" }));
    });

    await expect(new GmailClient("token").profile()).resolves.toEqual({ emailAddress: "pat@example.com" });
  });
});
