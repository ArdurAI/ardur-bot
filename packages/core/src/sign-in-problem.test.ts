import { expect, it } from "vitest";
import { signInProblem } from "./sign-in-problem.js";

it("knows what the account service refused", () => {
  const refused = (code: string, message = "") => signInProblem(400, { code, message });
  expect(signInProblem(401, { code: "INVALID_EMAIL_OR_PASSWORD" })).toBe("credentials");
  expect(refused("USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL")).toBe("taken");
  expect(refused("PASSWORD_TOO_LONG")).toBe("password-length");
  expect(refused("INVALID_TOKEN")).toBe("reset-link");
  expect(refused("VALIDATION_ERROR", "[body.email] Invalid email address")).toBe("email");
  expect(refused("VALIDATION_ERROR", "[body.password] Too small")).toBe("password-length");
  expect(signInProblem(403, { code: "EMAIL_NOT_VERIFIED" })).toBe("unconfirmed");
  expect(signInProblem(429, { message: "Too many requests. Please try again later." })).toBe(
    "wait",
  );
});

it("leaves everything else to the caller", () => {
  expect(signInProblem(400, { message: "Registration is closed" })).toBeUndefined();
  expect(
    signInProblem(400, { code: "VALIDATION_ERROR", message: "[body.name] x" }),
  ).toBeUndefined();
  expect(signInProblem(502, null)).toBeUndefined();
  expect(signInProblem(500, "text")).toBeUndefined();
});
