import { NEGATIVE, negativeMessage } from "../runtime/messages";

export const FRAME_HOST_MESSAGE = "lyra-frame-host";
const FRAME_HOST_LABEL = "frames.";
const FRAME_HOST_SCOPE = "/f";
const LINK_INTERVAL_MS = 200;
const WORKER_ACTIVATION_TIMEOUT_MS = 10_000;

type FrameHostController = {
  connectFrameHost(
    origin: string,
    send: (message: unknown, transfer: Transferable[]) => void,
  ): void;
  disconnectFrameHost(): void;
};

type FrameHostLocation = Pick<Location, "protocol" | "hostname" | "port">;

type FrameHostState = "ready" | "revive" | "failed";

type ControllerInit = { prefix: string; id: string };

function originFor(location: FrameHostLocation, hostname: string): string {
  return `${location.protocol}//${hostname}${location.port ? `:${location.port}` : ""}`;
}

export function frameHostOrigin(
  frameHost: unknown,
  location: FrameHostLocation,
): string | null {
  if (
    typeof frameHost !== "string" ||
    frameHost !== FRAME_HOST_LABEL + location.hostname ||
    (location.protocol !== "https:" && location.protocol !== "http:")
  ) {
    return null;
  }
  return originFor(location, frameHost);
}

export function frameHostParentOrigin(
  location: FrameHostLocation,
): string | null {
  if (!location.hostname.startsWith(FRAME_HOST_LABEL)) return null;
  const parentHost = location.hostname.slice(FRAME_HOST_LABEL.length);
  return parentHost ? originFor(location, parentHost) : null;
}

function readControllerInit(message: unknown): ControllerInit | null {
  const init = (message as { $controller$init?: unknown } | null)
    ?.$controller$init as Partial<ControllerInit> | undefined;
  if (
    !init ||
    typeof init.prefix !== "string" ||
    typeof init.id !== "string" ||
    !/^[a-z0-9]+$/.test(init.id) ||
    !init.prefix.endsWith(`/f/${init.id}/`)
  ) {
    return null;
  }
  return { prefix: init.prefix, id: init.id };
}

function frameHostState(data: unknown): FrameHostState | null {
  const message = data as { type?: unknown; state?: unknown } | null;
  if (message?.type !== FRAME_HOST_MESSAGE) return null;
  return message.state === "ready" ||
    message.state === "revive" ||
    message.state === "failed"
    ? message.state
    : null;
}

export function attachFrameHost(
  controller: FrameHostController,
  origin: string,
): () => void {
  const broker = document.createElement("iframe");
  broker.src = new URL("/", origin).href;
  broker.allow = "cross-origin-isolated";
  broker.hidden = true;
  broker.tabIndex = -1;
  broker.setAttribute("aria-hidden", "true");
  broker.style.display = "none";

  let linkedAt = 0;
  const send = (message: unknown, transfer: Transferable[]) => {
    broker.contentWindow?.postMessage(
      { type: FRAME_HOST_MESSAGE, message },
      origin,
      transfer,
    );
  };
  const onMessage = (event: MessageEvent) => {
    if (event.origin !== origin || event.source !== broker.contentWindow) {
      return;
    }
    const state = frameHostState(event.data);
    if (state === "failed") {
      controller.disconnectFrameHost();
      return;
    }
    if (!state) return;
    const now = Date.now();
    if (state === "revive" && now - linkedAt < LINK_INTERVAL_MS) return;
    linkedAt = now;
    try {
      controller.connectFrameHost(origin, send);
    } catch (error) {
      console.error("site-isolated frames are unavailable:", error, NEGATIVE);
    }
  };

  window.addEventListener("message", onMessage);
  document.body.append(broker);
  return () => {
    window.removeEventListener("message", onMessage);
    controller.disconnectFrameHost();
    broker.remove();
  };
}

async function activeWorker(
  registration: ServiceWorkerRegistration,
): Promise<ServiceWorker> {
  if (registration.active) return registration.active;
  const pending = registration.installing || registration.waiting;
  if (pending) {
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(resolve, WORKER_ACTIVATION_TIMEOUT_MS);
      const onStateChange = () => {
        if (pending.state !== "activated" && pending.state !== "redundant") {
          return;
        }
        clearTimeout(timeout);
        pending.removeEventListener("statechange", onStateChange);
        resolve();
      };
      pending.addEventListener("statechange", onStateChange);
      onStateChange();
    });
  }
  if (!registration.active) {
    throw new Error(negativeMessage("frame host service worker did not activate"));
  }
  return registration.active;
}

export async function runFrameHostBroker(): Promise<void> {
  const parentOrigin = frameHostParentOrigin(location);
  if (!parentOrigin || window.parent === window) return;
  const report = (state: FrameHostState) => {
    window.parent.postMessage({ type: FRAME_HOST_MESSAGE, state }, parentOrigin);
  };

  let registration: ServiceWorkerRegistration;
  try {
    registration = await navigator.serviceWorker.register("/b/sw.js", {
      scope: FRAME_HOST_SCOPE,
      updateViaCache: "none",
    });
    await activeWorker(registration);
  } catch (error) {
    console.error("frame host service worker failed:", error, NEGATIVE);
    report("failed");
    return;
  }

  navigator.serviceWorker.addEventListener("message", (event) => {
    if ((event.data as { $controller$swrevive?: unknown } | null)?.$controller$swrevive) {
      report("revive");
    }
  });
  window.addEventListener("message", (event) => {
    if (event.origin !== parentOrigin || event.source !== window.parent) return;
    const data = event.data as { type?: unknown; message?: unknown } | null;
    if (data?.type !== FRAME_HOST_MESSAGE) return;
    const init = readControllerInit(data.message);
    const port = event.ports[0];
    const worker = registration.active;
    if (!init || !port || !worker) return;
    worker.postMessage({ $controller$init: init }, [port]);
  });
  report("ready");
}
