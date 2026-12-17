const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map(node => [node.id, node]));
const {
  mailbox, manual, high, "join-code": joinCode, join, code, qr, status,
  operation, payload, send, end, result,
} = elements;

let worker;
let authenticated = false;
let waiting = false;
let closing = false;

function controls() {
  for (const element of [mailbox, manual, high, joinCode, join]) {
    element.disabled = Boolean(worker);
  }
  for (const element of [operation, payload, send]) {
    element.disabled = !authenticated || waiting || closing;
  }
  end.disabled = !worker || closing;
}

function finish(reason) {
  worker?.terminate();
  worker = undefined;
  authenticated = waiting = closing = false;
  status.textContent = `Closed (${reason})`;
  code.textContent = qr.textContent = result.textContent = "";
  payload.value = "null";
  controls();
}

function begin(mode) {
  const request = { mailbox: mailbox.value, pairing: { mode } };
  if (mode === "join") request.pairing.code = joinCode.value;
  joinCode.value = "";
  status.textContent = "Pairing";
  const sessionWorker = new Worker("./worker.js", { type: "module" });
  worker = sessionWorker;
  sessionWorker.onerror = event => {
    event.preventDefault();
    if (worker === sessionWorker) finish("connection_lost");
  };
  sessionWorker.onmessage = ({ data }) => {
    if (worker !== sessionWorker) return;
    switch (data.event) {
      case "code":
        code.textContent = data.code;
        qr.textContent = data.qr ?? "";
        break;
      case "authenticated":
        authenticated = true;
        code.textContent = qr.textContent = "";
        status.textContent = "Authenticated";
        break;
      case "received":
        result.textContent = JSON.stringify(data.message);
        // Keep a pending local request disabled while handling requests from the peer.
        if (data.message.reply_to !== undefined) waiting = false;
        break;
      case "rejected":
        waiting = false;
        result.textContent = `Request rejected (${data.reason})`;
        break;
      case "closed":
        finish(typeof data.reason === "string" ? data.reason : data.reason.protocol);
        break;
    }
    controls();
  };
  controls();
  sessionWorker.postMessage({ start: request });
}

manual.onclick = () => begin("manual");
high.onclick = () => begin("high_entropy");
join.onclick = () => begin("join");
send.onclick = () => {
  try {
    const value = JSON.parse(payload.value);
    worker.postMessage({ command: "request", kind: operation.value, payload: value });
    waiting = true;
    controls();
  } catch {
    result.textContent = "Enter valid JSON.";
  }
};
end.onclick = () => {
  if (!authenticated) {
    finish("cancelled");
    return;
  }
  closing = true;
  controls();
  worker.postMessage({ command: "end" });
};
window.addEventListener("pagehide", () => {
  joinCode.value = "";
  if (worker) finish("cancelled");
});
