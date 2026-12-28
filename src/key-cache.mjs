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
	try {
		const saved = Storage.getItem(LAST_KEY);
		if (saved?.id === id && Number.isInteger(saved.index) && saved.index >= 0 && saved.index < keys.length) start = saved.index;
	} catch {
		// 本地存储不可读时仍然可以正常调用。
	}
	return {
		start,
		remember(index) {
			try {
				Storage.setItem(LAST_KEY, { id, index });
			} catch {
				// 保存失败不能影响已经成功的请求。
			}
		},
	};
}
