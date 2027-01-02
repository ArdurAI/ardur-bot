import { createAuth, passwordResetLink } from "@ardurbot/auth";
import { loadRootEnv } from "@ardurbot/core/node/load-root-env";
import { createDb } from "@ardurbot/db";
import { loadAppEnv } from "./app-env.js";

// For the person who runs the server: prints a link that sets a new password for one account.
loadRootEnv();
const email = process.argv[2];
if (!email) {
  process.stderr.write("Name the email address of the account.\n");
  process.exit(1);
}
const env = loadAppEnv();
const { prisma, pool } = createDb(env.databaseUrl);
try {
  const auth = createAuth(prisma, {
    secret: env.authSecret,
    baseURL: env.authUrl,
    webOrigin: env.webOrigin,
    signupsEnabled: env.signupsEnabled,
    signupAllowlist: env.signupAllowlist,
  });
  const link = await passwordResetLink(auth, env.webOrigin, email);
  if (link) {
    process.stdout.write(
      `This link sets a new password for ${email}. It works once, within an hour:\n${link}\n`,
    );
    if (/^(localhost|127\.|\[::1\])/.test(new URL(link).hostname)) {
      process.stdout.write("Open it on the computer that runs the server.\n");
    }
  } else {
    process.stderr.write(`No account uses ${email}.\n`);
    process.exitCode = 1;
  }
} finally {
  await prisma.$disconnect();
  await pool.end();
}
