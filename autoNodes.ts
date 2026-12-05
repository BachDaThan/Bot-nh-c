import type { LavalinkNodeOptions } from "lavalink-client";
import { env } from "../env";
import type { Lavamusic } from "../structures/index";
import logger from "../structures/Logger";
import { LOG_LEVEL } from "../types/log";
import { sendLog } from "./BotLog";
import { setEnvValue, toSingleQuoted } from "./envFile";

/* -------------------------------------------------------------------------- */
/*  Cấu hình                                                                   */
/* -------------------------------------------------------------------------- */

/** Nguồn danh sách node công cộng (định dạng nodes.json trên GitHub). Đổi bằng AUTO_NODE_SOURCES (cách nhau bởi dấu phẩy). */
const DEFAULT_SOURCES = [
	"https://raw.githubusercontent.com/stackryze/lavalink-list/master/nodes.json",
];
/** Quét lại mỗi 60 phút. */
const SCAN_INTERVAL_MS = 60 * 60 * 1000;
/** Mỗi 30 giây kiểm tra xem đã được phép dọn node cũ chưa. */
const CLEANUP_INTERVAL_MS = 30 * 1000;
/** Số node tốt nhất được giữ lại. */
const PICK_COUNT = 3;
/** Thời gian chờ tối đa cho mỗi yêu cầu kiểm tra node. */
const PROBE_TIMEOUT_MS = 5000;
/** Thời gian chờ tối đa khi tải danh sách nguồn. */
const SOURCE_TIMEOUT_MS = 10000;
/** Số node kiểm tra song song (giữ thấp để tiết kiệm RAM/CPU trên host 512MB). */
const PROBE_CONCURRENCY = 6;
/** Giới hạn số ứng viên kiểm tra mỗi lần quét. */
const MAX_CANDIDATES = 40;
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
	/** Node có hỗ trợ YouTube không (nếu biết). */
	youtube: boolean | null;
	/** Điểm càng thấp càng tốt. */
	score: number;
}

interface ManagerLike {
	players: Map<string, any>;
	initiated?: boolean;
	nodeManager: {
		nodes: Map<string, any>;
		createNode: (options: LavalinkNodeOptions) => any;
		deleteNode: (node: string, movePlayers?: boolean) => void;
	};
}

/* -------------------------------------------------------------------------- */
/*  Trạng thái nội bộ                                                          */
/* -------------------------------------------------------------------------- */

let started = false;
let scanning = false;
/** Các node cũ đang chờ được dọn (chỉ dọn khi không còn player nào đang phát). */
const pendingRemoval = new Set<string>();
/** Danh sách node bạn tự khai báo (không phải auto-) — luôn được giữ nguyên khi lưu .env. */
let staticNodes: Array<Record<string, unknown>> = [];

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
	return custom && custom.length > 0 ? custom : DEFAULT_SOURCES;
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

async function loadCandidates(): Promise<Candidate[]> {
	const results = await Promise.allSettled(sourcesList().map((u) => fetchJson(u)));
	const seen = new Set<string>();
	const all: Candidate[] = [];
	results.forEach((r, i) => {
		if (r.status === "rejected") {
			logger.warn(
				`[AUTONODES] Không tải được nguồn ${sourcesList()[i]}: ${r.reason?.message ?? r.reason}`,
			);
			return;
		}
		for (const c of parseCandidates(r.value)) {
			if (seen.has(c.id)) continue;
			seen.add(c.id);
			all.push(c);
		}
	});
	return all.slice(0, MAX_CANDIDATES);
}

/* -------------------------------------------------------------------------- */
/*  Kiểm tra ping / sức khỏe node                                              */
/* -------------------------------------------------------------------------- */

function baseUrl(c: Candidate): string {
	return `${c.secure ? "https" : "http"}://${c.host}${c.secure && c.port === 443 ? "" : `:${c.port}`}`;
}

async function timedGet(url: string, auth: string): Promise<{ ms: number; res: Response }> {
	const start = performance.now();
	const res = await fetch(url, {
		signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		headers: { Authorization: auth, "User-Agent": "lavamusic-autonodes" },
	});
	return { ms: performance.now() - start, res };
}

/**
 * Kiểm tra một node: gọi `/version` hai lần (lần 1 làm nóng kết nối), đo ping lần 2,
 * rồi lấy thêm `/v4/stats` và `/v4/info` (nếu có) để chấm điểm tải và khả năng phát YouTube.
 * Trả về `null` nếu node không sống hoặc không phải Lavalink v4.
 */
export async function probeNode(c: Candidate): Promise<ScoredNode | null> {
	try {
		const url = baseUrl(c);
		const first = await timedGet(`${url}/version`, c.authorization);
		if (!first.res.ok) return null;
		const version = (await first.res.text()).trim();
		if (!/^4\./.test(version)) return null; // không phải Lavalink v4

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

		let load = 0;
		try {
			const { res } = await timedGet(`${url}/v4/stats`, c.authorization);
			if (res.ok) {
				const stats: any = await res.json();
				const playing = Number(stats?.playingPlayers ?? 0);
				const cpu = Number(stats?.cpu?.lavalinkLoad ?? 0);
				load = playing * 3 + cpu * 150;
			}
		} catch {
			/* không bắt buộc */
		}

		let youtube: boolean | null = null;
		try {
			const { res } = await timedGet(`${url}/v4/info`, c.authorization);
			if (res.ok) {
				const info: any = await res.json();
				const sources: string[] = Array.isArray(info?.sourceManagers) ? info.sourceManagers : [];
				const plugins: string[] = Array.isArray(info?.plugins)
					? info.plugins.map((p: any) => String(p?.name))
					: [];
				youtube = sources.includes("youtube") || plugins.some((p) => /youtube/i.test(p));
			}
		} catch {
			/* không bắt buộc */
		}

		// Điểm thấp = tốt. Node không có YouTube bị phạt vì bot mặc định tìm bài bằng YouTube Music.
		const score = ping + load + (youtube === false ? 400 : 0);
		return { ...c, ping: Math.round(ping), version, youtube, score };
	} catch {
		return null;
	}
}

/** Kiểm tra song song có giới hạn. */
async function probeAll(cands: Candidate[]): Promise<ScoredNode[]> {
	const results: ScoredNode[] = [];
	let index = 0;
	const worker = async () => {
		while (index < cands.length) {
			const c = cands[index++];
			const r = await probeNode(c);
			if (r) results.push(r);
		}
	};
	await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, cands.length) }, worker));
	return results;
}

/** Quét nguồn, kiểm tra ping và trả về tối đa `count` node khỏe nhất (đã sắp xếp). */
export async function scanPublicNodes(count = PICK_COUNT): Promise<ScoredNode[]> {
	const cands = await loadCandidates();
	if (cands.length === 0) return [];
	const alive = await probeAll(cands);
	alive.sort((a, b) => a.score - b.score);
	return alive.slice(0, count);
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
 * Dọn các node cũ đang chờ xóa — CHỈ khi không còn player nào đang phát.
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

async function saveToEnv(picked: ScoredNode[]): Promise<void> {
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
	picked: ScoredNode[],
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
			// Node vừa được chọn lại thì không còn nằm trong danh sách chờ xóa.
			pendingRemoval.delete(p.id);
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

/** Thực hiện một vòng quét đầy đủ. */
async function runScan(client: Lavamusic, connectNow: boolean): Promise<void> {
	if (scanning) return;
	scanning = true;
	try {
		const picked = await scanPublicNodes();
		if (picked.length === 0) {
			logger.warn("[AUTONODES] Không tìm thấy node v4 nào còn sống — giữ nguyên node hiện tại.");
			return;
		}

		await applyNodes(client, picked, connectNow);

		const summary = picked
			.map((n) => `${n.id} (${n.ping}ms${n.youtube === false ? ", không YouTube" : ""})`)
			.join(", ");
		logger.info(`[AUTONODES] Top ${picked.length} node: ${summary}`);

		if (isPrimaryShard(client)) {
			try {
				await saveToEnv(picked);
			} catch (err) {
				logger.warn(`[AUTONODES] Không ghi được .env: ${(err as Error)?.message ?? err}`);
			}
		}

		// Trước khi init: chưa có player và chưa node nào kết nối => dọn ngay là an toàn.
		const removed = cleanupOldNodes(client.manager as unknown as ManagerLike, connectNow);
		if (removed > 0) {
			logger.info(`[AUTONODES] Đã dọn ${removed} node cũ.`);
		} else if (pendingRemoval.size > 0) {
			logger.info(
				`[AUTONODES] Hoãn dọn ${pendingRemoval.size} node cũ vì còn player đang phát nhạc — sẽ dọn khi rảnh.`,
			);
		}

		sendLog(client, `Auto-node: đã nạp ${picked.length} node (${summary})`, LOG_LEVEL.INFO);
	} catch (err) {
		logger.error(`[AUTONODES] Lỗi khi quét node: ${(err as Error)?.stack ?? err}`);
	} finally {
		scanning = false;
	}
}

/* -------------------------------------------------------------------------- */
/*  Điểm vào                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Khởi động hệ thống tự động quét node.
 * Gọi trong sự kiện Ready, TRƯỚC `manager.init()`:
 *  - Lúc mới bật bot chưa có player nào nên có thể thay node cũ ngay lập tức mà không ảnh hưởng ai.
 *  - Sau đó cứ mỗi 60 phút quét lại; node mới được nạp nóng, node cũ chỉ bị dọn khi mọi player đã ngừng phát.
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

	staticNodes = (env.NODES as Array<Record<string, unknown>>).filter(
		(n) => !String(n.id ?? "").startsWith(AUTO_NODE_PREFIX),
	);

	// Lần quét đầu tiên (trước khi kết nối) — chưa có player nên dọn ngay là an toàn.
	await runScan(client, false);

	const scanTimer = setInterval(() => {
		void runScan(client, true);
	}, SCAN_INTERVAL_MS);
	const cleanupTimer = setInterval(() => {
		const removed = cleanupOldNodes(client.manager as unknown as ManagerLike);
		if (removed > 0)
			logger.info(`[AUTONODES] Đã dọn ${removed} node cũ (các player đã ngừng phát).`);
	}, CLEANUP_INTERVAL_MS);
	// Không giữ tiến trình sống chỉ vì các bộ đếm này.
	scanTimer.unref?.();
	cleanupTimer.unref?.();
}

/** Chỉ dùng cho kiểm thử. */
export const __test = { pendingRemoval, applyNodes, runScan, reset: () => pendingRemoval.clear() };
