import assert from "node:assert/strict";
import { test } from "node:test";
import { surge } from "./surge-global.mjs";
import { resolveConfig } from "../src/config.mjs";
import { generateImage } from "../src/image.mjs";
import { callModel } from "../src/llm.mjs";
import { listModels } from "../src/models.mjs";
import { renderPanel } from "../src/panel.mjs";
import { loadArgs, readSettings, saveSettings } from "../src/settings.mjs";
import { buildView, handleApi } from "../src/web-api.mjs";
import { stubHttp } from "./helpers.mjs";
import { openPanel } from "./panel-harness.mjs";

const profile = {
	Provider: "custom:chat01", CustomIds: "chat01", Custom_chat01_Name: "OpenAI Responses", Custom_chat01_Format: "responses",
	Custom_chat01_URL: "https://custom.example/v1", Custom_chat01_Model: "chat-model", Custom_chat01_Key: "first-private-abcd",
	Custom_chat01_Headers: "X-Group: test", Custom_chat01_Body: '{"store":false}',
	ImageProvider: "openai", OpenAIKey: "first-private-abcd|image-private-1234",
};
const chat = "对话密钥 · OpenAI Responses";
const image = "绘图密钥 · ChatGPT";
const api = (action, body) => handleApi(action, JSON.stringify(body));
const respond = (done, status, body = { output: [{ type: "message", content: "pong" }] }) => done(null, { status, headers: {} }, JSON.stringify(body));
const auth = calls => calls.map(r => r.headers.Authorization);
const open = (patch = {}) => openPanel({ seed: () => saveSettings({ set: { ...profile, ...patch } }) });
const save = async panel => {
	panel.button("保存").click();
	await panel.settle();
};
test.beforeEach(() => surge.reset());

test("旧版自定义 Responses 的首把密钥留在本机，对话、绘图可在同一草稿内分别添加密钥", async () => {
	const panel = await open();
	assert.equal(panel.row(chat, "Key 1").querySelector(".key-tail").textContent, "…abcd");
	panel.go("模型");
	assert.equal(panel.input("对话模型", "Key 1").value, "");
	panel.cardButton("对话模型", "添加密钥").click();
	panel.type(panel.input("对话模型", "Key 2"), "Bearer second-private-abcd");
	panel.cardButton("绘图", "添加密钥").click();
	panel.type(panel.input("绘图", "Key 3"), "image-private-5678");
	panel.go("设置");
	panel.go("模型");
	assert.equal(panel.input("对话模型", "Key 2").value, "Bearer second-private-abcd");
	assert.equal(panel.input("绘图", "Key 3").value, "image-private-5678");
	await save(panel);
	assert.equal(panel.toast().textContent, "已保存");
	const request = panel.calls.find(c => c.action === "save").body.set;
	assert.deepEqual(request.Custom_chat01_Key.rows, [0, "Bearer second-private-abcd"]);
	assert.deepEqual(request.OpenAIKey.rows, [0, 1, "image-private-5678"]);
	const cfg = resolveConfig(loadArgs());
	assert.deepEqual(cfg.keys, ["first-private-abcd", "second-private-abcd"]);
	assert.deepEqual(cfg.image.keys, ["first-private-abcd", "image-private-1234", "image-private-5678"]);
	assert.equal(readSettings().Custom_chat01_Key, profile.Custom_chat01_Key);
	assert.equal(cfg.baseURL, profile.Custom_chat01_URL);
	assert.equal(cfg.model, profile.Custom_chat01_Model);
	assert.equal(cfg.body.store, false);
	assert.doesNotMatch(panel.dump() + JSON.stringify(buildView()), /first-private|second-private|image-private/);
	panel.row("对话模型", "Key 1").querySelector("button").click();
	await save(panel);
	assert.equal(resolveConfig(loadArgs()).key, "second-private-abcd");
	assert.equal(resolveConfig(loadArgs()).keys, undefined);
	assert.deepEqual(resolveConfig(loadArgs()).image.keys, cfg.image.keys);
});

test("对话故障切换、记忆、同尾号、单测、批测和手动切换均与绘图隔离", async t => {
	const panel = await open({ Custom_chat01_ExtraKeys: "second-private-abcd" });
	const cfg = resolveConfig(loadArgs());
	const post = stubHttp(t, "post", (_, done, n) => respond(done, [1, 4, 6].includes(n) ? 401 : 200));
	await callModel(cfg, []);
	await callModel(cfg, []);
	assert.deepEqual(auth(post), ["Bearer first-private-abcd", "Bearer second-private-abcd", "Bearer second-private-abcd"]);
	assert.deepEqual(buildView().keyGroups.map(g => g.current), [2, 1]);
	const { content } = renderPanel(cfg, {});
	assert.match(content, /当前 Key 2 …abcd/);
	assert.match(content, /绘图密钥.*当前 Key 1 …abcd/);
	panel.cardButton(chat, "全部测试").click();
	await panel.settle();
	assert.match(panel.section(chat).textContent, /已测 2\/2 · 成功 1 · 失败 1/);
	assert.equal(panel.value(chat, "Key 1"), "请求 2 · 失败 2");
	assert.equal(panel.value(image, "Key 1"), "请求 0 · 失败 0");
	panel.row(chat, "Key 2").querySelector("button").click();
	await panel.settle();
	assert.equal(post.length, 6);
	assert.equal(post[5].headers.Authorization, "Bearer second-private-abcd");
	assert.match(panel.row(chat, "Key 2").textContent, /HTTP 401/);
	assert.ok(post.every(r => r.url === profile.Custom_chat01_URL + "/responses" && r.headers["X-Group"] === "test" && JSON.parse(r.body).model === "chat-model"));
	panel.cardButton(image, "切换").click();
	await panel.settle();
	panel.cardButton(chat, "切换").click();
	await panel.settle();
	assert.deepEqual(buildView().keyGroups.map(g => g.current), [1, 2]);
	assert.equal(post.length, 6);
	await callModel(cfg, []);
	assert.equal(post.at(-1).headers.Authorization, "Bearer first-private-abcd");
	assert.doesNotMatch(panel.dump() + JSON.stringify(panel.calls), /first-private|second-private|image-private/);
});

test("同一家自定义 OpenAI 兼容服务商共用一组，模型列表和绘图继续用上次可用的密钥", async t => {
	await open({ Custom_chat01_Format: "openai", Custom_chat01_ExtraKeys: "second-private-abcd", ImageProvider: profile.Provider, ImageModel: "img" });
	const cfg = resolveConfig(loadArgs());
	assert.equal(buildView().keyGroups.length, 1);
	const get = stubHttp(t, "get", (_, done, n) => respond(done, n === 1 ? 429 : 200, { data: [{ id: "chat" }] }));
	const post = stubHttp(t, "post", (_, done) => respond(done, 200, { data: [{ b64_json: "QUJD" }] }));
	assert.deepEqual(await listModels(cfg), ["chat"]);
	await generateImage(cfg.image, "test", { timeout: 30 });
	assert.deepEqual(auth(get), ["Bearer first-private-abcd", "Bearer second-private-abcd"]);
	assert.deepEqual(auth(post), ["Bearer second-private-abcd"]);
	assert.equal(buildView().keyGroups[0].items[1].requests, 2);
});

test("自定义密钥按行校验，不能交叉引用旧列表、指定其他地址或直接修改内部备用字段", async t => {
	await open();
	const [group, other] = buildView().keyGroups;
	const patch = (rows, revision = group.revision) => api("save", { set: { Custom_chat01_Key: { revision, rows } } });
	await assert.rejects(patch([0, "Bearer first-private-abcd"]), /重复/);
	await assert.rejects(patch([0, "a|b"]), /只填一把/);
	await assert.rejects(patch([0, "x".repeat(401)]), /400/);
	await assert.rejects(patch([0], other.revision), /已更新/);
	await assert.rejects(api("save", { set: { Custom_chat01_ExtraKeys: "injected" } }), /不认识/);
	const post = stubHttp(t, "post", (_, done) => respond(done, 200));
	const probe = { provider: profile.Provider, revision: group.revision, index: 0, values: { Custom_chat01_URL: "https://wrong.test" } };
	await api("test-key", probe);
	assert.equal(post[0].url, "https://custom.example/v1/responses");
	await patch([0, "x".repeat(300), "y".repeat(300)]);
	await assert.rejects(api("switch-key", probe), /已更新/);
	await assert.rejects(api("test-key", probe), /已更新/);
	assert.equal(post.length, 1);
	await api("save", { set: { CustomIds: "", Provider: "openai" } });
	assert.ok(!Object.keys(readSettings()).some(k => k.startsWith("Custom_chat01_")));
});
