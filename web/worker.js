import init, { BrowserSession } from "./pkg/kuriergepaeck_web.js";

let session;
self.onmessage = async ({ data }) => {
  try {
    if (data.start) {
      await init();
      session = new BrowserSession();
      session.begin(JSON.stringify(data.start), event => self.postMessage(JSON.parse(event)));
    } else if (!session?.submit(JSON.stringify(data))) {
      self.postMessage({ event: "rejected", reason: "invalid_input" });
    }
  } catch {
    self.postMessage({ event: "closed", reason: "invalid_input" });
  }
};
self.onunhandledrejection = event => {
  event.preventDefault();
  self.postMessage({ event: "closed", reason: "connection_lost" });
};
