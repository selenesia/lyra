import { openRoute, sealRoute, sealRoutePrefix, sealRouteSegment } from "../route";
import { FolioContext } from "@/shared";
import { registrableDomain } from "@/shared/domain";
import { rewriteJs } from "@rewriters/js";
import { QP } from "@/fetch/parse";

import {
	TextEncoder_encode,
	_URL,
	_URLSearchParams,
	atob,
	String,
	URL_createObjectURL,
} from "../snapshot";

export type NavigationType = "user" | "link" | "location";

export type RewriteUrlOptions = {
	referrerPolicy?: string;
	isModule?: boolean;
	navigateType?: NavigationType;
	topFrame?: string;
	parentFrame?: string;
	isIframe?: string;
	selfNavigation?: boolean;
	mode?: string;
	credentials?: string;
	destination?: RequestDestination;
};

export type URLMeta = {
	origin: _URL;
	base: _URL;
	topFrameName?: string;
	parentFrameName?: string;
	referrerPolicy?: string;
	ancestorOrigins?: string[];
	documentOrigin?: string;
};

const MAX_ANCESTOR_ORIGINS = 32;
const ANCESTOR_ORIGIN = /^(?:null|https?:\/\/[^/?#,\s]+)$/;

export function parseAncestorOrigins(value: string | null | undefined): string[] | undefined {
	if (value === undefined || value === null) return undefined;
	if (value === "") return [];
	const origins = value.split(",");
	if (origins.length > MAX_ANCESTOR_ORIGINS) return undefined;
	return origins.every((origin) => ANCESTOR_ORIGIN.test(origin)) ? origins : undefined;
}

function documentOrigin(meta: URLMeta): string {
	return meta.documentOrigin ?? meta.origin.origin;
}

function schemefulSite(origin: string): string | null {
	const url = tryCanParseURL(origin);
	if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return null;
	return url.protocol + registrableDomain(url.hostname);
}

export function isCrossSiteFrame(target: string, meta: URLMeta): boolean {
	const parentSite = schemefulSite(documentOrigin(meta));
	return parentSite === null || parentSite !== schemefulSite(target);
}

type FrameRoute = {
	prefix: URL;
	topFrame?: string;
	parentFrame?: string;
	isIframe?: string;
	ancestorOrigins?: string[];
};

function frameRoute(
	url: _URL,
	context: FolioContext,
	meta: URLMeta,
	options?: RewriteUrlOptions
): FrameRoute {
	if (options?.isIframe) {
		return {
			prefix:
				context.crossSitePrefix && isCrossSiteFrame(url.origin, meta)
					? context.crossSitePrefix
					: context.prefix,
			topFrame: options.topFrame,
			parentFrame: options.parentFrame,
			isIframe: options.isIframe,
			ancestorOrigins: [documentOrigin(meta), ...(meta.ancestorOrigins ?? [])].slice(
				0,
				MAX_ANCESTOR_ORIGINS
			),
		};
	}
	if (options?.selfNavigation && meta.ancestorOrigins?.length) {
		return {
			prefix: context.prefix,
			topFrame: meta.topFrameName ?? undefined,
			parentFrame: meta.parentFrameName ?? undefined,
			isIframe: "1",
			ancestorOrigins: meta.ancestorOrigins,
		};
	}
	return {
		prefix: context.prefix,
		topFrame: options?.topFrame,
		parentFrame: options?.parentFrame,
	};
}

function isRouteUrl(url: _URL, prefix: URL | undefined): boolean {
	return (
		!!prefix &&
		url.origin === prefix.origin &&
		(url.pathname === routeRoot(prefix) || url.pathname.startsWith(prefix.pathname))
	);
}

function tryCanParseURL(url: string, origin?: string | URL): _URL | null {
	try {
		return new _URL(url, origin);
	} catch {
		return null;
	}
}

export function rewriteBlob(
	url: string,
	context: FolioContext,
	meta: URLMeta
) {
	const blob = new _URL(url.substring("blob:".length));

	return "blob:" + meta.origin.origin + blob.pathname;
}

export function unrewriteBlob(
	url: string,
	context: FolioContext,
	_meta: URLMeta
) {
	const blob = new _URL(url.substring("blob:".length));

	return "blob:" + context.prefix.origin + blob.pathname;
}

function dataToBlob(url: string) {
	const commaIndex = url.indexOf(",");
	if (commaIndex === -1) return null;

	const meta = url.slice("data:".length, commaIndex);
	const data = url.slice(commaIndex + 1);

	const metaParts = meta.split(";");
	const mediaType = metaParts.shift() || "";
	const isBase64 = metaParts.some((part) => part.toLowerCase() === "base64");
	const params = metaParts.filter(
		(part) => part && part.toLowerCase() !== "base64"
	);

	let type = mediaType || "text/plain";
	if (!mediaType) {
		const hasCharset = params.some((part) =>
			part.toLowerCase().startsWith("charset=")
		);
		if (!hasCharset) {
			params.push("charset=US-ASCII");
		}
	}
	if (params.length) type += ";" + params.join(";");

	let bytes: Uint8Array;
	if (isBase64) {
		let base64 = data.replace(/\s/g, "");
		base64 = base64.replace(/-/g, "+").replace(/_/g, "/");
		const binString = atob(base64);
		bytes = new Uint8Array(binString.length);
		for (let i = 0; i < binString.length; i++) {
			bytes[i] = binString.charCodeAt(i);
		}
	} else {
		let decoded = data;
		try {
			decoded = decodeURIComponent(data);
		} catch {
			// If decode fails, fall back to raw data.
		}
		bytes = TextEncoder_encode(decoded);
	}

	const blob = new Blob([Uint8Array.from(bytes)], { type });
	const objectUrl = URL_createObjectURL(blob);
	return { blob, objectUrl };
}

type ProxiedUrl = { prefix: URL; target: string; search: string; fragment: string };

const PATH_SEGMENT = /^[A-Za-z0-9][\w.!~*'()%-]*$/;
const FRAGMENT = /^[\w.!~*'()%-]*$/;
const FORM_SAFE = /^[\w.*-]*$/;
const FORM_ESCAPE = /[!'()~]|%20/g;

const routeRoots = new Map<string, string>();
function routeRoot(routePrefix: URL): string {
	const pathname = routePrefix.pathname;
	let root = routeRoots.get(pathname);
	if (root === undefined) {
		root = pathname.replace(/\/f\/.*$/, "/f");
		if (routeRoots.size >= 64) routeRoots.clear();
		routeRoots.set(pathname, root);
	}
	return root;
}

function formComponent(value: string): string | null {
	if (FORM_SAFE.test(value)) return value;
	let encoded: string;
	try {
		encoded = encodeURIComponent(value);
	} catch {
		return null;
	}
	return encoded.replace(FORM_ESCAPE, (c) =>
		c === "%20" ? "+" : "%" + c.charCodeAt(0).toString(16).toUpperCase()
	);
}

function proxiedSearch(entries: [string, string][]): string {
	if (entries.length === 0) return "";
	let search = "";
	for (const [key, value] of entries) {
		const encodedKey = formComponent(key);
		const encodedValue = formComponent(value);
		if (encodedKey === null || encodedValue === null) {
			const params = new _URLSearchParams();
			for (const [k, v] of entries) params.set(k, v);
			return "?" + params.toString();
		}
		search += (search ? "&" : "?") + encodedKey + "=" + encodedValue;
	}
	return search;
}

function joinProxiedUrl(url: ProxiedUrl): string {
	return (
		url.prefix.href +
		url.target +
		url.search +
		(url.fragment ? "#" + url.fragment : "")
	);
}

function rewriteUrlInternal(
	url: string | URL,
	context: FolioContext,
	meta: URLMeta,
	options?: RewriteUrlOptions
): string | ProxiedUrl {
	url = String(url);

	if (url.startsWith("javascript:")) {
		return (
			"javascript:" +
			rewriteJs(
				url.slice("javascript:".length),
				"(javascript: url)",
				context,
				meta
			)
		);
	} else if (url.startsWith("blob:")) {
		return context.prefix.href + url;
	} else if (url.startsWith("data:")) {
		const URL_MAX_LENGTH = 1024 * 1024 * 2;
		const BUFFER = 1024;
		if (url.length + context.prefix.href.length + BUFFER > URL_MAX_LENGTH) {
			const { objectUrl } = dataToBlob(url);
			return (
				context.prefix.href +
				rewriteBlob(objectUrl, context, meta) +
				"?" +
				QP.fakeDataURL +
				"=1"
			);
		}

		return context.prefix.href + url;
	} else if (url.startsWith("mailto:") || url.startsWith("about:")) {
		return url;
	} else {
		let base = meta.base.href;

		if (base.startsWith("about:"))
			base = unrewriteUrl(self.location.href, context);
		const realUrl = tryCanParseURL(url, base);
		if (!realUrl) return url;

		if (realUrl.protocol != "http:" && realUrl.protocol != "https:") {
			return url;
		}

		if (
			isRouteUrl(realUrl, context.routePrefix ?? context.prefix) ||
			isRouteUrl(realUrl, context.crossSitePrefix)
		) {
			return realUrl.href;
		}

		const href = realUrl.href;
		const hashStart = href.indexOf("#");
		const target = hashStart === -1 ? href : href.slice(0, hashStart);
		const fragment = context.interface.codecEncode(realUrl.hash.slice(1));

		const params: [string, string][] = [];
		const referrerPolicy = !options?.isModule && (options?.referrerPolicy ?? meta.referrerPolicy);
		if (referrerPolicy) params.push([QP.referrerPolicy, referrerPolicy]);
		if (options?.isModule) params.push([QP.isModule, "module"]);
		const frame = frameRoute(realUrl, context, meta, options);
		if (frame.topFrame) params.push([QP.topFrame, frame.topFrame]);
		if (frame.parentFrame) params.push([QP.parentFrame, frame.parentFrame]);
		if (frame.isIframe) params.push([QP.isIframe, frame.isIframe]);
		if (frame.ancestorOrigins) params.push([QP.ancestorOrigins, frame.ancestorOrigins.join(",")]);
		if (options?.mode) params.push([QP.mode, options.mode]);
		if (options?.credentials) params.push([QP.credentials, options.credentials]);
		if (options?.destination) params.push([QP.destination, options.destination]);

		if (meta.origin.origin !== context.prefix.origin) {
			params.push([QP.initiatorOrigin, meta.origin.origin]);
		}

		return {
			prefix: frame.prefix,
			target: context.interface.codecEncode(target),
			search: proxiedSearch(params),
			fragment: fragment || "",
		};
	}
}

export function rewriteUrl(url: string | URL, context: FolioContext, meta: URLMeta, options?: RewriteUrlOptions) {
	const rewritten = rewriteUrlInternal(url, context, meta, options);
	if (typeof rewritten !== "string") {
		if (PATH_SEGMENT.test(rewritten.target) && FRAGMENT.test(rewritten.fragment)) {
			const sealed = sealRouteSegment(
				rewritten.prefix,
				rewritten.target,
				rewritten.search,
				rewritten.fragment
			);
			if (sealed !== null) return sealed;
		}
		const joined = joinProxiedUrl(rewritten);
		return /^https?:/.test(joined) ? sealRoute(joined) : joined;
	}
	return /^https?:/.test(rewritten) ? sealRoute(rewritten) : rewritten;
}

export function rewriteUrlPrefix(url: string | URL, context: FolioContext, meta: URLMeta, options?: RewriteUrlOptions) {
	if (/^(?:data|blob|javascript):/i.test(String(url))) return rewriteUrl(url, context, meta, options);
	const internal = rewriteUrlInternal(url, context, meta, options);
	const rewritten = typeof internal === "string" ? internal : joinProxiedUrl(internal);
	return /^https?:/.test(rewritten) ? sealRoutePrefix(rewritten) : rewritten;
}

type UnrewriteMemo = { prefix: string; urls: Map<string, string> };
const unrewriteMemos = new WeakMap<FolioContext, UnrewriteMemo>();
const UNREWRITE_MEMO_ENTRIES = 2048;
const UNREWRITE_MEMO_URL_LENGTH = 4096;

export function unrewriteUrl(url: string | URL, context: FolioContext) {
	url = String(url);
	if (url.length > UNREWRITE_MEMO_URL_LENGTH || !/^https?:/.test(url)) {
		return unrewriteUrlInner(url, context);
	}
	const prefix = context.prefix.href + " " + (context.crossSitePrefix?.href ?? "");
	let memo = unrewriteMemos.get(context);
	if (memo?.prefix === prefix) {
		const hit = memo.urls.get(url);
		if (hit !== undefined) return hit;
	} else {
		memo = { prefix, urls: new Map() };
		unrewriteMemos.set(context, memo);
	}
	const result = unrewriteUrlInner(url, context);
	if (memo.urls.size >= UNREWRITE_MEMO_ENTRIES) {
		memo.urls.delete(memo.urls.keys().next().value!);
	}
	memo.urls.set(url, result);
	return result;
}

function unrewriteUrlInner(url: string, context: FolioContext) {
	if (/^https?:/.test(url)) url = openRoute(url).href;
	if (url.startsWith("javascript:")) {
		return url;
	} else if (url.startsWith("blob:")) {
		return url;
	} else if (url.startsWith(context.prefix.href + "blob:")) {
		return url.substring(context.prefix.href.length);
	} else if (url.startsWith(context.prefix.href + "data:")) {
		return url.substring(context.prefix.href.length);
	} else if (url.startsWith("mailto:") || url.startsWith("about:")) {
		return url;
	} else if (url.startsWith("http:") || url.startsWith("https:")) {
		const realUrl = tryCanParseURL(url);
		if (!realUrl) return url;
		if (realUrl.protocol != "http:" && realUrl.protocol != "https:") {
			return url;
		}
		const prefix = realUrl.href.startsWith(context.prefix.href)
			? context.prefix
			: context.crossSitePrefix && realUrl.href.startsWith(context.crossSitePrefix.href)
				? context.crossSitePrefix
				: null;
		if (!prefix) {
			return url;
		}
		const decodedHash = context.interface.codecDecode(realUrl.hash.slice(1));
		const realHash = decodedHash ? "#" + decodedHash : "";
		realUrl.hash = "";
		realUrl.search = "";

		return (
			context.interface.codecDecode(
				realUrl.href.slice(prefix.href.length)
			) + realHash
		);
	} else if (url == "") {
		return url;
	} else {
		return url;
	}
}
