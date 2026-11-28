import { negativeMessage } from "../src/core/runtime/messages.ts";

const FRAME_HOST_LABEL = "frames.";
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function normalizeHostname(hostname) {
  return typeof hostname === "string" ? hostname.trim().toLowerCase().replace(/\.$/, "") : "";
}

export function createFrameHost(configured) {
  const requested = normalizeHostname(configured);
  const valid =
    requested !== "" &&
    requested !== "off" &&
    requested.startsWith(FRAME_HOST_LABEL) &&
    HOSTNAME.test(requested);
  if (requested && requested !== "off" && !valid) {
    console.warn(
      negativeMessage("LYRA_FRAME_HOST must be frames. followed by lyra's hostname, so site-isolated frames are off"),
    );
  }
  const host = valid ? requested : null;
  const parentHost = host ? host.slice(FRAME_HOST_LABEL.length) : null;

  return {
    host,
    isFrameHost(hostname) {
      return host !== null && normalizeHostname(hostname) === host;
    },
    metadataFor(hostname) {
      return host !== null && normalizeHostname(hostname) === parentHost
        ? { frameHost: host }
        : {};
    },
  };
}
