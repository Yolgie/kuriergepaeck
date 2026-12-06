import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";

export class CheckFailed extends Error {}

export function check(condition, message) {
  if (!condition) throw new CheckFailed(message);
}

export async function within(action, message, milliseconds = 6000) {
  let timer;
  try {
    return await Promise.race([
      action,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new CheckFailed(message)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function ready(mailbox) {
  // Validate the actual WebSocket protocol rather than merely the open TCP port.
  const inbound = new WebSocket(mailbox);
  try {
    const [frame] = await within(once(inbound, "message"), "Mailbox welcome timed out");
    check(JSON.parse(frame).type === "welcome", "Mailbox welcome invalid");
  } finally {
    inbound.terminate();
  }
}

export async function staticFrontend(directory) {
  const files = new Map([
    ["/", ["index.html", "text/html; charset=utf-8"]],
    ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
    ["/worker.js", ["worker.js", "text/javascript; charset=utf-8"]],
    ["/pkg/kuriergepaeck_web.js", ["pkg/kuriergepaeck_web.js", "text/javascript; charset=utf-8"]],
    ["/pkg/kuriergepaeck_web_bg.wasm", ["pkg/kuriergepaeck_web_bg.wasm", "application/wasm"]],
  ]);
  const assets = new Map(await Promise.all([...files].map(async ([route, [file, type]]) => [
    route, [await readFile(join(directory, file)), type],
  ])));
  const server = createServer((request, response) => {
    const asset = assets.get(request.url);
    if (!asset || request.method !== "GET") return response.writeHead(404).end();
    const [body, type] = asset;
    response.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    }).end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); },
  };
}

export async function mailboxProxy(mailbox) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, maxPayload: 65536 });
  await once(server, "listening");
  const frames = [];
  const connections = new Set();
  let nextFault;
  let injected = 0;
  let overflow = false;

  function forward(source, destination, direction, relay) {
    source.on("message", data => {
      const raw = data.toString();
      const frame = JSON.parse(raw);
      const application = /^\d+$/.test(frame.phase) &&
        frame.type === (direction === "up" ? "add" : "message");
      if (frames.length < 1024) frames.push({ raw, direction, application, frame });
      else overflow = true;
      if (direction === "up" && frame.type === "bind") relay.side = frame.side;
      if (destination.readyState === WebSocket.CONNECTING) {
        destination.once("open", () => destination.send(raw));
        return;
      }
      if (destination.readyState !== WebSocket.OPEN) return;
      if (nextFault && direction === "down" && application && frame.side !== relay.side) {
        const fault = nextFault;
        nextFault = undefined;
        injected += 1;
        switch (fault) {
          case "replay":
            destination.send(raw);
            destination.send(raw);
            return;
          case "tamper":
            frame.body = (frame.body[0] === "0" ? "1" : "0") + frame.body.slice(1);
            destination.send(JSON.stringify(frame));
            return;
          case "relabel":
            frame.phase = String(Number(frame.phase) + 1);
            destination.send(JSON.stringify(frame));
            return;
        }
      }
      destination.send(raw);
    });
  }

  server.on("connection", (peer, request) => {
    if (request.url !== "/v1") {
      peer.close(1008);
      return;
    }
    const upstream = new WebSocket(mailbox, { maxPayload: 65536 });
    connections.add(upstream);
    const relay = {};
    forward(peer, upstream, "up", relay);
    forward(upstream, peer, "down", relay);
    upstream.on("error", () => peer.terminate());
    peer.on("error", () => upstream.terminate());
    upstream.on("close", () => {
      connections.delete(upstream);
      peer.terminate();
    });
    peer.on("close", () => upstream.terminate());
  });

  function cut() {
    for (const upstream of connections) upstream.terminate();
    for (const peer of server.clients) peer.terminate();
  }
  return {
    url: `ws://127.0.0.1:${server.address().port}/v1`,
    frames,
    cut,
    audit: () => check(!overflow, "Traffic capture exceeded its budget"),
    arm: fault => { nextFault = fault; },
    injected: () => injected,
    close: () => { cut(); return new Promise(resolve => server.close(resolve)); },
  };
}
