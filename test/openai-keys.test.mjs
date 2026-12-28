import assert from "node:assert/strict";
import { test } from "node:test";
import { surge } from "./surge-global.mjs";
import { resolveConfig } from "../src/config.mjs";
import { generateImage } from "../src/image.mjs";
import { openAIKeyStats } from "../src/key-cache.mjs";
import { callModel, fetchWithKeys } from "../src/llm.mjs";
import { listModels } from "../src/models.mjs";
import { renderPanel } from "../src/panel.mjs";
import { readSettings } from "../src/settings.mjs";
import { handleApi } from "../src/web-api.mjs";
import { stubHttp } from "./helpers.mjs";
import { openPanel } from "./panel-harness.mjs";

test.beforeEach(() => surge.reset());

const config = OpenAIKey => resolveConfig({ Provider: "openai", ImageProvider: "openai", OpenAIKey });
const auth = calls => calls.map(call => call.headers.Authorization);
const respond = (done, status, body = {}) => done(null, { status, headers: {} }, JSON.stringify(body));
const answer = { output_text: "pong", choices: [{ message: { content: "pong" } }] };

test("OpenAI 密钥按顺序去重，忽略空项和 Bearer，单密钥和中转配置保持原有格式", () => {
	const cfg = config(" Bearer first | second, first，\n||Bearer third ");
	for (const source of [cfg, cfg.image]) {
		assert.equal(source.key, "first");
		assert.deepEqual(source.keys, ["first", "second", "third"]);
	}
	assert.equal(config(" | , ").ok, false);
	assert.equal(config("only|only").keys, undefined);
	const relay = resolveConfig({ Provider: "relay", RelayURL: "https://example.com", RelayModel: "m", RelayKey: "a|b" });
	assert.equal(relay.key, "a|b");
	assert.equal(relay.keys, undefined);
});

test("面板逐把校验、整体保存和清除，两种面板展示数量和尾号", async () => {
	globalThis.$argument = 'Provider="openai"';
	const save = OpenAIKey => handleApi("save", JSON.stringify({ set: { OpenAIKey } }));
	const first = "a".repeat(250);
	const second = "b".repeat(250);
	const view = await save("Bearer " + first + " | " + second + "|" + first);
	assert.equal(readSettings().OpenAIKey, first + "|" + second);
	assert.deepEqual(view.secrets.OpenAIKey, { hint: "2 把" });
	assert.deepEqual(view.keyEditor.tails, ["…aaaa", "…bbbb"]);
	assert.doesNotMatch(JSON.stringify(view), /aaaaa|bbbbb/);
	assert.match(renderPanel(config(readSettings().OpenAIKey), {}).content, /密钥  2 把/);
	await assert.rejects(save("first|bad key"), /空格/);
	await assert.rejects(save(first + "|" + second.repeat(2)), /400/);
	await assert.rejects(save("||"), /请填写/);
	assert.equal((await save("")).secrets.OpenAIKey, null);
});

test("OpenAI 超时、认证失败、余额或权限不足、限流及服务异常时换下一把，成功即停", async t => {
	const statuses = [null, 401, 402, 403, 408, 429, 500, 503, 404, 400, 200];
	const keys = statuses.map((_, i) => "test-" + i);
	const seen = stubHttp(t, "post", (_, done, n) => {
		const status = statuses[n - 1];
		if (!status) return done("timeout");
		const code = status === 404 ? "model_not_found" : "billing_hard_limit_reached";
		respond(done, status, status === 200 ? answer : { error: { code } });
	});
	const cfg = config([...keys, "unused"].join("|"));
	assert.equal((await callModel(cfg, [])).text, "pong");
	assert.deepEqual(auth(seen), keys.map(k => "Bearer " + k));
	assert.ok(seen.every(req => req.body === seen[0].body && req.url === "https://api.openai.com/v1/responses"));
});

test("参数错误不切换，全部失败时不泄露上游返回的密钥", async t => {
	const seen = stubHttp(t, "post", (request, done, n) => {
		if (n === 1) return respond(done, 400, { error: { message: "invalid request" } });
		respond(done, 401, { error: { message: request.headers.Authorization } });
	});
	const cfg = config("keyOne|keyTwo");
	await assert.rejects(callModel(cfg, []), /invalid request/);
	assert.equal(seen.length, 1);
	await assert.rejects(callModel(cfg, []), error => /401/.test(error.message) && !/keyOne|keyTwo/.test(error.message));
	assert.deepEqual(auth(seen), ["Bearer keyOne", "Bearer keyOne", "Bearer keyTwo"]);
});

test("多密钥共用超时预算，到期后不再发送", async t => {
	let ms = 0;
	const seen = stubHttp(t, "post", (request, done, n) => {
		ms += n === 1 ? request.timeout * 1000 : 20000;
		done("network error");
	});
	await assert.rejects(fetchWithKeys(config("first|second|third"), { url: "https://api.openai.com/v1/responses", method: "POST", timeout: 60 }, undefined, () => ms), /网络/);
	assert.deepEqual(seen.map(req => req.timeout), [40, 10]);
});

test("列模型和绘图也能自动切换，每次只发送当前密钥", async t => {
	const cfg = config("first|second");
	const get = stubHttp(t, "get", (_, done, n) => n === 1 ? respond(done, 403) : respond(done, 200, { data: [{ id: "m" }] }));
	const post = stubHttp(t, "post", (_, done, n) => n === 1 ? respond(done, 401) : respond(done, 200, { data: [{ b64_json: "QUJD" }] }));
	assert.deepEqual(await listModels(cfg), ["m"]);
	assert.deepEqual(await generateImage(cfg.image, "test", { timeout: 30 }), new Uint8Array([65, 66, 67]));
	assert.deepEqual(auth(get), ["Bearer first", "Bearer second"]);
	assert.deepEqual(auth(post), ["Bearer second", "Bearer first"]);
	await listModels(cfg);
	assert.equal(auth(get).at(-1), "Bearer first");
	assert.deepEqual(openAIKeyStats(cfg).items, [{ requests: 3, failures: 1, tail: "…irst" }, { requests: 2, failures: 1, tail: "…cond" }]);
});

test("从上次成功的密钥开始，故障时循环一轮，全失败不覆盖上次成功位置", async t => {
	const cfg = config("aa|bb|cc");
	let working = "bb";
	const seen = stubHttp(t, "post", (req, done) => {
		const ok = req.headers.Authorization === "Bearer " + working;
		respond(done, ok ? 200 : 401, ok ? answer : {});
	});
	const order = () => auth(seen.splice(0));
	await callModel(cfg, []);
	assert.deepEqual(order(), ["Bearer aa", "Bearer bb"]);
	await callModel(cfg, []);
	assert.deepEqual(order(), ["Bearer bb"]);
	working = "cc";
	await callModel(cfg, []);
	assert.deepEqual(order(), ["Bearer bb", "Bearer cc"]);
	working = "";
	await assert.rejects(callModel(cfg, []), /401/);
	assert.deepEqual(order(), ["Bearer cc", "Bearer aa", "Bearer bb"]);
	working = "aa";
	await callModel(cfg, []);
	assert.deepEqual(order(), ["Bearer cc", "Bearer aa"]);
	await callModel(cfg, []);
	assert.deepEqual(order(), ["Bearer aa"]);
});

test("变更密钥列表或顺序时从头开始，空项和重复项不影响已记住的位置", async t => {
	const seen = stubHttp(t, "post", (_, done, n) => respond(done, [1, 4].includes(n) ? 401 : 200, answer));
	await callModel(config("aa|bb|cc"), []);
	await callModel(config(" aa |bb|bb||cc"), []);
	await callModel(config("cc|bb|aa"), []);
	await callModel(config("dd|bb|aa"), []);
	assert.deepEqual(auth(seen), ["Bearer aa", "Bearer bb", "Bearer bb", "Bearer cc", "Bearer bb", "Bearer dd"]);
});

test("HTTP 200 中的错误和空回答不替换原本成功的密钥", async t => {
	const cfg = config("aa|bb|cc");
	const seen = stubHttp(t, "post", (_, done, n) => {
		if ([1, 3, 5].includes(n)) return respond(done, 401);
		if (n === 4) return respond(done, 200, { error: { message: "failed" } });
		respond(done, 200, n === 6 ? {} : answer);
	});
	await callModel(cfg, []);
	await assert.rejects(callModel(cfg, []), /failed/);
	assert.equal((await callModel(cfg, [])).text, "");
	await callModel(cfg, []);
	assert.deepEqual(auth(seen), ["Bearer aa", "Bearer bb", "Bearer bb", "Bearer cc", "Bearer bb", "Bearer cc", "Bearer bb"]);
	assert.deepEqual(openAIKeyStats(cfg).items, [{ requests: 1, failures: 1, tail: "" }, { requests: 4, failures: 2, tail: "" }, { requests: 2, failures: 2, tail: "" }]);
});

test("读取或保存密钥位置失败时，请求仍能成功", async t => {
	const store = globalThis.$persistentStore;
	const fail = () => { throw new Error("unavailable"); };
	t.mock.method(store, "read", fail);
	t.mock.method(store, "write", fail);
	const seen = stubHttp(t, "post", (_, done, n) => respond(done, n === 1 ? 401 : 200, answer));
	assert.equal((await callModel(config("aa|bb"), [])).text, "pong");
	assert.deepEqual(auth(seen), ["Bearer aa", "Bearer bb"]);
});

test("统计跟随密钥，重排后仍能区分，未尝试的密钥保持零次", async t => {
	const cfg = config("first|second|third");
	stubHttp(t, "post", (_, done, n) => {
		if (n === 1) return done("network timeout");
		respond(done, n === 2 ? 200 : 400, answer);
	});
	await callModel(cfg, []);
	await assert.rejects(callModel(cfg, []), /400/);
	assert.deepEqual(openAIKeyStats(cfg), { current: 2, items: [{ requests: 1, failures: 1, tail: "…irst" }, { requests: 2, failures: 1, tail: "…cond" }, { requests: 0, failures: 0, tail: "…hird" }] });
	const changed = config("second|new|first");
	assert.deepEqual(openAIKeyStats(changed), { current: 1, items: [{ requests: 2, failures: 1, tail: "…cond" }, { requests: 0, failures: 0, tail: "" }, { requests: 1, failures: 1, tail: "…irst" }] });
	assert.doesNotMatch(JSON.stringify([...surge.store]), /first|second|third/);
	assert.equal(openAIKeyStats(resolveConfig({ GrokKey: "first" })), null);
	assert.deepEqual(openAIKeyStats(resolveConfig({ GrokKey: "g", ImageProvider: "openai", OpenAIKey: "first|second|third" })), openAIKeyStats(cfg));
});

test("单把 OpenAI 密钥遇到断连自动重试时两次都统计", async t => {
	const cfg = config("singleKey");
	stubHttp(t, "post", (_, done, n) => n === 1 ? done("connection reset") : respond(done, 200, answer));
	await callModel(cfg, []);
	assert.deepEqual(openAIKeyStats(cfg), { current: 1, items: [{ requests: 2, failures: 1, tail: "…eKey" }] });
});

test("网页概览标出当前密钥，测试后自动更新，刷新不发请求，清零保留当前编号", async t => {
	const panel = await openPanel({ args: { Provider: "openai", OpenAIKey: "firstSecret|secondSecret|unusedSecret" } });
	const title = "OpenAI 密钥";
	const current = key => panel.row(title, key).querySelector(".badge")?.textContent;
	assert.equal(current("Key 1"), "当前");
	assert.equal(panel.value(title, "Key 2"), "请求 0 · 失败 0");
	const calls = stubHttp(t, "post", (_, done, n) => respond(done, n === 1 ? 401 : 200, answer));
	panel.button("测试连接").click();
	await panel.settle();
	assert.equal(current("Key 1"), undefined);
	assert.equal(current("Key 2"), "当前");
	assert.equal(panel.value(title, "Key 1"), "请求 1 · 失败 1");
	assert.equal(panel.value(title, "Key 2"), "请求 1 · 失败 0");
	assert.doesNotMatch(panel.app.textContent, /Secret/);
	panel.cardButton(title, "刷新").click();
	await panel.settle();
	assert.equal(calls.length, 2);
	panel.cardButton("维护", "清除统计").click();
	assert.match(panel.dialog().textContent, /密钥统计也会清零/);
	panel.answer("清除");
	await panel.settle();
	panel.go("概览");
	await panel.settle();
	assert.equal(current("Key 2"), "当前");
	for (const key of ["Key 1", "Key 2", "Key 3"]) assert.equal(panel.value(title, key), "请求 0 · 失败 0");
	assert.equal(calls.length, 2);
});

test("同尾号的两把密钥按编号分别统计，切换后当前编号和尾号一致", async t => {
	const cfg = config("sk-private-alpha-9Zx8|sk-private-beta-9Zx8|ZT!x");
	stubHttp(t, "post", (_, done, n) => respond(done, n === 1 ? 401 : 200, answer));
	await callModel(cfg, []);
	const { content } = renderPanel(cfg, {});
	assert.match(content, /当前 Key 2 …9Zx8/);
	assert.match(content, /Key 1 …9Zx8  请求 1 · 失败 1/);
	assert.match(content, /Key 2 …9Zx8  请求 1 · 失败 0/);
	assert.match(content, /Key 3  请求 0 · 失败 0/);
	assert.doesNotMatch(content, /sk-private|ZT!x/);
	assert.doesNotMatch(JSON.stringify([...surge.store]), /9Zx8|ZT!x/);
});

test("网页逐把测试只发一次，区分同尾号的密钥，不影响日常优先顺序", async t => {
	const panel = await openPanel({ args: { Provider: "openai", OpenAIKey: "firstSecret1234", OpenAIKey3: "secondSecret1234", OpenAIModel: "saved-model", WebSearch: "1", SystemPrompt: "privatePrompt" } });
	const title = "OpenAI 密钥";
	const row = i => panel.row(title, "Key " + i);
	const button = i => row(i).querySelector("button");
	const calls = stubHttp(t, "post", (request, done, n) => {
		if (n === 1 || n === 3) return respond(done, 401, { error: { message: request.headers.Authorization } });
		respond(done, 200, { output: [{ type: "message", content: request.headers.Authorization }] });
	});
	panel.button("测试连接").click();
	await panel.settle();
	assert.equal(row(2).querySelector(".badge").textContent, "当前");
	assert.equal(button(1).textContent, "测试");
	button(1).click();
	assert.equal(button(1).disabled, true);
	assert.equal(button(2).textContent, "测试");
	await panel.settle();
	assert.match(row(1).textContent, /失败 HTTP 401 鉴权失败 · [\d.]+ 秒/);
	assert.equal(panel.value(title, "Key 1"), "请求 2 · 失败 2");
	assert.equal(panel.value(title, "Key 2"), "请求 1 · 失败 0");
	button(1).click();
	await panel.settle();
	assert.match(row(1).textContent, /成功 · [\d.]+ 秒/);
	assert.doesNotMatch(row(1).textContent, /HTTP 401/);
	assert.equal(row(2).querySelector(".badge").textContent, "当前");
	assert.equal(panel.value(title, "Key 1"), "请求 3 · 失败 2");
	assert.doesNotMatch(panel.section(title).textContent + JSON.stringify(panel.calls), /firstSecret|secondSecret/);
	assert.equal(JSON.parse(calls[2].body).model, "saved-model");
	assert.doesNotMatch(calls[2].body, /privatePrompt|web_search/);
	panel.button("测试连接").click();
	await panel.settle();
	assert.deepEqual(auth(calls), [1, 2, 1, 1, 2].map(i => i === 1 ? "Bearer firstSecret1234" : "Bearer secondSecret1234"));
});

test("逐把测试拒绝过期或无效编号，忽略外部地址、草稿和自定义测试内容", async t => {
	globalThis.$argument = 'Provider="relay"&RelayURL="https://example.org"&RelayKey="relaySecret"&RelayModel="other"&ImageProvider="openai"&OpenAIKey="primary"&OpenAIKey2="backup"';
	const state = () => handleApi("state", "");
	const { revision } = (await state()).keyEditor;
	const probe = index => handleApi("test-key", JSON.stringify({ index, revision, prompt: "privatePrompt", values: { Provider: "relay", OpenAIKey: "otherKey" } }));
	const calls = stubHttp(t, "post", (request, done, n) => {
		if (n === 1) return respond(done, 503, { error: { message: request.headers.Authorization } });
		if (n === 2) return done("connection reset: backup");
		if (n === 3) return done("timeout");
		respond(done, 200, n === 4 ? {} : { output: [{ type: "message", content: "backup" }] });
	});
	for (const index of [-1, 2, 0.3, "0", null, undefined]) await assert.rejects(probe(index), /编号/);
	assert.equal(calls.length, 0);
	for (let i = 0; i < 5; i++) {
		const result = await probe(1);
		assert.equal(result.ok, i === 4);
		assert.equal(calls.length, i + 1);
		assert.doesNotMatch(JSON.stringify(result), /backup|primary|relaySecret/);
	}
	assert.ok(calls.every(r => r.url === "https://api.openai.com/v1/responses" && r.headers.Authorization === "Bearer backup" && !r.body.includes("privatePrompt")));
	assert.deepEqual((await state()).keyStats, { current: 1, items: [{ requests: 0, failures: 0, tail: "…mary" }, { requests: 5, failures: 4, tail: "…ckup" }] });
	await handleApi("save", JSON.stringify({ set: { OpenAIKey: "backup|primary" } }));
	await assert.rejects(probe(1), error => error.status === 409);
	assert.equal(calls.length, 5);
});

test("多行可以同时测试，后点的先完成也不会串行或覆盖结果，清除统计会移除结果", async t => {
	const panel = await openPanel({ args: { Provider: "openai", OpenAIKey: "first|second" } });
	const title = "OpenAI 密钥";
	const row = i => panel.row(title, "Key " + i);
	const calls = stubHttp(t, "post", (_, done, n) => setTimeout(() => respond(done, n === 1 ? 429 : 200, answer), n === 1 ? 25 : 0));
	const first = row(1).querySelector("button");
	first.click();
	first.click();
	row(2).querySelector("button").click();
	await panel.settle();
	assert.deepEqual(auth(calls), ["Bearer first", "Bearer second"]);
	assert.match(row(1).textContent, /HTTP 429/);
	assert.match(row(2).textContent, /成功 ·/);
	assert.equal(panel.value(title, "Key 1"), "请求 1 · 失败 1");
	assert.equal(panel.value(title, "Key 2"), "请求 1 · 失败 0");
	panel.cardButton("维护", "清除统计").click();
	panel.answer("清除");
	await panel.settle();
	panel.go("概览");
	await panel.settle();
	assert.doesNotMatch(panel.section(title).textContent, /HTTP 429|成功 ·/);
});

test("全部测试按顺序逐把请求，失败后继续，进度、计数和优先位置互不干扰", async t => {
	const panel = await openPanel({ args: { Provider: "openai", OpenAIKey: "firstSecret1234|secondSecret1234|thirdSecret|firstSecret1234" } });
	const title = "OpenAI 密钥";
	const row = i => panel.row(title, "Key " + i);
	const pending = [];
	const calls = stubHttp(t, "post", (_, done, n) => {
		if (n <= 2) return respond(done, n === 1 ? 401 : 200, answer);
		pending.push(done);
	});
	panel.button("测试连接").click();
	await panel.settle();
	assert.equal(row(2).querySelector(".badge").textContent, "当前");
	const all = panel.cardButton(title, "全部测试");
	all.click();
	all.click();
	assert.equal(row(3).querySelector("button").disabled, true);
	assert.match(panel.section(title).textContent, /已测 0\/3/);
	assert.equal(pending.length, 1);
	respond(pending.shift(), 200, answer);
	await new Promise(resolve => setImmediate(resolve));
	assert.match(panel.section(title).textContent, /已测 1\/3 · 成功 1 · 失败 0/);
	assert.equal(pending.length, 1);
	respond(pending.shift(), 503);
	await new Promise(resolve => setImmediate(resolve));
	assert.match(panel.section(title).textContent, /已测 2\/3 · 成功 1 · 失败 1/);
	assert.equal(pending.length, 1);
	respond(pending.shift(), 200, answer);
	await panel.settle();
	assert.deepEqual(auth(calls.slice(2)), ["Bearer firstSecret1234", "Bearer secondSecret1234", "Bearer thirdSecret"]);
	assert.match(panel.section(title).textContent, /已测 3\/3 · 成功 2 · 失败 1/);
	assert.match(row(2).textContent, /HTTP 503/);
	assert.equal(row(2).querySelector(".badge").textContent, "当前");
	assert.equal(panel.value(title, "Key 1"), "请求 2 · 失败 1");
	assert.equal(panel.value(title, "Key 2"), "请求 2 · 失败 1");
	assert.equal(panel.value(title, "Key 3"), "请求 1 · 失败 0");
	assert.doesNotMatch(panel.dump() + JSON.stringify(panel.calls), /firstSecret|secondSecret|thirdSecret/);
});

test("停止只等正在执行的一把，保留结果，可再单独或整批测试", async t => {
	const panel = await openPanel({ args: { Provider: "openai", OpenAIKey: "first|second|third" } });
	const title = "OpenAI 密钥";
	const calls = stubHttp(t, "post", (_, done) => respond(done, 200, answer));
	panel.cardButton(title, "全部测试").click();
	panel.cardButton(title, "停止").click();
	assert.equal(panel.cardButton(title, "停止中").disabled, true);
	await panel.settle();
	assert.deepEqual(auth(calls), ["Bearer first"]);
	assert.match(panel.section(title).textContent, /已停止 1\/3 · 成功 1 · 失败 0/);
	assert.match(panel.row(title, "Key 1").textContent, /成功 ·/);
	assert.equal(panel.value(title, "Key 2"), "请求 0 · 失败 0");
	panel.row(title, "Key 2").querySelector("button").click();
	assert.equal(panel.cardButton(title, "全部测试").disabled, true);
	await panel.settle();
	panel.cardButton(title, "全部测试").click();
	await panel.settle();
	assert.deepEqual(auth(calls), ["Bearer first", "Bearer second", "Bearer first", "Bearer second", "Bearer third"]);
	assert.match(panel.section(title).textContent, /已测 3\/3 · 成功 3 · 失败 0/);
});

test("全部测试遇到密钥顺序变化时中止，避免按旧编号测试新的密钥", async t => {
	const panel = await openPanel({ args: { Provider: "openai", OpenAIKey: "first|second|third" } });
	const title = "OpenAI 密钥";
	let finish;
	const calls = stubHttp(t, "post", (_, done) => { finish = done; });
	panel.cardButton(title, "全部测试").click();
	await handleApi("save", JSON.stringify({ set: { OpenAIKey: "third|first|second" } }));
	respond(finish, 200, answer);
	await panel.settle();
	assert.deepEqual(auth(calls), ["Bearer first"]);
	assert.match(panel.section(title).textContent, /已停止 1\/3/);
	assert.match(panel.row(title, "Key 2").textContent, /密钥列表已更新/);
	assert.equal(panel.calls.filter(call => call.action === "test-key").length, 2);
});

test("切换同尾号密钥立即保存，不调用模型、不改变统计或测试结果，失败后继续按顺序切换", async t => {
	const panel = await openPanel({ args: { Provider: "openai", OpenAIKey: "firstSecret1234", OpenAIKey3: "secondSecret1234", OpenAIKey5: "thirdSecret1234" } });
	const title = "OpenAI 密钥";
	const row = i => panel.row(title, "Key " + i);
	const button = i => row(i).findAll(n => n.tagName === "BUTTON" && n.textContent === "切换")[0];
	const cfg = config("firstSecret1234|secondSecret1234|thirdSecret1234");
	const calls = stubHttp(t, "post", (_, done, n) => respond(done, n === 2 ? 401 : 200, answer));
	assert.equal(button(1), undefined);
	row(2).querySelector("button").click();
	await panel.settle();
	const before = openAIKeyStats(cfg).items;
	const select = button(2);
	assert.equal(select.getAttribute("aria-label"), "切换到 Key 2");
	select.click();
	select.click();
	assert.equal(button(3).disabled, true);
	await panel.settle();
	assert.equal(calls.length, 1);
	assert.equal(panel.calls.filter(c => c.action === "switch-key").length, 1);
	assert.deepEqual(openAIKeyStats(cfg), { current: 2, items: before });
	assert.equal(row(2).querySelector(".badge").textContent, "当前");
	assert.match(row(2).textContent, /成功 ·/);
	assert.equal(button(2), undefined);
	assert.ok(button(1));
	assert.equal(panel.barShown(), false);
	assert.match(renderPanel(cfg, {}).content, /当前 Key 2 …1234/);
	assert.doesNotMatch(JSON.stringify(panel.calls) + panel.dump() + JSON.stringify([...surge.store]), /firstSecret|secondSecret|thirdSecret/);
	await callModel(cfg, []);
	await callModel(cfg, []);
	assert.deepEqual(auth(calls), ["Bearer secondSecret1234", "Bearer secondSecret1234", "Bearer thirdSecret1234", "Bearer thirdSecret1234"]);
	panel.cardButton(title, "刷新").click();
	await panel.settle();
	assert.equal(row(3).querySelector(".badge").textContent, "当前");
});

test("切换前已发出的请求晚到时不能覆盖手动选择，清除统计仍保留选择", async t => {
	globalThis.$argument = 'Provider="openai"&OpenAIKey="first|second|third"';
	const cfg = config("first|second|third");
	let finish;
	const calls = stubHttp(t, "post", (_, done, n) => {
		if (n === 1) finish = done;
		else respond(done, 200, answer);
	});
	const early = callModel(cfg, []);
	const { keyEditor } = await handleApi("state", "");
	const result = await handleApi("switch-key", JSON.stringify({ index: 2, revision: keyEditor.revision }));
	assert.equal(result.keyStats.current, 3);
	respond(finish, 200, answer);
	await early;
	assert.equal((await handleApi("clear-stats", "")).keyStats.current, 3);
	await callModel(cfg, []);
	assert.deepEqual(auth(calls), ["Bearer first", "Bearer third"]);
	assert.equal(openAIKeyStats(cfg.image).current, 3);
});

test("切换拒绝无效编号和过期列表，保存失败时标记保持原位并允许重试", async t => {
	const panel = await openPanel({ args: { Provider: "openai", OpenAIKey: "first|second" } });
	const { revision } = (await handleApi("state", "")).keyEditor;
	const choose = (index, version = revision) => handleApi("switch-key", JSON.stringify({ index, revision: version }));
	for (const index of [-1, 2, 0.3, "1", null, undefined]) await assert.rejects(choose(index), /编号/);
	await assert.rejects(choose(1, "stale"), error => error.status === 409);
	const write = t.mock.method(globalThis.$persistentStore, "write", () => false);
	panel.cardButton("OpenAI 密钥", "切换").click();
	await panel.settle();
	assert.match(panel.toast().textContent, /无法保存/);
	assert.equal(panel.row("OpenAI 密钥", "Key 1").querySelector(".badge").textContent, "当前");
	write.mock.restore();
	panel.cardButton("OpenAI 密钥", "切换").click();
	await panel.settle();
	assert.equal(panel.row("OpenAI 密钥", "Key 2").querySelector(".badge").textContent, "当前");
});
