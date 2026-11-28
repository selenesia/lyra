import {
	BareCompatibleClient,
	ProxyTransport,
	RawHeaders,
} from "@mercuryworkshop/proxy-transports";
import { FOLIOCLIENT } from "@/symbols";
import { getOwnPropertyDescriptorHandler } from "@client/helpers";
import { createLocationProxy } from "@client/location";
import { createWrapFn } from "@client/shared/wrap";
import { LifecycleHooks } from "@client/events";
import {
	parseAncestorOrigins,
	rewriteUrl,
	RewriteUrlOptions,
	unrewriteUrl,
	type URLMeta,
} from "@rewriters/url";
import { openRoute } from "@/shared/route";
import { QP } from "@/fetch/parse";
import {
	flagEnabled,
	HtmlRewriterHooks,
	FolioContext,
	FolioHeaders,
} from "@/shared";
import { iswindow } from "./entry";
import { SingletonBox } from "./singletonbox";
import { FolioConfig } from "@/types";
import { Tap } from "@/Tap";
import {
	type CookieSyncEntry,
	type CookieSyncOptions,
	TrackedHistoryState,
} from "@/fetch";
import { AnyFunction } from "@/types";
import {
	_URL,
	Error,
	String,
	Reflect_get,
	Array_isArray,
	Reflect_has,
	Reflect_apply,
	Reflect_construct,
	Object_getOwnPropertyDescriptor,
	Object_defineProperty,
	_Map,
	_URLSearchParams,
} from "@/shared/snapshot";

type IfEquals<T, U, Y = unknown, N = never> =
	(<G>() => G extends T ? 1 : 2) extends <G>() => G extends U ? 1 : 2 ? Y : N;
type Traverse<
	O extends Record<any, any>,
	P extends string,
> = P extends `${infer K}.${infer R}` ? Traverse<O[K], R> : O[P];
type GlobalTraverse<P extends string> = Traverse<
	GlobalThis & Record<string, any>,
	P
>;
type ProxyApplyThis<T extends string> =
	unknown extends ThisParameterType<Extract<GlobalTraverse<T>, AnyFunction>>
		? T extends `${infer ClassName}.prototype.${string}`
			? GlobalTraverse<ClassName> extends { prototype: infer Proto }
				? Proto
				: unknown
			: unknown
		: ThisParameterType<Extract<GlobalTraverse<T>, AnyFunction>>;
type Callable = (...args: never[]) => unknown;
type OverloadedReturn<T extends Callable> = T extends {
	(...args: infer A1): infer R1;
	(...args: infer A2): infer R2;
	(...args: infer A3): infer R3;
	(...args: infer A4): infer R4;
}
	? R1 | R2 | R3 | R4
	: ReturnType<T>;

export type FolioClientInit = {
	context: FolioContext;
	transport: ProxyTransport;
	sendSetCookie: (
		cookies: CookieSyncEntry[],
		options?: CookieSyncOptions
	) => Promise<void>;
	shouldBlockMessageEvent?: (ev: MessageEvent) => boolean;
	hookSubcontext: (self: Self, frame?: HTMLIFrameElement) => FolioClient;
	initHeaders: RawHeaders;
	history: TrackedHistoryState[];
};
type NativeStore = {
	store: Record<string, any>;
	construct: <T extends string>(target: T, ...args: ConstructorParameters<GlobalTraverse<T>>) => InstanceType<GlobalTraverse<T>>;
	call: <T extends string>(target: T, that: ProxyApplyThis<T>, ...args: Parameters<GlobalTraverse<T>>) => OverloadedReturn<Extract<GlobalTraverse<T>, Callable>>;
};
type DescriptorStore = {
	store: Record<string, PropertyDescriptor>;
	get: <T extends string>(target: T, that: any) => GlobalTraverse<T>;
	set: <T extends string>(target: T, that: any, value: GlobalTraverse<T>) => void;
};

export type ProxyCtx<
	T extends string = string,
	U extends "construct" | "apply" = "apply",
> = {
	fn: GlobalTraverse<T>;
	this: IfEquals<U, "construct", null, ProxyApplyThis<T>>;
	args: IfEquals<
		U,
		"construct",
		ConstructorParameters<GlobalTraverse<T>>,
		Parameters<GlobalTraverse<T>>
	>;
	newTarget: IfEquals<U, "construct", GlobalTraverse<T>, null>;
	return: (
		r: IfEquals<
			U,
			"construct",
			InstanceType<GlobalTraverse<T>>,
			OverloadedReturn<Extract<GlobalTraverse<T>, Callable>>
		>
	) => void;
	call: () => IfEquals<
		U,
		"construct",
		InstanceType<GlobalTraverse<T>>,
		OverloadedReturn<Extract<GlobalTraverse<T>, Callable>>
	>;
};
export type Proxy<T extends string = string> = {
	construct?(ctx: ProxyCtx<T, "construct">): any;
	apply?(ctx: ProxyCtx<T, "apply">): any;
};

export type TrapCtx<T extends string> = {
	this: any;
	get: () => GlobalTraverse<T>;
	set: (v: GlobalTraverse<T>) => void;
};
export type Trap<T extends string> = {
	writable?: boolean;
	value?: any;
	enumerable?: boolean;
	configurable?: boolean;
	get?: (ctx: TrapCtx<T>) => GlobalTraverse<T>;
	set?: (ctx: TrapCtx<T>, v: GlobalTraverse<T>) => void;
};

export type FolioModule = {
	enabled: (client: FolioClient) => boolean | undefined;
	disabled: (client: FolioClient, self: GlobalThis) => void | undefined;
	order: number | undefined;
	default: (client: FolioClient, self: GlobalThis) => void;
};

export function sameOriginWindow(win: Window): boolean {
	try {
		Reflect_has(win, FOLIOCLIENT);
		return true;
	} catch {
		return false;
	}
}

function findBox(global: Window, seen: Window[]): SingletonBox | null {
	if (seen.includes(global)) return null;
	seen.push(global);

	try {
		if ((FOLIOCLIENT in global) as any) {
			return global[FOLIOCLIENT].box;
		}
	} catch {}

	try {
		const b = findBox(global.parent, seen);
		if (b) return b;
	} catch {}

	try {
		const b = findBox(global.top, seen);
		if (b) return b;
	} catch {}

	try {
		if (global.opener) {
			const b = findBox(global.opener, seen);
			if (b) return b;
		}
	} catch {}

	for (let i = 0; i < global.length; i++) {
		try {
			const b = findBox(global[i], seen);
			if (b) return b;
		} catch {}
	}

	return null;
}

type TrappedCall = {
	returned: boolean;
	value: any;
	invoke: (...args: any[]) => any;
};

const applyCallPrototype = {
	return(this: any, value: any) {
		this.returned = true;
		this.value = value;
	},
	call(this: any) {
		this.returned = true;
		this.value = this.invoke(this.fn, this.this, this.args);
		return this.value;
	},
};

const constructCallPrototype = {
	return: applyCallPrototype.return,
	call(this: any) {
		this.returned = true;
		this.value = this.invoke(this.fn, this.args, this.newTarget);
		return this.value;
	},
};

export class FolioClient {
	locationProxy: any;
	serviceWorker: ServiceWorkerContainer;
	bare: BareCompatibleClient;

	natives: NativeStore;
	descriptors: DescriptorStore;
	wrapfn: (i: any, ...args: any) => any;

	eventcallbacks: Map<
		EventTarget,
		Array<{
			event: string;
			originalCallback: EventListener;
			proxiedCallback: EventListener;
		}>
	> = new _Map();

	meta: URLMeta;

	box: SingletonBox;

	context: FolioContext;

	initHeaders: FolioHeaders;

	history: TrackedHistoryState[];

	private flagCache = new _Map<keyof FolioConfig["flags"], boolean>();

	hooks = {
		rewriter: {
			html: Tap.create<HtmlRewriterHooks>(),
		},
		lifecycle: Tap.create<LifecycleHooks>(),
	};

	constructor(
		public global: GlobalThis,
		public init: FolioClientInit
	) {
		if (FOLIOCLIENT in global) {
			dbg.error(
				"attempted to initialize a folio client, but one is already loaded - this is very bad"
			);
			throw new Error();
		}

		if (iswindow) {
			const b = findBox(global as unknown as Window, []);
			if (b) {
				this.box = b;
			}
		}

		if (!this.box) {
			this.box = new SingletonBox(this);
		}

		this.box.registerClient(this, global as Self);

		this.context = init.context;
		if (init.initHeaders)
			this.initHeaders = FolioHeaders.fromRawHeaders(init.initHeaders);
		this.history = init.history;
		this.context.hooks = {
			rewriter: this.hooks.rewriter,
		};

		this.bare = new BareCompatibleClient(init.transport);

		this.serviceWorker = this.global.navigator.serviceWorker;

		if (iswindow) {
			global.document[FOLIOCLIENT] = this;
		}

		this.wrapfn = createWrapFn(this, global);
		this.natives = {
			store: new Proxy(
				{},
				{
					get: (target, prop: string) => {
						if (prop in target) {
							return target[prop];
						}

						const split = prop.split(".");
						const realProp = split.pop();
						const realTarget = split.reduce((a, b) => a?.[b], this.global);

						if (!realTarget) return;

						const original = Reflect_get(realTarget, realProp);
						target[prop] = original;

						return target[prop];
					},
				}
			),
			construct(target, ...args) {
				const original = this.store[target];
				if (!original) return null;

				return new original(...args);
			},
			call(target, that, ...args) {
				const original = this.store[target];
				if (!original) return null;

				return original.call(that, ...args);
			},
		};
		this.descriptors = {
			store: new Proxy(
				{},
				{
					get: (target, prop: string) => {
						if (prop in target) {
							return target[prop];
						}

						const split = prop.split(".");
						const realProp = split.pop();
						const realTarget = split.reduce((a, b) => a?.[b], this.global);

						if (!realTarget) return;

						const original = client.natives.call(
							"Object.getOwnPropertyDescriptor",
							null,
							realTarget,
							realProp
						);
						target[prop] = original;

						return target[prop];
					},
				}
			),
			get(target, that) {
				const original = this.store[target];
				if (!original) return null;

				return original.get!.call(that);
			},
			set(target, that, value) {
				const original = this.store[target];
				if (!original) return null;

				original.set!.call(that, value);
			},
		};
		// eslint-disable-next-line @typescript-eslint/no-this-alias
		const client = this;
		// live collections are cached by the browser until the dom changes, unlike
		// selector queries that rescan the whole document on every url rewrite.
		let baseElements: HTMLCollectionOf<Element> | undefined;
		let metaElements: HTMLCollectionOf<Element> | undefined;
		this.meta = {
			get origin() {
				return client.url;
			},
			get base() {
				if (iswindow) {
					baseElements ??= client.natives.call(
						"Document.prototype.getElementsByTagName",
						client.global.document,
						"base"
					);
					const base = baseElements[0];
					if (base) {
						let url = base.getAttribute("href");
						if (!url) return client.url;
						const frag = url.indexOf("#");
						url = url.substring(0, frag === -1 ? undefined : frag);
						if (!url) return client.url;

						return new _URL(url, client.url.origin);
					}
				}

				return client.url;
			},
			get topFrameName() {
				if (!iswindow)
					throw new Error("topFrameName was called from a worker?");

				let currentWin = client.global;

				try {
					if (currentWin.parent.window == currentWin.window) {
						return null;
					}
				} catch {
					// accessing parent was blocked by CORS, we're in a frame but the parent is cross origin
				}

				try {
					while (currentWin.parent.window !== currentWin.window) {
						if (!currentWin.parent.window[FOLIOCLIENT]) break;
						currentWin = currentWin.parent.window;
					}
				} catch {
					// doesn't matter if it throws here just means we found the topmost one
				}

				const curclient = currentWin[FOLIOCLIENT];
				const frame = curclient.descriptors.get(
					"window.frameElement",
					currentWin
				);
				if (!frame) {
					return curclient.routeParams.get(QP.topFrame);
				}
				if (!frame.name) {
					dbg.error(
						"YOU NEED TO USE `new FolioFrame()`! DIRECT IFRAMES WILL NOT WORK"
					);

					return null;
				}

				return frame.name;
			},
			get parentFrameName() {
				if (!iswindow)
					throw new Error("parentFrameName was called from a worker?");

				try {
					try {
						if (client.global.parent.window == client.global.window) {
							return null;
						}
					} catch {
						return null;
					}

					const parentWin = client.global.parent.window;
					if (!sameOriginWindow(parentWin)) {
						return client.routeParams.get(QP.parentFrame);
					}
					if (parentWin[FOLIOCLIENT]) {
						const parentClient = parentWin[FOLIOCLIENT];
						const frame = parentClient.descriptors.get(
							"window.frameElement",
							parentWin
						);

						if (!frame) {
							return null;
						}

						const frameName = frame.getAttribute("name");
						if (!frameName) {
							dbg.error(
								"direct iframes are unsupported; use new FolioFrame() /ᐠ - ˕ -マ"
							);

							return null;
						}

						return frameName;
					} else {
						const frame = client.descriptors.get(
							"window.frameElement",
							client.global
						);
						const frameName = frame.getAttribute("name");
						if (!frameName) {
							dbg.error(
								"direct iframes are unsupported; use new FolioFrame() /ᐠ - ˕ -マ"
							);

							return null;
						}

						return frameName;
					}
				} catch {
					return null;
				}
			},
			get referrerPolicy(): string | undefined {
				if (client.initHeaders && client.initHeaders.has("referrer-policy")) {
					return client.initHeaders.get("referrer-policy");
				}
				if (!iswindow) return "";

				// same precedence as before: http-equiv, then name=referrer-policy, then
				// name=referrer, each taking the last match in document order.
				metaElements ??= client.natives.call(
					"Document.prototype.getElementsByTagName",
					client.global.document,
					"meta"
				);
				let byName: Element | undefined;
				let byPolicyName: Element | undefined;
				let byHttpEquiv: Element | undefined;
				for (let i = 0; i < metaElements.length; i++) {
					const element = metaElements[i];
					const name = client.natives.call(
						"Element.prototype.getAttribute",
						element,
						"name"
					);
					if (name === "referrer") byName = element;
					else if (name === "referrer-policy") byPolicyName = element;
					const httpEquiv = client.natives.call(
						"Element.prototype.getAttribute",
						element,
						"http-equiv"
					);
					if (httpEquiv?.toLowerCase() === "referrer-policy")
						byHttpEquiv = element;
				}
				const last = byHttpEquiv ?? byPolicyName ?? byName;
				if (last) {
					return last.getAttribute("content");
				}

				return "";
			},
			get ancestorOrigins(): string[] | undefined {
				return iswindow ? client.ancestorOrigins : undefined;
			},
			get documentOrigin(): string {
				return client.documentOrigin;
			},
		};
		this.locationProxy = createLocationProxy(this, global);

		global[FOLIOCLIENT] = this;
	}

	syncDocumentInit(init: {
		initHeaders: RawHeaders;
		history: TrackedHistoryState[];
		cookies?: string;
	}) {
		this.initHeaders = FolioHeaders.fromRawHeaders(init.initHeaders);
		this.history = init.history;
		if (init.cookies !== undefined) {
			this.context.cookieJar.load(init.cookies);
		}
	}

	hook() {
		const context = import.meta.webpackContext(".", {
			recursive: true,
		});

		const modules: FolioModule[] = [];

		for (const key of context.keys()) {
			const module = context(key) as FolioModule;
			if (!key.endsWith(".ts")) continue;
			if (
				(key.startsWith("./dom/") && "window" in this.global) ||
				(key.startsWith("./worker/") && "WorkerGlobalScope" in this.global) ||
				key.startsWith("./shared/")
			) {
				modules.push(module);
			}
		}

		modules.sort((a, b) => {
			const aorder = a.order || 0;
			const border = b.order || 0;

			return aorder - border;
		});

		for (const module of modules) {
			if (!module.enabled || module.enabled(this))
				module.default(this, this.global);
			else if (module.disabled) module.disabled(this, this.global);
		}
	}

	private urlSource = "";
	private urlTarget = "";
	private routeParamsSource = "";
	private routeParamsValue: URLSearchParams = new _URLSearchParams();
	private ancestorOriginsDocument: Document | null = null;
	private ancestorOriginsValue: string[] = [];

	get routeParams(): URLSearchParams {
		const href = this.global.location.href;
		if (href !== this.routeParamsSource) {
			this.routeParamsSource = href;
			try {
				this.routeParamsValue = openRoute(href).searchParams;
			} catch {
				this.routeParamsValue = new _URLSearchParams();
			}
		}
		return this.routeParamsValue;
	}

	get documentOrigin(): string {
		const url = this.url;
		if (
			url.protocol === "about:" &&
			(url.pathname === "blank" || url.pathname === "srcdoc")
		) {
			const inherited = iswindow
				? this.box.inheritedMessageOrigins.get(this.global.document)
				: undefined;
			return typeof inherited === "string" ? inherited : "null";
		}
		return url.origin;
	}

	get ancestorOrigins(): string[] {
		if (!iswindow) return [];
		const document = this.global.document;
		if (this.ancestorOriginsDocument !== document) {
			this.ancestorOriginsValue = this.readAncestorOrigins();
			this.ancestorOriginsDocument = document;
		}
		return this.ancestorOriginsValue;
	}

	private readAncestorOrigins(): string[] {
		const self = this.global as unknown as Window;
		const parent = self.parent;
		if (parent === self) return [];
		if (!sameOriginWindow(parent)) {
			return parseAncestorOrigins(this.routeParams.get(QP.ancestorOrigins)) ?? [];
		}
		const parentClient = (parent as unknown as { [FOLIOCLIENT]?: FolioClient })[FOLIOCLIENT];
		if (!parentClient) return [];
		return [parentClient.documentOrigin, ...parentClient.ancestorOrigins];
	}

	get url(): _URL {
		const href = this.global.location.href;
		if (href !== this.urlSource) {
			this.urlTarget = this.unrewriteUrl(href);
			this.urlSource = href;
		}
		return new _URL(this.urlTarget);
	}

	set url(url: _URL | string) {
		url = this.resolveNavigationUrl(url);

		Tap.dispatch(
			this.hooks.lifecycle.navigate,
			{
				type: "location",
			},
			{
				url,
			}
		);

		this.global.location.href = this.rewriteUrl(url, {
			navigateType: "location",
			selfNavigation: true,
		});
	}

	resolveNavigationUrl(url: _URL | string): string {
		url = String(url);

		try {
			return new _URL(url, this.url.href).href;
		} catch {
			return url;
		}
	}

	Proxy<T extends string>(name: T, handler: Proxy<T>): void;
	Proxy<const T extends readonly string[]>(
		name: T,
		handler: Proxy<T[number]>
	): void;
	Proxy(name: string | string[], handler: Proxy<any>): void {
		if (Array_isArray(name)) {
			for (const n of name) {
				this.Proxy(n, handler);
			}

			return;
		}

		const split = name.split(".");
		const prop = split.pop();
		const target = split.reduce((a, b) => a?.[b], this.global);
		if (!target) return;
		if (!prop) return;

		if (!(name in this.natives.store)) {
			const original = Reflect_get(target, prop);
			this.natives.store[name] = original;
		}

		this.RawProxy(target, prop, handler, name);
	}
	RawProxy(target: any, prop: string, handler: Proxy<any>, debugname?: string) {
		if (!target) return;
		if (!prop) return;
		if (!Reflect_has(target, prop)) return;

		const value = Reflect_get(target, prop);
		const originalDescriptor = Object_getOwnPropertyDescriptor(target, prop);
		delete target[prop];

		const h: ProxyHandler<any> = {};

		let applyFn: typeof Reflect_apply;
		let constructFn: typeof Reflect_construct;
		if (this.flagEnabled("debugTrampolines")) {
			let fnName: string;
			if (debugname) {
				fnName = debugname;
			} else if (typeof value === "function" && value.name) {
				fnName = `Function ${value.name} -> ${prop}`;
			} else if (typeof value === "object" && value.constructor) {
				fnName = `Object ${value.constructor.name} -> ${prop}`;
			} else {
				fnName = `${typeof value} -> ${prop}`;
			}
			let windowName = this.descriptors.get("window.name", this.global);
			if (!windowName) windowName = "<unnamed window>";
			let location = this.url.href;

			location = location.replace(/\n/g, "\\n").replace(/\r/g, "\\r");
			windowName = windowName.replace(/\n/g, "\\n").replace(/\r/g, "\\r");
			fnName = fnName.replace(/\n/g, "\\n").replace(/\r/g, "\\r");
			const sourceURL = debugname ? `${debugname}.fl` : "rawproxy.fl";

			const { construct, apply } = this.natives.call(
				"Function",
				null,
				`"use strict";

// FOLIO FUNCTION INTERCEPT
// target: ${fnName}
// frame: ${windowName}
// location: ${location}

function apply(fn, that, args) {
	return Reflect.apply(fn, that, args);
}

function construct(fn, args, newTarget) {
	return Reflect.construct(fn, args, newTarget);
}

return { apply, construct };

//# sourceURL=${sourceURL}`
			)();

			applyFn = apply;
			constructFn = construct;
		} else {
			applyFn = Reflect_apply;
			constructFn = Reflect_construct;
		}

		if (handler.construct) {
			h.construct = function (
				constructor: any,
				args: any[],
				newTarget: AnyFunction
			) {
				const ctx = {
					__proto__: constructCallPrototype,
					fn: constructor,
					this: null,
					args,
					newTarget,
					invoke: constructFn,
					returned: false,
					value: undefined,
				} as unknown as ProxyCtx<any, "construct"> & TrappedCall;

				handler.construct(ctx);

				if (ctx.returned) {
					return ctx.value;
				}

				return constructFn(ctx.fn, ctx.args, ctx.newTarget);
			};
		}

		if (handler.apply) {
			const debugTrampolines = this.flagEnabled("debugTrampolines");
			h.apply = (fn: any, that: any, args: any[]) => {
				const ctx = {
					__proto__: applyCallPrototype,
					fn,
					this: that,
					args,
					newTarget: null,
					invoke: applyFn,
					returned: false,
					value: undefined,
				} as unknown as ProxyCtx<any, "apply"> & TrappedCall;
				if (!debugTrampolines) {
					handler.apply(ctx);

					if (ctx.returned) {
						return ctx.value;
					}
					return applyFn(ctx.fn, ctx.this, ctx.args);
				}

				const pst = Error.prepareStackTrace;

				// eslint-disable-next-line @typescript-eslint/no-this-alias
				const client = this;
				Error.prepareStackTrace = function (err, s) {
					if (
						s[0].getFileName() &&
						!s[0].getFileName().startsWith(client.context.prefix.href)
					) {
						return { stack: err.stack };
					}
				};

				try {
					handler.apply(ctx);
				} catch (err) {
					if (this.box.instanceof(err, "Error")) {
						if (this.box.instanceof(err.stack, "Object")) {
							err.stack = err.stack.stack;
							// eslint-disable-next-line folio-core/no-globals
							console.error("ERROR FROM FOLIO INTERNALS", err);
							if (!this.flagEnabled("allowFailedIntercepts")) {
								Error.prepareStackTrace = pst;
								throw err;
							}
						} else {
							Error.prepareStackTrace = pst;
							throw err;
						}
					} else {
						Error.prepareStackTrace = pst;
						throw err;
					}
				}

				Error.prepareStackTrace = pst;

				if (ctx.returned) {
					return ctx.value;
				}

				return applyFn(ctx.fn, ctx.this, ctx.args);
			};
		}

		const proxy = new Proxy(value, h);
		this.box.unproxy.set(proxy, value);
		h.getOwnPropertyDescriptor = getOwnPropertyDescriptorHandler;
		Object_defineProperty(target, prop, {
			value: proxy,
			writable: originalDescriptor?.writable ?? true,
			enumerable: originalDescriptor?.enumerable ?? false,
			configurable: originalDescriptor?.configurable ?? true,
		});
	}
	Trap<T extends string>(name: T, handler: Trap<T>): void;
	Trap<const T extends readonly string[]>(
		name: T,
		handler: Trap<T[number]>
	): void;
	Trap(name: string | string[], descriptor: Trap<any>): void {
		if (Array_isArray(name)) {
			for (const n of name) {
				this.Trap(n, descriptor);
			}

			return;
		}

		const split = name.split(".");
		const prop = split.pop();
		const target = split.reduce((a, b) => a?.[b], this.global);
		if (!target) return;
		if (!prop) return;

		const original = this.natives.call(
			"Object.getOwnPropertyDescriptor",
			null,
			target,
			prop
		);
		this.descriptors.store[name] = original;

		this.RawTrap(target, prop, descriptor);
	}
	RawTrap(target: any, prop: string, descriptor: Trap<any>) {
		if (!target) return;
		if (!prop) return;
		if (!Reflect_has(target, prop)) return;

		const oldDescriptor = this.natives.call(
			"Object.getOwnPropertyDescriptor",
			null,
			target,
			prop
		);

		const ctx: TrapCtx<any> = {
			this: null,
			get: function () {
				return oldDescriptor && oldDescriptor.get.call(this.this);
			},
			set: function (v: any) {
				// eslint-disable-next-line @typescript-eslint/no-unused-expressions
				oldDescriptor && oldDescriptor.set.call(this.this, v);
			},
		};

		delete target[prop];

		const desc: PropertyDescriptor = {};
		const accessors = Object_getOwnPropertyDescriptor(
			{
				get [prop]() {
					ctx.this = this;

					return descriptor.get(ctx);
				},
				set [prop](v: any) {
					ctx.this = this;

					descriptor.set(ctx, v);
				},
			},
			prop
		);
		const nativeAccessor = oldDescriptor && !("value" in oldDescriptor);

		if (descriptor.get) {
			desc.get = accessors.get;
			if (oldDescriptor?.get) this.box.unproxy.set(desc.get, oldDescriptor.get);
		} else if (oldDescriptor?.get) {
			desc.get = oldDescriptor.get;
		}

		if (descriptor.set && (!nativeAccessor || oldDescriptor.set)) {
			desc.set = accessors.set;
			if (oldDescriptor?.set) this.box.unproxy.set(desc.set, oldDescriptor.set);
		} else if (oldDescriptor?.set) {
			desc.set = oldDescriptor.set;
		}

		if (descriptor.enumerable) desc.enumerable = descriptor.enumerable;
		else if (oldDescriptor?.enumerable)
			desc.enumerable = oldDescriptor.enumerable;
		if (descriptor.configurable) desc.configurable = descriptor.configurable;
		else if (oldDescriptor?.configurable)
			desc.configurable = oldDescriptor.configurable;

		Object_defineProperty(target, prop, desc);
	}

	rewriteUrl(url: string | URL, options?: RewriteUrlOptions): string {
		return rewriteUrl(url, this.context, this.meta, options);
	}

	unrewriteUrl(url: string | URL): string {
		return unrewriteUrl(url, this.context);
	}

	flagEnabled(flag: keyof FolioConfig["flags"]): boolean {
		const cached = this.flagCache.get(flag);
		if (cached !== undefined) return cached;

		const result = flagEnabled(flag, this.context, this.url);
		this.flagCache.set(flag, result);
		return result;
	}

	get config(): FolioConfig {
		return this.context.config;
	}
}
