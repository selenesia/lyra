import { iswindow } from "@client/entry";
import { FolioClient } from "@client/index";
import { Object_defineProperty, Reflect_apply, Reflect_has, _URL } from "@/shared/snapshot";
import { POLLUTANT } from "./realm";

type PostMessageArgs = [
	message: unknown,
	targetOrOptions?: string | WindowPostMessageOptions,
	transfer?: Transferable[],
];

function realmPollutant(value: unknown): object | undefined {
	if (
		typeof value !== "object" ||
		value === null ||
		isCrossOriginWindow(value) ||
		!(POLLUTANT in value)
	) {
		return undefined;
	}

	const pollutant = value[POLLUTANT];
	return typeof pollutant === "object" && pollutant !== null
		? pollutant
		: undefined;
}

function messageOrigin(client: FolioClient): string | Document {
	const url = client.url;
	if (
		url.protocol === "about:" &&
		(url.pathname === "blank" || url.pathname === "srcdoc")
	) {
		return client.box.inheritedMessageOrigins.get(client.global.document)
			?? client.global.document;
	}
	return url.origin === "null" ? client.global.document : url.origin;
}

function matchesRecipient(recipient: FolioClient, target: string | Document): boolean {
	try {
		return recipient.box.documents.get(recipient.global.document) === recipient &&
			target === messageOrigin(recipient);
	} catch {
		return false;
	}
}

type WindowMessage = {
	transfer: Transferable[] | undefined;
	requested: string;
	origin: string | Document;
	targetOrigin: string | Document;
};

function readWindowMessage(sender: FolioClient, args: PostMessageArgs): WindowMessage {
	const second = args[1];
	const dictionary =
		args.length < 3 &&
		(second == null || typeof second === "object" || typeof second === "function");
	const options = dictionary ? (second as WindowPostMessageOptions) : undefined;
	const transfer = dictionary ? options?.transfer : args[2];
	const target = dictionary ? options?.targetOrigin : second;
	const requested = target === undefined && dictionary ? "/" : `${target}`;
	const origin = messageOrigin(sender);
	let targetOrigin: string | Document = requested;

	if (requested === "/") {
		targetOrigin = origin;
	} else if (requested !== "*") {
		try {
			targetOrigin = new _URL(requested).origin;
		} catch {
			throw new sender.global.DOMException(
				"invalid target origin... /ᐠ - ˕ -マ",
				"SyntaxError"
			);
		}
	}
	return { transfer, requested, origin, targetOrigin };
}

function windowEnvelope(message: WindowMessage, data: unknown) {
	return {
		$folio$messagetype: "window",
		$folio$origin: typeof message.origin === "string" ? message.origin : "null",
		$folio$targetOrigin:
			typeof message.targetOrigin === "string" ? message.targetOrigin : "/",
		$folio$data: data,
	};
}

function postFromSender(
	sender: FolioClient,
	nativePostMessage: typeof window.postMessage,
	recipient: Window,
	envelope: ReturnType<typeof windowEnvelope>,
	options: WindowPostMessageOptions
) {
	const send = sender.natives.call(
		"Function", null, "apply", "fn", "win", "args", "return apply(fn, win, args)"
	);
	send(Reflect_apply, nativePostMessage, recipient, [envelope, options]);
}

const FRAME_ORIGIN_MESSAGE = "frame-origin";
const ANNOUNCED_ORIGIN = /^(?:null|https?:\/\/[^/?#,\s]+)$/;

export function rawMessageOrigin(client: FolioClient, source: unknown): string | undefined {
	if (typeof source !== "object" || source === null) return undefined;
	const announced = client.box.frameMessageOrigins.get(source);
	if (announced !== undefined) return announced;
	const ancestors = client.ancestorOrigins;
	let current = client.global as unknown as Window;
	for (let index = 0; index < ancestors.length; index++) {
		const parent = current.parent;
		if (parent === current) break;
		if (parent === source) return ancestors[index];
		current = parent;
	}
	return undefined;
}

export function isCrossOriginWindow(value: unknown): value is Window {
	if (typeof value !== "object" || value === null) return false;
	try {
		Reflect_has(value, POLLUTANT);
		return false;
	} catch (error) {
		return (error as { name?: unknown } | null)?.name === "SecurityError";
	}
}

function sendCrossOriginMessage(
	sender: FolioClient,
	recipient: Window,
	nativePostMessage: typeof window.postMessage,
	args: PostMessageArgs
) {
	const message = readWindowMessage(sender, args);
	postFromSender(sender, nativePostMessage, recipient, windowEnvelope(message, args[0]), {
		targetOrigin: "*",
		transfer: message.transfer,
	});
}

function sendWindowMessage(
	sender: FolioClient,
	recipient: FolioClient,
	nativePostMessage: typeof window.postMessage,
	args: PostMessageArgs,
	knownSender: boolean
) {
	const message = readWindowMessage(sender, args);
	const { transfer, requested, targetOrigin } = message;

	if (
		requested !== "*" &&
		((requested === "/" && !knownSender) || !matchesRecipient(recipient, targetOrigin))
	) {
		sender.natives.call("structuredClone", sender.global, args[0], { transfer });
		return;
	}

	postFromSender(sender, nativePostMessage, recipient.global as unknown as Window, windowEnvelope(message, args[0]), {
		targetOrigin: requested === "*" ? "*" : "/",
		transfer,
	});
}

export default function (client: FolioClient, self: Self) {
	if (iswindow) {
		const creator = self.parent === self ? self.opener : self.parent;
		const creatorClient = client.box.globals.get(creator);
		if (creatorClient && creatorClient !== client) {
			client.box.inheritedMessageOrigins.set(self.document, messageOrigin(creatorClient));
		}
		if (self.parent !== self && isCrossOriginWindow(self.parent)) {
			const origin = messageOrigin(client);
			self.parent.postMessage(
				{
					$folio$messagetype: FRAME_ORIGIN_MESSAGE,
					$folio$origin: typeof origin === "string" ? origin : "null",
				},
				"*"
			);
		}
		const stop = client.natives.store["Event.prototype.stopImmediatePropagation"];
		const data = client.descriptors.store["MessageEvent.prototype.data"].get;
		const source = client.descriptors.store["MessageEvent.prototype.source"].get;
		client.natives.call(
			"EventTarget.prototype.addEventListener",
			self,
			"message",
			(event: MessageEvent) => {
				if (!event.isTrusted) return;
				const sourceWindow = Reflect_apply(source, event, []);
				if (!sourceWindow) return;
				const message = Reflect_apply(data, event, []);
				if (message?.$folio$messagetype === FRAME_ORIGIN_MESSAGE) {
					Reflect_apply(stop, event, []);
					const announced = message.$folio$origin;
					let child = false;
					try {
						child = sourceWindow.parent === self && sourceWindow !== self;
					} catch {}
					if (child && typeof announced === "string" && ANNOUNCED_ORIGIN.test(announced)) {
						client.box.frameMessageOrigins.set(sourceWindow, announced);
					}
					return;
				}
				if (message?.$folio$messagetype !== "window") return;
				const target = message.$folio$targetOrigin;
				if (target === "*") return;
				if (target === "/") {
					const sender = client.box.globals.get(sourceWindow);
					try {
						const origin = messageOrigin(client);
						if (typeof origin !== "string" && sender && matchesRecipient(sender, origin)) return;
					} catch {}
				} else if (matchesRecipient(client, target)) {
					return;
				}
				Reflect_apply(stop, event, []);
			},
			true
		);

		client.Proxy("window.postMessage", {
			apply(ctx) {
				if ((ctx.args as unknown[]).length === 0) return;
				const args = ctx.args as unknown as PostMessageArgs;
				let pollutant: object;

				if (typeof args[0] === "object" && args[0] !== null) {
					pollutant = args[0];
				} else if (typeof args[2] === "object" && args[2] !== null) {
					pollutant = args[2];
				} else {
					pollutant = realmPollutant(ctx.this) ?? {};
				}

				const {
					constructor: { constructor: Function },
				} = pollutant;

				const callerGlobalThisProxied: Self = Function("return globalThis")();
				const callerClient = client.box.globals.get(callerGlobalThisProxied) ?? client;
				if (isCrossOriginWindow(ctx.this)) {
					ctx.return(sendCrossOriginMessage(callerClient, ctx.this, ctx.fn, args));
					return;
				}
				const recipient = client.box.globals.get(ctx.this as Self) ?? client;
				ctx.return(sendWindowMessage(callerClient, recipient, ctx.fn, args, false));
			},
		});
	}

	client.Proxy("BroadcastChannel.prototype.postMessage", {
		apply(ctx) {
			if ((ctx.args as unknown[]).length === 0) return;
			ctx.args[0] = {
				$folio$messagetype: "window",
				$folio$origin: client.url.origin,
				$folio$data: ctx.args[0],
			};
		},
	});

	const toproxy = ["MessagePort.prototype.postMessage"];

	if (self.Worker) toproxy.push("Worker.prototype.postMessage");
	if (!iswindow) toproxy.push("self.postMessage");

	client.Proxy(toproxy, {
		apply(ctx) {
			if (ctx.args.length === 0) return;
			ctx.args[0] = {
				$folio$messagetype: "worker",
				$folio$data: ctx.args[0],
			};
		},
	});
	Object_defineProperty(self, client.config.globals.wrappostmessagefn, {
		value: function (obj: any) {
			if (!obj) return obj;
			const method = obj.postMessage;
			if (typeof method !== "function") return obj;
			if (iswindow && isCrossOriginWindow(obj)) {
				return {
					postMessage: (...args: PostMessageArgs) =>
						args.length
							? sendCrossOriginMessage(client, obj, method, args)
							: Reflect_apply(method, obj, []),
				};
			}
			const recipient = iswindow && client.box.globals.get(obj);
			if (recipient) {
				const native = recipient.natives.store["window.postMessage"];
				if (native && recipient.box.unproxy.get(method) === native) {
					return {
						postMessage: (...args: PostMessageArgs) =>
							args.length
								? sendWindowMessage(client, recipient, native, args, true)
								: native.call(obj),
					};
				}
			}
			return {
				postMessage: method.bind(obj),
			};
		},
		configurable: false,
		writable: false,
		enumerable: false,
	});
}
