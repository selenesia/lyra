import { FolioClient } from "@client/index";

export function shouldBypassFingerprintPatches(client: FolioClient): boolean {
	try {
		const url = client.url;
		if (url.hostname === "discord.com" || url.hostname.endsWith(".discord.com")) {
			return url.pathname === "/login" || url.pathname.startsWith("/login/");
		}
	} catch {}
	return false;
}
