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

export function getConfigPath(): string {
	const base =
		process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
	return path.join(base, "dokploy", "config.json");
}

function findConfigPath(): string | undefined {
	return [getConfigPath(), legacyConfigPath].find((p) => fs.existsSync(p));
}

export interface AuthConfig {
	token: string;
	url: string;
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

export function readAuthConfig(): AuthConfig {
	loadEnvFile();

	const envToken =
		process.env.DOKPLOY_API_KEY ?? process.env.DOKPLOY_AUTH_TOKEN;
	const envUrl = process.env.DOKPLOY_URL;

	if (envToken && envUrl) {
		return { token: envToken, url: envUrl };
	}

	const configPath = findConfigPath();
	if (!configPath) {
		if (canAnimate()) {
			printFriendlyError({
				title: "Not connected to a Dokploy server",
				details: [],
				hints: [
					"Run: dokploy auth --url <server-url> --token <api-key>",
					"Or set DOKPLOY_URL and DOKPLOY_API_KEY in your environment or a .env file.",
				],
			});
		} else {
			console.error(
				chalk.red(
					"No configuration found. Please run 'dokploy auth' first or set DOKPLOY_URL and DOKPLOY_AUTH_TOKEN environment variables.",
				),
			);
		}
		process.exit(1);
	}

	const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
	const { token, url } = config;

	if (!url || !token) {
		if (canAnimate()) {
			printFriendlyError({
				title: "Saved credentials are incomplete",
				details: [],
				hints: ["Run: dokploy auth --url <server-url> --token <api-key>"],
			});
		} else {
			console.error(
				chalk.red(
					"Incomplete auth config. Run 'dokploy auth' or set environment variables.",
				),
			);
		}
		process.exit(1);
	}

	return { token, url };
}

export function peekServerUrl(): string | null {
	try {
		// Same order as readAuthConfig: env only when both URL and key are set.
		loadEnvFile();
		const envToken =
			process.env.DOKPLOY_API_KEY ?? process.env.DOKPLOY_AUTH_TOKEN;
		if (envToken && process.env.DOKPLOY_URL) return process.env.DOKPLOY_URL;
		const configPath = findConfigPath();
		if (!configPath) return null;
		const { url, token } = JSON.parse(fs.readFileSync(configPath, "utf8"));
		return typeof url === "string" && url && token ? url : null;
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

export function saveAuthConfig(url: string, token: string): void {
	const configPath = getConfigPath();
	fs.mkdirSync(path.dirname(configPath), { recursive: true });
	fs.writeFileSync(configPath, JSON.stringify({ url, token }, null, 2), {
		mode: 0o600,
	});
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
