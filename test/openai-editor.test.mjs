import assert from "node:assert/strict";
import { test } from "node:test";
import { surge } from "./surge-global.mjs";
import { resolveConfig } from "../src/config.mjs";
import { loadArgs, readSettings } from "../src/settings.mjs";
import { buildView, handleApi } from "../src/web-api.mjs";
import { openPanel } from "./panel-harness.mjs";
import { argString, stubHttp } from "./helpers.mjs";

const chat = "对话模型";
const slots = { Provider: "openai", OpenAIKey: "oneSecret", OpenAIKey2: "twoSecret", OpenAIKey5: "fiveSecret" };
const save = async panel => {
	panel.button("保存").click();
	await panel.settle();
};
const remove = (panel, key, section = chat) => panel.row(section, key).querySelector("button").click();

test("模块独立密钥跳过空格、去重，网页视图不含备用密钥", () => {
	surge.reset();
	const args = { ...slots, ImageProvider: "openai", OpenAIKey3: "Bearer twoSecret", OpenAIKey4: "" };
	globalThis.$argument = argString(args);
	const expected = ["oneSecret", "twoSecret", "fiveSecret"];
	assert.deepEqual(resolveConfig(args).keys, expected);
	assert.deepEqual(resolveConfig(loadArgs()).image.keys, expected);
	const view = buildView();
	assert.equal(view.keyEditor.count, 3);
	assert.doesNotMatch(JSON.stringify(view), /oneSecret|twoSecret|fiveSecret/);
	assert.ok(!("OpenAIKey2" in view.values));
});

test("旧版密钥在网页上自动分成多行，单独替换中间一把，保留项只传下标", async () => {
	const panel = await openPanel({ args: { Provider: "openai", OpenAIKey: "oneSecret|twoSecret|threeSecret" } });
	for (const label of ["Key 1", "Key 2", "Key 3"]) {
		const input = panel.input(chat, label);
		assert.equal(input.value, "");
		assert.equal(input.attrs.type, "password");
		assert.match(input.attrs.placeholder, /已保存/);
	}
	assert.doesNotMatch(panel.dump(), /Secret|用 \| 分隔/);
	const middle = panel.input(chat, "Key 2");
	panel.type(middle, "newSecret");
	panel.type(middle, "");
	assert.equal(panel.barShown(), false);
	panel.type(middle, "newSecret");
	await save(panel);
	assert.deepEqual(panel.calls.find(c => c.action === "save").body.set.OpenAIKey.rows, [0, "newSecret", 2]);
	assert.deepEqual(resolveConfig(loadArgs()).keys, ["oneSecret", "newSecret", "threeSecret"]);
	assert.doesNotMatch(panel.dump(), /Secret/);
});

test("动态增加到六把，切页保留草稿，删除后放弃或保存，不恢复已删除的模块密钥", async () => {
	const panel = await openPanel({ args: slots });
	for (let i = 4; i <= 6; i++) {
		panel.cardButton(chat, "添加密钥").click();
		panel.type(panel.input(chat, "Key " + i), "extra-" + i);
	}
	panel.go("提示词");
	panel.go("模型");
	assert.equal(panel.input(chat, "Key 6").value, "extra-6");
	await save(panel);
	assert.equal(resolveConfig(loadArgs()).keys.length, 6);
	remove(panel, "Key 2");
	panel.button("放弃").click();
	assert.equal(panel.hasRow(chat, "Key 6"), true);
	remove(panel, "Key 2");
	await save(panel);
	assert.deepEqual(resolveConfig(loadArgs()).keys, ["oneSecret", "fiveSecret", "extra-4", "extra-5", "extra-6"]);
	for (let i = 0; i < 5; i++) remove(panel, "Key 1");
	await save(panel);
	assert.equal(resolveConfig(loadArgs()).ok, false);
	assert.equal(readSettings().OpenAIKey, "");
	assert.ok(panel.input(chat, "Key 1"));
});

test("绘图可单独配置，切换为对话共用后只出现一份编辑器", async () => {
	const panel = await openPanel({ args: { Provider: "grok", GrokKey: "g", ImageProvider: "openai" } });
	panel.type(panel.input("绘图", "Key 1"), "image1");
	panel.cardButton("绘图", "添加密钥").click();
	panel.type(panel.input("绘图", "Key 2"), "image2");
	panel.choose(panel.select(chat, "服务商"), "openai");
	assert.equal(panel.input(chat, "Key 2").value, "image2");
	assert.equal(panel.hasRow("绘图", "Key 1"), false);
	await save(panel);
	assert.deepEqual(resolveConfig(loadArgs()).image.keys, ["image1", "image2"]);
});

test("用未保存的列表测试连接，删除项不再参与，测试不改保存值", async t => {
	const panel = await openPanel({ args: slots });
	const calls = stubHttp(t, "post", (_, done) => done(null, { status: 200, headers: {} }, JSON.stringify({ choices: [{ message: { content: "pong" } }] })));
	remove(panel, "Key 1");
	panel.cardButton("测试连接", "发送测试").click();
	await panel.settle();
	assert.deepEqual(calls.map(r => r.headers.Authorization), ["Bearer twoSecret"]);
	assert.deepEqual(readSettings(), {});
});

test("每行拒绝合并输入、重复密钥和过期引用，错误不会覆盖已保存的值", async () => {
	const panel = await openPanel({ args: slots });
	panel.type(panel.input(chat, "Key 2"), "bad|combo");
	await save(panel);
	assert.match(panel.toast().textContent, /只填一把/);
	panel.type(panel.input(chat, "Key 2"), "oneSecret");
	await save(panel);
	assert.match(panel.toast().textContent, /重复/);
	assert.deepEqual(readSettings(), {});
	await handleApi("save", JSON.stringify({ set: { OpenAIKey: "otherKey" } }));
	await save(panel);
	assert.match(panel.toast().textContent, /已更新/);
	assert.equal(readSettings().OpenAIKey, "otherKey");
});

test("概览和编辑行只显示已保存的后四位，删行后仍对应原密钥，替换保存后更新", async () => {
	const args = { Provider: "openai", OpenAIKey: "sk-private-first-A3b9|sk-private-second-0007|ZT!x" };
	const panel = await openPanel({ args });
	const suffix = (section, key) => panel.row(section, key).querySelector(".key-tail")?.textContent;
	assert.equal(suffix("OpenAI 密钥", "Key 1"), "…A3b9");
	assert.equal(suffix("OpenAI 密钥", "Key 2"), "…0007");
	assert.equal(suffix("OpenAI 密钥", "Key 3"), undefined);
	assert.doesNotMatch(JSON.stringify(buildView()), /sk-private|ZT!x/);
	assert.equal(suffix(chat, "Key 1"), "…A3b9");
	assert.equal(suffix(chat, "Key 2"), "…0007");
	remove(panel, "Key 1");
	assert.equal(suffix(chat, "Key 1"), "…0007");
	assert.equal(suffix(chat, "Key 2"), undefined);
	panel.type(panel.input(chat, "Key 1"), "sk-private-third-W1x0");
	await save(panel);
	assert.equal(suffix(chat, "Key 1"), "…W1x0");
	assert.equal(suffix("OpenAI 密钥", "Key 1"), "…W1x0");
	assert.doesNotMatch(panel.dump(), /sk-private|ZT!x|0007|A3b9/);
});
