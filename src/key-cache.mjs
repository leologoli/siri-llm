import { Storage } from "./deps.mjs";

const LAST_KEY = "SiriLLMOpenAILastKey";

/** 用于区分本地缓存对应的配置，避免再保存一份密钥。 */
export function fingerprint(key) {
	let hash = 5381;
	for (let i = 0; i < key.length; i++) hash = ((hash << 5) + hash + key.charCodeAt(i)) | 0;
	return (hash >>> 0).toString(16);
}

/** 多个脚本共用同一条记录。列表或顺序改变时，从新列表的第一把开始。 */
export function keyPreference(keys, provider = "openai") {
	const storage = provider === "openai" ? LAST_KEY : LAST_KEY + ":" + provider;
	const id = fingerprint(keys.join("|"));
	let start = 0;
	let generation = 0;
	try {
		const saved = Storage.getItem(storage);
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
				return Storage.setItem(storage, { id, index, generation: generation + 1 });
			} catch {
				return false;
			}
		},
		remember(index) {
			try {
				if ((Storage.getItem(storage)?.generation ?? 0) !== generation) return;
				Storage.setItem(storage, { id, index, generation });
			} catch {
				// 保存失败不能影响已经成功的请求。
			}
		},
	};
}

const KEY_STATS = "SiriLLMOpenAIKeyStats";

// 统计跟随密钥而非列表位置，重新排序后不会把旧计数算到另一把密钥上。
const keyId = (key, provider = "openai") => (provider === "openai" ? "" : provider + ":") + `k${fingerprint(key)}-${fingerprint([...key].reverse().join(""))}`;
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
export function recordKeyAttempt(key, ok, provider) {
	try {
		const data = readCounts();
		const id = keyId(key, provider);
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

// 手填认证请求头时尊重原来的覆盖规则，不把请求误记到密钥列表。
export function usesKeyPool(source) {
	if (!source?.key) return false;
	if (source.provider === "openai") return true;
	return source.provider?.startsWith("custom:") && (!source.format || ["openai", "responses"].includes(source.format))
		&& !Object.keys(source.headers ?? {}).some(name => /^(authorization|x-goog-api-key)$/i.test(name));
}

export function keySources(cfg) {
	return [cfg, cfg.image].filter((source, i) => usesKeyPool(source) && (!i || source.provider !== cfg.provider));
}

export function keyStats(source) {
	const { provider } = source;
	const keys = source.keys ?? [source.key];
	let data;
	try {
		data = readCounts();
	} catch {
		data = {};
	}
	return { current: source.keys ? keyPreference(keys, provider).start + 1 : 1, items: keys.map(key => ({ ...countsFor(data, keyId(key, provider)), tail: keyTail(key) })) };
}

export function openAIKeyStats(cfg) {
	const source = keySources(cfg)[0];
	return source ? keyStats(source) : null;
}

export function clearKeyStats() {
	Storage.removeItem(KEY_STATS);
}
