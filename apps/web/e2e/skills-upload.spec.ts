import { crc32 } from "node:zlib";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, openUserSettings, signup } from "./helpers";

/** A ZIP with its files stored as they are. */
function zip(files: Record<string, string>) {
  const entries: Buffer[] = [];
  const index: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of Object.entries(files)) {
    const name = Buffer.from(path);
    const data = Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    entries.push(local, name, data);
    index.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(index.length / 2, 8);
  end.writeUInt16LE(index.length / 2, 10);
  end.writeUInt32LE(Buffer.concat(index).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...entries, ...index, end]);
}

test("a skill comes in as a ZIP, is read, refused a second time and removed", async ({
  page,
}, testInfo) => {
  await signup(page, `skills-${Date.now()}@example.test`, "password12", "Fixture user");
  await completeOnboarding(page);
  await openUserSettings(page);
  const settings = page.getByTestId("user-settings");
  await settings.getByTestId("settings-nav-skills").click();
  await settings.getByRole("tab", { name: "Catalog", exact: true }).click();
  // A Mac adds the last two by itself when a person compresses a folder.
  const buffer = zip({
    "tea/SKILL.md": "---\nname: tea-brewing\ndescription: How to brew tea\n---\n\nSee warmth.md.\n",
    "tea/warmth.md": "Seventy degrees are enough.",
    "tea/.DS_Store": "view",
    "__MACOSX/tea/._SKILL.md": "view",
  });
  const upload = settings.locator('input[type="file"]');
  const file = { name: "tea.zip", mimeType: "application/zip", buffer };
  await upload.setInputFiles(file);
  const skill = settings.getByRole("button", { name: "tea-brewing", exact: true });
  await expect(skill).toBeVisible();
  await captureScreenshot(page, testInfo, "skills-upload");

  await skill.click();
  const text = page.getByRole("dialog", { name: "tea-brewing" });
  await expect(text).toContainText("See warmth.md.");
  await page.keyboard.press("Escape");
  await expect(text).toHaveCount(0);

  await upload.setInputFiles(file);
  await expect(settings.getByRole("alert")).toContainText("already exists");
  await captureScreenshot(page, testInfo, "skills-upload-again");

  await settings.getByRole("button", { name: "Actions for tea-brewing" }).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect(skill).toHaveCount(0);
});
