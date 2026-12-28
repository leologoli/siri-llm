import { describeAccount } from "./account.mjs";
import { ARGUMENTS } from "./arguments.mjs";
import { cachedBalance, getBalance, supportsBalance } from "./balance.mjs";
import { bytesToBase64 } from "./bytes.mjs";
import { DEFAULT_COMPOSE_PROMPT } from "./compose.mjs";
import { OPENAI_SLOTS, TIMEOUT, defaultSystemPrompt, maskKey, openAIKeys, resolveConfig, resolveImageConfig } from "./config.mjs";
import { USER_AGENT } from "./constants.mjs";
import { CUSTOM_FIELDS, FORMATS, MAX_CUSTOM, TEMPLATES, customKeys, customName, parseCustomName, parseIds, parseProviderId } from "./custom.mjs";
import { describeFeatures } from "./features.mjs";
import { generateImage, inspectImage } from "./image.mjs";
import { imageTasks, pendingText, runImageTask } from "./image-tasks.mjs";
import { clearKeyStats, fingerprint, keyPreference, keySources, keyStats, keyTail } from "./key-cache.mjs";
import { callModel, failureText } from "./llm.mjs";
import { isChatModel, listModelsWithMeta } from "./models.mjs";
import { describeEntry, describeTest } from "./panel.mjs";
import { DEFAULT_PROVIDER, PROVIDERS, resolveProviderName } from "./providers.mjs";
import { clearSettings, loadArgs, readSettings, saveSettings } from "./settings.mjs";
import { isSettingName, normalizeValues } from "./settings-rules.mjs";
import { readState, recordTest, resetStats } from "./state.mjs";
import { PING, testModel } from "./test-model.mjs";
import { THINKING_CATALOG } from "./thinking.mjs";
import { isGeminiURL } from "./urls.mjs";
import { DEFAULT_VISION_PROMPT } from "./vision.mjs";

/**
 * 设置面板的后端接口。每个操作是一个函数：收到一份 JSON，返回一份 JSON。
 * 面板里改了还没保存的值（草稿）会随「测试」「列出模型」一起提交，盖在已保存的设置上使用，
 * 所以可以先试、试好了再保存。密钥只进不出：接口永远不会把已保存的密钥发回面板。
 */

/** 各个操作最多等多少秒。浏览器等不到数据超过一分钟就会放弃，所以都要比 60 小 */
const WAIT = { test: 50, models: 15, draw: 55, balance: 8 };
const DRAW_PROMPT = "a baby penguin on an ice floe, flat illustration";
/** 版本号：打包时由 esbuild 换成 package.json 里的值（见 bundle-options.mjs）；直接运行源码（测试、本地预览）时没有，面板里显示「开发版」 */
const VERSION = typeof __SIRI_LLM_VERSION__ === "undefined" ? "" : __SIRI_LLM_VERSION__;

/** 请求有问题（令牌不对、内容不合规矩）。message 直接给用户看，status 是 HTTP 状态码 */
export class ApiError extends Error {
	constructor(message, status = 400) {
		super(message);
		this.name = "ApiError";
		this.status = status;
	}
}

/**
 * 配置错误的说明里带着模块参数名，如「Grok 的密钥（GrokKey）没填」。在面板里这个括号没用，去掉。
 * 括号用 Unicode 转义写，保证打包后的脚本全是 ASCII。
 * @param {string} text 错误说明
 * @returns {string} 去掉括号里参数名的说明
 */
const plain = text => text.replace(/\uff08[A-Za-z]+\uff09/g, "");

/** 存密钥的那些参数：值不会出现在任何响应里 */
const SECRET_NAMES = new Set(Object.values(PROVIDERS).map(({ arg }) => `${arg}Key`));

/**
 * 给前端用的服务商清单。
 * @returns {{id:string,label:string,arg:string,format:string,model:string,relay:boolean,balance:boolean,image:{model:string}|null}[]} 服务商
 */
const describeProviders = () =>
	Object.entries(PROVIDERS).map(([id, { label, arg, format, model, image }]) => ({ id, label, arg, format, model, relay: id === "relay", balance: supportsBalance({ provider: id }), image: image ? { model: image.model } : null }));

/**
 * 把配置的结果整理成给前端看的一小段（不含密钥）。
 * @param {object} cfg resolveConfig 的结果
 * @param {object|null} image resolveImageConfig 的结果（对话配置不完整时 cfg 里没有它，所以单独传）
 * @returns {{ok:boolean,error?:string,label?:string,model?:string,image:null|{ok:boolean,label?:string,model?:string,error?:string}}} 概况
 */
function summarize(cfg, image) {
	return {
		ok: cfg.ok,
		...(cfg.ok ? {} : { error: plain(cfg.error) }),
		label: cfg.label,
		model: cfg.model,
		image: image === null ? null : image.ok ? { ok: true, label: image.label, model: image.model } : { ok: false, error: plain(image.error) },
	};
}

/**
 * 面板需要的全部信息：当前生效的设置（密钥只给遮蔽后的样子）、服务商清单、内置提示词、运行状态。
 * @returns {object} 一份 JSON
 */
export function buildView() {
	const args = loadArgs();
	const cfg = resolveConfig(args);
	const features = describeFeatures(args);
	const state = readState();
	const values = {};
	const secrets = {};
	const keyEditors = { OpenAIKey: keyEditor(openAIKeys(args.OpenAIKey ?? "")) };
	for (const { name, value } of ARGUMENTS) {
		// 模块的备用格已在 loadArgs 合并，不能以普通设置的形式回传。
		if (name !== "OpenAIKey" && OPENAI_SLOTS.includes(name)) continue;
		if (SECRET_NAMES.has(name)) {
			const raw = args[name] ?? "";
			const keys = name === "OpenAIKey" ? openAIKeys(raw) : [raw.replace(/^Bearer\s+/i, "")];
			const key = keys[0];
			const hint = name === "OpenAIKey" ? keyTail(key ?? "") : key?.length > 12 ? maskKey(key) : "";
			secrets[name] = key ? { hint: keys.length > 1 ? `${keys.length} 把` : hint } : null;
		} else {
			values[name] = args[name] ?? value;
		}
	}
	// 别名和大小写规范成面板里下拉选项的写法
	values.Provider = resolveProviderName(args.Provider || DEFAULT_PROVIDER) ?? values.Provider;
	values.ImageProvider = resolveProviderName(args.ImageProvider ?? "") ?? values.ImageProvider;
	const format = String(values.RelayFormat ?? "").toLowerCase();
	values.RelayFormat = format === "claude" ? "anthropic" : format || "openai";
	// 开关统一成 1 / 0（接管项没填、填空都是打开；联网搜索只有填 1 才是打开）
	for (const item of features) values[item.arg] = item.enabled ? "1" : "0";
	values.WebSearch = args.WebSearch === "1" ? "1" : "0";
	// 自定义服务商：编号清单和每一份的设置；密钥和上面一样，只给「有没有填」和遮住的样子
	const customIds = parseIds(args.CustomIds);
	values.CustomIds = customIds.join(",");
	for (const id of customIds) {
		for (const field of CUSTOM_FIELDS) {
			const name = customName(id, field);
			if (field === "Key") {
				const keys = customKeys(args, id);
				const key = keys[0];
				keyEditors[name] = customEditor(args, id);
				secrets[name] = key ? { hint: keys.length > 1 ? keys.length + " 把" : key.length > 12 ? maskKey(key) : "" } : null;
			} else values[name] = args[name] ?? "";
		}
	}

	const keyGroups = keySources(cfg).map(source => {
		const id = parseProviderId(source.provider);
		const name = id ? customName(id, "Key") : "OpenAIKey";
		const title = id || source !== cfg && parseProviderId(cfg.provider)
			? (source === cfg ? "对话密钥 · " : "绘图密钥 · ") + source.label : "OpenAI 密钥";
		const model = id ? args[customName(id, "Model")] : args.OpenAIModel || PROVIDERS.openai.model;
		return { provider: source.provider, title, model, revision: keyEditors[name].revision, ...keyStats(source) };
	});
	const balance = cfg.ok ? cachedBalance(cfg) : undefined;
	const test = state.test?.provider === cfg.provider && state.test?.model === cfg.model ? state.test : null;
	const records = Array.isArray(state.history) ? state.history : [];
	const finished = records.filter(entry => entry.ok === true && typeof entry.ms === "number");
	const total = (state.ok ?? 0) + (state.fail ?? 0);
	const stats = {
		ok: state.ok ?? 0,
		fail: state.fail ?? 0,
		passed: state.passed ?? 0,
		total,
		rate: total ? Math.round(((state.ok ?? 0) / total) * 100) : null,
		average: finished.length ? `${(finished.reduce((sum, entry) => sum + entry.ms, 0) / finished.length / 1000).toFixed(1)} 秒` : "",
	};
	return {
		ok: true,
		version: VERSION,
		values,
		secrets,
		saved: Object.keys(readSettings()),
		providers: describeProviders(),
		builtin: { plain: defaultSystemPrompt(false), draw: defaultSystemPrompt(true), compose: DEFAULT_COMPOSE_PROMPT, vision: DEFAULT_VISION_PROMPT },
		limits: { timeout: TIMEOUT, custom: MAX_CUSTOM },
		defaults: { userAgent: USER_AGENT },
		formats: FORMATS,
		customFields: CUSTOM_FIELDS,
		templates: TEMPLATES,
		thinkingCatalog: THINKING_CATALOG,
		features,
		stats,
		keyGroups,
		keyEditors,
		keyStats: keyGroups.length ? { current: keyGroups[0].current, items: keyGroups[0].items } : null,
		keyEditor: keyEditors.OpenAIKey,
		imageTasks: imageTasks(resolveImageConfig(args)),
		history: records.map(describeEntry),
		config: summarize(cfg, resolveImageConfig(args)),
		status: {
			test: test ? describeTest(test) : "",
			testOk: test ? test.ok : null,
			balance: balance ?? null,
			balanceSupported: cfg.ok && supportsBalance(cfg),
			accountName: describeAccount(cfg, balance),
		},
	};
}

// 页面只收到数量、尾号和版本号。保留的行用原下标引用，替换和新增的行才提交密钥。
const keyEditor = keys => ({ count: keys.length, tails: keys.map(keyTail), revision: fingerprint(keys.join("|")) });

function customEditor(args, id) {
	const editor = keyEditor(customKeys(args, id));
	editor.revision = fingerprint([id, args[customName(id, "URL")], args[customName(id, "Format")], editor.revision].join("\n"));
	return editor;
}

function checkedKeys(args, revision, id) {
	const keys = id ? customKeys(args, id) : openAIKeys(args.OpenAIKey ?? "");
	const expected = id ? customEditor(args, id) : keyEditor(keys);
	if (revision !== expected.revision && !(id && revision === undefined && !parseIds(args.CustomIds).includes(id) && !keys.length))
		throw new ApiError("密钥列表已更新，请刷新页面后重试。", 409);
	return keys;
}

function panelValues(input, args) {
	if (!input || typeof input !== "object" || Array.isArray(input)) return normalizeValues(input);
	const patch = { ...input };
	const extras = {};
	for (const [name, change] of Object.entries(input)) {
		const custom = parseCustomName(name);
		if (name !== "OpenAIKey" && custom?.field !== "Key") continue;
		const id = custom?.id;
		const backup = id && customName(id, "ExtraKeys");
		if (!change || typeof change !== "object") {
			if (id && args[backup]) extras[backup] = "";
			continue;
		}
		if (!Array.isArray(change.rows)) throw new ApiError("密钥列表格式不对。");
		const keys = checkedKeys(args, change.revision, id);
		const next = change.rows.map((entry, index) => {
			if (Number.isInteger(entry) && entry >= 0 && entry < keys.length) return keys[entry];
			if (typeof entry !== "string" || !entry.trim() || /[|,\uFF0C\r\n]/.test(entry)) throw new ApiError(`Key ${index + 1} 请只填一把密钥。`);
			const { values, errors } = normalizeValues({ [name]: entry });
			if (errors.length) throw new ApiError(errors[0].error);
			return values[name];
		});
		if (new Set(next).size !== next.length) throw new ApiError("密钥重复，请检查各行。");
		if (id) {
			patch[name] = next[0] ?? "";
			if (next.length > 1 || args[backup]) extras[backup] = next.slice(1).join("\n");
		} else patch[name] = next.join("|");
	}
	const result = normalizeValues(patch);
	Object.assign(result.values, extras);
	return result;
}

/**
 * 把面板里还没保存的修改盖在当前设置上，得到「现在保存会是什么样」的参数。
 * @param {unknown} values 草稿：名称 → 用户填的文字
 * @returns {Record<string, string>} 参数
 * @throws {ApiError} 草稿里有不合规矩的值时
 */
function draftArgs(values) {
	const args = loadArgs();
	const { values: clean, errors } = panelValues(values ?? {}, args);
	if (errors.length > 0) throw new ApiError(errors.map(item => item.error).join("\n"));
	return { ...args, ...clean };
}

/**
 * 列模型之前，给「必填但还没填的模型名」补一个占位。自建中转没有默认模型名，
 * 不补的话，用户想先看看有哪些模型再选，却被「模型名称没填」挡住了。
 * @param {Record<string, string>} args 参数
 * @returns {Record<string, string>} 补了占位的参数
 */
function withPlaceholderModels(args) {
	const patch = {};
	const chat = resolveProviderName(args.Provider || DEFAULT_PROVIDER);
	const customId = chat && parseProviderId(chat);
	if (customId) {
		if (!args[customName(customId, "Model")]) patch[customName(customId, "Model")] = "-";
	} else if (chat && !PROVIDERS[chat].model && !args[`${PROVIDERS[chat].arg}Model`]) patch[`${PROVIDERS[chat].arg}Model`] = "-";
	const image = resolveProviderName(args.ImageProvider ?? "");
	const imageDefault = image && !parseProviderId(image) ? PROVIDERS[image].image?.model : "";
	if (image && !imageDefault && !args.ImageModel) patch.ImageModel = "-";
	return { ...args, ...patch };
}

/**
 * 保存设置。
 * @param {{set?:Record<string,string>,remove?:string[]}} body set 是改过的项；remove 是要删掉的项（删掉后这一项重新用模块参数）
 * @returns {object} 保存后的面板信息
 * @throws {ApiError} 有不合规矩的值时（一项都不保存）
 */
function save({ set = {}, remove = [] }) {
	const { values, errors } = panelValues(set, loadArgs());
	if (errors.length > 0) throw new ApiError(errors.map(item => item.error).join("\n"));
	if (!Array.isArray(remove) || remove.some(name => !isSettingName(name))) throw new ApiError("要恢复的设置项不对。");
	saveSettings({ set: values, remove });
	return buildView();
}

/**
 * 用草稿里的设置问模型一句话，并记下结果（Surge 里的面板也会显示）。
 * @param {{values?:object,prompt?:string}} body values 是草稿；prompt 是要问的话，不填就问 pong
 * @returns {Promise<object>} { ok, label, model, ms, reply | error }
 */
async function test({ values, prompt }) {
	const cfg = resolveConfig(draftArgs(values));
	if (!cfg.ok) return { ok: false, error: plain(cfg.error) };
	const text = typeof prompt === "string" ? prompt.trim().slice(0, 2000) : "";
	const { reply, sources, ...result } = await testModel(cfg, { ...(text && { text }), timeout: Math.min(cfg.timeout, WAIT.test) });
	recordTest(result);
	return { ok: result.ok, label: cfg.label, model: cfg.model, ms: result.ms, ...(result.ok ? { reply, ...(sources && { sources }) } : { error: result.error }) };
}

function selectedKeys(args, { index, revision, provider = "openai" }) {
	const id = parseProviderId(provider);
	if (provider !== "openai" && (!id || !keySources(resolveConfig(args)).some(source => source.provider === provider)))
		throw new ApiError("服务商已变更，请刷新页面。", 409);
	const keys = checkedKeys(args, revision, id);
	if (!Number.isInteger(index) || index < 0 || index >= keys.length) throw new ApiError("密钥编号无效。");
	return keys;
}

function switchKey(body) {
	const keys = selectedKeys(loadArgs(), body);
	if (!keyPreference(keys, body.provider).select(body.index)) throw new ApiError("无法保存当前密钥，请重试。", 500);
	return buildView();
}

/** 只使用已保存的目标、请求头和模型，不接收网页提供的地址或完整密钥。 */
async function testKey(body) {
	const args = loadArgs();
	const keys = selectedKeys(args, body);
	const { OpenAIModel, Timeout, Policy } = args;
	const cfg = body.provider?.startsWith("custom:")
		? resolveConfig({ ...args, Provider: body.provider, WebSearch: "0", ImageProvider: "" })
		: resolveConfig({ Provider: "openai", OpenAIKey: keys[body.index], OpenAIModel, Timeout, Policy });
	if (!cfg.ok) return { ok: false, error: "请先配置对话模型。" };
	const started = Date.now();
	let error;
	try {
		const reply = await callModel({ ...cfg, key: keys[body.index], keys: undefined, singleAttempt: true }, [{ role: "user", parts: [{ type: "text", text: PING }] }], { system: "", timeout: Math.min(cfg.timeout, WAIT.test) });
		if (!reply.text.trim()) error = "回答为空";
	} catch (e) {
		const status = Number(e.status);
		const hint = { 401: " 鉴权失败", 403: " 访问受限", 404: " 模型或接口不可用", 429: " 限流或额度不足" };
		error = Number.isInteger(status) && status >= 100 && status < 600 ? "HTTP " + status + (hint[status] || "") : "网络或响应异常";
	}
	return { ok: !error, error, ms: Date.now() - started };
}

/**
 * 向服务商要模型列表，让面板里可以直接选。
 * @param {{values?:object,target?:"chat"|"image"}} body values 是草稿；target 是给对话还是给绘图选
 * @returns {Promise<object>} { ok, models, hidden } 或 { ok: false, error }。选对话模型时，名字看起来不是对话的（嵌入、语音、画图……）放在 hidden 里，其余在 models 里；选绘图模型时全在 models 里
 */
async function models({ values, target }) {
	const args = withPlaceholderModels(draftArgs(values));
	let source;
	if (target === "image") {
		const image = resolveImageConfig(args);
		if (!image) return { ok: false, error: "还没有选绘图的服务商。" };
		if (!image.ok) return { ok: false, error: plain(image.error) };
		// Google 地址走原生 Gemini 模型列表，其余画图接口走 OpenAI 风格
		source = { ...image, format: isGeminiURL(image.baseURL) ? "gemini" : "openai", ...(args.Policy && { policy: args.Policy }) };
	} else {
		source = resolveConfig(args);
		if (!source.ok) return { ok: false, error: plain(source.error) };
	}
	try {
		const { models: all, meta } = await listModelsWithMeta(source, { timeout: WAIT.models });
		const extra = Object.keys(meta).length > 0 ? { meta } : {};
		return target === "image" ? { ok: true, models: all, hidden: [], ...extra } : { ok: true, models: all.filter(isChatModel), hidden: all.filter(id => !isChatModel(id)), ...extra };
	} catch (error) {
		return { ok: false, error: failureText(error) };
	}
}

/**
 * 用草稿里的设置画一张图（测试绘图）。
 * @param {{values?:object,prompt?:string}} body values 是草稿；prompt 是画图的描述，不填就画一只小企鹅
 * @returns {Promise<object>} { ok, label, model, ms, mime, width, height, size, b64 | error }
 */
async function draw({ values, prompt, taskId }) {
	const args = draftArgs(values);
	const image = resolveImageConfig(args);
	if (!image) return { ok: false, error: "还没有选绘图的服务商。" };
	if (!image.ok) return { ok: false, error: plain(image.error) };
	const text = (typeof prompt === "string" ? prompt.trim().slice(0, 2000) : "") || DRAW_PROMPT;
	const started = Date.now();
	const base = { label: image.label, model: image.model };
	try {
		const options = { timeout: WAIT.draw, policy: args.Policy };
		if (taskId !== undefined && !image.protocol) throw new Error("请先选择原来的异步绘图协议。");
		const bytes = image.protocol ? await runImageTask(image, { ...options, prompt: text, id: taskId }) : await generateImage(image, text, options);
		if (!bytes) return { ok: true, pending: true, message: pendingText, tasks: imageTasks(image) };
		// 和 Siri 里画图走同样的检查，面板上能看到的才是真正能用的
		const info = inspectImage(bytes);
		return { ok: true, ...base, tasks: imageTasks(image), ms: Date.now() - started, mime: info.mime, width: info.width, height: info.height, size: bytes.length, b64: bytesToBase64(bytes) };
	} catch (error) {
		return { ok: false, ...base, tasks: imageTasks(image), ms: Date.now() - started, error: failureText(error) };
	}
}

/**
 * 重新查一次余额（忽略缓存）。
 * @returns {Promise<{ok:true,balance:string|null,accountName?:string}>} balance 为 null 表示这家查不了或没查到
 */
async function balance() {
	const cfg = resolveConfig(loadArgs());
	if (!cfg.ok || !supportsBalance(cfg)) return { ok: true, balance: null };
	const text = await getBalance(cfg, { force: true, timeout: WAIT.balance });
	return { ok: true, balance: text ?? null, accountName: describeAccount(cfg, text) };
}

const ACTIONS = {
	state: () => buildView(),
	save,
	test,
	"test-key": testKey,
	"switch-key": switchKey,
	models,
	draw,
	balance,
	/** 清掉面板里保存的设置，改回用模块参数（自定义服务商没有模块参数可退，保留） */
	reset: () => {
		clearSettings({ keepCustom: true });
		return buildView();
	},
	/** 清除累计次数、最近一次请求和测试结果 */
	"clear-stats": () => {
		resetStats();
		clearKeyStats();
		return buildView();
	},
};

/** 面板能调用的全部操作名 */
export const ACTION_NAMES = Object.freeze(Object.keys(ACTIONS));

/**
 * 处理一次面板接口请求。
 * @param {string} action 操作名，如 save
 * @param {string|undefined} rawBody 请求体（JSON 文本）
 * @returns {Promise<object>} 响应内容（JSON）
 * @throws {ApiError} 操作不存在、请求体不是 JSON、值不合规矩时
 */
export async function handleApi(action, rawBody) {
	const handler = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : undefined;
	if (!handler) throw new ApiError("没有这个操作。", 404);
	let body = {};
	if (rawBody) {
		try {
			body = JSON.parse(rawBody);
		} catch {
			throw new ApiError("提交的内容不是 JSON。");
		}
		if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError("提交的内容格式不对。");
	}
	return handler(body);
}
