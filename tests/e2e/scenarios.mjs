import { check } from "./fixtures.mjs";
import { password, query, structured } from "./data.mjs";

function equal(actual, expected, description) {
  check(JSON.stringify(actual) === JSON.stringify(expected), description);
}

function appFrames(proxy) {
  return proxy.frames.filter(frame => frame.application && frame.direction === "up");
}

async function pair(fixture, mode = "manual", options = {}) {
  const browser = await fixture.browser();
  await browser.initiate(mode);
  const code = await browser.pairingCode();
  fixture.sensitive(code, code.slice(code.indexOf("-") + 1));
  const native = fixture.native({ mode: "join", code }, options);
  await Promise.all([browser.status("Authenticated"), native.event("authenticated")]);
  return { browser, native, code };
}

export const scenarios = [
  ["manual browser initiator, structured messages and correlation", async fixture => {
    const { browser, native, code } = await pair(fixture);
    check(/^\d+(?:-[a-z]+){4}$/.test(code), "Manual code does not contain four words");
    await browser.request("ping", structured);
    const pong = await browser.message("pong", 1);
    equal(pong.payload, structured, "Browser pong payload differs");
    check(pong.reply_to === 1 && pong.version === 1, "Browser pong correlation invalid");

    await browser.request("search_request", { query });
    const search = await browser.message("search_response", 2);
    equal(search.payload.entries, [{ id: "demo", title: query }], "Search entries differ");
    check(search.reply_to === 2, "Search correlation invalid");

    await browser.request("credential_request", { entry_id: "demo" });
    const credential = await browser.message("credential_response", 3);
    check(credential.payload.password === password && credential.reply_to === 3, "Credential response invalid");

    native.request("ping", structured);
    const reply = await native.event("received", event => event.message.type === "pong");
    equal(reply.message.payload, structured, "Native pong payload differs");
    check(reply.message.reply_to === 4, "Native pong correlation invalid");
    check(appFrames(fixture.proxy).length === 8, "Unexpected number of application frames");
    check(appFrames(fixture.proxy).every(({ frame }) => /^[a-f0-9]+$/.test(frame.body)),
      "Expected hexadecimal ciphertext frames");
    await browser.end();
    await Promise.all([browser.status("Closed (terminated)"), native.event("closed", event => event.reason === "terminated")]);
    const old = fixture.native({ mode: "join", code });
    await old.event("closed", event => event.reason === "code_unavailable");
    check(!old.events.some(event => event.event === "authenticated"), "Consumed pairing code authenticated");
    await pair(fixture);
  }],
  ["high-entropy native initiator uses versioned QR payload", async fixture => {
    const native = fixture.native({ mode: "high_entropy" });
    const { code, qr } = await native.event("code");
    fixture.sensitive(code, qr, code.split("-")[1]);
    check(/^\d+-[a-f0-9]{32}$/.test(code) && qr === `kuriergepaeck:v1:${code}`, "Invalid QR format");
    const browser = await fixture.browser();
    await browser.join(qr);
    await Promise.all([browser.status("Authenticated"), native.event("authenticated")]);
    native.request("credential_request", { entry_id: "missing" });
    const result = await native.event("received", event => event.message.type === "error");
    check(result.message.reply_to === 1 && result.message.payload.code === "unknown_entry", "Error response invalid");
    native.end();
    await browser.status("Closed (terminated)");
    await native.event("closed", event => event.reason === "terminated");
  }],
  ["wrong code rejects PAKE and exposes no application data", async fixture => {
    const browser = await fixture.browser();
    await browser.initiate("high_entropy");
    const code = await browser.pairingCode();
    fixture.sensitive(code, code.split("-")[1], await browser.pairingCode("#qr"));
    const wrong = code.slice(0, -1) + (code.endsWith("a") ? "b" : "a");
    fixture.sensitive(wrong, wrong.split("-")[1]);
    const native = fixture.native({ mode: "join", code: wrong });
    await Promise.all([
      browser.status("Closed (authentication_failed)"),
      native.event("closed", event => event.reason === "authentication_failed"),
    ]);
    check(appFrames(fixture.proxy).length === 0, "Application frame sent after failed PAKE");
    check(!native.events.some(event => event.event === "authenticated"), "Wrong code authenticated");
    const retry = fixture.native({ mode: "join", code }, { timeout_ms: 1000 });
    await retry.event("closed");
    check(!retry.events.some(event => event.event === "authenticated"), "Failed pairing became reusable");
    await pair(fixture);
  }],
  ["independent sessions and AppID namespace", async fixture => {
    const first = await pair(fixture);
    const second = await fixture.browser();
    await second.initiate("manual");
    const code = await second.pairingCode();
    fixture.sensitive(code, code.slice(code.indexOf("-") + 1));
    const wrong = fixture.native({ mode: "join", code }, { app_id: "io.github.yolgie.other-poc/v1" });
    await wrong.event("closed", event => event.reason === "code_unavailable");
    const native = fixture.native({ mode: "join", code });
    await Promise.all([second.status("Authenticated"), native.event("authenticated")]);

    await Promise.all([
      first.browser.request("ping", { session: "one" }),
      second.request("ping", { session: "two" }),
    ]);
    equal((await first.browser.message("pong", 1)).payload, { session: "one" }, "First session leaked");
    equal((await second.message("pong", 1)).payload, { session: "two" }, "Second session leaked");
  }],
  ["relay replay cannot cause duplicate application operations", async fixture => {
    const { browser } = await pair(fixture);
    fixture.proxy.arm("replay");
    await browser.request("credential_request", { entry_id: "demo" });
    await browser.message("credential_response", 1);
    await browser.request("ping", structured);
    const pong = await browser.message("pong", 2);
    check(pong.reply_to === 2, "Replay affected correlation");
    check(fixture.proxy.injected() === 1 && appFrames(fixture.proxy).length === 4,
      "Replay duplicated an application operation or injection was missed");
  }],
  ...["tamper", "relabel"].map(fault => [`relay ${fault} rejects authenticated ciphertext`, async fixture => {
    const { browser, native } = await pair(fixture);
    fixture.proxy.arm(fault);
    native.request("ping", structured);
    await browser.status("Closed (integrity_failed)");
    check(fixture.proxy.injected() === 1, "Integrity fault was not injected");
    check(appFrames(fixture.proxy).length === 1 && await browser.result() === "", "Modified data reached application");
  }]),
  ["browser disconnect expires native and permits a new session", async fixture => {
    const { browser, native } = await pair(fixture, "manual", { timeout_ms: 2500 });
    await browser.close();
    await native.event("closed", event => event.reason === "timeout");
    await pair(fixture);
  }],
  ["native disconnect expires browser and permits a new session", async fixture => {
    const { browser, native } = await pair(fixture);
    await native.close();
    await browser.status("Closed (timeout)", 18000);
    await pair(fixture);
  }],
  ["relay connection loss closes both clients and permits a new session", async fixture => {
    const { browser, native } = await pair(fixture);
    fixture.proxy.cut();
    await Promise.all([
      browser.status("Closed (connection_lost)"),
      native.event("closed", event => event.reason === "connection_lost"),
    ]);
    await pair(fixture);
  }],
  ["unclaimed pairing expires and cannot authenticate later", async fixture => {
    const native = fixture.native({ mode: "high_entropy" }, { timeout_ms: 1500 });
    const { code, qr } = await native.event("code");
    fixture.sensitive(code, qr, code.split("-")[1]);
    await native.event("closed", event => event.reason === "timeout");
    // Upstream may keep an orphaned nameplate. A bounded join with no live peer must fail.
    const late = fixture.native({ mode: "join", code }, { timeout_ms: 1500 });
    await late.event("closed", event => ["timeout", "code_unavailable"].includes(event.reason));
    check(!late.events.some(event => event.event === "authenticated"), "Expired code authenticated");
    await pair(fixture);
  }],
  ["local size limit preserves the authenticated session", async fixture => {
    const { browser } = await pair(fixture);
    await browser.request("ping", "X".repeat(4096));
    await browser.rejected("too_large");
    check(!appFrames(fixture.proxy).length, "Oversized local frame reached relay");
    await browser.request("ping", structured);
    check((await browser.message("pong", 1)).reply_to === 1, "Rejected local input advanced sequence");
  }],
  ...[
    ["malformed", "malformed"],
    ["version", "unsupported_version"],
    ["unknown", "unknown_type"],
    ["too_large", "too_large"],
    ["unsolicited_response", "invalid_state"],
  ].map(([fault, reason]) => [`authenticated peer sends ${fault}`, async fixture => {
    const { browser, native } = await pair(fixture);
    native.fixture(fault);
    await browser.status(`Closed (${reason})`);
    check(appFrames(fixture.proxy).length === 1 && await browser.result() === "", "Invalid envelope got an application response");
  }]),
];
