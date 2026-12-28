import assert from "node:assert/strict";
import { test } from "node:test";
import { surge } from "./surge-global.mjs";
import { resolveConfig } from "../src/config.mjs";
import { generateImage } from "../src/image.mjs";
import { callModel, fetchWithKeys } from "../src/llm.mjs";
import { listModels } from "../src/models.mjs";
import { renderPanel } from "../src/panel.mjs";
import { readSettings } from "../src/settings.mjs";
import { handleApi } from "../src/web-api.mjs";
import { stubHttp } from "./helpers.mjs";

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

test("面板逐把校验、整体保存和清除，两种面板都只展示密钥数量", async () => {
	surge.reset();
	globalThis.$argument = 'Provider="openai"';
	const save = OpenAIKey => handleApi("save", JSON.stringify({ set: { OpenAIKey } }));
	const first = "a".repeat(250);
	const second = "b".repeat(250);
	const view = await save("Bearer " + first + " | " + second + "|" + first);
	assert.equal(readSettings().OpenAIKey, first + "|" + second);
	assert.deepEqual(view.secrets.OpenAIKey, { hint: "2 把" });
	assert.doesNotMatch(JSON.stringify(view), /aaaa|bbbb/);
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
	for (const calls of [get, post]) assert.deepEqual(auth(calls), ["Bearer first", "Bearer second"]);
});
