import { flagEnabled, FolioContext } from "@/shared";
import { rewriteUrl, URLMeta } from "@rewriters/url";

import { getRewriter } from "@rewriters/wasm";
import {
	Error,
	TextDecoder_decode,
	TextEncoder_encode,
	Performance_now,
} from "../snapshot";

if ("ServiceWorkerGlobalScope" in globalThis) {
	// eslint-disable-next-line folio-core/no-globals
	Error.stackTraceLimit = 50;
}

const SOURCEMAPS = 1;
const CAPTURE_ERRORS = 1 << 1;
const SCRAMITIZE = 1 << 2;
const DISABLE_COMPUTED_WRAP = 1 << 3;
const DESTRUCTURE_REWRITES = 1 << 4;
const MODULE = 1 << 5;
const INLINE_SOURCEMAP = 1 << 6;
const COLLECT_ERRORS = 1 << 7;
const STRIP_BOM = 1 << 8;
const ENCODED_STRING_LENGTH = 16384;

const getRandomValues = crypto.getRandomValues.bind(crypto);
const HEX = "0123456789abcdef";
const tagPool = new Uint8Array(1536);
let tagOffset = tagPool.length;

function sourceTag(): string {
	if (tagOffset + 6 > tagPool.length) {
		getRandomValues(tagPool);
		tagOffset = 0;
	}
	let tag = "";
	for (let i = 0; i < 6; i++) {
		const byte = tagPool[tagOffset++];
		tag += HEX[byte >> 4];
		if (i < 5) tag += HEX[byte & 15];
	}
	return tag;
}

function rewriterBits(context: FolioContext, base: URL, isModule: boolean) {
	let bits = isModule ? MODULE : 0;
	if (flagEnabled("sourcemaps", context, base)) bits |= SOURCEMAPS;
	if (flagEnabled("captureErrors", context, base)) bits |= CAPTURE_ERRORS;
	if (flagEnabled("scramitize", context, base)) bits |= SCRAMITIZE;
	if (flagEnabled("disableComputedWrap", context, base))
		bits |= DISABLE_COMPUTED_WRAP;
	if (flagEnabled("destructureRewrites", context, base))
		bits |= DESTRUCTURE_REWRITES;
	if (flagEnabled("rewriterLogs", context, base)) bits |= COLLECT_ERRORS;
	return bits;
}

type RewriterResult = {
	js: string | Uint8Array;
	map: Uint8Array | null;
	tag: string;
	errors: string[];
};
function rewriteJsWasm(
	input: string | Uint8Array,
	source: string | null,
	context: FolioContext,
	meta: URLMeta,
	isModule: boolean
): RewriterResult {
	const base = meta.base;
	let bits = rewriterBits(context, base, isModule);
	const pushmap =
		bits & SOURCEMAPS
			? globalThis[context.config.globals.pushsourcemapfn]
			: undefined;
	if (bits & SOURCEMAPS && !pushmap) bits |= INLINE_SOURCEMAP;
	const encoded =
		typeof input === "string" && input.length >= ENCODED_STRING_LENGTH
			? TextEncoder_encode(input)
			: null;
	if ((typeof input === "string" && !encoded) || bits & INLINE_SOURCEMAP)
		bits |= STRIP_BOM;

	const [rewriter, release, box] = getRewriter(context, meta);
	let failure: unknown;
	try {
		const globals = context.config.globals;
		if (box.globals !== globals) {
			box.globals = null;
			rewriter.configure(globals);
			box.globals = globals;
		}

		const before = Performance_now();
		const tag = sourceTag();
		const encodeUrl = (url: string, isModule: boolean) =>
			rewriteUrl(url, context, meta, { isModule });
		const name = bits & COLLECT_ERRORS ? source || "(unknown)" : "";
		const js = encoded
			? TextDecoder_decode(
					rewriter.rewrite_bytes(encoded, base.href, tag, bits, encodeUrl, name)
				)
			: typeof input === "string"
				? rewriter.rewrite(input, base.href, tag, bits, encodeUrl, name)
				: rewriter.rewrite_bytes(input, base.href, tag, bits, encodeUrl, name);

		if (bits & COLLECT_ERRORS) {
			dbg.time(meta, before, `oxc rewrite for "${source || "(unknown)"}"`);
		}

		const map =
			bits & SOURCEMAPS && !(bits & INLINE_SOURCEMAP)
				? rewriter.take_map()
				: null;
		const errors = bits & COLLECT_ERRORS ? rewriter.take_errors() : [];
		if (map) pushmap(map, tag);

		return { js, tag, map, errors };
	} catch (err) {
		failure = err;
		throw err;
	} finally {
		release(
			failure,
			encoded
				? encoded.byteLength
				: typeof input === "string"
					? input.length
					: input.byteLength
		);
	}
}

export function rewriteJsInner(
	js: string | Uint8Array,
	url: string | null,
	context: FolioContext,
	meta: URLMeta,
	isModule = false
) {
	return rewriteJsWasm(js, url, context, meta, isModule);
}

export function rewriteJs(
	js: string | Uint8Array,
	url: string | null,
	context: FolioContext,
	meta: URLMeta,
	isModule = false,
	fallbackOnError = false
): string | Uint8Array {
	try {
		const res = rewriteJsInner(js, url, context, meta, isModule);

		for (const error of res.errors) {
			dbg.error("oxc parse error", error);
		}

		return res.js;
	} catch (err) {
		if (fallbackOnError) return js;

		dbg.warn(
			"failed rewriting js for",
			url || "(unknown)",
			err.message,
			typeof js !== "string" ? TextDecoder_decode(js) : js
		);
		if (flagEnabled("allowInvalidJs", context, meta.base)) {
			return js;
		} else {
			throw err;
		}
	}
}
