import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import axios, { type AxiosInstance } from "axios";
import chalk from "chalk";
import { printFriendlyError } from "./ui/errors.js";
import { setCurrentEndpoint, spinnerLabel } from "./ui/presenters.js";
import { withSpinner } from "./ui/spinner.js";
import { canAnimate } from "./ui/style.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Legacy location inside the installed package; wiped on upgrade.
const legacyConfigPath = path.join(__dirname, "..", "config.json");

export const DEFAULT_PROFILE = "default";
const PROFILE_NAME = /^[A-Za-z0-9._-]{1,64}$/;

export interface AuthConfig {
	token: string;
	url: string;
}

export interface ConfigFile {
	current?: string;
	profiles: Record<string, AuthConfig>;
}

export function getConfigPath(): string {
	const base =
		process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
	return path.join(base, "dokploy", "config.json");
}

export function isValidProfileName(name: string): boolean {
	return PROFILE_NAME.test(name) && name !== "__proto__";
}

export function assertProfileName(name: string): void {
	if (!isValidProfileName(name)) {
		throw new Error(
			`Invalid profile name '${name}'. Use 1-64 characters from A-Z, a-z, 0-9, '.', '_' and '-'.`,
		);
	}
}

// Profile chosen with --profile (set by index.ts), falling back to DOKPLOY_PROFILE.
let profileOverride: string | undefined;

export function setProfileOverride(name: string | undefined): void {
	profileOverride = name;
}

export function getRequestedProfile(): string | undefined {
	return profileOverride || process.env.DOKPLOY_PROFILE || undefined;
}

// Reads the config file. The legacy `{ url, token }` shape becomes profile `default`.
export function readConfigFile(): ConfigFile {
	const file = [getConfigPath(), legacyConfigPath].find((p) =>
		fs.existsSync(p),
	);
	const empty: ConfigFile = { profiles: {} };
	if (!file) return empty;
	let raw: any;
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		throw new Error(`Config file ${file} is not valid JSON.`);
	}
	if (!raw || typeof raw !== "object") return empty;
	if (raw.profiles && typeof raw.profiles === "object") {
		const profiles: Record<string, AuthConfig> = {};
		for (const [name, p] of Object.entries<any>(raw.profiles)) {
			if (isValidProfileName(name) && p && typeof p === "object") {
				profiles[name] = { url: p.url, token: p.token };
			}
		}
		const current =
			typeof raw.current === "string" && Object.hasOwn(profiles, raw.current)
				? raw.current
				: undefined;
		return { current, profiles };
	}
	if (raw.url || raw.token) {
		return {
			current: DEFAULT_PROFILE,
			profiles: { [DEFAULT_PROFILE]: { url: raw.url, token: raw.token } },
		};
	}
	return empty;
}

export function writeConfigFile(config: ConfigFile): void {
	const file = getConfigPath();
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const body: ConfigFile = { profiles: config.profiles };
	if (config.current) body.current = config.current;
	fs.writeFileSync(file, JSON.stringify(body, null, 2), { mode: 0o600 });
	// `mode` only applies to new files.
	fs.chmodSync(file, 0o600);
}

function loadEnvFile(): void {
	const envPath = path.resolve(process.cwd(), ".env");
	if (!fs.existsSync(envPath)) return;

	const content = fs.readFileSync(envPath, "utf8");
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const eqIndex = trimmed.indexOf("=");
		if (eqIndex === -1) continue;
		const key = trimmed.slice(0, eqIndex).trim();
		const value = trimmed
			.slice(eqIndex + 1)
			.trim()
			.replace(/^["']|["']$/g, "");
		if (!process.env[key]) {
			process.env[key] = value;
		}
	}
}

function fail(title: string, plain: string, hints: string[] = []): never {
	if (canAnimate()) {
		printFriendlyError({ title, details: [], hints });
	} else {
		console.error(chalk.red(plain));
	}
	process.exit(1);
}

function unknownProfile(name: string, config: ConfigFile): never {
	const names = Object.keys(config.profiles);
	const list = names.length ? names.join(", ") : "none";
	return fail(
		`Profile '${name}' not found`,
		`Profile '${name}' not found. Available profiles: ${list}.`,
		[
			`Available profiles: ${list}`,
			"Create one: dokploy auth --profile <name> ...",
		],
	);
}

// Credentials of the profile in effect, or null when none applies.
// Order: --profile / DOKPLOY_PROFILE, DOKPLOY_URL + key, then `current`.
function resolveCredentials(): Partial<AuthConfig> | null {
	loadEnvFile();
	const requested = getRequestedProfile();
	if (requested) {
		const config = readConfigFile();
		if (!Object.hasOwn(config.profiles, requested)) {
			return unknownProfile(requested, config);
		}
		return config.profiles[requested];
	}
	const envToken =
		process.env.DOKPLOY_API_KEY ?? process.env.DOKPLOY_AUTH_TOKEN;
	if (envToken && process.env.DOKPLOY_URL) {
		return { token: envToken, url: process.env.DOKPLOY_URL };
	}
	const config = readConfigFile();
	if (config.current) return config.profiles[config.current] ?? null;
	return null;
}

export function readAuthConfig(): AuthConfig {
	const creds = resolveCredentials();

	if (!creds) {
		return fail(
			"Not connected to a Dokploy server",
			"No configuration found. Please run 'dokploy auth' first (optionally with --profile <name>) or set DOKPLOY_URL and DOKPLOY_AUTH_TOKEN environment variables.",
			[
				"Run: dokploy auth --url <server-url> --token <api-key> [--profile <name>]",
				"Or set DOKPLOY_URL and DOKPLOY_API_KEY in your environment or a .env file.",
			],
		);
	}

	const { token, url } = creds;
	if (!url || !token) {
		return fail(
			"Saved credentials are incomplete",
			"Incomplete auth config. Run 'dokploy auth' or set environment variables.",
			["Run: dokploy auth --url <server-url> --token <api-key>"],
		);
	}

	return { token, url };
}

export function peekServerUrl(): string | null {
	try {
		// Same order as readAuthConfig. Unlike it, never exits or prints.
		loadEnvFile();
		const requested = getRequestedProfile();
		if (requested) {
			const { profiles } = readConfigFile();
			const p = Object.hasOwn(profiles, requested)
				? profiles[requested]
				: undefined;
			return p?.url && p.token ? p.url : null;
		}
		const envToken =
			process.env.DOKPLOY_API_KEY ?? process.env.DOKPLOY_AUTH_TOKEN;
		if (envToken && process.env.DOKPLOY_URL) return process.env.DOKPLOY_URL;
		const config = readConfigFile();
		const p = config.current ? config.profiles[config.current] : undefined;
		return p?.url && p.token ? p.url : null;
	} catch {
		return null;
	}
}

function activityLabel(endpoint: string): string {
	setCurrentEndpoint(endpoint);
	const custom = spinnerLabel(endpoint);
	if (custom) return custom;
	const kebab = (s: string) =>
		s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
	const [group = "", ...rest] = endpoint.split(".");
	return `${kebab(group)} ${kebab(rest.join("."))}`.trim();
}

// Stores the profile; `current` is only set when none is set yet.
export function saveAuthConfig(
	url: string,
	token: string,
	profile: string = DEFAULT_PROFILE,
): void {
	assertProfileName(profile);
	const config = readConfigFile();
	config.profiles[profile] = { url, token };
	if (!config.current) config.current = profile;
	writeConfigFile(config);
}

export function createClient(): AxiosInstance {
	const auth = readAuthConfig();
	return axios.create({
		baseURL: `${auth.url}/api`,
		headers: {
			"x-api-key": auth.token,
			"Content-Type": "application/json",
		},
	});
}

export function getApiErrorMessage(error: unknown): string {
	if (axios.isAxiosError(error)) {
		const body = error.response?.data?.error?.json;
		const zodError = body?.data?.zodError;
		const validationMessages: string[] = zodError
			? [
					...(zodError.formErrors ?? []),
					...Object.values<string[]>(zodError.fieldErrors ?? {}).flat(),
				]
			: [];
		if (validationMessages.length > 0) {
			return validationMessages.join("\n");
		}
		if (typeof body?.message === "string" && body.message !== body.data?.code) {
			return body.message;
		}
	}
	return error instanceof Error ? error.message : String(error);
}

export async function apiPost(
	endpoint: string,
	data?: Record<string, unknown>,
) {
	const client = createClient();
	const response = await withSpinner(activityLabel(endpoint), () =>
		client.post(`/trpc/${endpoint}`, data ? { json: data } : undefined),
	);
	return response.data?.result?.data?.json ?? response.data;
}

export async function apiGet(
	endpoint: string,
	params?: Record<string, unknown>,
) {
	const client = createClient();
	const query = params
		? `?input=${encodeURIComponent(JSON.stringify(params))}`
		: "";
	const response = await withSpinner(activityLabel(endpoint), () =>
		client.get(`/trpc/${endpoint}${query}`),
	);
	return response.data?.result?.data?.json ?? response.data;
}
