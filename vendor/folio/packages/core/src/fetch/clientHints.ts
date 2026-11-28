import { RawHeaders } from "@mercuryworkshop/proxy-transports";
import { FolioHeaders } from "@/shared/headers";
import { _Map, _Set, Array_isArray } from "@/shared/snapshot";

type BrandVersion = { brand: string; version: string };

type UserAgentHintValues = {
	architecture?: string;
	bitness?: string;
	formFactors?: string[];
	fullVersionList?: BrandVersion[];
	model?: string;
	platformVersion?: string;
	uaFullVersion?: string;
	wow64?: boolean;
};

type UserAgentData = {
	getHighEntropyValues?: (hints: string[]) => Promise<UserAgentHintValues>;
};

const HIGH_ENTROPY_HINTS = new _Map<string, keyof UserAgentHintValues>([
	["sec-ch-ua-arch", "architecture"],
	["sec-ch-ua-bitness", "bitness"],
	["sec-ch-ua-form-factors", "formFactors"],
	["sec-ch-ua-full-version", "uaFullVersion"],
	["sec-ch-ua-full-version-list", "fullVersionList"],
	["sec-ch-ua-model", "model"],
	["sec-ch-ua-platform-version", "platformVersion"],
	["sec-ch-ua-wow64", "wow64"],
]);

function structuredString(value: string): string {
	return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

function serializeHint(
	value: UserAgentHintValues[keyof UserAgentHintValues]
): string | null {
	if (typeof value === "string") return structuredString(value);
	if (typeof value === "boolean") return value ? "?1" : "?0";
	if (!Array_isArray(value)) return null;
	return value
		.map((item: string | BrandVersion) =>
			typeof item === "string"
				? structuredString(item)
				: `${structuredString(item.brand)};v=${structuredString(item.version)}`
		)
		.join(", ");
}

function headerTokens(rawHeaders: RawHeaders, name: string): string[] | null {
	let tokens: string[] | null = null;
	for (const [key, value] of rawHeaders) {
		if (key.toLowerCase() !== name) continue;
		tokens ??= [];
		for (const token of value.split(",")) {
			const hint = token.split(";")[0].trim().toLowerCase();
			if (hint) tokens.push(hint);
		}
	}
	return tokens;
}

export class ClientHintsCache {
	private preferences = new _Map<string, Set<string>>();
	private values = new _Map<string, string>();
	private loading: Promise<void> | null = null;

	load(): Promise<void> {
		return (this.loading ??= this.readValues());
	}

	private async readValues(): Promise<void> {
		const userAgentData = (
			globalThis.navigator as { userAgentData?: UserAgentData } | undefined
		)?.userAgentData;
		if (!userAgentData?.getHighEntropyValues) return;
		try {
			const values = await userAgentData.getHighEntropyValues([
				...HIGH_ENTROPY_HINTS.values(),
			]);
			for (const [header, key] of HIGH_ENTROPY_HINTS) {
				const value = serializeHint(values[key]);
				if (value !== null) this.values.set(header, value);
			}
		} catch {
			this.values.clear();
		}
	}

	accept(origin: string, rawHeaders: RawHeaders): void {
		const accepted = headerTokens(rawHeaders, "accept-ch");
		if (accepted === null) return;
		const hints = new _Set(
			accepted.filter((hint) => this.values.has(hint))
		) as Set<string>;
		if (hints.size) this.preferences.set(origin, hints);
		else this.preferences.delete(origin);
	}

	missingCritical(
		origin: string,
		rawHeaders: RawHeaders,
		sent: FolioHeaders
	): boolean {
		const preferred = this.preferences.get(origin);
		if (!preferred) return false;
		return (headerTokens(rawHeaders, "critical-ch") ?? []).some(
			(hint) => preferred.has(hint) && !sent.has(hint)
		);
	}

	apply(headers: FolioHeaders, origin: string | null): void {
		for (const header of HIGH_ENTROPY_HINTS.keys()) headers.delete(header);
		const preferred = origin ? this.preferences.get(origin) : undefined;
		if (!preferred) return;
		for (const hint of preferred) headers.set(hint, this.values.get(hint)!);
	}

	clear(): void {
		this.preferences.clear();
	}
}
