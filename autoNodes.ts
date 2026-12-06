import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LavalinkNodeOptions } from "lavalink-client";
import { env } from "../env";
import type { Lavamusic } from "../structures/index";
import logger from "../structures/Logger";
import { LOG_LEVEL } from "../types/log";
import { sendLog } from "./BotLog";
import { getEnvPath, setEnvValue, toSingleQuoted } from "./envFile";

/* -------------------------------------------------------------------------- */
/*  Cấu hình                                                                   */
/* -------------------------------------------------------------------------- */

/** Nguồn danh sách node công cộng (nodes.json trên GitHub). Thêm nguồn bằng AUTO_NODE_SOURCES (cách nhau bởi dấu phẩy). */
const DEFAULT_SOURCES = [
	// API của AjieDev: tự kiểm tra và chỉ liệt kê node còn sống (cập nhật mỗi 10 phút) — nguồn tươi nhất.
	"https://lavalink-list.ajieblogs.eu.org/All",
	// Hai danh sách trên GitHub (nodes.json): stackryze (4 node khác nhau) và AjieDev (10 node v4). Node trùng được gộp lại.
	"https://raw.githubusercontent.com/stackryze/lavalink-list/master/nodes.json",
	"https://raw.githubusercontent.com/AjieDev/lavalink-list/master/nodes.json",
];
/** Quét sâu lại mỗi 60 phút. */
const SCAN_INTERVAL_MS = 60 * 60 * 1000;
/** Kiểm tra sức khỏe các node đang dùng mỗi 5 phút. */
const HEALTH_INTERVAL_MS = 5 * 60 * 1000;
/** Mỗi 30 giây xem đã được phép dọn node cũ chưa. */
const CLEANUP_INTERVAL_MS = 30 * 1000;
/** Khoảng nghỉ tối thiểu giữa hai lần quét do sự cố kích hoạt. */
const RESCAN_COOLDOWN_MS = 10 * 60 * 1000;
/** Số node đang dùng (đổi bằng AUTO_NODE_COUNT, 1–5). */
const PICK_COUNT = Math.min(5, Math.max(1, Number(process.env.AUTO_NODE_COUNT) || 3));
/** Số node dự phòng được lưu lại sau mỗi lần quét. */
const BACKUP_COUNT = 8;
const PROBE_TIMEOUT_MS = 5000;
/** Tìm bài / phân giải link có thể lâu hơn ping nhiều. */
const LOAD_TIMEOUT_MS = 12000;
const SOURCE_TIMEOUT_MS = 10000;
/** Số node kiểm tra song song ở bước ping nhanh và bước kiểm tra sâu. */
const PING_CONCURRENCY = 6;
const DEEP_CONCURRENCY = 3;
/** Giới hạn số ứng viên mỗi lần quét (nguồn + kho lịch sử). */
const MAX_CANDIDATES = 60;
/** Bài thử: một bài phổ biến, một bài dài (mô phỏng người dùng mở nhạc 1–2 tiếng). */
const SHORT_QUERY = "ytsearch:Never Gonna Give You Up";
const LONG_QUERY = "ytsearch:1 hour relaxing music";
/** Mọi node do module này quản lý có ID bắt đầu bằng tiền tố này; node bạn tự khai báo trong NODES không bao giờ bị xóa. */
export const AUTO_NODE_PREFIX = "auto-";

/* -------------------------------------------------------------------------- */
/*  Kiểu dữ liệu                                                               */
/* -------------------------------------------------------------------------- */

export interface Candidate {
	id: string;
	host: string;
	port: number;
	authorization: string;
	secure: boolean;
}

export interface ScoredNode extends Candidate {
	/** Ping trung bình (ms) của endpoint `/version`. */
	ping: number;
	version: string;
	/** Node có phát được YouTube không (null = chưa thử). */
	playable: boolean | null;
	/** Thời gian tìm bài ngắn / bài dài / phân giải link bài dài (ms). */
	searchMs: number | null;
	longMs: number | null;
	/** Node có khai báo hỗ trợ YouTube không (nếu biết). */
	youtube: boolean | null;
	/** Điểm thô của lần kiểm tra này (thấp = tốt). */
	score: number;
	/** Điểm cuối cùng sau khi tính lịch sử độ ổn định (thấp = tốt). */
	rank: number;
}

interface ManagerLike {
	players: Map<string, any>;
	initiated?: boolean;
	nodeManager: {
		nodes: Map<string, any>;
		createNode: (options: LavalinkNodeOptions) => any;
		deleteNode: (node: string, movePlayers?: boolean) => void;
		leastUsedNodes?: (sortType?: string) => any[];
		on?: (event: string, listener: (...args: any[]) => void) => unknown;
	};
}

interface HistoryEntry extends Candidate {
	ok: number;
	fail: number;
	/** Số lần thất bại liên tiếp gần nhất. */
	streak: number;
	avgMs: number;
	lastOk: number;
	lastSeen: number;
}

interface AutoState {
	version: 1;
	nodes: Record<string, HistoryEntry>;
	active: string[];
	backups: string[];
	updatedAt: number;
}

/* -------------------------------------------------------------------------- */
/*  Trạng thái nội bộ                                                          */
/* -------------------------------------------------------------------------- */

let started = false;
let scanning = false;
let lastScanAt = 0;
/** Các node cũ đang chờ được dọn (chỉ dọn khi không còn player nào đang phát nhạc). */
const pendingRemoval = new Set<string>();
/** Node đang xấu đi: không nhận player mới nếu còn node khác tốt hơn. */
const quarantine = new Set<string>();
const healthFails = new Map<string, number>();
/** Danh sách node bạn tự khai báo (không phải auto-) — luôn được giữ nguyên khi lưu .env. */
let staticNodes: Array<Record<string, unknown>> = [];

/* -------------------------------------------------------------------------- */
/*  Lịch sử độ ổn định (.autonodes.json)                                       */
/* -------------------------------------------------------------------------- */

function statePath(): string {
	return join(dirname(getEnvPath()), ".autonodes.json");
}

function emptyState(): AutoState {
	return { version: 1, nodes: {}, active: [], backups: [], updatedAt: 0 };
}

export function loadState(): AutoState {
	try {
		const path = statePath();
		if (!existsSync(path)) return emptyState();
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (parsed?.version !== 1 || typeof parsed.nodes !== "object") return emptyState();
		return { ...emptyState(), ...parsed };
	} catch {
		return emptyState();
	}
}

function saveState(state: AutoState): void {
	try {
		// Dọn các node chết lâu ngày và giới hạn kích thước kho.
		const now = Date.now();
		const keep = Object.values(state.nodes)
			.filter((n) => n.streak < 12 || now - n.lastSeen < 3 * 24 * 3600 * 1000)
			.filter((n) => n.ok > 0 || now - n.lastSeen < 14 * 24 * 3600 * 1000)
			.sort((a, b) => b.lastSeen - a.lastSeen)
			.slice(0, 80);
		state.nodes = Object.fromEntries(keep.map((n) => [n.id, n]));
		state.updatedAt = now;
		const path = statePath();
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, path);
	} catch (err) {
		logger.warn(`[AUTONODES] Không lưu được lịch sử node: ${(err as Error)?.message ?? err}`);
	}
}

/** Ghi nhận kết quả một lần kiểm tra (ms = null nghĩa là thất bại). */
function record(state: AutoState, c: Candidate, ms: number | null): void {
	const now = Date.now();
	const e: HistoryEntry = state.nodes[c.id] ?? {
		...c,
		ok: 0,
		fail: 0,
		streak: 0,
		avgMs: 0,
		lastOk: 0,
		lastSeen: now,
	};
	// Cập nhật thông tin kết nối mới nhất (mật khẩu/cổng có thể đổi).
	Object.assign(e, c);
	e.lastSeen = now;
	if (ms === null) {
		e.fail++;
		e.streak++;
	} else {
		e.ok++;
		e.streak = 0;
		e.lastOk = now;
		e.avgMs = e.avgMs ? e.avgMs * 0.7 + ms * 0.3 : ms;
	}
	state.nodes[c.id] = e;
}

/** Độ ổn định 0..1 (có "điểm khởi đầu" trung lập cho node mới). */
function reliability(e: HistoryEntry | undefined): number {
	if (!e) return 0.5;
	return (e.ok + 1) / (e.ok + e.fail + 2);
}

/* -------------------------------------------------------------------------- */
/*  Nhận diện host an toàn                                                     */
/* -------------------------------------------------------------------------- */

/** Chặn host nội bộ để bot không bị lợi dụng quét mạng riêng qua danh sách bên ngoài. */
export function isPublicHost(host: string): boolean {
	const h = host.trim().toLowerCase();
	if (!h || h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return false;
	// Địa chỉ IPv6 dạng literal (::1, fe80::...) không dùng cho node công cộng.
	if (h.includes(":")) return false;
	const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
	if (m) {
		const [a, b] = [Number(m[1]), Number(m[2])];
		if (a === 0 || a === 10 || a === 127) return false;
		if (a === 169 && b === 254) return false;
		if (a === 172 && b >= 16 && b <= 31) return false;
		if (a === 192 && b === 168) return false;
		if (a === 100 && b >= 64 && b <= 127) return false;
	}
	return true;
}

/* -------------------------------------------------------------------------- */
/*  Đọc danh sách ứng viên                                                     */
/* -------------------------------------------------------------------------- */

function sourcesList(): string[] {
	const custom = process.env.AUTO_NODE_SOURCES?.split(/[\s,]+/).filter((s) =>
		/^https?:\/\//i.test(s),
	);
	return custom && custom.length > 0
		? [...new Set([...DEFAULT_SOURCES, ...custom])]
		: DEFAULT_SOURCES;
}

/**
 * Chuẩn hóa dữ liệu thô từ các nguồn khác nhau thành danh sách ứng viên v4 hợp lệ.
 * Hỗ trợ cả trường `password` (nodes.json) lẫn `authorization` (định dạng lavalink-client).
 */
export function parseCandidates(data: unknown): Candidate[] {
	const list: unknown[] = Array.isArray(data)
		? data
		: data && typeof data === "object" && Array.isArray((data as any).nodes)
			? (data as any).nodes
			: [];
	const out: Candidate[] = [];
	for (const raw of list) {
		if (!raw || typeof raw !== "object") continue;
		const n = raw as Record<string, unknown>;
		const host = typeof n.host === "string" ? n.host.trim() : "";
		const port = Number(n.port);
		const password = n.password ?? n.authorization;
		const secure = n.secure === true || n.secure === "true";
		const version = String(n.restVersion ?? n.version ?? "v4").toLowerCase();

		if (!host || !Number.isInteger(port) || port < 1 || port > 65535) continue;
		if (typeof password !== "string" || password.length === 0) continue;
		if (!/^v?4/.test(version)) continue; // chỉ lấy Lavalink v4
		// lavalink-client bắt buộc secure => cổng 443
		if (secure && port !== 443) continue;
		if (!isPublicHost(host)) continue;

		out.push({
			id: `${AUTO_NODE_PREFIX}${host}-${port}`,
			host,
			port,
			authorization: password,
			secure,
		});
	}
	return out;
}

async function fetchJson(url: string): Promise<unknown> {
	const res = await fetch(url, {
		signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS),
		headers: { Accept: "application/json", "User-Agent": "lavamusic-autonodes" },
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return await res.json();
}

/** Ứng viên = danh sách từ GitHub + kho lịch sử (node từng tốt nhưng đã biến mất khỏi danh sách vẫn được thử lại). */
async function loadCandidates(state: AutoState): Promise<Candidate[]> {
	const sources = sourcesList();
	const results = await Promise.allSettled(sources.map((u) => fetchJson(u)));
	const seen = new Set<string>();
	const all: Candidate[] = [];
	const add = (c: Candidate) => {
		if (seen.has(c.id)) return;
		seen.add(c.id);
		all.push(c);
	};
	results.forEach((r, i) => {
		if (r.status === "rejected") {
			logger.warn(
				`[AUTONODES] Không tải được nguồn ${sources[i]}: ${r.reason?.message ?? r.reason}`,
			);
			return;
		}
		for (const c of parseCandidates(r.value)) add(c);
	});
	// Kho lịch sử: ưu tiên node ổn định nhất.
	const history = Object.values(state.nodes)
		.filter((e) => e.ok > 0 && e.streak < 6 && isPublicHost(e.host))
		.sort((a, b) => reliability(b) - reliability(a));
	for (const e of history)
		add({ id: e.id, host: e.host, port: e.port, authorization: e.authorization, secure: e.secure });
	return all.slice(0, MAX_CANDIDATES);
}

/* -------------------------------------------------------------------------- */
/*  Kiểm tra node                                                              */
/* -------------------------------------------------------------------------- */

function baseUrl(c: Candidate): string {
	return `${c.secure ? "https" : "http"}://${c.host}${c.secure && c.port === 443 ? "" : `:${c.port}`}`;
}

async function timedGet(
	url: string,
	auth: string,
	timeoutMs = PROBE_TIMEOUT_MS,
): Promise<{ ms: number; res: Response }> {
	const start = performance.now();
	const res = await fetch(url, {
		signal: AbortSignal.timeout(timeoutMs),
		headers: { Authorization: auth, "User-Agent": "lavamusic-autonodes" },
	});
	return { ms: performance.now() - start, res };
}

interface LoadResult {
	ms: number;
	ok: boolean;
	loadType: string;
	first?: any;
}

/** Gọi /v4/loadtracks và đo tổng thời gian (kể cả tải nội dung phản hồi). */
async function loadTracks(base: string, auth: string, identifier: string): Promise<LoadResult> {
	const start = performance.now();
	try {
		const res = await fetch(`${base}/v4/loadtracks?identifier=${encodeURIComponent(identifier)}`, {
			signal: AbortSignal.timeout(LOAD_TIMEOUT_MS),
			headers: { Authorization: auth, "User-Agent": "lavamusic-autonodes" },
		});
		if (!res.ok) {
			await res.arrayBuffer().catch(() => null);
			return { ms: performance.now() - start, ok: false, loadType: `http${res.status}` };
		}
		const body: any = await res.json();
		const ms = performance.now() - start;
		const type = String(body?.loadType);
		const data = body?.data;
		const list: any[] =
			type === "search" && Array.isArray(data)
				? data
				: type === "track" && data
					? [data]
					: type === "playlist" && Array.isArray(data?.tracks)
						? data.tracks
						: [];
		return { ms, ok: list.length > 0, loadType: type, first: list[0] };
	} catch {
		return { ms: performance.now() - start, ok: false, loadType: "timeout" };
	}
}

/** Lý do node không dùng được (id => lý do) của lần quét gần nhất, để ghi log chẩn đoán. */
const failReasons = new Map<string, string>();

function reasonOf(err: unknown): string {
	const e = err as { name?: string; code?: string; message?: string };
	const text = `${e?.code ?? ""} ${e?.name ?? ""} ${e?.message ?? ""}`;
	if (/Timeout|timed out|Abort/i.test(text)) return "hết thời gian chờ";
	if (/ENOTFOUND|EAI_AGAIN|resolve|DNS/i.test(text)) return "không phân giải được tên miền";
	if (/ECONNREFUSED|ConnectionRefused/i.test(text)) return "từ chối kết nối";
	if (/certificate|SSL|TLS|CERT/i.test(text)) return "lỗi chứng chỉ SSL";
	if (/ECONNRESET|Closed|closed/i.test(text)) return "kết nối bị ngắt";
	return String(e?.code ?? e?.name ?? e?.message ?? "lỗi không rõ").slice(0, 40);
}

/** Bước 1: ping `/version` hai lần (lần 1 làm nóng kết nối). Trả về null nếu không phải Lavalink v4 còn sống. */
async function pingNode(c: Candidate): Promise<{ ping: number; version: string } | null> {
	try {
		const url = baseUrl(c);
		const first = await timedGet(`${url}/version`, c.authorization);
		if (!first.res.ok) {
			await first.res.arrayBuffer().catch(() => null);
			failReasons.set(
				c.id,
				first.res.status === 401 || first.res.status === 403
					? `sai mật khẩu (HTTP ${first.res.status})`
					: `HTTP ${first.res.status}`,
			);
			return null;
		}
		const version = (await first.res.text()).trim();
		let label = version;
		if (!/^4\./.test(version)) {
			// Một số node build riêng trả mã commit thay vì "4.x.x" ở /version: hợp lệ nếu /v4/info trả lời được.
			let isV4 = false;
			if (!/^[0-3]\./.test(version)) {
				try {
					const info = await timedGet(`${url}/v4/info`, c.authorization);
					if (info.res.ok) {
						const body: any = await info.res.json().catch(() => null);
						isV4 = Array.isArray(body?.sourceManagers) || typeof body?.version?.semver === "string";
						label = String(body?.version?.semver ?? `build ${version.slice(0, 8)}`);
					} else await info.res.arrayBuffer().catch(() => null);
				} catch {
					/* không phải v4 */
				}
			}
			if (!isV4) {
				failReasons.set(c.id, `không phải Lavalink v4 (${version.slice(0, 20) || "trống"})`);
				return null;
			}
		}
		let ping = first.ms;
		try {
			const second = await timedGet(`${url}/version`, c.authorization);
			if (second.res.ok) {
				await second.res.arrayBuffer();
				ping = second.ms;
			}
		} catch {
			/* giữ ping lần đầu */
		}
		failReasons.delete(c.id);
		return { ping, version: label };
	} catch (err) {
		failReasons.set(c.id, reasonOf(err));
		return null;
	}
}

/**
 * Kiểm tra một node.
 *  - mode "quick": chỉ ping `/version` (dùng lúc khởi động để bot lên nhanh).
 *  - mode "deep" : ping + tải hệ thống + THỬ TÌM BÀI THẬT (bài ngắn, bài dài 1 tiếng) + phân giải link bài dài.
 *    Node không tìm được bài (YouTube bị chặn, lỗi plugin...) bị đánh dấu `playable=false` và rơi xuống cuối bảng.
 * Trả về `null` nếu node không sống hoặc không phải Lavalink v4.
 */
export async function probeNode(
	c: Candidate,
	mode: "quick" | "deep" = "deep",
): Promise<ScoredNode | null> {
	const pinged = await pingNode(c);
	if (!pinged) return null;
	const { ping, version } = pinged;
	const base: ScoredNode = {
		...c,
		ping: Math.round(ping),
		version,
		playable: null,
		searchMs: null,
		longMs: null,
		youtube: null,
		score: ping,
		rank: ping,
	};
	if (mode === "quick") return base;

	const url = baseUrl(c);
	let load = 0;
	try {
		const { res } = await timedGet(`${url}/v4/stats`, c.authorization);
		if (res.ok) {
			const stats: any = await res.json();
			const playing = Number(stats?.playingPlayers ?? 0);
			const cpu = Number(stats?.cpu?.lavalinkLoad ?? 0);
			const deficit = Math.abs(Number(stats?.frameStats?.deficit ?? 0));
			const nulled = Math.abs(Number(stats?.frameStats?.nulled ?? 0));
			// Số khung âm thanh bị thiếu/mất = nghe bị giật.
			load = playing * 3 + cpu * 150 + Math.min(2000, deficit + nulled);
		} else await res.arrayBuffer().catch(() => null);
	} catch {
		/* không bắt buộc */
	}

	try {
		const { res } = await timedGet(`${url}/v4/info`, c.authorization);
		if (res.ok) {
			const info: any = await res.json();
			const sources: string[] = Array.isArray(info?.sourceManagers) ? info.sourceManagers : [];
			const plugins: string[] = Array.isArray(info?.plugins)
				? info.plugins.map((p: any) => String(p?.name))
				: [];
			base.youtube = sources.includes("youtube") || plugins.some((p) => /youtube/i.test(p));
		} else await res.arrayBuffer().catch(() => null);
	} catch {
		/* không bắt buộc */
	}

	// Thử thật: tìm bài ngắn.
	const short = await loadTracks(url, c.authorization, SHORT_QUERY);
	base.searchMs = Math.round(short.ms);
	if (!short.ok) {
		base.playable = false;
		base.score = ping + load + 10000;
		return base;
	}

	// Thử thật: tìm bài dài rồi phân giải đúng link đó (giống người dùng dán link bài 1–2 tiếng).
	const long = await loadTracks(url, c.authorization, LONG_QUERY);
	let longMs = long.ms;
	if (long.ok && long.first?.info?.uri) {
		const resolved = await loadTracks(url, c.authorization, String(long.first.info.uri));
		longMs = resolved.ok ? resolved.ms : long.ms + 3000;
		base.playable = resolved.ok || long.ok;
	} else {
		base.playable = true;
		longMs = long.ok ? long.ms : short.ms + 3000;
	}
	base.longMs = Math.round(longMs);

	base.score = ping + 0.6 * short.ms + 0.6 * longMs + load + (base.youtube === false ? 400 : 0);
	return base;
}

/** Chạy một danh sách ứng viên với giới hạn song song. */
async function mapLimit<T, R>(
	items: T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = [];
	let index = 0;
	const worker = async () => {
		while (index < items.length) {
			const item = items[index++];
			results.push(await fn(item));
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

/**
 * Chọn `count` node nhưng ưu tiên MỖI MÁY CHỦ MỘT NODE: hai cổng của cùng một host (vd. 443 và 9018)
 * thường là cùng một máy, host đó sập thì mất cả hai nên không phải dự phòng thật sự.
 * Chỉ khi không đủ host khác nhau mới lấy thêm node trùng host.
 */
export function pickDiverse<T extends { host: string }>(ordered: T[], count: number): T[] {
	const out: T[] = [];
	const hosts = new Set<string>();
	for (const n of ordered) {
		if (out.length >= count) break;
		if (hosts.has(n.host)) continue;
		hosts.add(n.host);
		out.push(n);
	}
	for (const n of ordered) {
		if (out.length >= count) break;
		if (!out.includes(n)) out.push(n);
	}
	return out;
}

export interface ScanResult {
	picked: ScoredNode[];
	backups: ScoredNode[];
	tested: number;
	alive: number;
	/** Node không dùng được kèm lý do (để chẩn đoán). */
	dead: Array<{ id: string; reason: string }>;
}

/**
 * Quét và xếp hạng node.
 *  1. Ping nhanh toàn bộ ứng viên (nguồn GitHub + kho lịch sử).
 *  2. (deep) Kiểm tra sâu các node sống: tìm bài thật, đo tốc độ bài ngắn/dài.
 *  3. Xếp hạng theo điểm kiểm tra × độ ổn định lịch sử; chọn top N làm node đang dùng, tiếp theo làm dự phòng.
 */
export async function scanNodes(
	state: AutoState,
	opts: { deep: boolean; count?: number } = { deep: true },
): Promise<ScanResult> {
	const count = opts.count ?? PICK_COUNT;
	const cands = await loadCandidates(state);
	if (cands.length === 0) return { picked: [], backups: [], tested: 0, alive: 0, dead: [] };

	// Bước 1: ping nhanh
	const pinged = await mapLimit(cands, PING_CONCURRENCY, async (c) => ({
		c,
		r: await probeNode(c, "quick"),
	}));
	for (const { c, r } of pinged) if (!r) record(state, c, null);
	const aliveQuick = pinged.filter((p) => p.r).map((p) => p.r as ScoredNode);
	const dead = pinged
		.filter((p) => !p.r)
		.map((p) => ({ id: p.c.id, reason: failReasons.get(p.c.id) ?? "không phản hồi" }));

	// Bước 2: kiểm tra sâu (nếu bật). Chế độ nhanh (lúc khởi động) chỉ thử tìm 1 bài trên vài node ping tốt nhất,
	// đủ để loại node bị chặn YouTube mà vẫn giúp bot lên nhanh.
	let alive = aliveQuick;
	if (!opts.deep) {
		const top = [...aliveQuick].sort((a, b) => a.ping - b.ping).slice(0, count * 2);
		alive = await mapLimit(top, DEEP_CONCURRENCY, async (n) => {
			const r = await loadTracks(baseUrl(n), n.authorization, SHORT_QUERY);
			return {
				...n,
				playable: r.ok,
				searchMs: Math.round(r.ms),
				score: n.ping + 0.6 * r.ms + (r.ok ? 0 : 10000),
			};
		});
	} else {
		const deep = await mapLimit(aliveQuick, DEEP_CONCURRENCY, async (n) => {
			const r = await probeNode(n, "deep");
			return r ?? n; // đã sống ở bước 1 nhưng lỗi ở bước 2 => giữ kết quả ping
		});
		alive = deep;
	}

	// Ghi lịch sử + tính điểm cuối cùng
	for (const n of alive) {
		const failed = n.playable === false;
		record(state, n, failed ? null : n.ping);
		const e = state.nodes[n.id];
		const penalty = e && e.streak >= 3 ? 1.5 : 1;
		n.rank = n.score * (2 - reliability(e)) * penalty;
	}

	// Ưu tiên node phát được; chỉ dùng node "không phát được" nếu không còn lựa chọn nào khác.
	const good = alive.filter((n) => n.playable !== false).sort((a, b) => a.rank - b.rank);
	const bad = alive.filter((n) => n.playable === false).sort((a, b) => a.rank - b.rank);
	const ordered = good.length > 0 ? good : bad;
	const picked = pickDiverse(ordered, count);
	return {
		picked,
		backups: pickDiverse(
			ordered.filter((n) => !picked.includes(n)),
			BACKUP_COUNT,
		),
		tested: cands.length,
		alive: aliveQuick.length,
		dead,
	};
}

/* -------------------------------------------------------------------------- */
/*  Điều kiện "không ngắt nhạc"                                                */
/* -------------------------------------------------------------------------- */

/** Có player nào đang phát (hoặc tạm dừng giữa bài) không? */
export function hasActivePlayback(manager: Pick<ManagerLike, "players">): boolean {
	for (const player of manager.players.values()) {
		if (player.playing) return true;
		if (player.paused && player.queue?.current) return true;
	}
	return false;
}

/**
 * Dọn các node cũ đang chờ xóa — CHỈ khi không còn player nào đang phát nhạc.
 * Việc kiểm tra và xóa diễn ra trong cùng một nhịp đồng bộ nên không thể có bài mới chen vào giữa.
 * @returns số node đã dọn
 */
export function cleanupOldNodes(manager: ManagerLike, requireSurvivor = true): number {
	if (pendingRemoval.size === 0) return 0;
	if (hasActivePlayback(manager)) return 0;

	// Luôn đảm bảo còn ít nhất một node khỏe để các player đang chờ (vd. 24/7) được chuyển sang.
	const survivors = [...manager.nodeManager.nodes.values()].filter(
		(n) => n.connected && !pendingRemoval.has(n.id),
	);
	if (requireSurvivor && survivors.length === 0) return 0;

	let removed = 0;
	for (const id of [...pendingRemoval]) {
		pendingRemoval.delete(id);
		quarantine.delete(id);
		healthFails.delete(id);
		if (!manager.nodeManager.nodes.has(id)) continue;
		try {
			// movePlayers = true: player đang rảnh (vd. chế độ 24/7) được chuyển sang node còn lại.
			manager.nodeManager.deleteNode(id, true);
			removed++;
		} catch (err) {
			logger.warn(`[AUTONODES] Không xóa được node ${id}: ${(err as Error)?.message ?? err}`);
		}
	}
	return removed;
}

/**
 * Node đang bị cách ly (xấu đi) sẽ không nhận player mới nếu vẫn còn node tốt khác.
 * Player đang phát trên node đó không bị đụng tới.
 */
export function installNodeSelector(manager: ManagerLike): void {
	const nm = manager.nodeManager as any;
	if (nm.__autoNodesSelector || typeof nm.leastUsedNodes !== "function") return;
	nm.__autoNodesSelector = true;
	const original = nm.leastUsedNodes.bind(nm);
	nm.leastUsedNodes = (sortType?: string) => {
		const all: any[] = original(sortType);
		const healthy = all.filter((n) => !quarantine.has(n.id));
		return healthy.length > 0 ? healthy : all;
	};
}

/* -------------------------------------------------------------------------- */
/*  Nạp node + lưu .env                                                        */
/* -------------------------------------------------------------------------- */

function toNodeOptions(n: Candidate): LavalinkNodeOptions {
	return {
		id: n.id,
		host: n.host,
		port: n.port,
		authorization: n.authorization,
		secure: n.secure,
		retryAmount: 5,
		retryDelay: 15000,
	};
}

function isPrimaryShard(client: Lavamusic): boolean {
	return (client.shard?.ids?.[0] ?? 0) === 0;
}

async function saveToEnv(picked: Candidate[]): Promise<void> {
	const autoNodes = picked.map((n) => ({
		id: n.id,
		host: n.host,
		port: n.port,
		authorization: n.authorization,
		secure: n.secure,
		retryAmount: 5,
		retryDelay: 15000,
	}));
	await setEnvValue("NODES", toSingleQuoted([...staticNodes, ...autoNodes]));
}

/**
 * Áp dụng kết quả quét lên trình quản lý âm thanh đang chạy.
 * - Thêm node mới và kết nối ngay (không restart, không đụng tới player).
 * - Node auto- cũ KHÔNG nằm trong top mới được xếp hàng chờ dọn; chỉ dọn khi không còn player phát nhạc.
 */
async function applyNodes(
	client: Lavamusic,
	picked: Candidate[],
	connectNow: boolean,
): Promise<void> {
	const manager = client.manager as unknown as ManagerLike;
	const pickedIds = new Set(picked.map((p) => p.id));
	let connected = 0;

	for (const p of picked) {
		try {
			// createNode trả về node cũ nếu ID đã tồn tại
			const node = manager.nodeManager.createNode(toNodeOptions(p));
			if (connectNow && !node.connected) {
				await node.connect();
			}
			if (node.connected || !connectNow) connected++;
			// Node vừa được chọn lại thì không còn nằm trong danh sách chờ xóa / cách ly.
			pendingRemoval.delete(p.id);
			quarantine.delete(p.id);
			healthFails.delete(p.id);
		} catch (err) {
			logger.warn(`[AUTONODES] Không kết nối được ${p.id}: ${(err as Error)?.message ?? err}`);
			try {
				const stray = manager.nodeManager.nodes.get(p.id);
				if (stray && !stray.connected) manager.nodeManager.deleteNode(p.id, false);
			} catch {
				/* bỏ qua */
			}
		}
	}

	// Chỉ xếp hàng dọn node cũ khi đã có ít nhất một node mới sẵn sàng thay thế.
	if (connected > 0) {
		for (const node of manager.nodeManager.nodes.values()) {
			if (String(node.id).startsWith(AUTO_NODE_PREFIX) && !pickedIds.has(node.id)) {
				pendingRemoval.add(node.id);
			}
		}
	}
}

interface ScanOptions {
	/** true = kết nối ngay (bot đã chạy); false = trước manager.init(). */
	connectNow: boolean;
	/** true = kiểm tra sâu bằng cách thử tìm bài; false = chỉ ping nhanh. */
	deep: boolean;
	reason: string;
}

/** Thực hiện một vòng quét đầy đủ. */
async function runScan(client: Lavamusic, opts: ScanOptions): Promise<void> {
	if (scanning) return;
	scanning = true;
	lastScanAt = Date.now();
	try {
		const state = loadState();
		const result = await scanNodes(state, { deep: opts.deep });
		const picked = result.picked;
		if (result.dead.length > 0) {
			const list = result.dead
				.slice(0, 20)
				.map((d) => `${d.id.replace(AUTO_NODE_PREFIX, "")} [${d.reason}]`)
				.join(", ");
			logger.info(
				`[AUTONODES] (${opts.reason}) Node không dùng được (${result.dead.length}): ${list}`,
			);
		}
		if (picked.length === 0) {
			saveState(state);
			logger.warn(
				`[AUTONODES] (${opts.reason}) Không tìm thấy node v4 nào còn sống (${result.tested} ứng viên) — giữ nguyên node hiện tại.`,
			);
			return;
		}

		await applyNodes(client, picked, opts.connectNow);

		state.active = picked.map((n) => n.id);
		state.backups = result.backups.map((n) => n.id);
		saveState(state);

		const fmt = (n: ScoredNode) =>
			`${n.id} (${n.ping}ms${n.searchMs !== null ? `, tìm ${n.searchMs}ms` : ""}${n.longMs !== null ? `, bài dài ${n.longMs}ms` : ""}${n.playable === false ? ", KHÔNG phát được" : ""})`;
		logger.info(
			`[AUTONODES] (${opts.reason}) ${result.alive}/${result.tested} node sống. Đang dùng: ${picked.map(fmt).join(", ")}. Dự phòng: ${result.backups.length}`,
		);

		if (isPrimaryShard(client)) {
			try {
				await saveToEnv(picked);
			} catch (err) {
				logger.warn(`[AUTONODES] Không ghi được .env: ${(err as Error)?.message ?? err}`);
			}
		}

		// Trước khi init: chưa có player và chưa node nào kết nối => dọn ngay là an toàn.
		const removed = cleanupOldNodes(client.manager as unknown as ManagerLike, opts.connectNow);
		if (removed > 0) {
			logger.info(`[AUTONODES] Đã dọn ${removed} node cũ.`);
		} else if (pendingRemoval.size > 0) {
			logger.info(
				`[AUTONODES] Hoãn dọn ${pendingRemoval.size} node cũ vì còn player đang phát nhạc — sẽ dọn khi rảnh.`,
			);
		}

		sendLog(
			client,
			`Auto-node (${opts.reason}): ${picked.map((n) => n.id).join(", ")}`,
			LOG_LEVEL.INFO,
		);
	} catch (err) {
		logger.error(`[AUTONODES] Lỗi khi quét node: ${(err as Error)?.stack ?? err}`);
	} finally {
		scanning = false;
	}
}

/* -------------------------------------------------------------------------- */
/*  Theo dõi sức khỏe node đang dùng                                           */
/* -------------------------------------------------------------------------- */

/**
 * Kiểm tra nhẹ các node auto đang kết nối (ping + thử tìm một bài).
 * Node hỏng 2 lần liên tiếp hoặc tìm bài quá chậm => bị cách ly (không nhận player mới) và kích hoạt quét lại ngay,
 * thay vì đợi đủ 60 phút hay đợi đến lúc người dùng nghe bị giật.
 */
async function runHealthCheck(client: Lavamusic): Promise<void> {
	if (scanning) return;
	const manager = client.manager as unknown as ManagerLike;
	const nodes = [...manager.nodeManager.nodes.values()].filter(
		(n) => String(n.id).startsWith(AUTO_NODE_PREFIX) && n.connected,
	);
	if (nodes.length === 0) return;

	const state = loadState();
	let degraded = false;
	await mapLimit(nodes, 2, async (node) => {
		const c: Candidate = {
			id: node.id,
			host: node.options.host,
			port: node.options.port,
			authorization: node.options.authorization,
			secure: !!node.options.secure,
		};
		let bad = false;
		let ms: number | null = null;
		const pinged = await pingNode(c);
		if (!pinged) {
			bad = true;
		} else {
			const test = await loadTracks(baseUrl(c), c.authorization, SHORT_QUERY);
			if (!test.ok || test.ms > 15000) bad = true;
			else ms = pinged.ping;
		}
		record(state, c, bad ? null : ms);
		if (bad) {
			const fails = (healthFails.get(node.id) ?? 0) + 1;
			healthFails.set(node.id, fails);
			if (fails >= 2) {
				quarantine.add(node.id);
				degraded = true;
				logger.warn(
					`[AUTONODES] Node ${node.id} đang xấu đi (${fails} lần liên tiếp) — ngừng giao player mới cho node này.`,
				);
			}
		} else {
			healthFails.delete(node.id);
			quarantine.delete(node.id);
		}
	});
	saveState(state);

	if (degraded && Date.now() - lastScanAt >= RESCAN_COOLDOWN_MS) {
		await runScan(client, { connectNow: true, deep: true, reason: "health" });
	}
}

/* -------------------------------------------------------------------------- */
/*  Điểm vào                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Khởi động hệ thống tự động quét node.
 * Gọi trong sự kiện Ready, TRƯỚC `manager.init()`:
 *  - Nếu .env chưa có node đã lưu (lần chạy đầu), ping nhanh + thử tìm 1 bài để bot lên với node dùng được ngay.
 *  - Sau khi bot lên 20 giây: quét SÂU (thử tìm bài thật) rồi cứ 60 phút quét lại.
 *  - Mỗi 5 phút kiểm tra sức khỏe node đang dùng; node xấu đi bị cách ly và thay thế sớm.
 *  - Node mới được nạp nóng, node cũ chỉ bị dọn khi mọi player đã ngừng phát.
 *
 * Chỉ chạy khi `AUTO_NODE="true"` trong .env.
 */
export async function startAutoNodes(client: Lavamusic): Promise<void> {
	if (!env.AUTO_NODE) {
		logger.info("[AUTONODES] AUTO_NODE không bật — dùng NODES cố định trong .env.");
		return;
	}
	if (started) return;
	started = true;

	const manager = client.manager as unknown as ManagerLike;
	staticNodes = (env.NODES as Array<Record<string, unknown>>).filter(
		(n) => !String(n.id ?? "").startsWith(AUTO_NODE_PREFIX),
	);
	installNodeSelector(manager);

	// Lần chạy đầu (chỉ có node mồi "auto-seed"): ping nhanh để thay ngay trước khi kết nối.
	const hasSaved = (env.NODES as Array<Record<string, unknown>>).some(
		(n) => String(n.id ?? "").startsWith(AUTO_NODE_PREFIX) && n.id !== "auto-seed",
	);
	if (!hasSaved) await runScan(client, { connectNow: false, deep: false, reason: "khởi động" });

	// Mất hết node => quét lại ngay (không đợi 60 phút).
	manager.nodeManager.on?.("disconnect", () => {
		const t = setTimeout(() => {
			const alive = [...manager.nodeManager.nodes.values()].some((n) => n.connected);
			if (!alive && Date.now() - lastScanAt >= 2 * 60 * 1000) {
				void runScan(client, { connectNow: true, deep: true, reason: "mất node" });
			}
		}, 20_000);
		t.unref?.();
	});

	const first = setTimeout(
		() => void runScan(client, { connectNow: true, deep: true, reason: "kiểm tra sâu" }),
		20_000,
	);
	const scanTimer = setInterval(
		() => void runScan(client, { connectNow: true, deep: true, reason: "định kỳ" }),
		SCAN_INTERVAL_MS,
	);
	const healthTimer = setInterval(() => void runHealthCheck(client), HEALTH_INTERVAL_MS);
	const cleanupTimer = setInterval(() => {
		const removed = cleanupOldNodes(manager);
		if (removed > 0)
			logger.info(`[AUTONODES] Đã dọn ${removed} node cũ (các player đã ngừng phát).`);
	}, CLEANUP_INTERVAL_MS);
	// Không giữ tiến trình sống chỉ vì các bộ đếm này.
	for (const t of [first, scanTimer, healthTimer, cleanupTimer]) t.unref?.();
}

/** Chỉ dùng cho kiểm thử. */
export const __test = {
	pendingRemoval,
	quarantine,
	healthFails,
	applyNodes,
	runScan,
	runHealthCheck,
	reset: () => {
		pendingRemoval.clear();
		quarantine.clear();
		healthFails.clear();
	},
};
