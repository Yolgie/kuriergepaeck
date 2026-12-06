import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { check, within } from "./fixtures.mjs";

export async function openBrowser(browser, url, mailbox) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const diagnostics = [];
    page.on("console", message => diagnostics.push(message.text()));
    page.on("pageerror", error => diagnostics.push(error.message));
    page.setDefaultTimeout(5000);
    await page.goto(url);
    await page.locator("#mailbox").fill(mailbox);
    async function read(id) {
      return (await page.locator(id).textContent()) ?? "";
    }
    return {
      diagnostics,
      close: () => context.close(),
      initiate: mode => page.locator(mode === "manual" ? "#manual" : "#high").click(),
      pairingCode: async (id = "#code") => {
        await page.waitForFunction(selector => document.querySelector(selector).textContent, id);
        return read(id);
      },
      join: async code => {
        await page.locator("#join-code").fill(code);
        await page.locator("#join").click();
      },
      status: (text, timeout = 6000) => page.waitForFunction(
        value => document.querySelector("#status").textContent === value, text, { timeout },
      ),
      closed: () => page.waitForFunction(
        () => document.querySelector("#status").textContent.startsWith("Closed"),
      ),
      request: async (kind, payload) => {
        await page.locator("#operation").selectOption(kind);
        await page.locator("#payload").fill(JSON.stringify(payload));
        await page.locator("#send").click();
      },
      message: async (kind, id) => {
        await page.waitForFunction(({ kind, id }) => {
          try {
            const message = JSON.parse(document.querySelector("#result").textContent);
            return message.type === kind && (id === undefined || message.id === id);
          } catch {
            return false;
          }
        }, { kind, id });
        return JSON.parse(await read("#result"));
      },
      rejected: reason => page.waitForFunction(
        value => document.querySelector("#result").textContent === `Request rejected (${value})`, reason,
      ),
      result: () => read("#result"),
      end: () => page.locator("#end").click(),
    };
  } catch (error) {
    await context.close();
    throw error;
  }
}

export function startNative(binary, mailbox, pairing, options = {}) {
  const client = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise(resolve => {
    client.once("close", resolve);
    client.once("error", resolve);
  });
  const diagnostics = [];
  client.stderr.setEncoding("utf8").on("data", chunk => diagnostics.push(chunk));
  client.stdin.on("error", () => {});
  const output = createInterface({ input: client.stdout });
  const events = [];
  const waiters = new Set();
  output.on("line", line => {
    try {
      const event = JSON.parse(line);
      events.push(event);
      for (const notify of waiters) notify(event);
    } catch {
      diagnostics.push(line);
    }
  });

  function send(data) {
    client.stdin.write(`${JSON.stringify(data)}\n`);
  }
  send({ mailbox, pairing, ...options });
  async function event(type, predicate = () => true) {
    const matches = data => data.event === type && predicate(data);
    const previous = events.find(matches);
    if (previous) return previous;
    let notify;
    const pending = new Promise(resolve => {
      notify = data => { if (matches(data)) resolve(data); };
      waiters.add(notify);
    });
    try {
      const result = await within(Promise.race([pending, exited.then(() => events.find(matches))]),
        `Native event timed out (${type})`);
      check(result, `Native event missing (${type})`);
      return result;
    } finally {
      waiters.delete(notify);
    }
  }

  return {
    diagnostics,
    events,
    event,
    request: (kind, payload) => send({ command: "request", kind, payload }),
    fixture: fixture => send({ command: "send_fixture", fixture }),
    end: () => send({ command: "end" }),
    exited: () => within(exited, "Native process did not exit"),
    async close() {
      client.stdin.end();
      client.kill("SIGKILL");
      await within(exited, "Native process did not exit");
    },
  };
}
