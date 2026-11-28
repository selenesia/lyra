import { isHtmlMimeType, isXmlMimeType, FolioHeaders } from "@/shared";
import { BareResponse } from "@mercuryworkshop/proxy-transports";
import { FolioFetchParsed } from ".";

export function normalizeContentType(
	parsed: FolioFetchParsed,
	headers: FolioHeaders
) {
	if (!isDocument(parsed)) return;

	const ct = headers.get("content-type");
	if (!ct) return;
	if (!isHtmlMimeType(ct)) return;

	headers.set("content-type", "text/html; charset=utf-8");
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

export function isRedirect(response: BareResponse) {
	return REDIRECT_STATUSES.has(response.status);
}

export function hasNullBodyStatus(response: BareResponse) {
	return NULL_BODY_STATUSES.has(response.status);
}

const RENDERED_DOCUMENT_DESTINATIONS = new Set([
	"document",
	"iframe",
	"frame",
	"object",
	"embed",
]);

export function sandboxUnrewritableDocument(
	parsed: FolioFetchParsed,
	headers: FolioHeaders
) {
	if (!RENDERED_DOCUMENT_DESTINATIONS.has(parsed.destination)) return;
	if (!isXmlMimeType(headers.get("content-type") ?? "")) return;
	headers.set("content-security-policy", "sandbox");
}

export function isDocument(parsed: FolioFetchParsed) {
	return parsed.destination === "document" || parsed.destination === "iframe";
}

export function createReferrerString(
	clientUrl: URL,
	resource: URL,
	policy: string | null
): string {
	policy ||= "strict-origin-when-cross-origin";
	const originIsHttps = clientUrl.protocol === "https:";
	const destIsHttps = resource.protocol === "https:";

	const isPotentialDowngrade = originIsHttps && !destIsHttps;

	const isSameOrigin =
		clientUrl.protocol === resource.protocol &&
		clientUrl.host === resource.host;

	const referrerOrigin = clientUrl.origin;

	const referrerUrl = new URL(clientUrl.href);
	referrerUrl.hash = "";
	const referrerUrlString = referrerUrl.href;

	switch (policy) {
		case "no-referrer":
			return "";

		case "no-referrer-when-downgrade":
			if (isPotentialDowngrade) return "";
			return referrerUrlString;

		case "same-origin":
			if (isSameOrigin) return referrerUrlString;
			return "";

		case "origin":
			return referrerOrigin === "null" ? "" : referrerOrigin + "/";

		case "strict-origin":
			if (isPotentialDowngrade) return "";
			return referrerOrigin === "null" ? "" : referrerOrigin + "/";

		case "origin-when-cross-origin":
			if (isSameOrigin) return referrerUrlString;
			return referrerOrigin === "null" ? "" : referrerOrigin + "/";

		case "strict-origin-when-cross-origin":
			if (isSameOrigin) return referrerUrlString;
			if (isPotentialDowngrade) return "";
			return referrerOrigin === "null" ? "" : referrerOrigin + "/";

		case "unsafe-url":
			return referrerUrlString;

		default:
			return "";
	}
}
