import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Đường dẫn file `.env` mà bot đọc/ghi.
 * Có thể đổi bằng biến môi trường ENV_FILE (mặc định: `.env` ở thư mục chạy bot).
 */
export function getEnvPath(): string {
	return process.env.ENV_FILE || join(process.cwd(), ".env");
}

/** Hàng đợi để các lần ghi file không đè nhau (kể cả khi gọi đồng thời). */
let writeQueue: Promise<unknown> = Promise.resolve();

/** Đọc toàn bộ file .env (trả về chuỗi rỗng nếu chưa có). */
export function readEnvFile(path = getEnvPath()): string {
	try {
		return existsSync(path) ? readFileSync(path, "utf8") : "";
	} catch {
		return "";
	}
}

/**
 * Lấy giá trị thô của một KEY trong nội dung .env (đã bỏ dấu nháy bao ngoài).
 * Trả về `undefined` nếu KEY không tồn tại.
 */
export function getEnvValue(content: string, key: string): string | undefined {
	const re = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${escapeRegex(key)}[ \\t]*=(.*)$`, "m");
	const match = content.match(re);
	if (!match) return undefined;
	let raw = (match[1] ?? "").trim();
	const quote = raw[0];
	if ((quote === '"' || quote === "'") && raw.lastIndexOf(quote) > 0) {
		raw = raw.slice(1, raw.lastIndexOf(quote));
	}
	return raw;
}

/** Biến một giá trị JSON thành chuỗi an toàn để đặt trong dấu nháy đơn của .env. */
export function toSingleQuoted(value: unknown): string {
	// Bun mở rộng `$VAR` trong .env (kể cả trong dấu nháy đơn) và `'` sẽ đóng chuỗi sớm,
	// nên hai ký tự này được thay bằng mã \u (vẫn là JSON hợp lệ, khi parse ra giá trị gốc).
	const json = JSON.stringify(value).replace(/'/g, "\\u0027").replace(/\$/g, "\\u0024");
	return `'${json}'`;
}

/**
 * Cập nhật (hoặc thêm mới) một KEY trong file .env mà vẫn giữ nguyên
 * mọi dòng khác (chú thích, thứ tự...). Ghi theo kiểu "ghi file tạm rồi đổi tên"
 * để file không bao giờ bị hỏng nếu bot bị tắt giữa chừng.
 *
 * @param key   Tên biến, ví dụ `ALLOWED_GUILDS`
 * @param rawValue  Phần bên phải dấu `=` (đã tự thêm dấu nháy nếu cần)
 */
export function setEnvValue(key: string, rawValue: string, path = getEnvPath()): Promise<void> {
	const task = writeQueue.then(() => {
		const content = readEnvFile(path);
		const line = `${key}=${rawValue}`;
		const re = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${escapeRegex(key)}[ \\t]*=.*$`, "m");

		let next: string;
		if (re.test(content)) {
			// Dùng hàm thay thế để ký tự `$` trong giá trị không bị hiểu nhầm.
			next = content.replace(re, () => line);
		} else {
			const sep = content.length === 0 || content.endsWith("\n") ? "" : "\n";
			next = `${content}${sep}${line}\n`;
		}

		mkdirSync(dirname(path), { recursive: true });
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, next, { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, path);
	});
	// Giữ hàng đợi sống kể cả khi một lần ghi thất bại.
	writeQueue = task.catch(() => undefined);
	return task;
}

function escapeRegex(str: string): string {
	return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
