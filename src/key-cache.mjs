import { Storage } from "./deps.mjs";

const LAST_KEY = "SiriLLMOpenAILastKey";

/** 用于区分本地缓存对应的配置，避免再保存一份密钥。 */
export function fingerprint(key) {
	let hash = 5381;
	for (let i = 0; i < key.length; i++) hash = ((hash << 5) + hash + key.charCodeAt(i)) | 0;
	return (hash >>> 0).toString(16);
}

/** 多个脚本共用同一条记录。列表或顺序改变时，从新列表的第一把开始。 */
export function keyPreference(keys) {
	const id = fingerprint(keys.join("|"));
	let start = 0;
	let generation = 0;
	try {
		const saved = Storage.getItem(LAST_KEY);
		generation = saved?.generation ?? 0;
		if (saved?.id === id && Number.isInteger(saved.index) && saved.index >= 0 && saved.index < keys.length) start = saved.index;
	} catch {
		// 本地存储不可读时仍然可以正常调用。
	}
	return {
		start,
		// 手动切换后，先前发出、稍后才成功的请求不能覆盖用户的选择。
		select(index) {
			try {
				return Storage.setItem(LAST_KEY, { id, index, generation: generation + 1 });
			} catch {
				return false;
			}
		},
		remember(index) {
			try {
				if ((Storage.getItem(LAST_KEY)?.generation ?? 0) !== generation) return;
				Storage.setItem(LAST_KEY, { id, index, generation });
			} catch {
				// 保存失败不能影响已经成功的请求。
			}
		},
	};
}

const KEY_STATS = "SiriLLMOpenAIKeyStats";

// 统计跟随密钥而非列表位置，重新排序后不会把旧计数算到另一把密钥上。
const keyId = key => `k${fingerprint(key)}-${fingerprint([...key].reverse().join(""))}`;
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;

function readCounts() {
	const data = Storage.getItem(KEY_STATS);
	return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

function countsFor(data, id) {
	const item = data[id];
	const requests = count(item?.requests);
	return { requests, failures: Math.min(requests, count(item?.failures)) };
}

/** 每个已完成的 OpenAI HTTP 尝试记一次，随用随读，避免用发请求前的旧快照覆盖后续更新。 */
export function recordKeyAttempt(key, ok) {
	try {
		const data = readCounts();
		const id = keyId(key);
		const item = countsFor(data, id);
		item.requests++;
		if (!ok) item.failures++;
		data[id] = item;
		Storage.setItem(KEY_STATS, data);
	} catch {
		// 统计不可用不影响请求或切换。
	}
}

/** 仅从当前配置生成显示用尾号，过短时不能把整把密钥显示出来。 */
export const keyTail = key => key.length > 4 ? `…${key.slice(-4)}` : "";

/** 面板只收到当前编号、尾号和统计数字，尾号不参与密钥匹配。 */
export function openAIKeyStats(cfg) {
	const source = cfg.provider === "openai" ? cfg : cfg.image;
	if (source?.provider !== "openai" || !source.key) return null;
	const keys = source.keys ?? [source.key];
	try {
		const data = readCounts();
		return { current: source.keys ? keyPreference(keys).start + 1 : 1, items: keys.map(key => ({ ...countsFor(data, keyId(key)), tail: keyTail(key) })) };
	} catch {
		return null;
	}
}

export function clearKeyStats() {
	Storage.removeItem(KEY_STATS);
}
