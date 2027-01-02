import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist", "index.js");

let dir: string;
let cwd: string;
const originalEnv = { ...process.env };

function cfgFile() {
	return path.join(dir, "dokploy", "config.json");
}

function writeRaw(content: unknown) {
	fs.mkdirSync(path.dirname(cfgFile()), { recursive: true });
	fs.writeFileSync(cfgFile(), JSON.stringify(content));
}

function cli(args: string[], env: Record<string, string> = {}) {
	return spawnSync("node", [CLI, ...args], {
		encoding: "utf8",
		cwd,
		env: {
			PATH: process.env.PATH,
			HOME: dir,
			NO_COLOR: "1",
			XDG_CONFIG_HOME: dir,
			...env,
		},
	});
}

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "dokploy-prof-"));
	cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dokploy-cwd-"));
	process.env.XDG_CONFIG_HOME = dir;
	for (const k of [
		"DOKPLOY_URL",
		"DOKPLOY_API_KEY",
		"DOKPLOY_AUTH_TOKEN",
		"DOKPLOY_PROFILE",
	]) {
		delete process.env[k];
	}
	vi.resetModules();
});

afterEach(async () => {
	const { setProfileOverride } = await import("../src/client.js");
	setProfileOverride(undefined);
	process.env = { ...originalEnv };
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(cwd, { recursive: true, force: true });
	vi.restoreAllMocks();
});

describe("config file", () => {
	it("saves and reads the new format; first profile becomes current", async () => {
		const { saveAuthConfig, readAuthConfig, getConfigPath } = await import(
			"../src/client.js"
		);
		saveAuthConfig("https://a.example", "tok-a", "work");
		saveAuthConfig("https://b.example", "tok-b", "home");
		expect(getConfigPath()).toBe(cfgFile());
		expect(JSON.parse(fs.readFileSync(cfgFile(), "utf8"))).toEqual({
			current: "work",
			profiles: {
				work: { url: "https://a.example", token: "tok-a" },
				home: { url: "https://b.example", token: "tok-b" },
			},
		});
		expect(readAuthConfig()).toEqual({
			url: "https://a.example",
			token: "tok-a",
		});
	});

	it("uses 0600 for the file (also when overwriting) and 0700 for the dir", async () => {
		const { saveAuthConfig } = await import("../src/client.js");
		saveAuthConfig("https://a.example", "t");
		fs.chmodSync(cfgFile(), 0o644);
		saveAuthConfig("https://a.example", "t2");
		expect(fs.statSync(cfgFile()).mode & 0o777).toBe(0o600);
		expect(fs.statSync(path.dirname(cfgFile())).mode & 0o777).toBe(0o700);
	});

	it("reads the old format as profile default and migrates on write", async () => {
		writeRaw({ url: "https://old.example", token: "old" });
		const { readAuthConfig, saveAuthConfig } = await import("../src/client.js");
		expect(readAuthConfig()).toEqual({
			url: "https://old.example",
			token: "old",
		});
		saveAuthConfig("https://n.example", "n", "other");
		expect(JSON.parse(fs.readFileSync(cfgFile(), "utf8"))).toEqual({
			current: "default",
			profiles: {
				default: { url: "https://old.example", token: "old" },
				other: { url: "https://n.example", token: "n" },
			},
		});
	});

	it("rejects invalid profile names", async () => {
		const { saveAuthConfig } = await import("../src/client.js");
		for (const bad of ["", "a b", "../x", "x".repeat(65), "__proto__"]) {
			expect(() => saveAuthConfig("https://a", "t", bad)).toThrow(
				/Invalid profile name/,
			);
		}
		expect(fs.existsSync(cfgFile())).toBe(false);
	});
});

describe("resolution order", () => {
	const seed = () =>
		writeRaw({
			current: "a",
			profiles: {
				a: { url: "https://a.example", token: "ta" },
				b: { url: "https://b.example", token: "tb" },
			},
		});

	it("uses the current profile when nothing else is set", async () => {
		seed();
		const { readAuthConfig, peekServerUrl } = await import("../src/client.js");
		expect(readAuthConfig().url).toBe("https://a.example");
		expect(peekServerUrl()).toBe("https://a.example");
	});

	it("DOKPLOY_URL + key beat the current profile", async () => {
		seed();
		process.env.DOKPLOY_URL = "https://env.example";
		process.env.DOKPLOY_API_KEY = "env";
		const { readAuthConfig } = await import("../src/client.js");
		expect(readAuthConfig()).toEqual({
			url: "https://env.example",
			token: "env",
		});
	});

	it("DOKPLOY_PROFILE beats DOKPLOY_URL; override beats DOKPLOY_PROFILE", async () => {
		seed();
		process.env.DOKPLOY_URL = "https://env.example";
		process.env.DOKPLOY_API_KEY = "env";
		process.env.DOKPLOY_PROFILE = "b";
		const { readAuthConfig, peekServerUrl, setProfileOverride } = await import(
			"../src/client.js"
		);
		expect(readAuthConfig().url).toBe("https://b.example");
		expect(peekServerUrl()).toBe("https://b.example");
		setProfileOverride("a");
		expect(readAuthConfig().url).toBe("https://a.example");
	});

	it("exits with the list of profiles for an unknown profile", async () => {
		seed();
		const { readAuthConfig, setProfileOverride } = await import(
			"../src/client.js"
		);
		setProfileOverride("nope");
		const exit = vi.spyOn(process, "exit").mockImplementation((() => {
			throw new Error("exit");
		}) as never);
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(() => readAuthConfig()).toThrow("exit");
		expect(exit).toHaveBeenCalledWith(1);
		const msg = err.mock.calls.flat().join(" ");
		expect(msg).toContain("nope");
		expect(msg).toContain("a, b");
		expect(msg).not.toContain("ta");
	});
});

describe("profiles command", () => {
	const seed = () =>
		writeRaw({
			current: "a",
			profiles: {
				a: { url: "https://a.example", token: "secret-a" },
				b: { url: "https://b.example", token: "secret-b" },
			},
		});

	it("list never prints tokens; --json returns name/url/current", () => {
		seed();
		const plain = cli(["profiles", "list"]);
		expect(plain.stdout).toContain("* a  https://a.example");
		expect(plain.stdout).not.toContain("secret");
		const json = cli(["profiles", "list", "--json"]);
		expect(JSON.parse(json.stdout)).toEqual([
			{ name: "a", url: "https://a.example", current: true },
			{ name: "b", url: "https://b.example", current: false },
		]);
		expect(json.stdout).not.toContain("secret");
	});

	it("use switches current; unknown name fails", () => {
		seed();
		expect(cli(["profiles", "use", "b"]).status).toBe(0);
		expect(cli(["profiles", "current"]).stdout).toContain(
			"b  https://b.example",
		);
		const bad = cli(["profiles", "use", "zzz"]);
		expect(bad.status).toBe(1);
		expect(bad.stderr).toContain("a, b");
	});

	it("current honours --profile before and DOKPLOY_PROFILE", () => {
		seed();
		expect(cli(["--profile", "b", "profiles", "current"]).stdout).toContain(
			"b ",
		);
		expect(cli(["profiles", "current", "--profile", "b"]).stdout).toContain(
			"b ",
		);
		expect(
			cli(["profiles", "current"], { DOKPLOY_PROFILE: "b" }).stdout,
		).toContain("b ");
		expect(cli(["profiles", "current", "--profile", "x"]).status).toBe(1);
	});

	it("remove deletes a profile and clears current when it was current", () => {
		seed();
		expect(cli(["profiles", "remove", "a"]).status).toBe(0);
		const saved = JSON.parse(fs.readFileSync(cfgFile(), "utf8"));
		expect(saved.current).toBeUndefined();
		expect(Object.keys(saved.profiles)).toEqual(["b"]);
		const cur = cli(["profiles", "current"]);
		expect(cur.status).toBe(1);
		expect(cli(["profiles", "remove", "a"]).status).toBe(1);
	});

	it("--profile works before and after a generated subcommand", () => {
		seed();
		for (const args of [
			["--profile", "nope", "project", "all"],
			["project", "all", "--profile", "nope"],
		]) {
			const r = cli(args);
			expect(r.status).toBe(1);
			expect(r.stderr).toContain("Profile 'nope' not found");
		}
	});
});

describe("auth command", () => {
	it("saves under --profile, keeps current, and never prints the token", async () => {
		vi.doMock("axios", async (orig) => {
			const actual = await orig<typeof import("axios")>();
			return {
				...actual,
				default: {
					...actual.default,
					get: vi.fn().mockResolvedValue({ data: {} }),
				},
			};
		});
		writeRaw({
			current: "a",
			profiles: { a: { url: "https://a.example", token: "ta" } },
		});
		const { Command } = await import("commander");
		const { registerAuthCommand } = await import("../src/commands/auth.js");
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const program = new Command();
		registerAuthCommand(program);
		await program.parseAsync(
			[
				"auth",
				"-u",
				"https://n.example/",
				"-t",
				"tok-secret",
				"--profile",
				"n",
			],
			{ from: "user" },
		);
		const saved = JSON.parse(fs.readFileSync(cfgFile(), "utf8"));
		expect(saved.current).toBe("a");
		expect(saved.profiles.n).toEqual({
			url: "https://n.example",
			token: "tok-secret",
		});
		const out = log.mock.calls.flat().join("\n");
		expect(out).toContain("'n'");
		expect(out).toContain(cfgFile());
		expect(out).not.toContain("tok-secret");
		vi.doUnmock("axios");
	});
});
