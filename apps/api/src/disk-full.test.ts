import { DISK_FULL_MESSAGE } from "@ardurbot/contracts";
import { onError, os } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { expect, it, vi } from "vitest";
import { sayDiskFull } from "./disk-full.js";

const withCode = (code: string) => Object.assign(new Error("It does not fit."), { code });

async function answer(thrown: unknown) {
  const log = vi.fn();
  const save = os.handler(() => {
    throw thrown;
  });
  const handler = new RPCHandler({ save }, { clientInterceptors: [sayDiskFull, onError(log)] });
  const request = new Request("http://127.0.0.1/rpc/save", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const { response } = await handler.handle(request, { prefix: "/rpc", context: {} });
  const { json } = (await response!.json()) as { json: { code: string; message: string } };
  return { status: response!.status, code: json.code, message: json.message, logged: log.mock };
}

it.each([
  ["a file of the server", withCode("ENOSPC")],
  ["one of two errors", new AggregateError([withCode("EIO"), withCode("ENOSPC")])],
  ["the database", new Error("Failed.", { cause: { originalCode: "53100", kind: "postgres" } })],
  [
    "the database library",
    Object.assign(new Error("Failed."), {
      code: "P2010",
      meta: { driverAdapterError: { cause: { originalCode: "53100" } } },
    }),
  ],
  [
    "the text of the database library",
    new Error("Invalid `prisma.run.updateMany()` invocation: Database error. Code: `53100`."),
  ],
])("names a full disk when %s says so, and logs the error itself", async (_who, error) => {
  const result = await answer(error);
  expect(result).toMatchObject({
    status: 507,
    code: "INSUFFICIENT_STORAGE",
    message: DISK_FULL_MESSAGE,
  });
  expect(result.logged.calls[0]![0]).toBe(error);
});

it("leaves every other error as it was", async () => {
  const elsewhere = new Error("No space left on device");
  for (const error of [elsewhere, withCode("EACCES"), new Error("Loop")]) {
    error.cause ??= error;
    expect(await answer(error)).toMatchObject({ status: 500, code: "INTERNAL_SERVER_ERROR" });
  }
});
