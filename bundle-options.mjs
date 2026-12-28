import { readFileSync } from "node:fs";
import { STYLE } from "./src/web-style.mjs";
import { ARGUMENTS } from "./src/arguments.mjs";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

/**
 * esbuild 打包选项。build.mjs 和测试共用，保证测试跑的就是最终发布的那份代码。
 * 输出到 dist/，每个入口一个文件：SiriLLM.request.js、SiriLLM.account.js、SiriLLM.image.js、SiriLLM.panel.js、SiriLLM.web.js。
 */
export const bundleOptions = {
	entryPoints: {
		"SiriLLM.request": "src/request.entry.mjs",
		"SiriLLM.account": "src/account.entry.mjs",
		"SiriLLM.image": "src/image.entry.mjs",
		"SiriLLM.panel": "src/panel.entry.mjs",
		"SiriLLM.web": "src/web.entry.mjs",
	},
	outdir: "dist",
	bundle: true,
	// Surge 把脚本当普通脚本执行（不是 ES 模块），所以打成自执行函数
	format: "iife",
	// 取 util 的通用入口，不会带进 Node 专用的 node-fetch
	platform: "browser",
	target: "es2022",
	minify: true,
	legalComments: "none",
	// 固定严格模式，产物不随上级目录里的 tsconfig 变
	tsconfigRaw: { compilerOptions: { alwaysStrict: true } },
	// 设置面板的「关于」里显示版本号（src/web-api.mjs 里读它）
	define: { __SIRI_LLM_VERSION__: JSON.stringify(version) },
	// 运行时只有设置面板使用参数表。安装说明只用于生成各平台配置，不必打包进脚本。
	plugins: [{
		name: "panel-assets",
		setup(build) {
			// 只替换重复的 CSS 单词，运行时一次性还原原文，保持 200 KB 内的单文件发布。
			build.onLoad({ filter: /[\\/]src[\\/]web-style\.mjs$/ }, () => {
				const word = /[a-zA-Z-]{5,}/g;
				const counts = new Map();
				for (const token of STYLE.match(word)) counts.set(token, (counts.get(token) || 0) + 1);
				const words = [...counts.keys()].filter(t => (t.length - 4) * counts.get(t) > t.length + 1);
				const ids = new Map(words.map((t, i) => [t, i]));
				if (/~\d+~/.test(STYLE)) throw new Error("CSS 中存在与压缩标记冲突的内容");
				const css = STYLE.replace(word, t => ids.has(t) ? "~" + ids.get(t) + "~" : t);
				return { contents: `const words = ${JSON.stringify(words.join(" "))}.split(" ");
					export const STYLE = ${JSON.stringify(css)}.replace(/~([0-9]+)~/g, (_, i) => words[i]);` };
			});
			build.onLoad({ filter: /[\\/]src[\\/]arguments\.mjs$/ }, () => ({
				contents: `export const ARGUMENTS = ${JSON.stringify(ARGUMENTS.map(({ name, value }) => [name, value]))}.map(([name, value]) => ({ name, value }));`,
			}));
		},
	}],
};
