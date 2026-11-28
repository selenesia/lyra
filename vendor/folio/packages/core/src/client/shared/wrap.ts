import { iswindow } from "@client/entry";
import { FOLIOCLIENT } from "@/symbols";
import { FolioClient } from "@client/index";
import { indirectEval } from "@client/shared/eval";
import { Object_defineProperty } from "@/shared/snapshot";

function proxiedParent(self: GlobalThis): GlobalThis | Window {
	const parent: unknown = self.parent;
	if (parent === self) return self;
	try {
		return FOLIOCLIENT in (parent as Window) ? (parent as Window) : self;
	} catch {
		return parent as Window;
	}
}

function proxiedTop(client: FolioClient, self: GlobalThis): GlobalThis | Window {
	let current: GlobalThis | Window = self;
	for (let depth = client.ancestorOrigins.length; depth > 0; depth--) {
		const parent = current.parent;
		if (parent === current) break;
		current = parent;
	}
	return current;
}

export function createWrapFn(client: FolioClient, self: GlobalThis) {
	let wrappedParent: GlobalThis | Window | null = null;
	let wrappedTop: GlobalThis | Window | null = null;

	const nativeLocation = self.location;
	const nativeParent = iswindow ? self.parent : undefined;
	const nativeTop = iswindow ? self.top : undefined;

	return function (identifier: any, strict: boolean) {
		const type = typeof identifier;
		if (type !== "object" && type !== "function") return identifier;
		if (identifier === nativeLocation) return client.locationProxy;
		if (
			iswindow && type === "function" && identifier === self.postMessage &&
			client.box.unproxy.get(identifier) === client.natives.store["window.postMessage"]
		) {
			return self[client.config.globals.wrappostmessagefn](self).postMessage;
		}
		if (identifier === self.eval) {
			const bound = indirectEval.bind(client, strict);
			client.box.unproxy.set(bound, self.eval);
			return bound;
		}
		if (iswindow) {
			if (identifier === nativeParent) {
				return (wrappedParent ??= proxiedParent(self));
			} else if (identifier === nativeTop) {
				return (wrappedTop ??= proxiedTop(client, self));
			}
		}
		return identifier;
	};
}

export const order = 4;
export default function (client: FolioClient, self: GlobalThis) {
	Object_defineProperty(self, client.config.globals.wrapfn, {
		value: client.wrapfn,
		writable: false,
		configurable: false,
		enumerable: false,
	});
	Object_defineProperty(self, client.config.globals.wrappropertyfn, {
		value: function (str) {
			if (
				str === "location" ||
				str === "parent" ||
				str === "top" ||
				str === "eval"
			)
				return client.config.globals.wrappropertybase + str;

			return str;
		},
		writable: false,
		configurable: false,
		enumerable: false,
	});
	Object_defineProperty(self, client.config.globals.cleanrestfn, {
		value: function (obj) {
			// TODO
		},
		writable: false,
		configurable: false,
		enumerable: false,
	});

	Object_defineProperty(
		self.Object.prototype,
		client.config.globals.wrappropertybase + "location",
		{
			get: function () {
				if (this === self || this === self.document) {
					return client.locationProxy;
				}

				return this.location;
			},
			set(value: any) {
				if (this === self || this === self.document) {
					client.url = value;

					return;
				}
				this.location = value;
			},
			configurable: false,
			enumerable: false,
		}
	);
	Object_defineProperty(
		self.Object.prototype,
		client.config.globals.wrappropertybase + "parent",
		{
			get: function () {
				return client.wrapfn(this.parent, false);
			},
			set(value: any) {
				this.parent = value;
			},
			configurable: false,
			enumerable: false,
		}
	);
	Object_defineProperty(
		self.Object.prototype,
		client.config.globals.wrappropertybase + "top",
		{
			get: function () {
				return client.wrapfn(this.top, false);
			},
			set(value: any) {
				this.top = value;
			},
			configurable: false,
			enumerable: false,
		}
	);
	Object_defineProperty(
		self.Object.prototype,
		client.config.globals.wrappropertybase + "eval",
		{
			get: function () {
				return client.wrapfn(this.eval, true);
			},
			set(value: any) {
				this.eval = value;
			},
			configurable: false,
			enumerable: false,
		}
	);

	self.$scramitize = function (v) {
		const t = typeof v;
		if (t === "object" && v !== null) {
			if (v === location) debugger;
			if (iswindow) {
				if (v === self.top) debugger;
			}
		} else if (t === "string") {
			if (v.includes("folio")) debugger;
			if (v.includes("~/fl")) debugger;
			if (v.includes(location.origin)) debugger;
		}

		return v;
	};

	Object_defineProperty(self, client.config.globals.trysetfn, {
		value: function (lhs: any, op: string, rhs: any) {
			if (client.box.locations.has(lhs)) {
				lhs.href = rhs;
				return true;
			}

			return false;
		},
		writable: false,
		configurable: false,
	});
}
