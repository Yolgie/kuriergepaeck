import { readFile, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { openBrowser, startNative } from "./clients.mjs";
import { password, query, structured } from "./data.mjs";
import { CheckFailed, check, mailboxProxy, ready, staticFrontend, within } from "./fixtures.mjs";
import { scenarios } from "./scenarios.mjs";

const mailbox = process.env.MAILBOX_URL ?? "ws://mailbox:4000/v1";
const mailboxLog = process.env.MAILBOX_LOG ?? "/diagnostics/mailbox.log";
const webRoot = process.env.WEB_ROOT ?? "/opt/web";
const nativeBin = process.env.NATIVE_BIN ?? "/opt/kuriergepaeck-native";
const reportPath = process.env.REPORT_PATH ?? "/tmp/wormhole-report.json";
const outcomes = [];
let frontend;
let browser;

async function scenario(name, run) {
  const proxy = await mailboxProxy(mailbox);
  const clients = [];
  const markers = new Set([password, query, structured.label, "payload-only-fJ6KB"]);
  const fixture = {
    proxy,
    browser: async () => {
      const client = await openBrowser(browser, frontend.url, proxy.url);
      clients.push(client);
      return client;
    },
    native: (pairing, options) => {
      const client = startNative(nativeBin, proxy.url, pairing, options);
      clients.push(client);
      return client;
    },
    sensitive: (...values) => values.forEach(value => markers.add(value)),
  };
  let failure;
  try {
    await within(run(fixture), "Scenario timed out", 24000);
  } catch (error) {
    failure = error;
  } finally {
    const cleaned = await Promise.allSettled([...clients.map(client => client.close()), proxy.close()]);
    try {
      check(cleaned.every(result => result.status === "fulfilled"), "Client or proxy cleanup failed");
      proxy.audit();
      const diagnostics = [await readFile(mailboxLog, "utf8"), ...clients.flatMap(client => client.diagnostics)];
      for (const marker of markers) {
        if (!marker) continue;
        const hexadecimal = Buffer.from(marker).toString("hex");
        check(diagnostics.every(line => !line.includes(marker) && !line.includes(hexadecimal)),
          "Sensitive fixture value found in diagnostics");
        check(proxy.frames.every(({ raw, frame }) =>
          !raw.includes(marker) && !raw.includes(hexadecimal) &&
          !(typeof frame.body === "string" && Buffer.from(frame.body, "hex").toString().includes(marker))),
        "Sensitive fixture value found in mailbox traffic");
      }
    } catch (error) {
      failure = error;
    }
  }

  const counts = {
    frames: proxy.frames.length,
    applicationFrames: proxy.frames.filter(frame => frame.application && frame.direction === "up").length,
    networkFaults: proxy.injected(),
  };
  if (failure) {
    // All CheckFailed messages are fixed strings authored in the suite.
    const symptom = failure instanceof CheckFailed ? failure.message : "Browser or infrastructure operation failed";
    outcomes.push({ name, result: "failed", symptom, ...counts });
    console.log(`FAIL ${name} [${symptom}]`);
  } else {
    outcomes.push({ name, result: "passed", ...counts });
    console.log(`PASS ${name}`);
  }
}

try {
  await ready(mailbox);
  frontend = await staticFrontend(webRoot);
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ["--disable-dev-shm-usage"],
  });
  for (const [name, run] of scenarios) await scenario(name, run);
} catch {
  outcomes.push({ name: "suite infrastructure", result: "failed", symptom: "Setup or execution failed" });
  console.log("FAIL suite infrastructure");
} finally {
  await browser?.close();
  await frontend?.close();
  await writeFile(reportPath, `${JSON.stringify(outcomes, null, 2)}\n`, { mode: 0o600 });
}
if (outcomes.some(outcome => outcome.result === "failed")) process.exitCode = 1;
