import {
	initSync,
	Rewriter as WasmRewriter,
	__folio_reset,
} from "../../../rewriter/wasm/out/wasm.js";
import { flagEnabled, FolioContext } from "@/shared";
import { base64ToBytes } from "@/shared/util";

export interface Rewriter {
	free(): void;
	configure(jsconfig: object): void;
	rewrite(
		js: string,
		base: string,
		tag: string,
		flags: number,
		encodeUrl: Function,
		source: string
	): string;
	rewrite_bytes(
		js: Uint8Array,
		base: string,
		tag: string,
		flags: number,
		encodeUrl: Function,
		source: string
	): Uint8Array;
	take_map(): Uint8Array;
	take_errors(): string[];
	__destroy_into_raw?(): number;
}

import { URLMeta } from "@rewriters/url";
import { Error } from "@/shared/snapshot";

const WasmModule = WebAssembly.Module;
const RuntimeError = WebAssembly.RuntimeError;
const StackError = RangeError;

let wasmSource: Uint8Array | string | undefined;
let wasmModule: WebAssembly.Module | undefined;
let initialized = false;

export function setWasm(source: Uint8Array | ArrayBuffer | string) {
	if (initialized) return;
	wasmModule = undefined;
	wasmSource =
		typeof source === "string" || source instanceof Uint8Array
			? source
			: new Uint8Array(source);
}

const MAGIC = [0, 97, 115, 109];

function compileWasm(): WebAssembly.Module {
	if (wasmModule) return wasmModule;
	const source = wasmSource;
	const bytes = typeof source === "string" ? base64ToBytes(source) : source;
	if (!(bytes instanceof Uint8Array))
		throw new Error("rewriter wasm is unavailable /ᐠ - ˕ -マ");

	for (let i = 0; i < MAGIC.length; i++) {
		if (bytes[i] !== MAGIC[i])
			throw new Error("rewriter wasm is invalid /ᐠ - ˕ -マ");
	}

	wasmModule = new WasmModule(bytes as Uint8Array<ArrayBuffer>);
	wasmSource = undefined;
	return wasmModule;
}

function initWasm() {
	if (initialized) return;
	initSync({ module: compileWasm() });
	initialized = true;
}

type RewriterBox = {
	rewriter: Rewriter;
	inUse: boolean;
	globals: object | null;
};
const rewriters: RewriterBox[] = [];
const LARGE_REWRITE_BYTES = 2 * 1024 * 1024;
let active = 0;
let resetPending = false;

export function prewarmRewriter(): boolean {
	try {
		initWasm();
		if (rewriters.length === 0) {
			rewriters.push({
				rewriter: new WasmRewriter(),
				inUse: false,
				globals: null,
			});
		}
		return true;
	} catch {
		return false;
	}
}

function resetWasm() {
	resetPending = false;
	for (const box of rewriters) box.rewriter.__destroy_into_raw?.();
	rewriters.length = 0;
	if (initialized) {
		__folio_reset();
		initialized = false;
	}
}

export function isWasmTrap(error: unknown): boolean {
	return error instanceof RuntimeError || error instanceof StackError;
}

export function getRewriter(
	context: FolioContext,
	meta: URLMeta
): [Rewriter, (error?: unknown, inputBytes?: number) => void, RewriterBox] {
	initWasm();

	let obj: RewriterBox;
	const index = rewriters.findIndex((x) => !x.inUse);
	const len = rewriters.length;

	if (index === -1) {
		if (flagEnabled("rewriterLogs", context, meta.base))
			dbg.log(`creating new rewriter, ${len} rewriters made already`);

		obj = { rewriter: new WasmRewriter(), inUse: false, globals: null };
		rewriters.push(obj);
	} else {
		obj = rewriters[index];
	}
	obj.inUse = true;
	active++;

	return [
		obj.rewriter,
		(error?: unknown, inputBytes = 0) => {
			obj.inUse = false;
			active--;
			if (
				(error !== undefined && isWasmTrap(error)) ||
				inputBytes >= LARGE_REWRITE_BYTES
			)
				resetPending = true;
			if (resetPending && active === 0) resetWasm();
		},
		obj,
	];
}
