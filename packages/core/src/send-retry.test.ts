import { describe, expect, it } from "vitest";
import { forgetChangedSend, sendAttempt } from "./send-retry.js";

const routine = { kind: "routine", id: "tea" };

describe("sending a message again", () => {
  it("keeps the ID of an unchanged message and gives every other message a new one", () => {
    const first = sendAttempt(null, "hello", []);
    expect(sendAttempt(first, "hello", []).nonce).toBe(first.nonce);
    expect(sendAttempt(first, "hello again", []).nonce).not.toBe(first.nonce);
    expect(sendAttempt(null, "hello", []).nonce).not.toBe(first.nonce);
  });
  it("treats a changed draft as a new message, even with the same words", () => {
    const first = sendAttempt(null, "yes", []);
    expect(forgetChangedSend(first, [])).toBeNull();
    expect(forgetChangedSend(null, [routine])).toBeNull();
  });
  it("does not start a routine again when only the text around it changed", () => {
    const first = sendAttempt(null, "make tea", ["tea", "cups"]);
    const changed = forgetChangedSend(first, [routine, { kind: "bot", id: "cups" }]);
    const second = sendAttempt(changed, "make tea now", ["tea", "cups"]);
    expect(second.nonce).not.toBe(first.nonce);
    expect(second.routineNonces).toEqual({ tea: first.nonce, cups: second.nonce });
  });
  it("starts a routine again once it was taken out of the message", () => {
    const first = sendAttempt(null, "make tea", ["tea"]);
    const second = sendAttempt(forgetChangedSend(first, []), "make tea", ["tea"]);
    expect(second.routineNonces.tea).toBe(second.nonce);
    expect(second.nonce).not.toBe(first.nonce);
  });
});
