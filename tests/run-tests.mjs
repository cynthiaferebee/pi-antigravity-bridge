import { execSync } from "node:child_process";
import fs from "node:fs";
import Module from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function findPiPackageDir() {
	try {
		const piBin = execSync("command -v pi", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		if (piBin) {
			let dir = path.dirname(fs.realpathSync(piBin));
			for (let i = 0; i < 6; i++) {
				const pkg = path.join(dir, "package.json");
				if (fs.existsSync(pkg)) {
					try {
						const parsed = JSON.parse(fs.readFileSync(pkg, "utf8"));
						if (parsed?.name === "@earendil-works/pi-coding-agent") return dir;
					} catch {
						// keep walking
					}
				}
				const parent = path.dirname(dir);
				if (parent === dir) break;
				dir = parent;
			}
		}
	} catch {
		// fall back to homebrew default
	}
	return "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent";
}

function resolvePkgEntry(dir) {
	const pkgPath = path.join(dir, "package.json");
	if (!fs.existsSync(pkgPath)) return dir;
	try {
		const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
		const rootExp = typeof pkg.exports === "string" ? pkg.exports : pkg.exports?.["."];
		const rel =
			(typeof rootExp === "string" ? rootExp : rootExp?.import ?? rootExp?.default) ??
			pkg.module ??
			pkg.main;
		if (typeof rel === "string") return path.join(dir, rel);
	} catch {
		// fall back to dir
	}
	return dir;
}

const piPkgDir = findPiPackageDir();
const piNodeModules = path.join(piPkgDir, "node_modules");
const globalNodeModules = path.dirname(path.dirname(piPkgDir));
const extraPaths = [piNodeModules, globalNodeModules].filter((p) => fs.existsSync(p));
process.env.NODE_PATH = [...extraPaths, process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
Module._initPaths();

const jitiEntry = path.join(piNodeModules, "jiti", "lib", "jiti.mjs");
const { createJiti } = await import(pathToFileURL(jitiEntry).href);

const alias = {
	"@earendil-works/pi-coding-agent": resolvePkgEntry(piPkgDir),
};
for (const name of ["@earendil-works/pi-ai", "@earendil-works/pi-tui", "typebox"]) {
	for (const root of extraPaths) {
		const candidate = path.join(root, name);
		if (fs.existsSync(candidate)) {
			alias[name] = resolvePkgEntry(candidate);
			break;
		}
	}
}

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const jiti = createJiti(import.meta.url, { alias });
const files = fs
	.readdirSync(testsDir)
	.filter((f) => f.endsWith(".test.ts"))
	.sort();

for (const file of files) {
	await jiti.import(path.join(testsDir, file));
}
