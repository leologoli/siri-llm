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
			// 样式表中的变量仅在表内使用，打包时将声明与引用一起缩短。
			build.onLoad({ filter: /[\\/]src[\\/]web-style\.mjs$/ }, () => {
				const names = new Map();
				const css = STYLE.replace(/(?<=var\()--[\w-]+|--[\w-]+(?=:)/g, name => {
					if (!names.has(name)) names.set(name, "--v" + names.size.toString(36));
					return names.get(name);
				});
				return { contents: "export const STYLE = " + JSON.stringify(css) + ";" };
			});
			build.onLoad({ filter: /[\\/]src[\\/]arguments\.mjs$/ }, () => ({
				contents: `export const ARGUMENTS = ${JSON.stringify(ARGUMENTS.map(({ name, value }) => [name, value]))}.map(([name, value]) => ({ name, value }));`,
			}));
		},
	}],
};
