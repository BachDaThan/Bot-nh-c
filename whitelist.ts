import { statSync } from "node:fs";
import { env } from "../env";
import logger from "../structures/Logger";
import { getEnvPath, getEnvValue, readEnvFile, setEnvValue } from "./envFile";

/** ID Discord (snowflake) hợp lệ: 17–20 chữ số. */
const SNOWFLAKE = /^\d{17,20}$/;
/** Chỉ kiểm tra lại file .env tối đa mỗi 3 giây (rất nhẹ, chỉ gọi statSync). */
const REFRESH_MS = 3000;
/** Tên lệnh dành cho chủ bot, luôn được phép dùng để "tự cứu" khi lỡ khóa mất nhóm. */
export const WHITELIST_COMMAND = "whitelist";
const WHITELIST_ALIASES = [WHITELIST_COMMAND, "wl"];

interface WhitelistState {
	/** true = đang bật chế độ danh sách trắng (biến ALLOWED_GUILDS có tồn tại). */
	enabled: boolean;
	ids: Set<string>;
}

let state: WhitelistState | null = null;
let lastMtime = -1;
let lastCheck = 0;
const warnedInvalid = new Set<string>();

export type AddResult = "added" | "exists" | "invalid";
export type RemoveResult = "removed" | "missing" | "invalid";

/** Chuyển chuỗi cấu hình (JSON hoặc "a,b,c") thành danh sách ID hợp lệ, không trùng. */
function parseGuildList(raw: string): string[] {
	let items: unknown[] = [];
	const text = raw.trim();
	if (!text) return [];
	try {
		const parsed = JSON.parse(text);
		items = Array.isArray(parsed) ? parsed : [parsed];
	} catch {
		items = text.split(/[\s,;]+/);
	}
	const out = new Set<string>();
	for (const item of items) {
		const id = String(item ?? "").trim();
		if (!id) continue;
		if (SNOWFLAKE.test(id)) {
			out.add(id);
		} else if (!warnedInvalid.has(id)) {
			warnedInvalid.add(id);
			logger.warn(`[WHITELIST] Bỏ qua ID không hợp lệ trong ALLOWED_GUILDS: "${id}"`);
		}
	}
	return [...out];
}

function build(raw: string | undefined): WhitelistState {
	// Biến không tồn tại hoặc để trống => tắt whitelist (cho phép mọi nhóm).
	if (raw === undefined || raw.trim() === "") return { enabled: false, ids: new Set() };
	return { enabled: true, ids: new Set(parseGuildList(raw)) };
}

/** Nạp danh sách từ .env (ưu tiên) hoặc từ biến môi trường của tiến trình. */
function load(): WhitelistState {
	const filePath = getEnvPath();
	const fileRaw = getEnvValue(readEnvFile(filePath), "ALLOWED_GUILDS");
	const raw = fileRaw ?? process.env.ALLOWED_GUILDS;
	try {
		lastMtime = statSync(filePath).mtimeMs;
	} catch {
		lastMtime = -1;
	}
	return build(raw);
}

/** Lấy trạng thái hiện tại; tự nạp lại nếu file .env vừa bị sửa (kể cả sửa tay hay do shard khác). */
function current(): WhitelistState {
	const now = Date.now();
	if (!state) {
		state = load();
		lastCheck = now;
		return state;
	}
	if (now - lastCheck >= REFRESH_MS) {
		lastCheck = now;
		let mtime = -1;
		try {
			mtime = statSync(getEnvPath()).mtimeMs;
		} catch {
			/* file chưa tồn tại */
		}
		if (mtime !== lastMtime) state = load();
	}
	return state;
}

/** Chủ bot (OWNER_IDS)? */
export function isOwner(userId: string): boolean {
	return !!env.OWNER_IDS?.includes(userId);
}

/** Nhóm này có được phép dùng bot không? (Whitelist tắt => luôn true) */
export function isGuildAllowed(guildId: string | null | undefined): boolean {
	if (!guildId) return false;
	const s = current();
	return !s.enabled || s.ids.has(guildId);
}

/**
 * Chủ bot vẫn được dùng lệnh `/whitelist` ở BẤT KỲ nhóm nào,
 * để không bao giờ tự khóa mình ra ngoài.
 */
export function isOwnerWhitelistSlash(userId: string, commandName: string): boolean {
	return commandName === WHITELIST_COMMAND && isOwner(userId);
}

/** Tương tự cho lệnh tiền tố: `!whitelist ...`, `!wl ...` hoặc `@bot whitelist ...` (dùng prefix mặc định của .env). */
export function isOwnerWhitelistMessage(content: string, userId: string, botId?: string): boolean {
	if (!isOwner(userId)) return false;
	const text = content.trim().toLowerCase();
	const prefixes = [env.PREFIX.toLowerCase()];
	if (botId) prefixes.push(`<@${botId}>`, `<@!${botId}>`);
	for (const prefix of prefixes) {
		if (!text.startsWith(prefix)) continue;
		const cmd = text.slice(prefix.length).trim().split(/\s+/)[0];
		if (WHITELIST_ALIASES.includes(cmd)) return true;
	}
	return false;
}

/** Danh sách hiện tại (để lệnh `/whitelist list` hiển thị). */
export function getWhitelist(): { enabled: boolean; ids: string[] } {
	const s = current();
	return { enabled: s.enabled, ids: [...s.ids] };
}

async function persist(ids: Set<string>): Promise<void> {
	const list = [...ids];
	// ID chỉ gồm chữ số nên có thể ghi JSON trần giống OWNER_IDS.
	const raw = JSON.stringify(list);
	await setEnvValue("ALLOWED_GUILDS", raw);
	process.env.ALLOWED_GUILDS = raw;
	state = { enabled: true, ids };
	try {
		lastMtime = statSync(getEnvPath()).mtimeMs;
	} catch {
		lastMtime = -1;
	}
	lastCheck = Date.now();
}

/** Thêm một nhóm vào danh sách trắng và lưu vào .env. */
export async function addGuild(guildId: string): Promise<AddResult> {
	const id = guildId.trim();
	if (!SNOWFLAKE.test(id)) return "invalid";
	const s = current();
	if (s.enabled && s.ids.has(id)) return "exists";
	await persist(new Set([...s.ids, id]));
	return "added";
}

/** Xóa một nhóm khỏi danh sách trắng và lưu vào .env. */
export async function removeGuild(guildId: string): Promise<RemoveResult> {
	const id = guildId.trim();
	if (!SNOWFLAKE.test(id)) return "invalid";
	const s = current();
	if (!s.ids.has(id)) return "missing";
	const next = new Set(s.ids);
	next.delete(id);
	await persist(next);
	return "removed";
}
